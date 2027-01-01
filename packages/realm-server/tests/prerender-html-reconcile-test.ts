import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  DefinitionLookup,
  Expression,
  IndexWriter,
  Prerenderer,
  QueueCoalesceCandidate,
  QueueJobSpec,
  QueuePublisher,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  asExpressions,
  DECLARED_CAPTURE_RETRY_CAP,
  GATEWAY_FAILURE_RETRY_CAP,
  TRANSIENT_RENDER_FAILURE_RETRY_CAP,
  STALE_SHELL_FAILURE_RETRY_CAP,
  findPrerenderHtmlRejectionStreaks,
  findStalePrerenderedHtmlRows,
  getQueueJobCoalesceHandler,
  insert,
  insertPermissions,
  logger,
  param,
  PRERENDER_HTML_VISIT_FAILURE_RETRY_CAP,
  prerenderHtmlRepairBackoffMs,
  prerenderHtmlReconcile,
  query,
  sweepQuery,
} from '@cardstack/runtime-common';
import { prerenderHtmlConcurrencyGroup } from '@cardstack/runtime-common/jobs/prerender-html';
import type { SpawningIndexPass } from '@cardstack/runtime-common/jobs/prerender-html';

import { insertJob, setupDB } from './helpers/index.ts';

interface PrerenderHtmlJobRow {
  id: number;
  concurrency_group: string | null;
  priority: number;
  status: string;
  args: {
    realmURL: string;
    realmUsername: string;
    generation: number;
    spawningIndexPasses?: SpawningIndexPass[];
    loaderEpoch: string;
    changes: { url: string; operation: string }[];
  };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let queuePublisher: QueuePublisher;

  setupDB(hooks, {
    beforeEach: async (
      _dbAdapter: PgAdapter,
      _publisher: QueuePublisher,
    ): Promise<void> => {
      dbAdapter = _dbAdapter;
      queuePublisher = _publisher;
    },
  });

  function runReconcile(
    skipPrerenderHtmlRealms?: string[],
    args: { transientOnly?: boolean } = {},
    adapter: PgAdapter = dbAdapter,
  ) {
    return prerenderHtmlReconcile({
      skipPrerenderHtmlRealms,
      reportStatus: () => {},
      log: logger('prerender-html-reconcile-test'),
      dbAdapter: adapter,
      queuePublisher,
      indexWriter: null as unknown as IndexWriter,
      prerenderer: null as unknown as Prerenderer,
      definitionLookup: null as unknown as DefinitionLookup,
      virtualNetwork: null as unknown as VirtualNetwork,
      matrixURL: 'http://localhost:8008',
      matrixServerName: 'localhost',
      getReader: () => {
        throw new Error('getReader is not used by prerender-html-reconcile');
      },
      getAuthedFetch: async () => globalThis.fetch,
      createPrerenderAuth: () => '',
    })(args as Parameters<ReturnType<typeof prerenderHtmlReconcile>>[0]);
  }

  async function seedOwner(realmURL: string, userId = '@owner:localhost') {
    await insertPermissions(dbAdapter, new URL(realmURL), {
      [userId]: ['read', 'realm-owner'],
    });
  }

  async function seedRealmGeneration(
    realmURL: string,
    generation: number,
    loaderEpoch = '0',
  ) {
    let { nameExpressions, valueExpressions } = asExpressions({
      realm_url: realmURL,
      current_generation: generation,
      loader_epoch: loaderEpoch,
    });
    await query(
      dbAdapter,
      insert('realm_generations', nameExpressions, valueExpressions),
    );
  }

  async function seedIndexRow({
    url,
    realmURL,
    type = 'instance',
    generation,
    isDeleted = false,
    hasError = false,
    errorDoc = null,
  }: {
    url: string;
    realmURL: string;
    type?: string;
    generation: number;
    isDeleted?: boolean;
    hasError?: boolean;
    errorDoc?: Record<string, unknown> | null;
  }) {
    let { nameExpressions, valueExpressions } = asExpressions(
      {
        url,
        file_alias: url,
        realm_url: realmURL,
        type,
        generation,
        is_deleted: isDeleted,
        has_error: hasError,
        error_doc: errorDoc,
      },
      { jsonFields: ['error_doc'] },
    );
    await query(
      dbAdapter,
      insert('boxel_index', nameExpressions, valueExpressions),
    );
  }

  async function seedPrerenderedHtmlRow({
    url,
    realmURL,
    type = 'instance',
    generation,
    isDeleted = false,
    errorDoc = null,
    diagnostics = null,
    renderedMinutesAgo,
  }: {
    url: string;
    realmURL: string;
    type?: string;
    generation: number;
    isDeleted?: boolean;
    errorDoc?: Record<string, unknown> | null;
    diagnostics?: Record<string, unknown> | null;
    renderedMinutesAgo?: number;
  }) {
    let { nameExpressions, valueExpressions } = asExpressions(
      {
        url,
        file_alias: url,
        realm_url: realmURL,
        type,
        generation,
        is_deleted: isDeleted,
        error_doc: errorDoc,
        diagnostics,
        ...(renderedMinutesAgo !== undefined
          ? { rendered_at: Date.now() - renderedMinutesAgo * 60 * 1000 }
          : {}),
      },
      { jsonFields: ['error_doc', 'diagnostics'] },
    );
    await query(
      dbAdapter,
      insert('prerendered_html', nameExpressions, valueExpressions),
    );
  }

  async function seedPrerenderHtmlJob({
    realmURL,
    generation,
    urls,
    status = 'unfulfilled',
    operation = 'update',
    finishedMinutesAgo,
    spawningIndexPasses,
  }: {
    realmURL: string;
    generation: number;
    urls: string[];
    status?: string;
    operation?: string;
    finishedMinutesAgo?: number;
    spawningIndexPasses?: SpawningIndexPass[];
  }) {
    let job = await insertJob(dbAdapter, {
      job_type: 'prerender_html',
      concurrency_group: prerenderHtmlConcurrencyGroup(realmURL),
      status,
      args: {
        realmURL,
        realmUsername: 'owner',
        generation,
        // A job enqueued by current code: a repair names no passes.
        spawningIndexPasses: spawningIndexPasses ?? [],
        loaderEpoch: '0',
        spawningJobId: null,
        coalescedPublishes: null,
        changes: urls.map((url) => ({ url, operation })),
      },
    });
    if (finishedMinutesAgo !== undefined) {
      // Stamped on the database clock, the same clock the queue's own
      // finalize uses and the rejection-streak scan measures against.
      await query(dbAdapter, [
        `UPDATE jobs SET finished_at = NOW() - INTERVAL '${finishedMinutesAgo} minutes' WHERE id =`,
        param(job.id),
      ] as Expression);
    }
    return job;
  }

  async function prerenderHtmlJobs(
    realmURL?: string,
  ): Promise<PrerenderHtmlJobRow[]> {
    let rows = (await query(dbAdapter, [
      `SELECT id, concurrency_group, priority, status, args FROM jobs WHERE job_type = 'prerender_html' ORDER BY id`,
    ] as Expression)) as unknown as PrerenderHtmlJobRow[];
    if (realmURL) {
      let group = prerenderHtmlConcurrencyGroup(realmURL);
      rows = rows.filter((row) => row.concurrency_group === group);
    }
    return rows;
  }

  test('Postgres cancels a sweep read that runs past its timeout', async function (assert) {
    let started = Date.now();
    let error = await sweepQuery(
      dbAdapter,
      'slow read',
      ['SELECT pg_sleep(5)'],
      0.2,
    ).then(
      () => undefined,
      (e: { code?: string }) => e,
    );
    assert.strictEqual(error?.code, '57014', 'cancelled at its timeout');
    assert.ok(Date.now() - started < 4000, 'before the read finished');
  });

  test('a sweep whose retry-lane read is cancelled still repairs absent HTML', async function (assert) {
    const realmURL = 'http://example.com/a/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5, 'epoch-a');
    await seedIndexRow({
      url: `${realmURL}absent.json`,
      realmURL,
      generation: 5,
    });
    // An adapter on which the retry-lane read is cancelled at its timeout.
    let cancellingRetries = new Proxy(dbAdapter, {
      get(target, prop) {
        if (prop === 'withTransaction') {
          return (fn: unknown, opts?: { label?: string }) =>
            opts?.label?.includes('rendering retries')
              ? Promise.reject(
                  Object.assign(
                    new Error('canceling statement due to statement timeout'),
                    { code: '57014' },
                  ),
                )
              : target.withTransaction(
                  fn as Parameters<PgAdapter['withTransaction']>[0],
                  opts,
                );
        }
        let value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    let result = await runReconcile(undefined, {}, cancellingRetries);
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the absent row was repaired',
    );
  });

  // The two tables are the largest in the schema, so the stale-rows reads
  // must read the indexes migration `add-prerender-reconcile-indexes` built
  // for them, whose predicates are the reads' own text. Sequential scans are
  // switched off because the tables here are small enough for one to win.
  test('the stale-rows reads use their indexes', async function (assert) {
    let plans: string[] = [];
    let explaining = Object.create(dbAdapter, {
      withTransaction: {
        value: (
          fn: (
            querier: (expression: Expression) => Promise<unknown>,
          ) => unknown,
          options: unknown,
        ) =>
          dbAdapter.withTransaction(
            async (txQuerier) =>
              await fn(async (expression) => {
                if (String(expression[0]).startsWith('SET LOCAL')) {
                  return await txQuerier(expression);
                }
                await txQuerier(['SET LOCAL enable_seqscan = off']);
                plans.push(
                  JSON.stringify(
                    await txQuerier([
                      'EXPLAIN (FORMAT JSON)',
                      ...expression,
                    ] as Expression),
                  ),
                );
                return [];
              }),
            options as Parameters<PgAdapter['withTransaction']>[1],
          ),
      },
    }) as PgAdapter;

    await findStalePrerenderedHtmlRows(explaining);

    let [behind, retries] = plans;
    assert.ok(
      behind?.includes('"boxel_index_live_generation_index"'),
      'the generation comparison reads the live index rows from their index',
    );
    assert.ok(
      behind?.includes('"prerendered_html_generation_index"'),
      'the generation comparison reads the renderings from their index',
    );
    assert.ok(
      retries?.includes('"prerendered_html_retry_lanes_index"'),
      'the retry lanes read the renderings that carry a marker',
    );
  });

  // The retry-lane read only sees renderings inside its index's predicate, so
  // each condition of that predicate is checked here on a rendering carrying
  // only it: one that dropped out of the predicate would still use the index,
  // but its lane would stop retrying.
  test('every retry-lane marker brings its rendering back to the sweep', async function (assert) {
    const realmURL = 'http://example.com/markers/';
    let markers: Record<
      string,
      {
        errorDoc?: Record<string, unknown>;
        diagnostics?: Record<string, unknown>;
      }
    > = {
      'render-timeout': {
        errorDoc: { message: 'timed out', renderTimeout: true },
      },
      'renderer-crashed': {
        errorDoc: { message: 'crashed', rendererCrashed: true },
      },
      'visit-request-failure': {
        errorDoc: {
          message: 'aborted',
          visitRequestFailure: true,
          consecutiveVisitFailures: 1,
        },
      },
      'gateway-error': {
        errorDoc: { message: 'bad gateway', gatewayFailure: true },
      },
      'session-expired': {
        errorDoc: { message: 'expired', sessionExpired: true },
      },
      'legacy-timeout-title': {
        errorDoc: { title: 'Render timeout', message: 'timed out' },
      },
      'legacy-timeout-message': {
        errorDoc: { message: 'Render timed-out after 30000 ms' },
      },
      'legacy-session-expiry': {
        errorDoc: { status: 401, message: 'Refused: Token expired' },
      },
      'capture-errors': {
        diagnostics: {
          captureErrors: [{ name: 'hero', consecutiveFailures: 1 }],
          captureFailureRenders: 1,
        },
      },
      'stale-shell': {
        diagnostics: { staleShellFailure: [{}], staleShellFailureRenders: 1 },
      },
      'gateway-withheld': {
        diagnostics: { gatewayFailure: [{}], gatewayFailureRenders: 1 },
      },
      // A deterministic render error is the recorded outcome, not a retry.
      control: { errorDoc: { message: 'the card threw' } },
    };
    for (let [name, { errorDoc, diagnostics }] of Object.entries(markers)) {
      let url = `${realmURL}${name}.json`;
      await seedIndexRow({ url, realmURL, generation: 5 });
      await seedPrerenderedHtmlRow({
        url,
        realmURL,
        generation: 5,
        errorDoc,
        diagnostics,
        renderedMinutesAgo: 60,
      });
    }

    let found = (await findStalePrerenderedHtmlRows(dbAdapter))
      .map(({ url }) => url.slice(realmURL.length, -'.json'.length))
      .sort();
    assert.deepEqual(
      found,
      Object.keys(markers)
        .filter((name) => name !== 'control')
        .sort(),
    );
  });

  test('enqueues repair for stale and absent HTML rows, skipping fresh, deleted, and errored rows', async function (assert) {
    const realmURL = 'http://example.com/a/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5, 'epoch-a');

    // stale: index at 5, HTML behind at 4
    await seedIndexRow({
      url: `${realmURL}stale.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}stale.json`,
      realmURL,
      generation: 4,
    });
    // absent: index at 5, no HTML row at all
    await seedIndexRow({
      url: `${realmURL}absent.json`,
      realmURL,
      generation: 5,
    });
    // fresh: index and HTML both at 5
    await seedIndexRow({
      url: `${realmURL}fresh.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}fresh.json`,
      realmURL,
      generation: 5,
    });
    // deleted: tombstone, lagging HTML — left to the deletion's own job
    await seedIndexRow({
      url: `${realmURL}deleted.json`,
      realmURL,
      generation: 5,
      isDeleted: true,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}deleted.json`,
      realmURL,
      generation: 4,
    });
    // index-errored: no card to render, the index error is the outcome
    await seedIndexRow({
      url: `${realmURL}errored.json`,
      realmURL,
      generation: 5,
      hasError: true,
      errorDoc: { id: `${realmURL}errored.json`, message: 'boom' },
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}errored.json`,
      realmURL,
      generation: 4,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 2, realmsInBackoff: 0 },
      'only the stale and absent rows were repaired',
    );

    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1, 'exactly one repair job was enqueued');
    let [job] = jobs;
    assert.strictEqual(
      job.priority,
      0,
      'the repair runs at the background tier',
    );
    assert.strictEqual(
      job.args.generation,
      5,
      'stamped at the realm generation',
    );
    assert.strictEqual(
      job.args.loaderEpoch,
      'epoch-a',
      "carries the realm's committed loader epoch",
    );
    assert.strictEqual(
      job.args.realmUsername,
      'owner',
      "renders as the realm's owner",
    );
    assert.ok(
      job.args.changes.every((change) => change.operation === 'update'),
      'every repair change is an update',
    );
    assert.deepEqual(
      job.args.changes.map((change) => change.url).sort(),
      [`${realmURL}absent.json`, `${realmURL}stale.json`],
      'only the stale and absent URLs are in the repair set',
    );
  });

  test('skips URLs already covered by a queued or running prerender_html job', async function (assert) {
    const realmURL = 'http://example.com/b/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    let seeded = await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'nothing is enqueued when an active job already covers the row',
    );

    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1, 'no additional job was created');
    assert.strictEqual(
      jobs[0].id,
      seeded.id,
      'the already-queued job is left untouched',
    );
  });

  test('re-attempts a stale row whose prerender_html job was rejected', async function (assert) {
    const realmURL = 'http://example.com/c/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    // A rejected job is a whole-job failure (the handler threw — often a
    // transient upstream outage) whose HTML never landed. That is the residue
    // the sweep exists to repair, so it must not count as coverage, and a
    // single rejection retries at the sweep's own cadence with no backoff. A
    // per-URL deterministic render error is different: it records a
    // current-generation error_doc row that reads as fresh and never appears
    // stale here.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 10,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the rejected job does not suppress repair of its stale row',
    );

    let unfulfilled = (await prerenderHtmlJobs(realmURL)).filter(
      (job) => job.status === 'unfulfilled',
    );
    assert.strictEqual(
      unfulfilled.length,
      1,
      'a fresh repair job is enqueued despite the rejected one',
    );
    assert.ok(
      unfulfilled[0].args.changes.some(
        (change) => change.url === `${realmURL}mango.json`,
      ),
      'the fresh repair covers the stale URL',
    );
  });

  test('repairs a stale row that only an older-generation job covers', async function (assert) {
    const realmURL = 'http://example.com/d/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 3,
    });
    // An older job (generation 3) does not cover content the index has since
    // advanced to generation 5.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 3,
      urls: [`${realmURL}mango.json`],
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the row is repaired despite the stale lower-generation job',
    );

    // The enqueue coalesces into the pending lower-generation job, upgrading it
    // to the current generation rather than leaving a stale render scheduled.
    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1, 'the repair coalesced into one job');
    assert.strictEqual(
      jobs[0].args.generation,
      5,
      'the coalesced job renders at the current generation',
    );
    assert.ok(
      jobs[0].args.changes.some(
        (change) => change.url === `${realmURL}mango.json`,
      ),
      'the stale URL is in the coalesced job',
    );
  });

  // What a spawning index pass's commit leaves on the ledger.
  async function seedIndexCommit({
    realmURL,
    jobId,
    generation,
  }: {
    realmURL: string;
    jobId: number;
    generation: number;
  }) {
    await query(dbAdapter, [
      `INSERT INTO realm_index_commits
         (realm_url, generation, base_generation, pass_id, job_id, urls, full_realm, committed_at)
       VALUES (`,
      param(realmURL),
      ',',
      param(generation),
      ',',
      param(generation - 1),
      ',',
      param(`pass-${jobId}`),
      ',',
      param(jobId),
      `, NULL, false,`,
      param(Date.now()),
      ')',
    ] as Expression);
  }

  test('a job still waiting on its spawning pass covers the row, whatever generation it lands at', async function (assert) {
    const realmURL = 'http://example.com/d2/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    // Its spawning pass has not committed, so the job has not read its
    // stamps yet, and will read them from a commit newer than this row.
    await seedPrerenderHtmlJob({
      realmURL,
      // The anticipated generation, read only by older workers.
      generation: 5,
      spawningIndexPasses: [
        { jobId: 777, passId: 'pass-777', reservationId: 7770 },
      ],
      urls: [`${realmURL}mango.json`],
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the pending job covers the row',
    );
  });

  test('a job whose spawning pass committed below the row does not cover it', async function (assert) {
    const realmURL = 'http://example.com/d3/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 3,
    });
    // The spawning pass committed 3; a later pass has since moved the row
    // to 5.
    await seedIndexCommit({ realmURL, jobId: 778, generation: 3 });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 3,
      spawningIndexPasses: [
        { jobId: 778, passId: 'pass-778', reservationId: 7780 },
      ],
      urls: [`${realmURL}mango.json`],
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the row is repaired',
    );
    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1, 'the repair coalesced into one job');
    assert.deepEqual(
      jobs[0].args.spawningIndexPasses,
      [{ jobId: 778, passId: 'pass-778', reservationId: 7780 }],
      'the coalesced job still waits on its spawning pass',
    );
    assert.strictEqual(
      jobs[0].args.generation,
      5,
      'and carries the committed generation the repair was spawned from',
    );
  });

  test('skips realms owned only by a bot', async function (assert) {
    const realmURL = 'http://example.com/e/';
    await seedOwner(realmURL, '@realm/bot-e:localhost');
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'bot-owned realms are left to the deploy-time from-scratch reindex',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      0,
      'no repair job is enqueued for a bot-owned realm',
    );
  });

  test('skips a realm whose owner is on another homeserver', async function (assert) {
    const realmURL = 'http://example.com/foreign/';
    await seedOwner(realmURL, '@owner:other.example');
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the realm is not repaired',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      0,
      'no repair job is enqueued to run as @owner:localhost in its place',
    );
  });

  // A realm configured to render no HTML has every row permanently unrendered,
  // which reads here exactly like residue worth repairing. Without the
  // exclusion this sweep re-enqueues, at whole-realm size, the very render the
  // configuration exists to prevent — and it runs hourly, so a long-lived
  // process gets there eventually.
  test('skips a realm configured not to render HTML', async function (assert) {
    const realmURL = 'http://example.com/no-render/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    for (let name of ['mango', 'vanGogh']) {
      await seedIndexRow({
        url: `${realmURL}${name}.json`,
        realmURL,
        generation: 5,
      });
    }

    assert.deepEqual(
      await runReconcile([realmURL]),
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the configured realm is left unrendered',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      0,
      'no repair job is enqueued for a realm configured not to render',
    );

    // The same rows, with the realm no longer configured off, are exactly what
    // the sweep is for — so the assertion above is about the configuration and
    // not about the rows being unrepairable.
    assert.deepEqual(
      await runReconcile(),
      { realmsRepaired: 1, urlsEnqueued: 2, realmsInBackoff: 0 },
      'the same rows are repaired once the realm is not configured off',
    );
  });

  test('a configured realm is matched regardless of a trailing slash', async function (assert) {
    const realmURL = 'http://example.com/slash/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });

    assert.deepEqual(
      await runReconcile([realmURL.replace(/\/$/, '')]),
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a value written without the trailing slash still matches',
    );
  });

  test('a healthy realm enqueues nothing', async function (assert) {
    const realmURL = 'http://example.com/f/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    for (let name of ['mango', 'vanGogh', 'ringo']) {
      await seedIndexRow({
        url: `${realmURL}${name}.json`,
        realmURL,
        generation: 5,
      });
      await seedPrerenderedHtmlRow({
        url: `${realmURL}${name}.json`,
        realmURL,
        generation: 5,
      });
    }

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a system whose HTML is current finds nothing to repair',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs()).length,
      0,
      'no jobs are enqueued',
    );
  });

  test('is idempotent across repeated sweeps', async function (assert) {
    const realmURL = 'http://example.com/g/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });

    let first = await runReconcile();
    assert.deepEqual(
      first,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the first sweep enqueues the repair',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      1,
      'one repair job after the first sweep',
    );

    let second = await runReconcile();
    assert.deepEqual(
      second,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the second sweep finds the row already covered by the queued repair',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      1,
      'no duplicate repair job accumulates',
    );
  });

  test('sweeps multiple realms in one pass, including file-type rows', async function (assert) {
    const realmA = 'http://example.com/multi-a/';
    const realmB = 'http://example.com/multi-b/';
    await seedOwner(realmA);
    await seedOwner(realmB);
    await seedRealmGeneration(realmA, 5);
    await seedRealmGeneration(realmB, 7);
    // realmA: a stale instance row
    await seedIndexRow({
      url: `${realmA}mango.json`,
      realmURL: realmA,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmA}mango.json`,
      realmURL: realmA,
      generation: 4,
    });
    // realmB: a stale file row — exercises the (url, realm_url, type) join with type='file'
    await seedIndexRow({
      url: `${realmB}readme.md`,
      realmURL: realmB,
      type: 'file',
      generation: 7,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmB}readme.md`,
      realmURL: realmB,
      type: 'file',
      generation: 6,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 2, urlsEnqueued: 2, realmsInBackoff: 0 },
      'both realms were repaired in one sweep',
    );
    let jobsA = await prerenderHtmlJobs(realmA);
    let jobsB = await prerenderHtmlJobs(realmB);
    assert.strictEqual(jobsA.length, 1, 'realmA got a repair job');
    assert.strictEqual(
      jobsA[0].args.generation,
      5,
      'realmA stamped at its generation',
    );
    assert.strictEqual(jobsB.length, 1, 'realmB got a repair job');
    assert.strictEqual(
      jobsB[0].args.generation,
      7,
      'realmB stamped at its generation',
    );
    assert.ok(
      jobsB[0].args.changes.some(
        (change) => change.url === `${realmB}readme.md`,
      ),
      'the file-type stale row is repaired',
    );
  });

  test('a delete-operation job does not count as coverage', async function (assert) {
    const realmURL = 'http://example.com/del/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    // A queued job carrying this URL as a `delete` tombstones rather than
    // renders, so it must not suppress the repair of a live row.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      operation: 'delete',
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the live row is repaired despite the pending delete job',
    );
    // The repair enqueue coalesces with the pending delete (update wins per URL).
    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1, 'the repair coalesced into one job');
    assert.ok(
      jobs[0].args.changes.some(
        (change) =>
          change.url === `${realmURL}mango.json` &&
          change.operation === 'update',
      ),
      'the URL is now scheduled as an update render',
    );
  });

  test('skips a realm with no generation row', async function (assert) {
    const realmURL = 'http://example.com/nogen/';
    await seedOwner(realmURL);
    // No realm_generations row seeded.
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a realm without a generation row is skipped rather than crashing',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      0,
      'no repair job is enqueued',
    );
  });

  test('the repair backoff schedule doubles per consecutive rejection and caps', function (assert) {
    const HOUR = 60 * 60 * 1000;
    assert.strictEqual(
      prerenderHtmlRepairBackoffMs(0),
      0,
      'no rejections, no backoff',
    );
    assert.strictEqual(
      prerenderHtmlRepairBackoffMs(1),
      0,
      'a single rejection retries at the sweep’s own cadence',
    );
    assert.strictEqual(prerenderHtmlRepairBackoffMs(2), 2 * HOUR);
    assert.strictEqual(prerenderHtmlRepairBackoffMs(3), 4 * HOUR);
    assert.strictEqual(prerenderHtmlRepairBackoffMs(4), 8 * HOUR);
    assert.strictEqual(
      prerenderHtmlRepairBackoffMs(10),
      8 * HOUR,
      'the schedule caps rather than growing without bound',
    );
  });

  test('a rejection streak counts newest-first and stops at the first resolved job', async function (assert) {
    const realmURL = 'http://example.com/streak/';
    // Oldest → newest: rejected, resolved, rejected, rejected. The streak is
    // the two newest rejections; the resolved job fences off the older one.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 1,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 40,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 2,
      urls: [`${realmURL}mango.json`],
      status: 'resolved',
      finishedMinutesAgo: 30,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 3,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 20,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 4,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 10,
    });

    let streaks = await findPrerenderHtmlRejectionStreaks(dbAdapter, [
      realmURL,
    ]);
    let streak = streaks.get(realmURL);
    assert.strictEqual(streak?.consecutiveRejections, 2);
    let msSinceLastRejection = streak?.msSinceLastRejection ?? -1;
    assert.true(
      msSinceLastRejection >= 9 * 60 * 1000,
      `the streak is measured from the newest rejection (got ${msSinceLastRejection}ms)`,
    );
    assert.true(
      msSinceLastRejection <= 11 * 60 * 1000,
      `the newest rejection is the ten-minute-old one (got ${msSinceLastRejection}ms)`,
    );

    let unrelated = await findPrerenderHtmlRejectionStreaks(dbAdapter, [
      'http://example.com/other/',
    ]);
    assert.strictEqual(
      unrelated.size,
      0,
      'realms outside the requested set are not scanned',
    );
  });

  test('a realm whose newest finished job resolved has no streak', async function (assert) {
    const realmURL = 'http://example.com/reset/';
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 1,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 20,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 2,
      urls: [`${realmURL}mango.json`],
      status: 'resolved',
      finishedMinutesAgo: 10,
    });

    let streaks = await findPrerenderHtmlRejectionStreaks(dbAdapter, [
      realmURL,
    ]);
    assert.strictEqual(
      streaks.size,
      0,
      'a resolved job resets the realm to full repair frequency',
    );
  });

  test('defers repair while a realm is inside its rejection-streak backoff window', async function (assert) {
    const realmURL = 'http://example.com/backoff/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    // Two consecutive rejections, the newest ten minutes ago: the realm owes
    // a two-hour wait before its next repair attempt.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 70,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 10,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 1 },
      'the realm’s residue is deferred, not repaired',
    );
    let unfulfilled = (await prerenderHtmlJobs(realmURL)).filter(
      (job) => job.status === 'unfulfilled',
    );
    assert.strictEqual(
      unfulfilled.length,
      0,
      'no repair job is enqueued while the backoff window is open',
    );
  });

  test('repairs once the backoff window has elapsed', async function (assert) {
    const realmURL = 'http://example.com/backoff-done/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 4,
    });
    // The same two-rejection streak, but the newest rejection is three hours
    // old — past the two-hour interval the streak owes.
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 240,
    });
    await seedPrerenderHtmlJob({
      realmURL,
      generation: 5,
      urls: [`${realmURL}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 180,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the deferred repair goes out once the window has elapsed',
    );
    let unfulfilled = (await prerenderHtmlJobs(realmURL)).filter(
      (job) => job.status === 'unfulfilled',
    );
    assert.strictEqual(
      unfulfilled.length,
      1,
      'the repair job is enqueued once the realm is eligible',
    );
  });

  test('one realm in backoff does not defer another realm’s repair in the same sweep', async function (assert) {
    const deferredRealm = 'http://example.com/mixed-deferred/';
    const healthyRealm = 'http://example.com/mixed-healthy/';
    for (let realmURL of [deferredRealm, healthyRealm]) {
      await seedOwner(realmURL);
      await seedRealmGeneration(realmURL, 5);
      await seedIndexRow({
        url: `${realmURL}mango.json`,
        realmURL,
        generation: 5,
      });
      await seedPrerenderedHtmlRow({
        url: `${realmURL}mango.json`,
        realmURL,
        generation: 4,
      });
    }
    await seedPrerenderHtmlJob({
      realmURL: deferredRealm,
      generation: 5,
      urls: [`${deferredRealm}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 70,
    });
    await seedPrerenderHtmlJob({
      realmURL: deferredRealm,
      generation: 5,
      urls: [`${deferredRealm}mango.json`],
      status: 'rejected',
      finishedMinutesAgo: 10,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 1 },
      'the sweep defers only the realm that owes a backoff wait',
    );
    let deferredJobs = (await prerenderHtmlJobs(deferredRealm)).filter(
      (job) => job.status === 'unfulfilled',
    );
    assert.strictEqual(
      deferredJobs.length,
      0,
      'the deferred realm gets no job',
    );
    let healthyJobs = (await prerenderHtmlJobs(healthyRealm)).filter(
      (job) => job.status === 'unfulfilled',
    );
    assert.strictEqual(
      healthyJobs.length,
      1,
      'the healthy realm is repaired in the same sweep',
    );
  });

  test('a deterministic render-error row at the current generation is the recorded outcome, not residue', async function (assert) {
    const realmURL = 'http://example.com/recorded/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    // A render error without the visit-request-failure marker is a verdict
    // about the content: it reads as fresh, so the sweep never re-enqueues
    // it — the retry lane for this row is its next invalidation (an edit or
    // a full reindex).
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      errorDoc: {
        message: 'intentional render failure',
      },
      renderedMinutesAgo: 120,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the recorded failure is not repairable residue',
    );
    assert.strictEqual(
      (await prerenderHtmlJobs(realmURL)).length,
      0,
      'no repair job is enqueued for the recorded failure',
    );
  });

  test('a visit-request failure below the retry cap is retried once it ages past the minimum', async function (assert) {
    const realmURL = 'http://example.com/retry-lane/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5, 'epoch-a');
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    // Current generation — fresh by the generation measure — but the error
    // describes the visit's own request, the run is below the cap, and the
    // rendering is old enough to be eligible.
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      errorDoc: {
        message: 'Prerender request aborted after exceeding its timeout',
        visitRequestFailure: true,
        consecutiveVisitFailures: 1,
      },
      renderedMinutesAgo: 60,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the failed visit gets another attempt',
    );
    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1);
    assert.ok(
      jobs[0].args.changes.some(
        (change) =>
          change.url === `${realmURL}mango.json` &&
          change.operation === 'update',
      ),
      'the retry re-renders the failed URL',
    );
  });

  test('a visit-request failure at the retry cap is re-rendered once more', async function (assert) {
    const realmURL = 'http://example.com/retry-capped/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      errorDoc: {
        message: 'Prerender request aborted after exceeding its timeout',
        visitRequestFailure: true,
        consecutiveVisitFailures: PRERENDER_HTML_VISIT_FAILURE_RETRY_CAP,
      },
      renderedMinutesAgo: 600,
    });

    // Recorded without the transient verdict, the failure may have been a
    // refused request as well as a transient one. One more render tells them
    // apart: it records a refusal as the card's error and a transient failure
    // under the verdict, and either way the row leaves this lane.
    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the capped run is re-rendered once more',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 1);
  });

  test('a visit-request failure younger than the minimum age is not retried yet', async function (assert) {
    const realmURL = 'http://example.com/retry-fresh/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      errorDoc: {
        message: 'Prerender request aborted after exceeding its timeout',
        visitRequestFailure: true,
        consecutiveVisitFailures: 1,
      },
      renderedMinutesAgo: 5,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a just-recorded failure waits out the minimum age before its retry',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 0);
  });

  test('a healthy row with a capture-capture failure below the cap is re-rendered once it ages past the minimum', async function (assert) {
    const realmURL = 'http://example.com/capture-retry/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5, 'epoch-a');
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    // The row published normally — no error_doc, current generation — but a
    // declared slot's capture failed and its run is below the cap.
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureErrors: [
          {
            name: 'hero',
            message: 'render never painted',
            consecutiveFailures: 1,
          },
        ],
        captureFailureRenders: 1,
      },
      renderedMinutesAgo: 60,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the failed capture gets another attempt',
    );
    let jobs = await prerenderHtmlJobs(realmURL);
    assert.strictEqual(jobs.length, 1);
    assert.ok(
      jobs[0].args.changes.some(
        (change) =>
          change.url === `${realmURL}mango.json` &&
          change.operation === 'update',
      ),
      'the retry re-renders the URL whose capture failed',
    );
  });

  test('a capture-failure entry recorded without a run count reads as a run of one', async function (assert) {
    const realmURL = 'http://example.com/capture-legacy/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureErrors: [{ name: '*', message: 'roster read failed' }],
      },
      renderedMinutesAgo: 60,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'a pre-bookkeeping row still gets its retries',
    );
  });

  test('a row whose every recorded slot has reached the capture-retry cap is terminal', async function (assert) {
    const realmURL = 'http://example.com/capture-capped/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureErrors: [
          {
            name: 'hero',
            message: 'render never painted',
            consecutiveFailures: DECLARED_CAPTURE_RETRY_CAP,
          },
          {
            name: 'poster',
            message: 'capture engine returned no bytes for "poster"',
            consecutiveFailures: DECLARED_CAPTURE_RETRY_CAP + 1,
          },
        ],
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'the recorded absences stand — the card stays served without the captures',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 0);
  });

  test('a row whose failing-render counter is at the cap is terminal even when per-slot runs are not', async function (assert) {
    const realmURL = 'http://example.com/capture-row-capped/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    // The alternating-failure shape: the failing name changed between
    // renders (a '*' step failure trading places with a per-name one), so
    // every per-slot run sits at one while the row-level counter has
    // reached the cap. The counter is what keeps the lane bounded here.
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureErrors: [
          {
            name: '*',
            message: 'declared capture failed',
            consecutiveFailures: 1,
          },
        ],
        captureFailureRenders: DECLARED_CAPTURE_RETRY_CAP,
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a shifting failure name cannot reset the retry budget',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 0);
  });

  test('one slot below the cap keeps a row retryable even when another slot is capped', async function (assert) {
    const realmURL = 'http://example.com/capture-mixed/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      // No row-level counter recorded (a legacy row) — it reads as one
      // failing render, so the per-slot term decides here.
      diagnostics: {
        captureErrors: [
          {
            name: 'hero',
            message: 'render never painted',
            consecutiveFailures: DECLARED_CAPTURE_RETRY_CAP,
          },
          {
            name: 'poster',
            message: 'image paint timed out',
            consecutiveFailures: 1,
          },
        ],
      },
      renderedMinutesAgo: 60,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the below-cap slot earns the row its re-render',
    );
  });

  test('a capture-capture failure younger than the minimum age is not retried yet', async function (assert) {
    const realmURL = 'http://example.com/capture-fresh/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureErrors: [
          {
            name: 'hero',
            message: 'render never painted',
            consecutiveFailures: 1,
          },
        ],
      },
      renderedMinutesAgo: 5,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a just-recorded capture failure waits out the minimum age',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 0);
  });

  test('a withheld stale-shell failure is re-driven once it is old enough', async function (assert) {
    // Withholding publishes the prior render and clears the error, so the row
    // reads as a healthy current-generation render. That removes the very
    // signal — `has_error` — that used to tell an operator to reindex, so
    // without this lane a deploy overlap that resolves leaves nothing asking
    // for the re-render.
    const realmURL = 'http://example.com/stale-shell-retry/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      // Current generation and no error_doc: indistinguishable from healthy
      // on every other lane.
      generation: 5,
      diagnostics: {
        staleShellFailure: ['instance'],
        staleShellFailureRenders: 1,
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the withheld row is enqueued for a fresh render',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 1);
  });

  test('a withheld stale-shell failure younger than the minimum age waits', async function (assert) {
    const realmURL = 'http://example.com/stale-shell-fresh/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        staleShellFailure: ['instance'],
        staleShellFailureRenders: 1,
      },
      renderedMinutesAgo: 2,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a shell disagreement is given time to resolve before re-rendering',
    );
  });

  test('a withheld stale-shell failure at the retry cap is terminal', async function (assert) {
    // If the shells never agree, retrying forever buys nothing — the
    // diagnostics stay on the row for someone to read.
    const realmURL = 'http://example.com/stale-shell-capped/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        staleShellFailure: ['instance'],
        staleShellFailureRenders: STALE_SHELL_FAILURE_RETRY_CAP,
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a row that has exhausted its retries stops being re-driven',
    );
  });

  test('a withheld gateway failure is re-driven once it is old enough', async function (assert) {
    // A gateway/network failure withholds by clearing the error and keeping
    // the prior render at the current generation — so, like a withheld
    // stale-shell failure, the row reads as a healthy fresh render and nothing
    // is left asking for the re-render once the network recovers. This lane is
    // the only thing that re-drives it, which is what turns the CS-12966
    // days-long latch into a sweep-cadence one.
    const realmURL = 'http://example.com/gateway-retry/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        gatewayFailure: ['instance'],
        gatewayFailureRenders: 1,
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 1, urlsEnqueued: 1, realmsInBackoff: 0 },
      'the withheld row is enqueued for a fresh render',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 1);
  });

  test('a withheld gateway failure younger than the minimum age waits', async function (assert) {
    const realmURL = 'http://example.com/gateway-fresh/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        gatewayFailure: ['instance'],
        gatewayFailureRenders: 1,
      },
      renderedMinutesAgo: 1,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a just-written withheld row is not re-rendered in the same tick',
    );
  });

  test('a withheld gateway failure at the retry cap is terminal', async function (assert) {
    // If the network problem never clears, retrying forever buys nothing — the
    // diagnostics stay on the row for someone to read.
    const realmURL = 'http://example.com/gateway-capped/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        gatewayFailure: ['instance'],
        gatewayFailureRenders: GATEWAY_FAILURE_RETRY_CAP,
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'a row that has exhausted its retries stops being re-driven',
    );
  });

  test('a healthy row with capture timings but no capture failures is not residue', async function (assert) {
    const realmURL = 'http://example.com/capture-healthy/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 5);
    await seedIndexRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}mango.json`,
      realmURL,
      generation: 5,
      diagnostics: {
        captureTimingsMs: { hero: 1200 },
      },
      renderedMinutesAgo: 600,
    });

    let result = await runReconcile();
    assert.deepEqual(
      result,
      { realmsRepaired: 0, urlsEnqueued: 0, realmsInBackoff: 0 },
      'successful captures leave nothing to repair',
    );
    assert.strictEqual((await prerenderHtmlJobs(realmURL)).length, 0);
  });
  test('re-indexes, as the realm owner, the index rows whose visits failed transiently and are due a retry', async function (assert) {
    let realmURL = 'http://test-realm/transient-index/';
    await seedOwner(realmURL);
    let stamp = (renders: number) =>
      JSON.stringify({
        transientRenderFailure: ['file'],
        transientRenderFailureRenders: renders,
      });
    let hourAgo = Date.now() - 60 * 60 * 1000;
    for (let [name, renders, indexedAt] of [
      ['due.jsonl', 1, hourAgo],
      ['backing-off.jsonl', 2, Date.now()],
      ['exhausted.jsonl', TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1, hourAgo],
    ] as const) {
      await dbAdapter.execute(
        `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, diagnostics, indexed_at)
         VALUES ($1, $1, $2, 'file', 1, $3::jsonb, $4)`,
        { bind: [`${realmURL}${name}`, realmURL, stamp(renders), indexedAt] },
      );
    }

    let result = await runReconcile();
    assert.strictEqual(result.indexRetriesEnqueued, 1);

    let jobs = (await dbAdapter.execute(
      `SELECT args, concurrency_group FROM jobs WHERE job_type = 'incremental-index'`,
    )) as {
      args: {
        realmURL: string;
        realmUsername: string;
        changes: { url: string; operation: string }[];
      };
      concurrency_group: string;
    }[];
    assert.strictEqual(jobs.length, 1, 'one incremental pass');
    assert.deepEqual(jobs[0].args.changes, [
      { url: `${realmURL}due.jsonl`, operation: 'update' },
    ]);
    assert.strictEqual(jobs[0].args.realmUsername, 'owner');
    assert.strictEqual(jobs[0].concurrency_group, `indexing:${realmURL}`);

    let again = await runReconcile();
    assert.strictEqual(
      again.indexRetriesEnqueued,
      undefined,
      'a URL the queued pass names is left to it',
    );
  });
  test('the every-minute sweep retries the transient failures and leaves the rest to the hourly sweep', async function (assert) {
    let realmURL = 'http://test-realm/transient-only/';
    await seedOwner(realmURL);
    await seedRealmGeneration(realmURL, 1);
    // A rendering that never happened: residue for the hourly sweep.
    await seedIndexRow({
      url: `${realmURL}absent.json`,
      realmURL,
      generation: 1,
    });
    // A rendering whose render timed out, kept over its last good render, and
    // due its first retry.
    await seedIndexRow({
      url: `${realmURL}timed-out.json`,
      realmURL,
      generation: 1,
    });
    await seedPrerenderedHtmlRow({
      url: `${realmURL}timed-out.json`,
      realmURL,
      generation: 1,
      diagnostics: {
        transientRenderFailure: ['instance'],
        transientRenderFailureRenders: 1,
      },
      renderedMinutesAgo: 6,
    });
    // An index row whose visit timed out, due its first retry.
    await dbAdapter.execute(
      `INSERT INTO boxel_index (url, file_alias, realm_url, type, generation, diagnostics, indexed_at)
       VALUES ($1, $1, $2, 'file', 1, $3::jsonb, $4)`,
      {
        bind: [
          `${realmURL}log.jsonl`,
          realmURL,
          JSON.stringify({
            transientRenderFailure: ['file'],
            transientRenderFailureRenders: 1,
          }),
          Date.now() - 60 * 60 * 1000,
        ],
      },
    );

    let tick = await runReconcile(undefined, { transientOnly: true });
    assert.strictEqual(
      tick.indexRetriesEnqueued,
      1,
      'the index row is retried',
    );
    assert.strictEqual(tick.urlsEnqueued, 1, 'one rendering is retried');
    let htmlJobs = await prerenderHtmlJobs();
    assert.deepEqual(
      htmlJobs.map((job) => job.args.changes.map((change) => change.url)),
      [[`${realmURL}timed-out.json`]],
      'the timed-out rendering, not the missing one',
    );

    let sweep = await runReconcile();
    assert.strictEqual(
      sweep.urlsEnqueued,
      2,
      'the hourly sweep repairs the two missing renderings; the retry is already queued',
    );
    assert.deepEqual(
      (await prerenderHtmlJobs())
        .flatMap((job) => job.args.changes.map((change) => change.url))
        .sort(),
      [
        `${realmURL}absent.json`,
        `${realmURL}log.jsonl`,
        `${realmURL}timed-out.json`,
      ],
      'merged into the queued repair',
    );
  });

  test('a queued sweep absorbs a transient-only tick, but a transient-only scan does not absorb the sweep', function (assert) {
    let coalesce = getQueueJobCoalesceHandler('prerender-html-reconcile')!;
    let spec = (args: Record<string, unknown>) =>
      ({
        jobType: 'prerender-html-reconcile',
        concurrencyGroup: 'prerender-html-reconcile',
        timeout: 600,
        priority: 0,
        args,
      }) as unknown as QueueJobSpec;
    let queued = (id: number, args: Record<string, unknown>) =>
      ({ id, ...spec(args) }) as QueueCoalesceCandidate;
    let sweep = queued(1, {});
    let tick = queued(2, { transientOnly: true });

    assert.deepEqual(
      coalesce({
        incoming: spec({ transientOnly: true }),
        candidates: [sweep],
        inFlightCandidates: [],
      }),
      { type: 'join', jobId: 1 },
      'a tick joins a queued sweep',
    );
    assert.deepEqual(
      coalesce({
        incoming: spec({ transientOnly: true }),
        candidates: [],
        inFlightCandidates: [tick],
      }),
      { type: 'join', jobId: 2 },
      'a tick joins a running tick',
    );
    assert.deepEqual(
      coalesce({
        incoming: spec({}),
        candidates: [tick],
        inFlightCandidates: [],
      }),
      { type: 'insert' },
      'the sweep is not absorbed by a tick',
    );
    assert.deepEqual(
      coalesce({
        incoming: spec({}),
        candidates: [tick, sweep],
        inFlightCandidates: [],
      }),
      { type: 'join', jobId: 1 },
      'but joins a queued sweep',
    );
  });
});
