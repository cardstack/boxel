import QUnit from 'qunit';
const { module, test } = QUnit;
import fs, {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { v4 as uuidv4 } from 'uuid';
import sinon from 'sinon';
import { PgAdapter, PgQueueRunner } from '@cardstack/postgres';
import { FULL_REINDEX_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/full-reindex';
import { sumUpCreditsLedger } from '@cardstack/billing/billing-queries';
import { boxelUIChecker } from '../../lib/boxel-ui-change-checker.ts';
import { reindexRequestPaths } from '../../lib/reindex-requests.ts';
import {
  ensureTrailingSlash,
  fetchRealmEventRoom,
  fetchRealmPermissions,
  insertPermissions,
  insertRealmEventRoom,
  REALM_INDEX_UPDATED_CHANNEL,
} from '@cardstack/runtime-common';
import {
  createJWT,
  ensureMatrixAdminUser,
  grafanaSecret,
  insertUser,
  matrixRegistrationSecret,
  matrixURL,
  realmSecretSeed,
  realmServerTestMatrix,
  waitUntil,
} from '../helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../../utils/jwt.ts';
import {
  adminImpersonateUser,
  appendRealmServerToUserAccountData,
  appendRealmToUserAccountData,
  getMatrixAdminToken,
  loginAsMatrixAdmin,
  registerUser,
} from '../../synapse.ts';
import {
  APP_BOXEL_REALMS_EVENT_TYPE,
  APP_BOXEL_REALM_SERVERS_EVENT_TYPE,
} from '@cardstack/runtime-common';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  createRealmServerSession,
  receivedRealmsListUpdated,
  setupServerEndpointsTest,
  testRealmURL,
} from './helpers.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module(
    'Realm Server Endpoints (not specific to one realm)',
    function (hooks) {
      let context = setupServerEndpointsTest(hooks);
      hooks.before(ensureMatrixAdminUser);

      // The post-deployment hook reads reindex requests from a directory and
      // records the ones it has seen in a file. Each test gets its own pair,
      // set up as an environment that has seen no requests yet.
      let originalReindexRequestPaths = { ...reindexRequestPaths };
      let reindexRequestsTmpDir: string;
      hooks.beforeEach(function () {
        reindexRequestsTmpDir = mkdtempSync(
          join(tmpdir(), 'reindex-requests-'),
        );
        reindexRequestPaths.requestsDir = join(
          reindexRequestsTmpDir,
          'requests',
        );
        reindexRequestPaths.seenFile = join(reindexRequestsTmpDir, 'seen.json');
        mkdirSync(reindexRequestPaths.requestsDir);
        writeFileSync(
          join(reindexRequestPaths.requestsDir, 'README.md'),
          'How to request a full reindex.\n',
        );
        writeFileSync(reindexRequestPaths.seenFile, '[]');
      });
      hooks.afterEach(function () {
        Object.assign(reindexRequestPaths, originalReindexRequestPaths);
        rmSync(reindexRequestsTmpDir, { recursive: true, force: true });
      });

      function addReindexRequests(...names: string[]) {
        for (let name of names) {
          writeFileSync(
            join(reindexRequestPaths.requestsDir, name),
            'Request a full reindex.\n',
          );
        }
      }

      function seenReindexRequests(): string[] {
        return JSON.parse(readFileSync(reindexRequestPaths.seenFile, 'utf8'));
      }

      async function fullReindexJobCount() {
        let jobs = await context.dbAdapter.execute(
          `select * from jobs where job_type = 'full-reindex'`,
        );
        return jobs.length;
      }

      function stubBoxelUIChecksum(previous: string, current: string) {
        return {
          compare: sinon
            .stub(boxelUIChecker, 'compareCurrentBoxelUIChecksum')
            .resolves({ previousChecksum: previous, currentChecksum: current }),
          write: sinon.stub(boxelUIChecker, 'writeCurrentBoxelUIChecksum'),
        };
      }

      async function postDeployment() {
        return await context.request
          .post('/_post-deployment')
          .set('Content-Type', 'application/json')
          .set('Authorization', "mum's the word");
      }

      test('can force job completion by job_id via grafana endpoint', async function (assert) {
        let [{ id }] = (await context.dbAdapter.execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');
        let [job] = await context.dbAdapter.execute(
          `SELECT * FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(job.status, 'rejected', 'job status is correct');
        assert.deepEqual(
          job.result,
          {
            status: 418,
            message: 'User initiated job cancellation',
          },
          'job result is correct',
        );
        assert.ok(job.finished_at, 'job was marked with finish time');
      });

      test('grafana endpoint can target both pending and running jobs by job_id', async function (assert) {
        let [{ id: pendingJobId }] = (await context.dbAdapter
          .execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        let [{ id: runningJobId }] = (await context.dbAdapter
          .execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'incremental-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        await context.dbAdapter.execute(`INSERT INTO job_reservations
        (job_id, locked_until ) VALUES (${runningJobId}, NOW() + INTERVAL '3 minutes')`);

        let pendingResponse = await context.request
          .post(`/_grafana-complete-job?job_id=${pendingJobId}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(
          pendingResponse.status,
          204,
          'pending job cancel returns 204',
        );

        let runningResponse = await context.request
          .post(`/_grafana-complete-job?job_id=${runningJobId}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(
          runningResponse.status,
          204,
          'running job cancel returns 204',
        );

        let [pendingJob] = await context.dbAdapter.execute(
          `SELECT status, result FROM jobs WHERE id = ${pendingJobId}`,
        );
        assert.strictEqual(
          pendingJob.status,
          'rejected',
          'pending job canceled',
        );
        assert.deepEqual(
          pendingJob.result,
          {
            status: 418,
            message: 'User initiated job cancellation',
          },
          'pending job has cancellation payload',
        );

        let [runningJob] = await context.dbAdapter.execute(
          `SELECT status, result FROM jobs WHERE id = ${runningJobId}`,
        );
        assert.strictEqual(
          runningJob.status,
          'rejected',
          'running job canceled',
        );
        assert.deepEqual(
          runningJob.result,
          {
            status: 418,
            message: 'User initiated job cancellation',
          },
          'running job has cancellation payload',
        );
      });

      test('can force job completion by reservation_id via grafana endpoint', async function (assert) {
        let [{ id: jobId }] = (await context.dbAdapter.execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        let [{ id: reservationId }] = (await context.dbAdapter
          .execute(`INSERT INTO job_reservations
        (job_id, locked_until ) VALUES (${jobId}, NOW() + INTERVAL '3 minutes') RETURNING id`)) as {
          id: string;
        }[];
        await context.dbAdapter.execute(`INSERT INTO job_reservations
        (job_id, locked_until ) VALUES (${jobId}, NOW() + INTERVAL '2 minutes')`);
        let response = await context.request
          .post(`/_grafana-complete-job?reservation_id=${reservationId}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');
        let reservations = await context.dbAdapter.execute(
          `SELECT * FROM job_reservations WHERE job_id = ${jobId} AND completed_at IS NULL`,
        );
        assert.strictEqual(
          reservations.length,
          0,
          'all reservations are completed',
        );
        let [job] = await context.dbAdapter.execute(
          `SELECT * FROM jobs WHERE id = ${jobId}`,
        );
        assert.strictEqual(job.status, 'rejected', 'job status is correct');
        assert.deepEqual(
          job.result,
          {
            status: 418,
            message: 'User initiated job cancellation',
          },
          'job result is correct',
        );
        assert.ok(job.finished_at, 'job was marked with finish time');
      });

      test('can force job completion by job_id where reservation id exists via grafana endpoint', async function (assert) {
        let [{ id: jobId }] = (await context.dbAdapter.execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        await context.dbAdapter.execute(`INSERT INTO job_reservations
        (job_id, locked_until ) VALUES (${jobId}, NOW() + INTERVAL '3 minutes')`);
        await context.dbAdapter.execute(`INSERT INTO job_reservations
        (job_id, locked_until ) VALUES (${jobId}, NOW() + INTERVAL '2 minutes')`);
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${jobId}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');
        let reservations = await context.dbAdapter.execute(
          `SELECT * FROM job_reservations WHERE job_id = ${jobId} AND completed_at IS NULL`,
        );
        assert.strictEqual(
          reservations.length,
          0,
          'all reservations are completed',
        );
        let [job] = await context.dbAdapter.execute(
          `SELECT * FROM jobs WHERE id = ${jobId}`,
        );
        assert.strictEqual(job.status, 'rejected', 'job status is correct');
        assert.deepEqual(
          job.result,
          {
            status: 418,
            message: 'User initiated job cancellation',
          },
          'job result is correct',
        );
        assert.ok(job.finished_at, 'job was marked with finish time');
      });

      test('can cancel a running job by reservation_id and allow the next job to run', async function (assert) {
        let jobStartedResolve: (() => void) | undefined;
        let jobFinishedResolve: (() => void) | undefined;
        let releaseJobResolve: (() => void) | undefined;
        let jobStarted = new Promise<void>((resolve) => {
          jobStartedResolve = resolve;
        });
        let jobFinished = new Promise<void>((resolve) => {
          jobFinishedResolve = resolve;
        });
        let releaseJob = new Promise<void>((resolve) => {
          releaseJobResolve = resolve;
        });
        let events: string[] = [];

        context.runner.register(
          'blocking-job',
          async ({ jobNum }: { jobNum: number }) => {
            events.push(`job${jobNum} start`);
            if (jobNum === 1) {
              jobStartedResolve?.();
              await releaseJob;
            }
            events.push(`job${jobNum} finish`);
            if (jobNum === 1) {
              jobFinishedResolve?.();
            }
            return jobNum;
          },
        );

        let job1 = await context.publisher.publish({
          jobType: 'blocking-job',
          concurrencyGroup: 'grafana-cancel-group',
          timeout: 30,
          args: { jobNum: 1 },
        });
        let job1Outcome = job1.done.then(
          (result) => ({ outcome: 'resolved' as const, result }),
          (error) => ({ outcome: 'rejected' as const, error }),
        );

        await jobStarted;
        let [reservation] = await context.dbAdapter.execute(
          `SELECT id FROM job_reservations WHERE job_id = ${job1.id} AND completed_at IS NULL`,
        );
        let reservationId = reservation?.id;
        assert.ok(reservationId, 'reservation exists for running job');

        let response = await context.request
          .post(`/_grafana-complete-job?reservation_id=${reservationId}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');

        let reservations = await context.dbAdapter.execute(
          `SELECT id FROM job_reservations WHERE job_id = ${job1.id} AND completed_at IS NULL`,
        );
        assert.strictEqual(
          reservations.length,
          0,
          'running reservation cleared',
        );

        let adapter2 = new PgAdapter();
        let runner2 = new PgQueueRunner({
          adapter: adapter2,
          workerId: 'test-worker-2',
        });
        runner2.register(
          'blocking-job',
          async ({ jobNum }: { jobNum: number }) => {
            events.push(`job${jobNum} start`);
            events.push(`job${jobNum} finish`);
            return jobNum;
          },
        );
        await runner2.start();

        try {
          let job2 = await context.publisher.publish({
            jobType: 'blocking-job',
            concurrencyGroup: 'grafana-cancel-group',
            timeout: 30,
            args: { jobNum: 2 },
          });
          let job2Result = await job2.done;
          assert.strictEqual(job2Result, 2, 'next job completed');
        } finally {
          releaseJobResolve?.();
          await jobFinished;
          await runner2.destroy();
          await adapter2.close();
        }

        let outcome = await job1Outcome;
        assert.strictEqual(outcome.outcome, 'rejected', 'running job canceled');
        if (outcome.outcome === 'rejected') {
          assert.deepEqual(
            outcome.error,
            {
              status: 418,
              message: 'User initiated job cancellation',
            },
            'cancellation result is correct',
          );
        } else {
          assert.ok(false, 'expected running job to be canceled');
        }
        assert.deepEqual(events, [
          'job1 start',
          'job2 start',
          'job2 finish',
          'job1 finish',
        ]);
      });

      test('returns 401 when calling grafana job completion endpoint without a grafana secret', async function (assert) {
        let [{ id }] = (await context.dbAdapter.execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        let [job] = await context.dbAdapter.execute(
          `SELECT * FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(job.status, 'unfulfilled', 'job status is correct');
        assert.strictEqual(
          job.finished_at,
          null,
          'job was not marked with finish time',
        );
      });

      // Grafana operator endpoints: POST-only, `Authorization: Bearer
      // <secret>` only. Bearer parsing follows RFC 6750 — scheme name is
      // case-insensitive, any 1+ whitespace separator is allowed.
      async function insertCancellableJob(): Promise<string> {
        let [{ id }] = (await context.dbAdapter.execute(`INSERT INTO jobs
        (args, job_type, concurrency_group, timeout, priority)
        VALUES
        (
          '{"realmURL": "${testRealmURL.href}", "realmUsername":"node-test_realm"}',
          'from-scratch-index',
          'indexing:${testRealmURL.href}',
          180,
          0
        ) RETURNING id`)) as { id: string }[];
        return id;
      }
      async function assertJobRejected(assert: Assert, id: string) {
        let [job] = await context.dbAdapter.execute(
          `SELECT status FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(job.status, 'rejected', 'job was rejected');
      }

      test('grafana endpoint accepts POST with Authorization: Bearer header', async function (assert) {
        let id = await insertCancellableJob();
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');
        await assertJobRejected(assert, id);
      });

      test('grafana endpoint rejects POST with bare-secret Authorization header (no Bearer prefix)', async function (assert) {
        let id = await insertCancellableJob();
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', grafanaSecret)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        let [job] = await context.dbAdapter.execute(
          `SELECT status FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(
          job.status,
          'unfulfilled',
          'job not touched on auth failure',
        );
      });

      test('grafana endpoint rejects GET (POST-only routing)', async function (assert) {
        let id = await insertCancellableJob();
        let response = await context.request
          .get(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 404, 'HTTP 404 status');
        let [job] = await context.dbAdapter.execute(
          `SELECT status FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(
          job.status,
          'unfulfilled',
          'job not touched on missing route',
        );
      });

      test('grafana endpoint rejects POST with wrong Bearer token', async function (assert) {
        let id = await insertCancellableJob();
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', 'Bearer not-the-real-secret')
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        assert.true(
          response.text.includes('Token invalid'),
          'reports invalid token (not missing-header) when an Authorization header is present but wrong',
        );
        let [job] = await context.dbAdapter.execute(
          `SELECT status FROM jobs WHERE id = ${id}`,
        );
        assert.strictEqual(
          job.status,
          'unfulfilled',
          'job not touched on auth failure',
        );
      });

      test('grafana endpoint accepts lowercase scheme + extra whitespace in Bearer header', async function (assert) {
        let id = await insertCancellableJob();
        let response = await context.request
          .post(`/_grafana-complete-job?job_id=${id}`)
          .set('Authorization', `  bearer   ${grafanaSecret}  `)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 204, 'HTTP 204 response');
        await assertJobRejected(assert, id);
      });

      test('can add user credit via grafana endpoint', async function (assert) {
        let user = await insertUser(
          context.dbAdapter,
          'user@test',
          'cus_123',
          'user@test.com',
        );
        let sum = await sumUpCreditsLedger(context.dbAdapter, {
          creditType: ['extra_credit', 'extra_credit_used'],
          userId: user.id,
        });
        assert.strictEqual(sum, 0, `user has 0 extra credit`);

        let response = await context.request
          .post(`/_grafana-add-credit?user=${user.matrixUserId}&credit=1000`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.deepEqual(
          response.body,
          {
            message: `Added 1000 credits to user '${user.matrixUserId}'`,
          },
          `response body is correct`,
        );
        sum = await sumUpCreditsLedger(context.dbAdapter, {
          creditType: ['extra_credit', 'extra_credit_used'],
          userId: user.id,
        });
        assert.strictEqual(sum, 1000, `user has 1000 extra credit`);
      });

      test('returns 400 when calling grafana add credit endpoint without a user', async function (assert) {
        let response = await context.request
          .post(`/_grafana-add-credit?credit=1000`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('returns 400 when calling grafana add credit endpoint with credit amount that is not a number', async function (assert) {
        let user = await insertUser(
          context.dbAdapter,
          'user@test',
          'cus_123',
          'user@test.com',
        );
        let response = await context.request
          .post(
            `/_grafana-add-credit?user=${user.matrixUserId}&credit=a+million+dollars`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let sum = await sumUpCreditsLedger(context.dbAdapter, {
          creditType: ['extra_credit', 'extra_credit_used'],
          userId: user.id,
        });
        assert.strictEqual(sum, 0, `user has 0 extra credit`);
      });

      test("returns 400 when calling grafana add credit endpoint when user doesn't exist", async function (assert) {
        let response = await context.request
          .post(`/_grafana-add-credit?user=nobody&credit=1000`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('returns 401 when calling grafana add credit endpoint without a grafana secret', async function (assert) {
        let user = await insertUser(
          context.dbAdapter,
          'user@test',
          'cus_123',
          'user@test.com',
        );
        let response = await context.request
          .post(`/_grafana-add-credit?user=${user.matrixUserId}&credit=1000`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        let sum = await sumUpCreditsLedger(context.dbAdapter, {
          creditType: ['extra_credit', 'extra_credit_used'],
          userId: user.id,
        });
        assert.strictEqual(sum, 0, `user has 0 extra credit`);
      });

      test('can reindex a realm via grafana endpoint', async function (assert) {
        let endpoint = `test-realm-${uuidv4()}`;
        let owner = 'mango';
        let ownerUserId = `@${owner}:localhost`;
        let realmURL: string;
        {
          let response = await context.request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Test Realm',
                    endpoint,
                  },
                },
              }),
            );
          assert.strictEqual(response.status, 202, 'HTTP 202 status');
          realmURL = response.body.data.id;
        }
        // Index passes fire-and-forget prerender_html jobs on their own
        // schedule; exclude them so counts track only the jobs these
        // endpoints enqueue.
        let initialJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        assert.strictEqual(
          initialJobs.length,
          2,
          'number of jobs initially is correct',
        );
        let staleModuleForTargetRealmURL = `${realmURL}stale-module-${uuidv4()}.gts`;
        let staleModuleForOtherRealmURL = `${testRealmURL.href}stale-module-${uuidv4()}.gts`;
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForTargetRealmURL}', '${staleModuleForTargetRealmURL}', '{}', '[]', ${Date.now()}, '${realmURL}', 'public', '')`,
        );
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForOtherRealmURL}', '${staleModuleForOtherRealmURL}', '{}', '[]', ${Date.now()}, '${testRealmURL.href}', 'public', '')`,
        );
        let seededTargetRowsBefore = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForTargetRealmURL}'`,
        );
        let seededOtherRowsBefore = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForOtherRealmURL}'`,
        );
        assert.strictEqual(
          seededTargetRowsBefore.length,
          1,
          'stale target realm module row was seeded',
        );
        assert.strictEqual(
          seededOtherRowsBefore.length,
          1,
          'stale other realm module row was seeded',
        );
        {
          let realmPath = realmURL.substring(
            new URL(testRealmURL.origin).href.length,
          );
          let response = await context.request
            .post(`/_grafana-reindex?realm=${realmPath}`)
            .set('Authorization', `Bearer ${grafanaSecret}`)
            .set('Content-Type', 'application/json');
          assert.deepEqual(response.body, {
            fileErrors: 0,
            filesIndexed: 2,
            instanceErrors: 0,
            instancesIndexed: 2,
            totalIndexEntries: 4,
          });
        }
        let seededTargetRowsAfter = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForTargetRealmURL}'`,
        );
        let seededOtherRowsAfter = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForOtherRealmURL}'`,
        );
        assert.strictEqual(
          seededTargetRowsAfter.length,
          0,
          'realm reindex clears stale modules for the reindexed realm',
        );
        assert.strictEqual(
          seededOtherRowsAfter.length,
          1,
          'realm reindex keeps modules for other realms',
        );
        let finalJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        assert.strictEqual(finalJobs.length, 3, 'an index job was created');
        let job = finalJobs.pop()!;
        assert.strictEqual(
          job.job_type,
          'from-scratch-index',
          'job type is correct',
        );
        assert.strictEqual(
          job.concurrency_group,
          `indexing:${realmURL}`,
          'concurrency group is correct',
        );
        assert.strictEqual(
          job.status,
          'resolved',
          'job completed successfully',
        );
        assert.ok(job.finished_at, 'job was marked with a finish time');
        assert.deepEqual(
          job.args,
          {
            realmURL,
            realmUsername: owner,
            // The grafana reindex path passes clearLastModified: true so
            // every file in boxel_index re-renders even when its mtime
            // hasn't changed. Surfaced in args so the from-scratch
            // coalesce can refuse to attach this kind of publish to an
            // already-running same-realm from-scratch.
            clearLastModified: true,
            // An operator's reindex announces nothing to the realm's
            // subscribers.
            realmEvents: false,
          },
          'realm args are correct',
        );
      });

      // CS-11271 regression: pre-fix, handle-reindex resolved the
      // target realm via `realms.find(...)` against the in-memory
      // list. Under Phase 3 lazy mount that list is no longer the
      // authoritative view — non-pinned realms only appear in it
      // after some request has driven a `reconciler.lookupOrMount`
      // for them. The operator-facing failure mode was "first
      // grafana-reindex after a deploy / ECS task replacement on a
      // non-pinned realm returns 400 'realm does not exist on this
      // server'". This test proves the handler now resolves through
      // the reconciler instead of `realms[]`: we evict the realm
      // from `realms[]` only (leaving it in `reconciler.mounted`),
      // so `lookupOrMount` resolves via its mounted fast path.
      // Pre-fix the same eviction caused the 400.
      //
      // The true cold-mount path (registry row present, mounted
      // empty) is exercised against the reconciler directly in
      // `tests/lazy-mount-test.ts`; reproducing it inside this
      // handler test would require constructing a second `Realm`
      // instance against the disk of the realm `/_create-realm`
      // already mounted, which races on workers / matrix / queue
      // subscribers.
      test('can reindex a realm via grafana endpoint even when the realm is absent from realms[]', async function (assert) {
        let endpoint = `test-realm-${uuidv4()}`;
        let owner = 'mango';
        let ownerUserId = `@${owner}:localhost`;
        let realmURL: string;
        {
          let response = await context.request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Test Realm',
                    endpoint,
                  },
                },
              }),
            );
          assert.strictEqual(response.status, 202, 'HTTP 202 status');
          realmURL = response.body.data.id;
        }

        context.testRealmServer.testingOnlyEvictRealmFromRealmsList(realmURL, {
          keepMounted: true,
        });

        // Index passes fire-and-forget prerender_html jobs on their own
        // schedule; exclude them so counts track only the jobs these
        // endpoints enqueue.
        let initialJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        let realmPath = realmURL.substring(
          new URL(testRealmURL.origin).href.length,
        );
        let response = await context.request
          .post(`/_grafana-reindex?realm=${realmPath}`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(
          response.status,
          200,
          'reindex succeeds against a realm absent from realms[]',
        );
        let finalJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        assert.strictEqual(
          finalJobs.length,
          initialJobs.length + 1,
          'a from-scratch-index job was enqueued',
        );
        // Identify the new job by id rather than relying on row order
        // — `select * from jobs` has no ORDER BY so the grafana-
        // reindex job isn't guaranteed to be the last element, and
        // filtering by `args.realmURL` would also match the
        // /_create-realm bootstrap index.
        let initialJobIds = new Set(initialJobs.map((j: any) => String(j.id)));
        let newJobs = finalJobs.filter(
          (j: any) => !initialJobIds.has(String(j.id)),
        );
        assert.strictEqual(
          newJobs.length,
          1,
          'exactly one new job was enqueued',
        );
        let job = newJobs[0];
        assert.strictEqual(
          job.job_type,
          'from-scratch-index',
          'job type is correct',
        );
        assert.deepEqual(
          job.args,
          {
            realmURL,
            realmUsername: owner,
            clearLastModified: true,
            realmEvents: false,
          },
          'job args target the evicted realm',
        );
      });

      test('returns 401 when calling grafana reindex endpoint without a grafana secret', async function (assert) {
        let endpoint = `test-realm-${uuidv4()}`;
        let owner = 'mango';
        let ownerUserId = `@${owner}:localhost`;
        let realmURL: string;
        {
          let response = await context.request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Test Realm',
                    endpoint,
                  },
                },
              }),
            );
          assert.strictEqual(response.status, 202, 'HTTP 202 status');
          realmURL = response.body.data.id;
        }
        let initialJobs = await context.dbAdapter.execute('select * from jobs');
        {
          let response = await context.request
            .post(`/_grafana-reindex?realm=${encodeURIComponent(realmURL)}`)
            .set('Content-Type', 'application/json');
          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        }
        let finalJobs = await context.dbAdapter.execute('select * from jobs');
        assert.strictEqual(
          finalJobs.length,
          initialJobs.length,
          'an index job was not created',
        );
      });

      test('post-deployment endpoint requires authorization header', async function (assert: Assert) {
        let response = await context.request
          .post('/_post-deployment')
          .set('Content-Type', 'application/json');

        assert.strictEqual(
          response.status,
          401,
          'HTTP 401 status for missing auth header',
        );
      });

      test('post-deployment endpoint rejects incorrect authorization', async function (assert: Assert) {
        let response = await context.request
          .post('/_post-deployment')
          .set('Content-Type', 'application/json')
          .set('Authorization', 'wrong-secret');

        assert.strictEqual(
          response.status,
          401,
          'HTTP 401 status for wrong auth header',
        );
      });

      test('post-deployment endpoint triggers full reindex when checksums differ', async function (assert: Assert) {
        let compareCurrentBoxelUIChecksumStub = sinon
          .stub(boxelUIChecker, 'compareCurrentBoxelUIChecksum')
          .resolves({
            previousChecksum: 'old-checksum-123',
            currentChecksum: 'new-checksum-456',
          });
        let writeCurrentBoxelUIChecksumStub = sinon.stub(
          boxelUIChecker,
          'writeCurrentBoxelUIChecksum',
        );
        let registryOnlyRealmURL = `http://localhost:4201/registry-only-${uuidv4()}/`;

        try {
          await context.dbAdapter.execute(`INSERT INTO realm_registry
            (url, kind, disk_id, owner_username, pinned)
            VALUES
            (
              '${testRealmURL.href}',
              'source',
              'node-test/pre-mounted-${uuidv4()}',
              'node-test',
              false
            )
            ON CONFLICT (url) DO NOTHING`);
          await context.dbAdapter.execute(`INSERT INTO realm_registry
            (url, kind, disk_id, owner_username, pinned)
            VALUES
            (
              '${registryOnlyRealmURL}',
              'source',
              'owner/registry-only-${uuidv4()}',
              'owner',
              false
            )`);

          // Seed a modules row to verify it gets cleared
          await context.dbAdapter.execute(
            `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
             VALUES ('http://example.com/test-module', 'http://example.com/test-module', '{}', '[]', ${Date.now()}, 'http://example.com/', 'public', '')`,
          );
          let modulesBefore = await context.dbAdapter.execute(
            'SELECT * FROM modules',
          );
          assert.ok(
            modulesBefore.length > 0,
            'modules table has rows before deployment',
          );

          let initialJobs =
            await context.dbAdapter.execute('select * from jobs');
          let initialJobCount = initialJobs.length;

          let response = await context.request
            .post('/_post-deployment')
            .set('Content-Type', 'application/json')
            .set('Authorization', "mum's the word");

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(
            response.body,
            {
              previousChecksum: 'old-checksum-123',
              currentChecksum: 'new-checksum-456',
              newReindexRequests: [],
            },
            'response body contains checksum comparison result',
          );

          let modulesAfter = await context.dbAdapter.execute(
            'SELECT * FROM modules',
          );
          assert.strictEqual(
            modulesAfter.length,
            0,
            'modules table is empty after deployment',
          );

          let finalJobs = await context.dbAdapter.execute('select * from jobs');
          assert.strictEqual(
            finalJobs.length,
            initialJobCount + 1,
            'a new full-reindex job was created when checksums differ',
          );

          let reindexJob = finalJobs.find(
            (job) => job.job_type === 'full-reindex',
          ) as
            | {
                job_type: string;
                concurrency_group: string;
                timeout: number;
                args: { realmUrls: string[]; realmEvents?: boolean };
              }
            | undefined;
          assert.ok(reindexJob, 'full-reindex job exists');
          if (reindexJob) {
            assert.strictEqual(
              reindexJob.concurrency_group,
              'full-reindex-group',
              'job has correct concurrency group',
            );
            assert.strictEqual(
              reindexJob.timeout,
              FULL_REINDEX_JOB_TIMEOUT_SEC,
              'job carries the full-reindex budget',
            );
            assert.ok(
              reindexJob.args.realmUrls.includes(registryOnlyRealmURL),
              'job args include registry-only realm URLs',
            );
            assert.ok(
              reindexJob.args.realmUrls.includes(testRealmURL.href),
              'job args still include mounted realms',
            );
            assert.false(
              reindexJob.args.realmEvents,
              "a deploy's reindex announces nothing to any realm's subscribers",
            );
          }

          assert.ok(
            writeCurrentBoxelUIChecksumStub.calledOnce,
            'writeCurrentBoxelUIChecksum was called',
          );
          assert.ok(
            writeCurrentBoxelUIChecksumStub.calledWith('new-checksum-456'),
            'writeCurrentBoxelUIChecksum called with new checksum',
          );
        } finally {
          compareCurrentBoxelUIChecksumStub.restore();
          writeCurrentBoxelUIChecksumStub.restore();
        }
      });

      test('post-deployment endpoint clears modules cache even when checksums match', async function (assert: Assert) {
        let compareCurrentBoxelUIChecksumStub = sinon
          .stub(boxelUIChecker, 'compareCurrentBoxelUIChecksum')
          .resolves({
            previousChecksum: 'same-checksum-789',
            currentChecksum: 'same-checksum-789',
          });
        let writeCurrentBoxelUIChecksumStub = sinon.stub(
          boxelUIChecker,
          'writeCurrentBoxelUIChecksum',
        );

        try {
          // Seed a modules row to verify it gets cleared even without reindex
          await context.dbAdapter.execute(
            `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
             VALUES ('http://example.com/test-module', 'http://example.com/test-module', '{}', '[]', ${Date.now()}, 'http://example.com/', 'public', '')`,
          );
          let modulesBefore = await context.dbAdapter.execute(
            'SELECT * FROM modules',
          );
          assert.ok(
            modulesBefore.length > 0,
            'modules table has rows before deployment',
          );

          let initialJobs =
            await context.dbAdapter.execute('select * from jobs');
          let initialJobCount = initialJobs.length;

          let response = await context.request
            .post('/_post-deployment')
            .set('Content-Type', 'application/json')
            .set('Authorization', "mum's the word");

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(
            response.body,
            {
              previousChecksum: 'same-checksum-789',
              currentChecksum: 'same-checksum-789',
              newReindexRequests: [],
            },
            'response body contains checksum comparison result',
          );

          let modulesAfter = await context.dbAdapter.execute(
            'SELECT * FROM modules',
          );
          assert.strictEqual(
            modulesAfter.length,
            0,
            'modules table is empty after deployment even when checksums match',
          );

          let finalJobs = await context.dbAdapter.execute('select * from jobs');
          assert.strictEqual(
            finalJobs.length,
            initialJobCount,
            'no new job was created when checksums are the same',
          );

          assert.ok(
            writeCurrentBoxelUIChecksumStub.notCalled,
            'writeCurrentBoxelUIChecksum was not called when checksums are same',
          );
        } finally {
          compareCurrentBoxelUIChecksumStub.restore();
          writeCurrentBoxelUIChecksumStub.restore();
        }
      });

      test('post-deployment endpoint queues one full reindex for the reindex requests it has not seen', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('same', 'same');
        try {
          writeFileSync(
            reindexRequestPaths.seenFile,
            JSON.stringify(['2026-01-01-earlier.md', '2025-12-01-removed.md']),
          );
          addReindexRequests(
            '2026-01-01-earlier.md',
            '2026-02-01-first.md',
            '2026-02-02-second.md',
          );
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(
            response.body.newReindexRequests,
            ['2026-02-01-first.md', '2026-02-02-second.md'],
            'the response names the new requests',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'one full reindex covers both new requests',
          );
          assert.deepEqual(
            seenReindexRequests(),
            [
              '2025-12-01-removed.md',
              '2026-01-01-earlier.md',
              '2026-02-01-first.md',
              '2026-02-02-second.md',
            ],
            'the new requests are recorded, and a removed request stays recorded',
          );
          assert.ok(
            checksum.write.notCalled,
            'an unchanged checksum is not rewritten',
          );

          let secondResponse = await postDeployment();
          assert.deepEqual(
            secondResponse.body.newReindexRequests,
            [],
            'the next deploy finds no new requests',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'the next deploy queues nothing',
          );
        } finally {
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint queues one full reindex when the checksum and a reindex request both ask for one', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('old-checksum', 'new-checksum');
        try {
          addReindexRequests('2026-02-01-request.md');
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'one full reindex covers both triggers',
          );
          assert.ok(
            checksum.write.calledOnceWith('new-checksum'),
            'the new checksum is recorded',
          );
          assert.deepEqual(
            seenReindexRequests(),
            ['2026-02-01-request.md'],
            'the request is recorded',
          );
        } finally {
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint treats every reindex request as new in an environment with no record of seen requests', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('same', 'same');
        try {
          rmSync(reindexRequestPaths.seenFile);
          addReindexRequests('2026-01-01-existing.md');
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(
            response.body.newReindexRequests,
            ['2026-01-01-existing.md'],
            'the existing request counts as new',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'one full reindex is queued',
          );
          assert.deepEqual(
            seenReindexRequests(),
            ['2026-01-01-existing.md'],
            'the request is recorded as seen',
          );
        } finally {
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint queues nothing for a folder holding only its README', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('same', 'same');
        try {
          rmSync(reindexRequestPaths.seenFile);
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(response.status, 200, 'HTTP 200 status');
          assert.deepEqual(
            response.body.newReindexRequests,
            [],
            'the README is not a request',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore,
            'no full reindex is queued',
          );
        } finally {
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint still queues the checksum reindex when the record of seen requests is unreadable', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('old-checksum', 'new-checksum');
        try {
          writeFileSync(reindexRequestPaths.seenFile, '{"not": "a list"}');
          addReindexRequests('2026-02-01-request.md');
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(
            response.status,
            200,
            'HTTP 200 status, so the release goes on',
          );
          assert.ok(
            response.body.reindexRequestsError,
            'the response reports the unreadable record',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            "the checksum's full reindex is queued",
          );
          assert.ok(
            checksum.write.calledOnceWith('new-checksum'),
            'the new checksum is recorded',
          );
          assert.strictEqual(
            readFileSync(reindexRequestPaths.seenFile, 'utf8'),
            '{"not": "a list"}',
            'the record is left for someone to fix',
          );
        } finally {
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint holds reindex requests back while it cannot write the record of seen requests', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('same', 'same');
        checksum.compare.onFirstCall().resolves({
          previousChecksum: 'old-checksum',
          currentChecksum: 'new-checksum',
        });
        // Counts the hook's publishes rather than job rows: a full reindex
        // published while an earlier one is still pending joins it.
        let publish = sinon.spy(context.publisher, 'publish');
        // A stub rather than permission bits, which don't stop root.
        let writeFile = sinon.stub(fs, 'writeFileSync').callThrough();
        writeFile
          .withArgs(`${reindexRequestPaths.seenFile}.tmp`)
          .throws(new Error('EROFS: read-only file system'));
        try {
          addReindexRequests('2026-02-01-request.md');

          let response = await postDeployment();

          assert.strictEqual(
            response.status,
            200,
            'HTTP 200 status, so the release goes on',
          );
          assert.ok(
            response.body.reindexRequestsError,
            'the response reports the record that cannot be written',
          );
          assert.deepEqual(
            response.body.newReindexRequests,
            [],
            'the request waits for a later deploy',
          );
          assert.strictEqual(
            publish.callCount,
            1,
            "the checksum's full reindex is queued",
          );
          assert.ok(
            checksum.write.calledOnceWith('new-checksum'),
            'the new checksum is recorded',
          );

          let nextResponse = await postDeployment();

          assert.strictEqual(nextResponse.status, 200, 'HTTP 200 status');
          assert.ok(
            nextResponse.body.reindexRequestsError,
            'the next deploy reports the error again',
          );
          assert.strictEqual(
            publish.callCount,
            1,
            'the next deploy queues no full reindex for the request',
          );

          writeFile.restore();
          let repairedResponse = await postDeployment();

          assert.deepEqual(
            repairedResponse.body.newReindexRequests,
            ['2026-02-01-request.md'],
            'once the record can be written, the request is queued',
          );
          assert.strictEqual(
            publish.callCount,
            2,
            'one full reindex covers the request',
          );
          assert.deepEqual(
            seenReindexRequests(),
            ['2026-02-01-request.md'],
            'the request is recorded',
          );
        } finally {
          publish.restore();
          writeFile.restore();
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint answers 200 when it cannot record reindex requests after queuing their job', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('old-checksum', 'new-checksum');
        // The hook puts the record in place only after the queue has the job,
        // so this rename fails after the publish.
        let rename = sinon.stub(fs, 'renameSync').callThrough();
        rename
          .withArgs(`${reindexRequestPaths.seenFile}.tmp`)
          .throws(new Error('EROFS: read-only file system'));
        try {
          addReindexRequests('2026-02-01-request.md');
          let jobsBefore = await fullReindexJobCount();

          let response = await postDeployment();

          assert.strictEqual(
            response.status,
            200,
            'HTTP 200 status, so the release goes on',
          );
          assert.ok(
            response.body.reindexRequestsError,
            'the response reports the record that was not written',
          );
          assert.deepEqual(
            response.body.newReindexRequests,
            ['2026-02-01-request.md'],
            'the response names the request the job covers',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'the full reindex is queued',
          );
          assert.deepEqual(
            seenReindexRequests(),
            [],
            'the record is unchanged',
          );
          assert.ok(
            checksum.write.calledOnceWith('new-checksum'),
            'the new checksum is still recorded',
          );
        } finally {
          rename.restore();
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('post-deployment endpoint leaves reindex requests pending when the queue refuses the job', async function (assert: Assert) {
        let checksum = stubBoxelUIChecksum('old-checksum', 'new-checksum');
        let publish = sinon
          .stub(context.publisher, 'publish')
          .rejects(new Error('queue unavailable'));
        try {
          addReindexRequests('2026-02-01-request.md');

          let response = await postDeployment();

          assert.strictEqual(response.status, 500, 'HTTP 500 status');
          assert.deepEqual(
            seenReindexRequests(),
            [],
            'the request is not recorded as seen',
          );
          assert.ok(
            checksum.write.notCalled,
            'the new checksum is not recorded',
          );

          publish.restore();
          let jobsBefore = await fullReindexJobCount();
          let retryResponse = await postDeployment();

          assert.deepEqual(
            retryResponse.body.newReindexRequests,
            ['2026-02-01-request.md'],
            'the next deploy still finds the request new',
          );
          assert.strictEqual(
            await fullReindexJobCount(),
            jobsBefore + 1,
            'the next deploy queues the full reindex',
          );
        } finally {
          publish.restore();
          checksum.compare.restore();
          checksum.write.restore();
        }
      });

      test('can reindex all realms via grafana endpoint', async function (assert) {
        let endpoint = `test-realm-${uuidv4()}`;
        let owner = 'mango';
        let ownerUserId = `@${owner}:localhost`;
        let realmURL: string;
        let registryOnlyRealmURL = `http://localhost:4201/registry-only-${uuidv4()}/`;
        {
          let response = await context.request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Test Realm',
                    endpoint,
                  },
                },
              }),
            );
          assert.strictEqual(response.status, 202, 'HTTP 202 status');
          realmURL = response.body.data.id;
        }
        await context.dbAdapter.execute(`INSERT INTO realm_registry
          (url, kind, disk_id, owner_username, pinned)
          VALUES
          (
            '${testRealmURL.href}',
            'source',
            'node-test/pre-mounted-${uuidv4()}',
            'node-test',
            false
          )
          ON CONFLICT (url) DO NOTHING`);
        await context.dbAdapter.execute(`INSERT INTO realm_registry
          (url, kind, disk_id, owner_username, pinned)
          VALUES
          (
            '${registryOnlyRealmURL}',
            'source',
            'owner/registry-only-${uuidv4()}',
            'owner',
            false
          )`);
        // Index passes fire-and-forget prerender_html jobs on their own
        // schedule; exclude them so counts track only the jobs these
        // endpoints enqueue.
        let initialJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        assert.strictEqual(
          initialJobs.length,
          2,
          'number of jobs initially is correct',
        );
        let staleModuleForRealmOneURL = `${testRealmURL.href}stale-module-${uuidv4()}.gts`;
        let staleModuleForRealmTwoURL = `${realmURL}stale-module-${uuidv4()}.gts`;
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForRealmOneURL}', '${staleModuleForRealmOneURL}', '{}', '[]', ${Date.now()}, '${testRealmURL.href}', 'public', '')`,
        );
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForRealmTwoURL}', '${staleModuleForRealmTwoURL}', '{}', '[]', ${Date.now()}, '${realmURL}', 'public', '')`,
        );
        let seededRowsBefore = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url IN ('${staleModuleForRealmOneURL}', '${staleModuleForRealmTwoURL}')`,
        );
        assert.strictEqual(
          seededRowsBefore.length,
          2,
          'stale module rows were seeded before full reindex',
        );
        {
          let response = await context.request
            .post(`/_grafana-full-reindex`)
            .set('Authorization', `Bearer ${grafanaSecret}`)
            .set('Content-Type', 'application/json');
          assert.ok(
            response.body.realms.includes(registryOnlyRealmURL),
            'response includes registry-only realms',
          );
          assert.ok(
            response.body.realms.includes(testRealmURL.href),
            'response still includes existing mounted realms',
          );
          assert.ok(
            response.body.realms.includes(realmURL),
            'response includes newly created realms too',
          );
        }
        let seededRowsAfter = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url IN ('${staleModuleForRealmOneURL}', '${staleModuleForRealmTwoURL}')`,
        );
        assert.strictEqual(
          seededRowsAfter.length,
          0,
          'full reindex clears stale module rows for all realms',
        );
        let finalJobs = await context.dbAdapter.execute(
          "select * from jobs where job_type != 'prerender_html' order by id",
        );
        assert.strictEqual(
          finalJobs.length,
          3,
          'realm full reindex job was created',
        );
        let jobs = finalJobs.slice(2) as {
          job_type: string;
          concurrency_group: string;
          args: { realmUrls: string[]; realmEvents?: boolean };
        }[];
        assert.strictEqual(
          jobs[0].job_type,
          'full-reindex',
          'job type is correct',
        );
        assert.false(
          jobs[0].args.realmEvents,
          "an operator's full reindex announces nothing to any realm's subscribers",
        );
        assert.strictEqual(
          jobs[0].concurrency_group,
          `full-reindex-group`,
          'concurrency group is correct',
        );
        assert.ok(
          jobs[0].args.realmUrls.includes(registryOnlyRealmURL),
          'job args include registry-only realms',
        );
        assert.ok(
          jobs[0].args.realmUrls.includes(testRealmURL.href),
          'job args still include existing mounted realms',
        );
        assert.ok(
          jobs[0].args.realmUrls.includes(realmURL),
          'job args include newly created realms too',
        );
      });

      test('full reindex clears all modules cache entries', async function (assert) {
        let endpoint = `test-realm-${uuidv4()}`;
        let owner = 'realm/bot';
        let ownerUserId = `@${owner}:localhost`;
        let botRealmURL: string;
        {
          let response = await context.request
            .post('/_create-realm')
            .set('Accept', 'application/vnd.api+json')
            .set('Content-Type', 'application/json')
            .set(
              'Authorization',
              `Bearer ${createRealmServerJWT(
                { user: ownerUserId, sessionRoom: 'session-room-test' },
                realmSecretSeed,
              )}`,
            )
            .send(
              JSON.stringify({
                data: {
                  type: 'realm',
                  attributes: {
                    name: 'Bot Realm',
                    endpoint,
                  },
                },
              }),
            );
          assert.strictEqual(response.status, 202, 'HTTP 202 status');
          botRealmURL = response.body.data.id;
        }

        let staleModuleForNonBotRealmURL = `${testRealmURL.href}stale-module-${uuidv4()}.gts`;
        let staleModuleForBotRealmURL = `${botRealmURL}stale-module-${uuidv4()}.gts`;
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForNonBotRealmURL}', '${staleModuleForNonBotRealmURL}', '{}', '[]', ${Date.now()}, '${testRealmURL.href}', 'public', '')`,
        );
        await context.dbAdapter.execute(
          `INSERT INTO modules (url, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ('${staleModuleForBotRealmURL}', '${staleModuleForBotRealmURL}', '{}', '[]', ${Date.now()}, '${botRealmURL}', 'public', '')`,
        );

        let response = await context.request
          .post(`/_grafana-full-reindex`)
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');

        let staleRowsForNonBotRealm = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForNonBotRealmURL}'`,
        );
        let staleRowsForBotRealm = await context.dbAdapter.execute(
          `SELECT * FROM modules WHERE url = '${staleModuleForBotRealmURL}'`,
        );
        assert.strictEqual(
          staleRowsForNonBotRealm.length,
          0,
          'full reindex clears stale module rows for non-bot realms',
        );
        assert.strictEqual(
          staleRowsForBotRealm.length,
          0,
          'full reindex clears stale module rows for bot realms too',
        );
      });

      test('returns 401 when calling grafana full reindex endpoint without a grafana secret', async function (assert) {
        let initialJobs = await context.dbAdapter.execute('select * from jobs');
        {
          let response = await context.request
            .post(`/_grafana-full-reindex`)
            .set('Content-Type', 'application/json');
          assert.strictEqual(response.status, 401, 'HTTP 401 status');
        }
        let finalJobs = await context.dbAdapter.execute('select * from jobs');
        assert.strictEqual(
          finalJobs.length,
          initialJobs.length,
          'an index job was not created',
        );
      });

      test('grants read-only via grafana upsert-realm-user-permission endpoint', async function (assert) {
        let user = '@op-test:localhost';
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(perms[user], ['read'], 'user has read only');
      });

      test('grants read+write via grafana upsert-realm-user-permission endpoint', async function (assert) {
        let user = '@op-test-rw:localhost';
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=true&write=true`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms[user].sort(),
          ['read', 'write'],
          'user has read+write',
        );
      });

      test('upserts: re-grant on the same user updates instead of duplicating', async function (assert) {
        let user = '@op-test-upsert:localhost';
        let url = (read: string, write: string) =>
          `/_grafana-upsert-realm-user-permission` +
          `?realm=${encodeURIComponent(testRealmURL.href)}` +
          `&user=${encodeURIComponent(user)}` +
          `&read=${read}&write=${write}`;
        // First call: read only.
        await context.request
          .post(url('true', 'false'))
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        // Second call: upgrade to read+write.
        let response = await context.request
          .post(url('true', 'true'))
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms[user].sort(),
          ['read', 'write'],
          'second call replaced the first',
        );
      });

      // A stored event room the realm server isn't in shows that a grant
      // checks the realm's room against its grants: the check forgets it.
      test("upserts: a grant checks the realm's event room against its grants", async function (assert) {
        let user = '@op-test-event-room:localhost';
        await insertRealmEventRoom(
          context.dbAdapter,
          testRealmURL.href,
          '!not-a-room:localhost',
        );
        let granted = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(granted.status, 200, 'the grant succeeds');
        await waitUntil(
          async () =>
            (await fetchRealmEventRoom(context.dbAdapter, testRealmURL.href))
              .roomId === null,
          {
            timeout: 10_000,
            timeoutMessage: "the grant never checked the realm's event room",
          },
        );
      });

      test('normalises realm URL — trailing slash and stripped querystring/hash', async function (assert) {
        let user = '@op-test-normalize:localhost';
        // Pass a URL without trailing slash + with extraneous querystring +
        // fragment. Both should be normalised before insert so the row keys
        // exactly to the canonical realm root the runtime consults.
        let raw = testRealmURL.href.replace(/\/$/, '') + '?token=secret#frag';
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(raw)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.notOk(
          response.body.message?.includes('token=secret'),
          'response message does not echo the raw querystring',
        );
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms[user],
          ['read'],
          'permission written under the canonical realm URL',
        );
      });

      test('rejects write-only (write requires read)', async function (assert) {
        let user = '@op-test-bad:localhost';
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=false&write=true`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test("changes the realm owner's write and keeps their read and owner flag", async function (assert) {
        let user = '@op-test-owner:localhost';
        await insertPermissions(context.dbAdapter, testRealmURL, {
          [user]: ['read', 'write', 'realm-owner'],
        });
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms[user].sort(),
          ['read', 'realm-owner'],
          'the owner loses write and stays the owner',
        );
      });

      test('rejects read=false write=false (use the delete flow to revoke)', async function (assert) {
        let user = '@op-test-revoke:localhost';
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}` +
              `&read=false&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('refuses a name that is not *, users or a full Matrix id', async function (assert) {
        let refused = [
          'mary',
          'mary@example.com',
          '@mango',
          '@padded:localhost ',
        ];
        for (let name of refused) {
          let response = await context.request
            .post(
              `/_grafana-upsert-realm-user-permission` +
                `?realm=${encodeURIComponent(testRealmURL.href)}` +
                `&user=${encodeURIComponent(name)}` +
                `&read=true&write=true`,
            )
            .set('Authorization', `Bearer ${grafanaSecret}`)
            .set('Content-Type', 'application/json');
          assert.strictEqual(response.status, 400, `HTTP 400 for "${name}"`);
        }
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          Object.keys(perms).filter((name) => refused.includes(name)),
          [],
          'no row is stored under a refused name',
        );

        let users = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=users` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(users.status, 200, 'the users grant is accepted');
        assert.deepEqual(
          (await fetchRealmPermissions(context.dbAdapter, testRealmURL))[
            'users'
          ],
          ['read'],
          'the users row is stored',
        );
      });

      test('rejects non-boolean read/write flags', async function (assert) {
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent('@op-test:localhost')}` +
              `&read=TRUE&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('rejects missing realm param', async function (assert) {
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?user=${encodeURIComponent('@op-test:localhost')}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('rejects non-URL realm param', async function (assert) {
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=not-a-url` +
              `&user=${encodeURIComponent('@op-test:localhost')}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
      });

      test('returns 401 without a grafana secret', async function (assert) {
        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent('@op-test:localhost')}` +
              `&read=true&write=false`,
          )
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
      });

      test('returns 404 on GET (POST-only routing)', async function (assert) {
        let response = await context.request
          .get(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent('@op-test:localhost')}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 404, 'HTTP 404 status');
      });

      test("grafana upsert syncs realm to granted user's app.boxel.realms account_data", async function (assert) {
        // Register a fresh matrix user so the admin-impersonate step
        // resolves and we own the entire pre/post account_data state for
        // this test (no carryover from other suites poking the same uid).
        let localpart = `grafana-grant-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });
        let sharedAdminToken = await getMatrixAdminToken({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });

        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.notOk(
          response.body.matrixAccountDataWarning,
          `no matrix warning: ${response.body.matrixAccountDataWarning}`,
        );
        assert.true(
          response.body.appendedToAccountData,
          'response signals a fresh append',
        );
        // Every admin login shares one device, so a grant that logged out its
        // admin token would revoke this one too.
        let adminWhoami = await fetch(
          `${matrixURL.href}_matrix/client/v3/account/whoami`,
          { headers: { Authorization: `Bearer ${sharedAdminToken}` } },
        );
        assert.strictEqual(
          adminWhoami.status,
          200,
          'the shared admin token is still valid after the grant',
        );

        // Read the user's account_data back over matrix to confirm the
        // workspace list now contains the granted realm.
        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let accountDataResponse = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(
          accountDataResponse.status,
          200,
          'account_data row exists',
        );
        let body = (await accountDataResponse.json()) as { realms?: string[] };
        assert.deepEqual(
          body.realms,
          [testRealmURL.href],
          'realm appears in the user account_data',
        );
      });

      test('grafana upsert is idempotent on the account_data side', async function (assert) {
        let localpart = `grafana-grant-idem-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });

        let firstResponse = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(firstResponse.status, 200, 'first call HTTP 200');
        assert.true(
          firstResponse.body.appendedToAccountData,
          'first call appends',
        );

        // Same user, same realm, second time — the realm should already
        // be in account_data and the handler should skip the PUT.
        let secondResponse = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}` +
              `&read=true&write=true`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(secondResponse.status, 200, 'second call HTTP 200');
        assert.false(
          secondResponse.body.appendedToAccountData,
          'second call does not re-append',
        );

        // And the account_data should still contain the realm exactly
        // once — no duplicate entry from the re-grant.
        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let accountDataResponse = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(
          accountDataResponse.status,
          200,
          'account_data GET returned 200',
        );
        let body = (await accountDataResponse.json()) as { realms?: string[] };
        assert.deepEqual(
          body.realms,
          [testRealmURL.href],
          'realm appears exactly once after two upserts',
        );
      });

      test('appendRealmToUserAccountData preserves prior entries', async function (assert) {
        // Direct exercise of the helper: pre-seed an unrelated realm in
        // a fresh user's account_data, then ensure the new realm is
        // appended without dropping or reordering existing entries.
        let localpart = `grafana-grant-preserve-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });
        let priorRealm = 'http://other-realm.example/r/';

        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let seed = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${userToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ realms: [priorRealm] }),
          },
        );
        assert.strictEqual(seed.status, 200, 'seed PUT succeeded');

        let result = await appendRealmToUserAccountData({
          matrixURL,
          userId,
          userAccessToken: userToken,
          realmURL: testRealmURL.href,
        });
        assert.false(result.alreadyPresent, 'realm was not already present');

        let after = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(after.status, 200, 'account_data GET returned 200');
        let body = (await after.json()) as { realms?: string[] };
        assert.deepEqual(
          body.realms,
          [priorRealm, testRealmURL.href],
          'new realm appended after prior entry',
        );
      });

      test('appendRealmServerToUserAccountData round-trips and preserves prior entries', async function (assert) {
        // CS-11655: parallel write of the trusted-realm-servers list.
        // Pre-seed an unrelated server origin, then ensure a new server is
        // appended without dropping or reordering existing entries.
        let localpart = `grafana-rs-preserve-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });
        let priorServer = 'http://other-realm-server.example/';
        let newServer = ensureTrailingSlash(new URL(testRealmURL.href).origin);

        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let seed = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALM_SERVERS_EVENT_TYPE}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${userToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ realmServers: [priorServer] }),
          },
        );
        assert.strictEqual(seed.status, 200, 'seed PUT succeeded');

        let result = await appendRealmServerToUserAccountData({
          matrixURL,
          userId,
          userAccessToken: userToken,
          realmServerURL: newServer,
        });
        assert.false(
          result.alreadyPresent,
          'realm server was not already present',
        );

        let after = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALM_SERVERS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(after.status, 200, 'account_data GET returned 200');
        let body = (await after.json()) as { realmServers?: string[] };
        assert.deepEqual(
          body.realmServers,
          [priorServer, newServer],
          'new realm server appended after prior entry',
        );

        // Idempotent: re-appending the same server is a no-op.
        let second = await appendRealmServerToUserAccountData({
          matrixURL,
          userId,
          userAccessToken: userToken,
          realmServerURL: newServer,
        });
        assert.true(
          second.alreadyPresent,
          'second append signals alreadyPresent',
        );
      });

      test("grafana upsert syncs realm-server origin to granted user's app.boxel.realm-servers", async function (assert) {
        // CS-11655: a grafana grant must populate both keys during the
        // source-of-truth transition. realm-servers is the new key boot
        // assembly (CS-11658) will read from.
        let localpart = `grafana-grant-rs-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });

        let response = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.notOk(
          response.body.matrixAccountDataWarning,
          `no matrix warning: ${response.body.matrixAccountDataWarning}`,
        );

        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let accountDataResponse = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALM_SERVERS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(
          accountDataResponse.status,
          200,
          'realm-servers account_data row exists',
        );
        let body = (await accountDataResponse.json()) as {
          realmServers?: string[];
        };
        assert.deepEqual(
          body.realmServers,
          [ensureTrailingSlash(new URL(testRealmURL.href).origin)],
          'realm-server origin appears in the user account_data',
        );
      });

      test('removes a user permission via grafana remove-realm-user-permission endpoint', async function (assert) {
        let user = '@op-test-remove:localhost';
        await insertPermissions(context.dbAdapter, testRealmURL, {
          [user]: ['read', 'write'],
        });
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.true(
          response.body.removedPermission,
          'response signals the row was removed',
        );
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.strictEqual(perms[user], undefined, 'the user has no row');
      });

      test('remove-realm-user-permission normalises the realm URL to the row the grant wrote', async function (assert) {
        let user = '@op-test-remove-norm:localhost';
        await insertPermissions(context.dbAdapter, testRealmURL, {
          [user]: ['read'],
        });
        let unnormalised = testRealmURL.href.replace(/\/$/, '') + '?x=1#y';
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(unnormalised)}` +
              `&user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.strictEqual(perms[user], undefined, 'the user has no row');
      });

      test('remove-realm-user-permission is a no-op for a user with no row', async function (assert) {
        let user = '@op-test-remove-none:localhost';
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.false(
          response.body.removedPermission,
          'response signals there was nothing to remove',
        );
      });

      test('remove-realm-user-permission refuses the realm owner', async function (assert) {
        let owner = '@op-test-remove-owner:localhost';
        await insertPermissions(context.dbAdapter, testRealmURL, {
          [owner]: ['read', 'write', 'realm-owner'],
        });
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(owner)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms[owner].sort(),
          ['read', 'realm-owner', 'write'],
          'the owner row is untouched',
        );
      });

      test('remove-realm-user-permission rejects a missing param and a bad bearer', async function (assert) {
        let user = '@op-test-remove-params:localhost';
        let missingUser = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(missingUser.status, 400, 'HTTP 400 without user');
        let missingRealm = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(missingRealm.status, 400, 'HTTP 400 without realm');
        let badBearer = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer not-the-secret`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(badBearer.status, 401, 'HTTP 401 with a bad bearer');
      });

      test('remove-realm-user-permission refuses the realm-wide users grant', async function (assert) {
        await insertPermissions(context.dbAdapter, testRealmURL, {
          users: ['read'],
        });
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=users`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 400, 'HTTP 400 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          perms['users'],
          ['read'],
          'the users row is untouched',
        );
      });

      test('remove-realm-user-permission removes a row stored under a name that is no Matrix id', async function (assert) {
        await insertPermissions(context.dbAdapter, testRealmURL, {
          mary: ['read', 'write'],
        });
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=mary`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.true(
          response.body.removedPermission,
          'response signals the row was removed',
        );
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.strictEqual(perms['mary'], undefined, 'the row is gone');
        assert.strictEqual(
          response.body.matrixAccountDataWarning,
          'account_data sync skipped: "mary" is not a fully-qualified matrix user-id',
          'no Matrix account is edited for a name that is no Matrix id',
        );
      });

      // A stored event room the realm server isn't in shows that a removal
      // retires the realm's room before answering: the room is no longer the
      // realm's by the time the response arrives.
      test('a removal retires the realm event room before answering', async function (assert) {
        let user = '@op-test-remove-event-room:localhost';
        await insertPermissions(context.dbAdapter, testRealmURL, {
          [user]: ['read'],
        });
        await insertRealmEventRoom(
          context.dbAdapter,
          testRealmURL.href,
          '!not-a-room:localhost',
        );
        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(user)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let { roomId } = await fetchRealmEventRoom(
          context.dbAdapter,
          testRealmURL.href,
        );
        assert.notOk(roomId, 'the room is retired');
      });

      test('grafana remove takes the realm out of the user account_data', async function (assert) {
        let localpart = `grafana-remove-${uuidv4().slice(0, 8)}`;
        let userId = `@${localpart}:localhost`;
        await registerUser({
          matrixURL,
          displayname: localpart,
          username: localpart,
          password: 'password',
          registrationSecret: matrixRegistrationSecret,
        });
        let grant = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}` +
              `&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(grant.status, 200, 'grant HTTP 200');
        assert.true(grant.body.appendedToAccountData, 'the grant appended');

        let response = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        assert.notOk(
          response.body.matrixAccountDataWarning,
          `no matrix warning: ${response.body.matrixAccountDataWarning}`,
        );
        assert.true(
          response.body.removedFromAccountData,
          'response signals the realm left the account_data',
        );

        let adminToken = await loginAsMatrixAdmin({
          matrixURL,
          adminUsername: 'admin',
          adminPassword: 'password',
        });
        let userToken = await adminImpersonateUser({
          matrixURL,
          adminAccessToken: adminToken,
          userId,
        });
        let accountDataResponse = await fetch(
          `${matrixURL.href}_matrix/client/v3/user/${encodeURIComponent(
            userId,
          )}/account_data/${APP_BOXEL_REALMS_EVENT_TYPE}`,
          { headers: { Authorization: `Bearer ${userToken}` } },
        );
        assert.strictEqual(
          accountDataResponse.status,
          200,
          'account_data row exists',
        );
        let body = (await accountDataResponse.json()) as { realms?: string[] };
        assert.deepEqual(
          body.realms,
          [],
          'the realm no longer appears in the user account_data',
        );

        // A second removal finds nothing on either side and still succeeds.
        let again = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(userId)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(again.status, 200, 'second call HTTP 200');
        assert.false(again.body.removedPermission, 'no row the second time');
        assert.false(
          again.body.removedFromAccountData,
          'no account_data entry the second time',
        );
      });
    },
  );

  module(
    'Realm Server Endpoints (realm with a read-only public grant)',
    function (hooks) {
      // An account the test homeserver has, so it can hold a session room.
      let writer = '@test_realm:localhost';
      let context = setupServerEndpointsTest(hooks, {
        // `'*'` is read-only so a write presents the writer's realm session
        // rather than short-circuiting on a world-write grant.
        permissions: {
          '*': ['read'],
          '@node-test_realm:localhost': ['read', 'realm-owner'],
          [writer]: ['read', 'write'],
        },
      });

      // A removed grant cuts off a session minted before the removal: the
      // realm matches the session's permission set against the effective set
      // on every request, so no session revocation is needed.
      test('a session minted before the grant was removed is refused', async function (assert) {
        let token = createJWT(context.testRealm, writer, ['read', 'write']);
        let before = await context.request
          .post('/test/removed-writer-before.txt')
          .set('Accept', 'application/vnd.card+source')
          .set('Authorization', `Bearer ${token}`)
          .send('written while the grant stood');
        assert.strictEqual(before.status, 204, `HTTP 204: ${before.text}`);

        let removal = await context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent(writer)}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`)
          .set('Content-Type', 'application/json');
        assert.strictEqual(removal.status, 200, 'removal HTTP 200');

        let after = await context.request
          .post('/test/removed-writer-after.txt')
          .set('Accept', 'application/vnd.card+source')
          .set('Authorization', `Bearer ${token}`)
          .send('written after the grant was removed');
        assert.strictEqual(after.status, 401, 'HTTP 401 with the old session');
      });

      test('removing the * grant ends anonymous access and keeps the other grants', async function (assert) {
        let anonymousRead = () =>
          context.request
            .get('/test/_mtimes')
            .set('Accept', 'application/vnd.api+json');
        assert.strictEqual(
          (await anonymousRead()).status,
          200,
          'anyone can read while the * grant stands',
        );
        assert.strictEqual(
          (await context.testRealm.getRealmInfo()).visibility,
          'public',
          'the realm info says public',
        );
        let catalogRealmIds = async () => {
          let response = await context.request
            .get('/_catalog-realms')
            .set('Accept', 'application/json');
          return (response.body.data as { id: string }[]).map(({ id }) => id);
        };
        await context.request
          .post(
            `/_grafana-set-realm-catalog` +
              `?realm=${encodeURIComponent(testRealmURL.href)}&catalog=true`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`);
        assert.true(
          (await catalogRealmIds()).includes(testRealmURL.href),
          'the catalog lists the realm',
        );
        // Stands in for a peer replica, which drops its cached realm info on
        // this notification.
        let notified = false;
        let subscription = await context.dbAdapter.subscribe(
          REALM_INDEX_UPDATED_CHANNEL,
          ({ payload }) => {
            notified = notified || payload === testRealmURL.href;
          },
        );
        try {
          let removal = await context.request
            .post(
              `/_grafana-remove-realm-user-permission` +
                `?realm=${encodeURIComponent(testRealmURL.href)}` +
                `&user=${encodeURIComponent('*')}`,
            )
            .set('Authorization', `Bearer ${grafanaSecret}`)
            .set('Content-Type', 'application/json');
          assert.strictEqual(removal.status, 200, 'removal HTTP 200');
          assert.true(removal.body.removedPermission, 'the row was removed');
          assert.notOk(
            removal.body.matrixAccountDataWarning,
            'no account data warning: * has no account',
          );
          await waitUntil(async () => notified, {
            timeout: 3000,
            timeoutMessage: 'expected peers to be told the realm changed',
          });
        } finally {
          await subscription.unsubscribe();
        }

        assert.strictEqual(
          (await anonymousRead()).status,
          401,
          'an anonymous read is refused',
        );
        assert.strictEqual(
          (await context.testRealm.getRealmInfo()).visibility,
          'shared',
          'the realm info says shared',
        );
        assert.false(
          (await catalogRealmIds()).includes(testRealmURL.href),
          'the catalog no longer lists the realm',
        );
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(
          Object.keys(perms).sort(),
          ['@node-test_realm:localhost', writer].sort(),
          'the other rows are untouched',
        );

        let grant = await context.request
          .post(
            `/_grafana-upsert-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent('*')}&read=true&write=false`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`);
        assert.strictEqual(grant.status, 200, 'granting * again HTTP 200');
        assert.strictEqual(
          (await context.testRealm.getRealmInfo()).visibility,
          'public',
          'the realm info says public again',
        );
      });

      function removeEveryoneGrant() {
        return context.request
          .post(
            `/_grafana-remove-realm-user-permission` +
              `?realm=${encodeURIComponent(testRealmURL.href)}` +
              `&user=${encodeURIComponent('*')}`,
          )
          .set('Authorization', `Bearer ${grafanaSecret}`);
      }

      test('removing the * grant tells the users the realm names', async function (assert) {
        let matrixClient = new MatrixClient({
          serverName: 'localhost',
          matrixURL: realmServerTestMatrix.url,
          username: 'test_realm',
          seed: realmSecretSeed,
        });
        await matrixClient.login();
        let { sessionRoom } = await createRealmServerSession(
          matrixClient,
          context.request,
        );
        let { joined_rooms: rooms } = await matrixClient.getJoinedRooms();
        if (!rooms.includes(sessionRoom)) {
          await matrixClient.joinRoom(sessionRoom);
        }

        let removal = await removeEveryoneGrant();
        assert.strictEqual(removal.status, 200, 'removal HTTP 200');
        assert.true(
          await receivedRealmsListUpdated(matrixClient, sessionRoom),
          'a realms-list-updated event reached the writer’s session room',
        );
      });

      // A stored event room the realm server isn't in shows that the removal
      // brings the realm's room in step with its grants, which forgets it.
      test('removing the * grant syncs the realm event room', async function (assert) {
        await insertRealmEventRoom(
          context.dbAdapter,
          testRealmURL.href,
          '!not-a-room:localhost',
        );
        let removal = await removeEveryoneGrant();
        assert.strictEqual(removal.status, 200, 'removal HTTP 200');
        let storedRoom = async () =>
          (await fetchRealmEventRoom(context.dbAdapter, testRealmURL.href))
            .roomId;
        await waitUntil(async () => !(await storedRoom()), {
          timeout: 3000,
          timeoutMessage: 'expected the unusable event room to be forgotten',
        });
        assert.notOk(await storedRoom(), 'the room is forgotten');
      });

      test('the * grant of a system realm is not removed', async function (assert) {
        await context.dbAdapter.execute(
          `INSERT INTO realm_registry (url, kind, disk_id, owner_username)
             VALUES ($1, 'bootstrap', $1, 'system')
             ON CONFLICT (url) DO UPDATE SET kind = 'bootstrap'`,
          { bind: [testRealmURL.href] },
        );
        let removal = await removeEveryoneGrant();
        assert.strictEqual(removal.status, 400, 'HTTP 400 status');
        let perms = await fetchRealmPermissions(
          context.dbAdapter,
          testRealmURL,
        );
        assert.deepEqual(perms['*'], ['read'], 'the * row is untouched');
      });
    },
  );
});
