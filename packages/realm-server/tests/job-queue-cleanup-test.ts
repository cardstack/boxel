import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import {
  FINISHED_JOB_RETENTION_DAYS,
  deleteFinishedJobs,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';

const DAY = 24 * 60 * 60;
const OLD = (FINISHED_JOB_RETENTION_DAYS + 1) * DAY;
const RECENT = (FINISHED_JOB_RETENTION_DAYS - 1) * DAY;
const REALM = 'http://test-realm/cleanup/';

// Times are given in seconds before now, applied by the database, as the
// cleanup's own `now()` is.
type SecondsAgo = number;

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter: PgAdapter) => {
      dbAdapter = _dbAdapter;
    },
  });

  async function insertJob({
    jobType = 'incremental-index',
    status = 'resolved',
    created,
    finished,
    realmURL = REALM,
  }: {
    jobType?: string;
    status?: 'unfulfilled' | 'resolved' | 'rejected';
    created: SecondsAgo;
    finished?: SecondsAgo;
    realmURL?: string;
  }): Promise<number> {
    let [row] = (await dbAdapter.execute(
      `INSERT INTO jobs (job_type, args, status, timeout, created_at, finished_at)
         VALUES ($1, jsonb_build_object('realmURL', $2::text), $3, 60,
                 now() - make_interval(secs => $4),
                 CASE WHEN $5::float IS NULL THEN NULL
                      ELSE now() - make_interval(secs => $5::float) END)
         RETURNING id`,
      { bind: [jobType, realmURL, status, created, finished ?? null] },
    )) as { id: number }[];
    return row.id;
  }

  async function addAttempt(jobId: number, realmURL = REALM): Promise<void> {
    await dbAdapter.execute(
      `INSERT INTO job_reservations (job_id, worker_id, locked_until, completed_at)
         VALUES ($1, 'worker', now(), now())`,
      { bind: [jobId] },
    );
    await dbAdapter.execute(
      `INSERT INTO job_progress (job_id, total_files, files_completed, last_progress_at)
         VALUES ($1, 10, 10, now())`,
      { bind: [jobId] },
    );
    for (let table of ['boxel_index_pending', 'prerendered_html_pending']) {
      await dbAdapter.execute(
        `INSERT INTO ${table}
           (url, file_alias, type, generation, realm_url, job_id, staging_id)
         VALUES ($1, $1, 'instance', 1, $2, $3, $4)`,
        { bind: [`${realmURL}card`, realmURL, jobId, `job:${jobId}.1`] },
      );
    }
  }

  async function remaining(table: string, column: string): Promise<number[]> {
    let rows = (await dbAdapter.execute(
      `SELECT ${column} AS id FROM ${table} ORDER BY ${column}`,
    )) as { id: number }[];
    return rows.map(({ id }) => Number(id));
  }

  test('deletes jobs that finished before the retention window, with their attempts, progress and staging', async function (assert) {
    let old = await insertJob({ created: OLD + DAY, finished: OLD });
    await insertJob({
      status: 'rejected',
      created: OLD + DAY,
      finished: OLD,
    });
    // Created long ago, but finished inside the window.
    let finishedRecently = await insertJob({
      created: OLD + DAY,
      finished: RECENT,
    });
    let stillQueued = await insertJob({
      status: 'unfulfilled',
      created: OLD + DAY,
    });
    for (let id of [old, finishedRecently, stillQueued]) {
      await addAttempt(id);
    }

    let result = await deleteFinishedJobs(dbAdapter);

    assert.deepEqual(result, { jobsDeleted: 2, reachedCutoff: true });
    let kept = [finishedRecently, stillQueued];
    assert.deepEqual(await remaining('jobs', 'id'), kept);
    assert.deepEqual(await remaining('job_reservations', 'job_id'), kept);
    assert.deepEqual(await remaining('job_progress', 'job_id'), kept);
    assert.deepEqual(await remaining('boxel_index_pending', 'job_id'), kept);
    assert.deepEqual(
      await remaining('prerendered_html_pending', 'job_id'),
      kept,
    );
  });

  test('keeps only the newest from-scratch job of a live realm that has never built a full index', async function (assert) {
    let built = 'http://test-realm/built/';
    let unbuilt = 'http://test-realm/unbuilt/';
    let neverStarted = 'http://test-realm/never-started/';
    let deleted = 'http://test-realm/deleted/';
    // `unbuilt` has a committed generation from a write's incremental pass,
    // but no full pass ever completed for it.
    await dbAdapter.execute(
      `INSERT INTO realm_generations (realm_url, current_generation, full_index_built)
         VALUES ($1, 3, true), ($2, 2, false)`,
      { bind: [built, unbuilt] },
    );
    for (let url of [built, unbuilt, neverStarted]) {
      await dbAdapter.execute(
        `INSERT INTO realm_registry (url, kind, disk_id, owner_username)
           VALUES ($1, 'source', $1, 'owner')`,
        { bind: [url] },
      );
    }
    let old = (realmURL: string, jobType = 'from-scratch-index') =>
      insertJob({
        jobType,
        status: 'rejected',
        created: OLD,
        finished: OLD,
        realmURL,
      });
    await old(built);
    await old(unbuilt);
    await old(unbuilt, 'incremental-index');
    let unbuiltNewest = await old(unbuilt);
    await addAttempt(unbuiltNewest, unbuilt);
    let neverStartedJob = await old(neverStarted);
    await old(deleted);

    let result = await deleteFinishedJobs(dbAdapter);

    assert.strictEqual(result.jobsDeleted, 4);
    assert.deepEqual(await remaining('jobs', 'id'), [
      unbuiltNewest,
      neverStartedJob,
    ]);
    assert.deepEqual(
      await remaining('job_reservations', 'job_id'),
      [unbuiltNewest],
      'a kept job keeps its attempts',
    );
    assert.deepEqual(
      await remaining('boxel_index_pending', 'job_id'),
      [],
      'but not its staging, which nothing can commit',
    );
  });

  test('walks the queue in batches, past old jobs it keeps, and stops at jobs created after the cutoff', async function (assert) {
    let ids: number[] = [];
    // Oldest first, as the queue's ids grow. A whole batch of old jobs that
    // are still queued deletes nothing but doesn't stop the walk.
    ids.push(
      await insertJob({ status: 'unfulfilled', created: OLD + 5 * DAY }),
    );
    ids.push(
      await insertJob({ status: 'unfulfilled', created: OLD + 4 * DAY }),
    );
    ids.push(await insertJob({ created: OLD + 3 * DAY, finished: OLD }));
    ids.push(await insertJob({ created: OLD + 2 * DAY, finished: OLD }));
    ids.push(await insertJob({ created: RECENT, finished: RECENT }));
    ids.push(await insertJob({ created: RECENT, finished: RECENT }));
    // Out of order, after a batch created inside the window: the walk has
    // stopped before it.
    ids.push(await insertJob({ created: OLD + DAY, finished: OLD }));

    let result = await deleteFinishedJobs(dbAdapter, { batchSize: 2 });

    assert.deepEqual(result, { jobsDeleted: 2, reachedCutoff: true });
    assert.deepEqual(await remaining('jobs', 'id'), [
      ids[0],
      ids[1],
      ids[4],
      ids[5],
      ids[6],
    ]);
  });

  test('stops at its time budget and leaves the rest for the next run', async function (assert) {
    let ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(await insertJob({ created: OLD + DAY, finished: OLD }));
    }

    let first = await deleteFinishedJobs(dbAdapter, {
      batchSize: 2,
      timeBudgetMs: 0,
    });
    assert.deepEqual(first, { jobsDeleted: 2, reachedCutoff: false });
    assert.deepEqual(await remaining('jobs', 'id'), ids.slice(2));

    let second = await deleteFinishedJobs(dbAdapter, { batchSize: 2 });
    assert.deepEqual(second, { jobsDeleted: 2, reachedCutoff: true });
    assert.deepEqual(await remaining('jobs', 'id'), []);
  });
});
