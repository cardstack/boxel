import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomUUID } from 'crypto';
import type { SuperTest, Test } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  addToCreditsLedger,
  getUserByMatrixUserId,
  spendCredits,
} from '@cardstack/billing/billing-queries';
import {
  cancelAutomationRun,
  createAutomationRun,
  DAYS_PER_AVERAGE_MONTH,
  dbAdapterQuerier,
  insertPermissions,
  param,
  query,
  recordAIBatch,
  recordAIBatchSettled,
  recordAIBatchUnreadable,
  ri,
  rri,
  type AutomationRun,
  type Realm,
} from '@cardstack/runtime-common';
import {
  appendRunLog,
  logRunPlatformLine,
} from '@cardstack/runtime-common/automation-run-log';
import { callApiLogLine } from '@cardstack/runtime-common/automation-run-limits';
import {
  runBatchingOf,
  unbatchedAILogLine,
} from '@cardstack/runtime-common/ai-batches';
import { saveRunJournal } from '@cardstack/runtime-common/automation-run-journal';
import {
  addAutomationRunTabTime,
  finishAutomationRun,
  previewFilesKeptUntil,
  recordAutomationRunScriptEnded,
  returnAutomationRunToWaiting,
  startAutomationRunAttempt,
  waitAutomationRun,
} from '@cardstack/runtime-common/automation-runs';
import {
  automationCreditsSince,
  utcDayStart,
  utcMonthStart,
} from '@cardstack/runtime-common/automation-spend';
import {
  AUTOMATION_COST_PATH,
  AUTOMATION_PREVIEW_FILE_PATH,
  AUTOMATION_RUN_LOG_PATH,
  AUTOMATION_RUN_REPORT_PATH,
  AUTOMATION_STORAGE_PATH,
} from '@cardstack/runtime-common/automation-routes';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
  setupProcessPricing,
} from './helpers/index.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import { resolveLogLine } from '../realm-procedures/procedures/request-forward.ts';
import { exactMeteredCredits, recordPricing } from '../lib/metered-charge.ts';
import { BYTES_PER_GB, currentPricing } from '../lib/pricing.ts';

// What the automations console reads: a run's report, a Preview's staged
// file and an automation's storage. Each answers only a direct writer of the
// realm the request names, and shows a person's Matrix id only to a viewer
// who shares a named realm grant with that person (ADR 011 §1.2).

const realmURL = new URL(
  'http://127.0.0.1:4444/automation-console-reads-test/',
);
const OTHER_REALM = 'http://127.0.0.1:4444/automation-console-reads-other/';
const OWNER = '@console-reads-owner:localhost';
const WRITER = '@console-reads-writer:localhost';
const READER = '@console-reads-reader:localhost';
// Holds a grant only in another realm, so shares none with WRITER.
const OUTSIDER = '@console-reads-outsider:localhost';
const REALM_USER = '@node-test_realm:localhost';

const AUTOMATION = 'automation/nightly';

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let request: SuperTest<Test>;

  setupProcessPricing(hooks, 'automation-console-reads-test');

  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'notes/seed.txt': 'seed',
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      request = args.request;
    },
  });

  hooks.beforeEach(async function () {
    await insertPermissions(dbAdapter, new URL(OTHER_REALM), {
      [OUTSIDER]: ['read', 'write'],
    });
  });

  function auth(user: string): string {
    return `Bearer ${createRealmServerJWT(
      { user, sessionRoom: 'test-session' },
      realmSecretSeed,
    )}`;
  }

  // OWNER, with credits to spend. The realm's fixture gives each user it
  // grants a `users` row.
  async function ownerUser() {
    let user = await getUserByMatrixUserId(dbAdapter, OWNER);
    if (!user) {
      throw new Error(`expected a users row for ${OWNER}`);
    }
    await addToCreditsLedger(dbAdapter, {
      userId: user.id,
      creditAmount: 1_000,
      creditType: 'extra_credit',
      subscriptionCycleId: null,
    });
    return user;
  }

  function automationURL(): string {
    return `${realm.url}${AUTOMATION}`;
  }

  async function newRun(
    actsAs: string,
    { dryRun = false, slot = randomUUID() } = {},
  ): Promise<AutomationRun> {
    return await createAutomationRun(dbAdapter, {
      automationId: rri(automationURL()),
      realm: ri(realm.url),
      trigger: 'manual',
      slot,
      actsAs,
      dryRun,
    });
  }

  async function setRun(runId: string, set: string) {
    await dbAdapter.execute(`UPDATE automation_runs SET ${set} WHERE id = $1`, {
      bind: [runId],
    });
  }

  // `attempt`, the pass that owns `run`, sends the run's AI requests as the
  // batch `batchId`: it records the batch and the journal holding the batch's
  // unanswered request, and the run waits on the batch. A run not yet started
  // is started by `attempt` first.
  async function waitOn(
    run: AutomationRun,
    attempt: number,
    batchId: string,
    {
      requestCount = 2,
      submittedAt,
    }: { requestCount?: number; submittedAt?: string } = {},
  ) {
    if (attempt === 1) {
      await startAutomationRunAttempt(dbAdapter, run.id, attempt);
    }
    await recordAIBatch(dbAdapter, {
      batchId,
      runId: run.id,
      actsAs: run.actsAs,
      realm: ri(realm.url),
      automationId: rri(automationURL()),
      model: 'openai/gpt-4.1-mini',
      requestCount,
      milestone: 'Summarize',
      estimatedUsd: 0.02,
      runAIReservation: `reservation-${batchId}`,
      reservedCredits: requestCount,
      deadline: new Date('2026-11-10T20:00:00.000Z'),
      expiresAt: null,
      state: 'in_progress',
      submittedAt: submittedAt ? new Date(submittedAt) : undefined,
    });
    await saveRunJournal(dbAdapterQuerier(dbAdapter), run.id, [
      {
        method: 'resolve',
        args: JSON.stringify([{ prompt: 'Summarize the notes' }]),
        customId: `request-${batchId}`,
      },
    ]);
    let waiting = await waitAutomationRun(dbAdapter, run.id, attempt, {
      runId: run.id,
      scheduledAt: new Date().toISOString(),
      dryRun: false,
      triggerKind: 'manual',
    });
    if (!waiting) {
      throw new Error(`run ${run.id} didn't wait on batch ${batchId}`);
    }
  }

  // Starts the next pass of a waiting run as `attempt`, as the tick and its
  // job do.
  async function nextPass(runId: string, attempt: number) {
    await setRun(runId, `state = 'pending'`);
    await startAutomationRunAttempt(dbAdapter, runId, attempt);
  }

  function get(path: string, user: string, params: Record<string, string>) {
    return request
      .get(path)
      .query({ realm: realm.url, ...params })
      .set('Authorization', auth(user));
  }

  // The UTC day `n` days before today, as YYYY-MM-DD: the storage route
  // lists the charges of the last twelve calendar months, counted from today.
  function daysAgo(n: number): string {
    let day = new Date();
    day.setUTCDate(day.getUTCDate() - n);
    return day.toISOString().slice(0, 10);
  }

  module('a run’s report', function () {
    test('a direct writer reads a run’s timings, log summary, calls, writes and cost', async function (assert) {
      let run = await newRun(OWNER);
      await setRun(
        run.id,
        `state = 'complete', started_at = created_at + interval '2 seconds',
         commit_started_at = created_at + interval '5 seconds',
         committed_at = created_at + interval '6 seconds',
         finished_at = created_at + interval '6 seconds', writes = 2,
         call_api_calls = 1, resolve_calls = 1`,
      );
      let now = Date.now();
      await appendRunLog(dbAdapter, run.id, [
        {
          at: now,
          source: 'script',
          kind: 'console',
          level: 'log',
          message: 'starting',
        },
        {
          at: now,
          source: 'script',
          kind: 'console',
          level: 'warn',
          message: 'slow vendor',
        },
      ]);
      await logRunPlatformLine(
        dbAdapter,
        run.id,
        callApiLogLine({
          operation: 'listIssues',
          method: 'GET',
          url: 'https://api.example.com/issues?token=abc',
          status: 200,
          ms: 120,
          bytes: 2048,
        } as Parameters<typeof callApiLogLine>[0]),
      );
      await logRunPlatformLine(dbAdapter, run.id, {
        ...resolveLogLine({ model: 'test/model', status: 200, ms: 900 }),
        // A stored line can carry an AI request's cost in its data.
        data: { model: 'test/model', status: 200, ms: 900, costInUsd: 0.002 },
      });
      await logRunPlatformLine(dbAdapter, run.id, {
        kind: 'commit',
        level: 'info',
        message: 'The commit saved 2 files: out/a.json, out/b.json',
        data: {
          status: 201,
          files: 2,
          paths: ['out/a.json', 'out/b.json'],
          ms: 40,
        },
      });
      let owner = await ownerUser();
      let spent = await spendCredits(dbAdapter, owner.id, 3, {
        kind: 'run',
        runId: run.id,
        realm: ri(realm.url),
        pricingVersion: 'test',
      });
      assert.strictEqual(spent, 'charged', 'the run is charged');

      let response = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      let { data } = response.body;
      assert.strictEqual(data.type, 'automation-run-report');
      assert.strictEqual(data.id, run.id);
      let a = data.attributes;
      assert.strictEqual(a.automation, automationURL());
      assert.strictEqual(a.state, 'complete');
      assert.false(a.dryRun);
      assert.strictEqual(
        a.actsAs,
        OWNER,
        'a writer sharing the realm sees who the run acts as',
      );
      assert.false(a.viewerIsActsAs);
      assert.strictEqual(a.canceledBy, null);
      assert.false(a.canceledByAPerson);
      assert.strictEqual(a.timings.queuedMs, 2000);
      assert.strictEqual(a.timings.runMs, 4000);
      assert.strictEqual(a.timings.commitMs, 1000);
      assert.deepEqual(
        a.log,
        {
          lines: 5,
          dropped: 0,
          byLevel: { log: 1, warn: 1, info: 3 },
          byKind: { console: 2, 'call-api': 1, resolve: 1, commit: 1 },
        },
        'the log is counted by level and kind, without its text',
      );
      assert.strictEqual(a.callApiCalls.length, 1);
      let [call] = a.callApiCalls;
      assert.strictEqual(call.operation, 'listIssues');
      assert.strictEqual(call.method, 'GET');
      assert.strictEqual(call.status, 200);
      assert.strictEqual(call.ms, 120);
      assert.strictEqual(call.bytes, 2048);
      assert.notOk(
        String(call.destination).includes('abc'),
        `the destination's query values are masked: ${call.destination}`,
      );
      assert.strictEqual(a.resolveCalls.length, 1);
      assert.strictEqual(a.resolveCalls[0].model, 'test/model');
      assert.notOk(
        'costInUsd' in a.resolveCalls[0],
        'a writer never reads an AI request’s cost',
      );
      assert.deepEqual(a.writes, {
        count: 2,
        committed: ['out/a.json', 'out/b.json'],
      });
      assert.deepEqual(a.cost.creditsByKind, { run: 3 });
      assert.strictEqual(a.cost.credits, 3);
      assert.strictEqual(a.milestones.runId, run.id);
      assert.deepEqual(a.milestones.milestones, []);
    });

    test('a run’s report carries the per-run caps the run was held to, or null for a run no attempt admitted', async function (assert) {
      let held = {
        callApiCalls: 4,
        responseBytes: 1024,
        resolveCalls: 2,
        aiCredits: 10,
        writes: 1,
        seconds: 60,
      };
      let admitted = await newRun(OWNER);
      await setRun(
        admitted.id,
        `state = 'complete', started_at = created_at, finished_at = created_at + interval '5 seconds',
         writes = 1, held_caps = '${JSON.stringify(held)}'::jsonb`,
      );
      let report = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: admitted.id,
      });
      assert.strictEqual(report.status, 200, report.text);
      assert.deepEqual(
        report.body.data.attributes.heldCaps,
        held,
        'the caps the run’s cost is measured against',
      );

      let refused = await newRun(OWNER);
      await setRun(
        refused.id,
        `state = 'error', error_reason = 'not-switched-on', finished_at = created_at`,
      );
      let refusedReport = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: refused.id,
      });
      assert.strictEqual(
        refusedReport.body.data.attributes.heldCaps,
        null,
        'a run refused before admission has none',
      );
    });

    test('a run’s report gives the time its time limit counted, which leaves out a wait for batched AI and the commit', async function (assert) {
      let run = await newRun(OWNER);
      let timings = async () => {
        let response = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
          run: run.id,
        });
        assert.strictEqual(response.status, 200, response.text);
        return response.body.data.attributes.timings;
      };

      // The first pass runs its script for 40 seconds of tab time, which
      // its attempt records before the run waits on the pass's batch.
      await startAutomationRunAttempt(dbAdapter, run.id, 1);
      await addAutomationRunTabTime(dbAdapter, run.id, 40_000);
      await waitOn(run, 1, 'batch-tab-time', { requestCount: 1 });
      let waiting = await timings();
      assert.strictEqual(
        waiting.countedMs,
        40_000,
        'the first pass’s tab time',
      );
      assert.strictEqual(
        waiting.countingSince,
        null,
        'a waiting run has no pass running',
      );

      // The batch is answered an hour later, and the next pass starts.
      await setRun(run.id, `started_at = now() - interval '1 hour'`);
      await nextPass(run.id, 2);
      let running = await timings();
      assert.strictEqual(
        running.countedMs,
        40_000,
        'while a pass’s script runs, the tab time of the passes before it',
      );
      assert.strictEqual(
        typeof running.countingSince,
        'string',
        'and when the running pass started, which its time counts from',
      );
      assert.true(
        Date.parse(running.countingSince) >
          Date.parse(running.startedAt) + 30 * 60 * 1000,
        'the running pass started long after the run did',
      );

      // The second pass's script ends 20 seconds after the pass started,
      // and the run commits.
      await setRun(run.id, `pass_started_at = now() - interval '20 seconds'`);
      await recordAutomationRunScriptEnded(dbAdapter, run.id, 2);
      let committing = await timings();
      assert.strictEqual(
        committing.countingSince,
        null,
        'the clock stops when the script ends',
      );
      assert.true(
        committing.countedMs >= 60_000,
        `the passes before and the pass until its script ended: ${committing.countedMs}`,
      );
      assert.true(
        committing.countedMs < 62_000,
        `and nothing after the script ended: ${committing.countedMs}`,
      );

      await finishAutomationRun(dbAdapter, run.id, 2, { state: 'complete' });
      let ended = await timings();
      assert.strictEqual(
        ended.countedMs,
        committing.countedMs,
        'an ended run counts neither the hour it waited nor its commit',
      );
      assert.strictEqual(ended.countingSince, null);
      assert.true(
        ended.runMs >= 60 * 60 * 1000,
        'the run’s time from start to finish still takes in the wait',
      );
    });

    test('who a run acts as and who canceled it are hidden from a writer who shares no grant with them', async function (assert) {
      let run = await newRun(OUTSIDER);
      await setRun(
        run.id,
        `state = 'canceled', canceled_by = '${OUTSIDER}', finished_at = now(),
         error_reason = 'not-a-direct-writer',
         error_message = '${OUTSIDER}, whom the run acts as, is no longer a direct writer of ${realm.url}; ${OWNER} pays for the automation'`,
      );
      let response = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.strictEqual(a.actsAs, null, 'who the run acts as is hidden');
      assert.false(a.viewerIsActsAs);
      assert.strictEqual(a.canceledBy, null, 'who canceled it is hidden');
      assert.true(a.canceledByAPerson, 'but a person canceled it');
      assert.false(a.viewerCanceled);
      assert.strictEqual(
        a.errorMessage,
        `someone, whom the run acts as, is no longer a direct writer of ${realm.url}; ${OWNER} pays for the automation`,
        'the error message hides the id the viewer may not see, and keeps the one the viewer may',
      );
      assert.notOk(response.text.includes(OUTSIDER), 'the id appears nowhere');

      await setRun(run.id, `acts_as = '${WRITER}', canceled_by = '${WRITER}'`);
      let own = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, { run: run.id });
      let ownAttributes = own.body.data.attributes;
      assert.strictEqual(
        ownAttributes.actsAs,
        WRITER,
        'a viewer sees their own id',
      );
      assert.true(ownAttributes.viewerIsActsAs);
      assert.strictEqual(ownAttributes.canceledBy, WRITER);
      assert.true(ownAttributes.viewerCanceled);
    });

    test('a complete Preview’s report lists the files it staged and how long Boxel keeps them, or the Preview that replaced them', async function (assert) {
      let run = await newRun(WRITER, { dryRun: true });
      await setRun(run.id, `state = 'complete', finished_at = now()`);
      await dbAdapter.execute(
        `INSERT INTO automation_preview_files (run_id, path, content, size) VALUES ($1, 'out/b.json', 'bb', 2), ($1, 'out/a.json', 'a', 1)`,
        { bind: [run.id] },
      );
      let response = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.true(a.dryRun);
      assert.deepEqual(a.writes, {
        count: 0,
        staged: [
          { path: 'out/a.json', size: 1 },
          { path: 'out/b.json', size: 2 },
        ],
        // The files last a few days past the Preview's finish.
        stagedKeptUntil: previewFilesKeptUntil(a.timings.finishedAt),
      });

      let later = await newRun(WRITER, { dryRun: true });
      await dbAdapter.execute(
        `DELETE FROM automation_preview_files WHERE run_id = $1`,
        { bind: [run.id] },
      );
      await setRun(run.id, `preview_replaced_by = '${later.id}'`);
      let replaced = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.deepEqual(replaced.body.data.attributes.writes, {
        count: 0,
        staged: [],
        stagedReplacedBy: later.id,
      });
    });

    test('a run’s report says why Boxel didn’t let it batch', async function (assert) {
      let run = await newRun(WRITER);
      let plain = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(plain.status, 200, plain.text);
      assert.false(
        'unbatchedAI' in plain.body.data.attributes,
        'a run whose log gives no reason has none in its report',
      );

      let unbatched = runBatchingOf({
        cardBatchedAI: true,
        dryRun: false,
        automation: undefined,
        batchesSent: 0,
        maxBatches: 5,
      });
      if (unbatched.batching || !unbatched.unbatched) {
        throw new Error('a Run now before the switch-on gives a reason');
      }
      await logRunPlatformLine(
        dbAdapter,
        run.id,
        unbatchedAILogLine(unbatched.unbatched),
      );
      let response = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(
        response.body.data.attributes.unbatchedAI,
        unbatched.unbatched,
        'the report gives the reason and the message from the run’s log',
      );
      assert.strictEqual(
        response.body.data.attributes.unbatchedAI.reason,
        'not-switched-on',
      );
    });

    test('a run’s report lists the batches its passes sent, how each ended and what Boxel charged', async function (assert) {
      let owner = await ownerUser();
      let run = await newRun(OWNER);
      let batchId = `batch_${randomUUID()}`;
      await waitOn(run, 1, batchId, {
        requestCount: 4,
        submittedAt: '2026-11-10T19:00:00.000Z',
      });

      let waiting = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(waiting.status, 200, waiting.text);
      let waitingAttributes = waiting.body.data.attributes;
      assert.strictEqual(waitingAttributes.state, 'waiting');
      assert.deepEqual(
        waitingAttributes.batches,
        [
          {
            batchId,
            runId: run.id,
            milestone: 'Summarize',
            requestCount: 4,
            submittedAt: '2026-11-10T19:00:00.000Z',
            deadline: '2026-11-10T20:00:00.000Z',
            finalizedAt: null,
            state: 'in_progress',
            stateReadAt: waitingAttributes.batches[0]?.stateReadAt,
            outcome: 'waiting',
            hold: null,
            cost: { kind: 'pending' },
          },
        ],
        'a batch no pass has read yet waits, and the batch’s cost is pending',
      );

      // The run's next pass reads the batch's results, and the settle job
      // charges the batch.
      await nextPass(run.id, 2);
      await query(dbAdapter, [
        `UPDATE ai_batches SET state = 'completed', finalized_at = now(), results_read_at = now() WHERE batch_id =`,
        param(batchId),
      ]);
      await addToCreditsLedger(dbAdapter, {
        userId: owner.id,
        creditAmount: -12,
        creditType: 'extra_credit_used',
        subscriptionCycleId: null,
        charge: {
          kind: 'batched_ai',
          realm: ri(realm.url),
          runId: run.id,
          batchId,
        },
        chargeId: randomUUID(),
      });
      await recordAIBatchSettled(dbAdapter, batchId, {
        usd: 0.012,
        estimated: false,
      });

      let completed = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      let [batch] = completed.body.data.attributes.batches;
      assert.deepEqual(
        [batch.outcome, batch.hold, batch.cost],
        ['completed', null, { kind: 'settled', credits: 12, estimated: false }],
        'a batch whose results a pass read reads as completed, and shows the credits Boxel charged',
      );
      assert.strictEqual(
        completed.body.data.attributes.cost.creditsByKind.batched_ai,
        12,
        'the run’s receipt counts the batch’s charge',
      );

      // The same pass sends a second batch, and the run waits again.
      let secondId = `batch_${randomUUID()}`;
      await waitOn(run, 2, secondId, {
        requestCount: 1,
        submittedAt: '2026-11-10T19:30:00.000Z',
      });
      let twice = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: run.id,
      });
      assert.deepEqual(
        [
          twice.body.data.attributes.state,
          twice.body.data.attributes.batches.map(
            (b: { batchId: string; outcome: string }) => [b.batchId, b.outcome],
          ),
        ],
        [
          'waiting',
          [
            [batchId, 'completed'],
            [secondId, 'waiting'],
          ],
        ],
        'the one run lists each batch its passes sent, oldest first',
      );

      // A batch a pass found still open at the deadline: the pass sent the
      // requests at the normal price.
      let late = await newRun(OWNER);
      let lateId = `batch_${randomUUID()}`;
      await waitOn(late, 1, lateId);
      await nextPass(late.id, 2);
      await query(dbAdapter, [
        'UPDATE ai_batches SET deadline_missed_at = now() WHERE batch_id =',
        param(lateId),
      ]);
      let lateReport = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: late.id,
      });
      assert.deepEqual(
        lateReport.body.data.attributes.batches.map(
          (b: { outcome: string; cost: unknown }) => [b.outcome, b.cost],
        ),
        [['deadline-reached', { kind: 'pending' }]],
        'a late batch reads as deadline reached, and the batch’s cost stays pending until the settle job charges the batch',
      );

      // A batch OpenRouter ended without results before any pass found the
      // batch unusable.
      let failed = await newRun(OWNER);
      let failedId = `batch_${randomUUID()}`;
      await waitOn(failed, 1, failedId);
      await nextPass(failed.id, 2);
      await query(dbAdapter, [
        `UPDATE ai_batches SET state = 'expired', finalized_at = now() - interval '5 minutes', deadline_missed_at = now() WHERE batch_id =`,
        param(failedId),
      ]);
      let failedReport = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: failed.id,
      });
      assert.strictEqual(
        failedReport.body.data.attributes.batches[0]?.outcome,
        'provider-ended',
        'a batch the AI provider ended before the deadline reads as ended by the provider',
      );
    });

    test('a batch reads as completed only once a pass of its run read the batch’s results, and a retry, or a run that ended first, says so', async function (assert) {
      let run = await newRun(OWNER);
      let batchId = `batch_${randomUUID()}`;
      await waitOn(run, 1, batchId);
      await query(dbAdapter, [
        `UPDATE ai_batches SET state = 'completed', finalized_at = now() WHERE batch_id =`,
        param(batchId),
      ]);
      async function outcomeOf() {
        let report = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
          run: run.id,
        });
        let [batch] = report.body.data.attributes.batches;
        return [batch?.outcome, batch?.hold];
      }

      // The next pass started but hasn't read the batch: still waiting.
      await nextPass(run.id, 2);
      assert.deepEqual(
        await outcomeOf(),
        ['waiting', null],
        'a completed batch no pass has read still waits',
      );

      // The pass couldn't read the batch's results, and the run waits for
      // the retry.
      await returnAutomationRunToWaiting(dbAdapter, run.id, 2);
      await recordAIBatchUnreadable(dbAdapter, batchId);
      assert.deepEqual(
        await outcomeOf(),
        ['waiting', 'retrying'],
        'a retry still to come reads as a retry',
      );
      await query(dbAdapter, [
        `UPDATE ai_batches SET retry_at = now() - interval '1 minute' WHERE batch_id =`,
        param(batchId),
      ]);
      assert.deepEqual(
        await outcomeOf(),
        ['waiting', null],
        'a retry that is due holds nothing',
      );

      // A person cancels the waiting run before any pass read the batch.
      let canceled = await cancelAutomationRun(dbAdapter, run.id, WRITER);
      assert.strictEqual(
        canceled?.state,
        'canceled',
        'the waiting run cancels',
      );
      assert.deepEqual(
        await outcomeOf(),
        ['run-ended', null],
        'the batch reads as its run ending before reading it',
      );
    });

    test('a caller who is not a direct writer is refused, and a run of another realm is not found', async function (assert) {
      let run = await newRun(OWNER);
      let reader = await get(AUTOMATION_RUN_REPORT_PATH, READER, {
        run: run.id,
      });
      assert.strictEqual(reader.status, 403, reader.text);
      let outsider = await get(AUTOMATION_RUN_REPORT_PATH, OUTSIDER, {
        run: run.id,
      });
      assert.strictEqual(outsider.status, 403, outsider.text);
      let unknown = await get(AUTOMATION_RUN_REPORT_PATH, READER, {
        run: randomUUID(),
      });
      assert.strictEqual(
        unknown.status,
        403,
        'a non-writer is refused the same way whether or not the run exists',
      );
      let anonymous = await request
        .get(AUTOMATION_RUN_REPORT_PATH)
        .query({ realm: realm.url, run: run.id });
      assert.strictEqual(anonymous.status, 401, anonymous.text);

      let elsewhere = await createAutomationRun(dbAdapter, {
        automationId: rri(`${OTHER_REALM}automation/x`),
        realm: ri(OTHER_REALM),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OUTSIDER,
      });
      let other = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: elsewhere.id,
      });
      assert.strictEqual(other.status, 404, other.text);
      let malformed = await get(AUTOMATION_RUN_REPORT_PATH, WRITER, {
        run: 'nope',
      });
      assert.strictEqual(malformed.status, 404, malformed.text);
    });
  });

  module('a run’s log', function () {
    test('a platform line names a person only to a viewer who shares a named realm grant with that person', async function (assert) {
      let run = await newRun(OUTSIDER);
      // Lines as a run's log can hold them, naming the person the run acts
      // as and the person who canceled the run.
      await logRunPlatformLine(dbAdapter, run.id, {
        kind: 'admission',
        level: 'info',
        message: `Admitted the run as ${OUTSIDER}, with 0 declared operations checked`,
        data: { admitted: true, actsAs: OUTSIDER, operations: 0 },
      });
      await logRunPlatformLine(dbAdapter, run.id, {
        kind: 'finish',
        level: 'warn',
        message: `The run was canceled by ${OWNER}`,
      });
      await appendRunLog(dbAdapter, run.id, [
        {
          at: Date.now(),
          source: 'script',
          kind: 'console',
          level: 'log',
          message: `looked up ${OUTSIDER}`,
        },
      ]);

      let response = await get(AUTOMATION_RUN_LOG_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(response.status, 200, response.text);
      let lines = response.body.data.attributes.lines as {
        source: string;
        kind: string;
        message: string;
        data?: Record<string, unknown>;
      }[];
      let admission = lines.find((line) => line.kind === 'admission');
      assert.strictEqual(
        admission?.message,
        'Admitted the run as someone, with 0 declared operations checked',
        'the message hides the id the viewer may not see',
      );
      assert.deepEqual(
        admission?.data,
        { admitted: true, actsAs: null, operations: 0 },
        'a data value that is a hidden id reads as null',
      );
      assert.strictEqual(
        lines.find((line) => line.kind === 'finish')?.message,
        `The run was canceled by ${OWNER}`,
        'an id the viewer may see is kept',
      );
      assert.strictEqual(
        lines.find((line) => line.source === 'script')?.message,
        `looked up ${OUTSIDER}`,
        'a script’s own line passes as the script wrote it',
      );

      // A grant that names both of them in another realm is enough.
      await insertPermissions(dbAdapter, new URL(OTHER_REALM), {
        [WRITER]: ['read'],
      });
      let shown = await get(AUTOMATION_RUN_LOG_PATH, WRITER, { run: run.id });
      let shownAdmission = (
        shown.body.data.attributes.lines as {
          kind: string;
          message: string;
          data?: Record<string, unknown>;
        }[]
      ).find((line) => line.kind === 'admission');
      assert.strictEqual(
        shownAdmission?.message,
        `Admitted the run as ${OUTSIDER}, with 0 declared operations checked`,
      );
      assert.strictEqual(shownAdmission?.data?.actsAs, OUTSIDER);
    });
  });

  module('a Preview’s staged file', function () {
    test('a direct writer reads one staged file’s bytes', async function (assert) {
      let run = await newRun(OWNER, { dryRun: true });
      await setRun(run.id, `state = 'complete', finished_at = now()`);
      await dbAdapter.execute(
        `INSERT INTO automation_preview_files (run_id, path, content, size) VALUES ($1, 'out/page.html', convert_to('<script>alert(1)</script>', 'UTF8'), 25)`,
        { bind: [run.id] },
      );
      let response = await get(AUTOMATION_PREVIEW_FILE_PATH, WRITER, {
        run: run.id,
        path: 'out/page.html',
      }).buffer(true);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(
        response.headers['content-type'],
        'application/octet-stream',
        'the script’s bytes are never served as the type they claim',
      );
      assert.strictEqual(response.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(
        Buffer.from(response.body).toString('utf8'),
        '<script>alert(1)</script>',
      );

      let missing = await get(AUTOMATION_PREVIEW_FILE_PATH, WRITER, {
        run: run.id,
        path: 'out/none.html',
      });
      assert.strictEqual(missing.status, 404, missing.text);
      let noPath = await get(AUTOMATION_PREVIEW_FILE_PATH, WRITER, {
        run: run.id,
      });
      assert.strictEqual(noPath.status, 400, noPath.text);
      let reader = await get(AUTOMATION_PREVIEW_FILE_PATH, READER, {
        run: run.id,
        path: 'out/page.html',
      });
      assert.strictEqual(reader.status, 403, reader.text);
    });
  });

  // File traffic the realm servers counted on `day`, and its price.
  async function countedTraffic(
    day: string,
    read: number,
    written: number,
    credits: number,
    { payer = OWNER, byHand = false, realmURL = realm.url } = {},
  ) {
    await query(dbAdapter, [
      'INSERT INTO automation_file_traffic_days (automation_id, day, payer, by_hand, realm, read_bytes, written_bytes, credits) VALUES (',
      param(rri(automationURL())),
      ',',
      param(day),
      '::date,',
      param(payer),
      ',',
      param(byHand),
      ',',
      param(ri(realmURL)),
      ',',
      param(read),
      ',',
      param(written),
      ',',
      param(credits),
      ')',
    ]);
  }

  module('an automation’s storage', function () {
    async function writeAsRun(runId: string, path: string, content: string) {
      await realm.write(path, content, {
        automationRun: { runId, automationId: rri(automationURL()) },
      });
    }

    test('a direct writer reads the files the automation’s runs created, their bytes and the daily charge', async function (assert) {
      let run = await newRun(OWNER);
      await writeAsRun(run.id, 'out/report.txt', 'hello world');
      await writeAsRun(run.id, 'out/log.txt', 'line one\n');
      // A later run, which the run list puts ahead of the run that created
      // the files.
      let later = await newRun(OWNER);
      await setRun(run.id, "created_at = '2026-11-14T08:00:00Z'");
      await setRun(later.id, "created_at = '2026-11-15T08:00:00Z'");
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since) VALUES (',
        param(rri(automationURL())),
        ',',
        param(ri(realm.url)),
        ',',
        param(OWNER),
        ", 'active', '{}'::jsonb, '{}'::jsonb, now())",
      ]);
      let owner = await ownerUser();
      let [earlier, latest] = [daysAgo(14), daysAgo(12)];
      for (let day of [earlier, latest]) {
        if (day === latest) {
          // One daily credit, so this charge draws a credit from the daily
          // bucket and a credit from the extra one: two ledger rows.
          await addToCreditsLedger(dbAdapter, {
            userId: owner.id,
            creditAmount: 1,
            creditType: 'daily_credit',
            subscriptionCycleId: null,
          });
        }
        let spent = await spendCredits(dbAdapter, owner.id, 2, {
          kind: 'storage',
          realm: ri(realm.url),
          automationId: rri(automationURL()),
          day,
          pricingVersion: 'test',
        });
        assert.strictEqual(
          spent,
          'charged',
          `the storage of ${day} is charged`,
        );
      }

      let [{ rows }] = (await dbAdapter.execute(
        `SELECT COUNT(*) AS rows FROM credits_ledger WHERE charge_kind = 'storage' AND charge_day = $1::date`,
        { bind: [latest] },
      )) as { rows: string }[];
      assert.strictEqual(
        Number(rows),
        2,
        'the latest charge is two ledger rows',
      );

      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });
      assert.strictEqual(response.status, 200, response.text);
      let { data } = response.body;
      assert.strictEqual(data.type, 'automation-storage');
      assert.strictEqual(data.id, automationURL());
      let a = data.attributes;
      assert.true(a.switchedOn);
      assert.strictEqual(
        a.payer,
        OWNER,
        'a writer sharing the realm sees the payer',
      );
      assert.false(a.viewerIsPayer);
      assert.deepEqual(
        a.files.map((f: { path: string; run: string; fileBytes: number }) => [
          f.path,
          f.run,
          f.fileBytes,
        ]),
        [
          ['out/log.txt', run.id, 'line one\n'.length],
          ['out/report.txt', run.id, 'hello world'.length],
        ],
      );
      assert.strictEqual(
        a.fileBytes,
        'line one\n'.length + 'hello world'.length,
      );
      assert.deepEqual(
        a.files.map((f: { runsAhead: number | null }) => f.runsAhead),
        [1, 1],
        'one run is listed ahead of the run that created each file',
      );
      let pricing = currentPricing()!;
      assert.strictEqual(
        a.dailyCredits,
        exactMeteredCredits(
          {
            file_storage_gb_months:
              a.fileBytes / BYTES_PER_GB / DAYS_PER_AVERAGE_MONTH,
            database_storage_gb_months:
              a.indexBytes / BYTES_PER_GB / DAYS_PER_AVERAGE_MONTH,
          },
          pricing,
        ),
        'a day of the storage costs its bytes at the server’s prices',
      );
      assert.ok(a.dailyCredits > 0);
      assert.strictEqual(a.pricingVersion, pricing.version);
      assert.deepEqual(
        a.charges,
        [
          {
            day: latest,
            firstDay: latest,
            days: 0,
            fileBytes: 0,
            indexBytes: 0,
            credits: 2,
          },
          {
            day: earlier,
            firstDay: earlier,
            days: 0,
            fileBytes: 0,
            indexBytes: 0,
            credits: 2,
          },
        ],
        'the storage charges written so far, newest first, each with no measured day to list',
      );
      assert.false(a.moreCharges, 'every charge is listed');
      assert.deepEqual(a.trafficThisMonth, {
        readBytes: 0,
        writtenBytes: 0,
        credits: 0,
      });
      await countedTraffic(daysAgo(0), 5000, 600, 1.5);
      await countedTraffic(daysAgo(40), 9000, 900, 9);
      await countedTraffic(daysAgo(0), 7000, 700, 7, { byHand: true });
      response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });
      assert.deepEqual(
        response.body.data.attributes.trafficThisMonth,
        { readBytes: 5000, writtenBytes: 600, credits: 1.5 },
        "this month's traffic of the automation's own runs, before any charge for it",
      );
    });

    test('each charge lists the days it billed since the charge before, from the switch-on day, with their bytes averaged', async function (assert) {
      // Days relative to the switch-on, twenty days ago.
      let d = (offset: number) => daysAgo(20 - offset);
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since, switched_on_at) VALUES (',
        param(rri(automationURL())),
        ',',
        param(ri(realm.url)),
        ',',
        param(OWNER),
        ", 'active', '{}'::jsonb, '{}'::jsonb, now(),",
        param(`${d(0)}T09:00:00Z`),
        ')',
      ]);
      // The day two days before the switch-on was measured before a removal
      // and never charged, and no measurement was kept for the day three
      // days after it, so neither is billed.
      let measured: [string, number, number][] = [
        [d(-2), 9000, 900],
        [d(0), 1000, 100],
        [d(1), 2000, 200],
        [d(2), 3000, 300],
        [d(4), 4000, 0],
        [d(5), 6000, 100],
      ];
      for (let [day, fileBytes, indexBytes] of measured) {
        await query(dbAdapter, [
          'INSERT INTO automation_storage_days (automation_id, day, realm, file_bytes, index_bytes) VALUES (',
          param(rri(automationURL())),
          ',',
          param(day),
          '::date,',
          param(ri(realm.url)),
          ',',
          param(fileBytes),
          ',',
          param(indexBytes),
          ')',
        ]);
      }
      let owner = await ownerUser();
      for (let day of [d(2), d(5)]) {
        let spent = await spendCredits(dbAdapter, owner.id, 1, {
          kind: 'storage',
          realm: ri(realm.url),
          automationId: rri(automationURL()),
          day,
          pricingVersion: 'test',
        });
        assert.strictEqual(
          spent,
          'charged',
          `the storage through ${day} is charged`,
        );
      }

      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });

      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(response.body.data.attributes.charges, [
        {
          day: d(5),
          firstDay: d(4),
          days: 2,
          fileBytes: 5000,
          indexBytes: 50,
          credits: 1,
        },
        {
          day: d(2),
          firstDay: d(0),
          days: 3,
          fileBytes: 2000,
          indexBytes: 200,
          credits: 1,
        },
      ]);
    });

    test('the route lists the charges of the last twelve calendar months, says older ones exist, and the oldest listed still spans from the charge before', async function (assert) {
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since, switched_on_at) VALUES (',
        param(rri(automationURL())),
        ',',
        param(ri(realm.url)),
        ',',
        param(OWNER),
        ", 'active', '{}'::jsonb, '{}'::jsonb, now(), now() - interval '3 years')",
      ]);
      let owner = await ownerUser();
      let now = new Date();
      // The `n`th day of the month `back` months before the current UTC
      // month (day 0 is the last day of the month before).
      let dayOf = (back: number, n: number) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, n))
          .toISOString()
          .slice(0, 10);
      async function measure(day: string) {
        await query(dbAdapter, [
          'INSERT INTO automation_storage_days (automation_id, day, realm, file_bytes, index_bytes) VALUES (',
          param(rri(automationURL())),
          ',',
          param(day),
          '::date,',
          param(ri(realm.url)),
          ', 1000, 0)',
        ]);
      }
      // One charge on the 1st of each of the last 14 months, each billing
      // that day alone, except that the oldest listed month's charge also
      // bills the last day of the month before it, measured after that
      // month's charge, which the listing leaves out.
      for (let back = 13; back >= 0; back--) {
        if (back === 11) {
          await measure(dayOf(11, 0));
        }
        let day = dayOf(back, 1);
        await measure(day);
        await spendCredits(dbAdapter, owner.id, 1, {
          kind: 'storage',
          realm: ri(realm.url),
          automationId: rri(automationURL()),
          day,
          pricingVersion: 'test',
        });
      }

      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });

      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.deepEqual(
        a.charges.map((c: { day: string }) => c.day),
        [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((back) => dayOf(back, 1)),
        'one charge for each of the last twelve calendar months, newest first',
      );
      assert.true(a.moreCharges, 'the two older charges are left out');
      let oldest = a.charges[a.charges.length - 1];
      assert.strictEqual(
        oldest.firstDay,
        dayOf(11, 0),
        'the oldest listed charge starts after the charge the listing leaves out',
      );
      assert.strictEqual(oldest.days, 2);
    });

    test('runsAhead counts the runs the run list puts first, breaks a tie on when two runs were made by their ids, and is null for a run that no longer exists', async function (assert) {
      let [first, second, latest, gone] = [
        await newRun(OWNER),
        await newRun(OWNER),
        await newRun(OWNER),
        await newRun(OWNER),
      ];
      await writeAsRun(first.id, 'out/first.txt', 'first');
      await writeAsRun(second.id, 'out/second.txt', 'second');
      await writeAsRun(latest.id, 'out/latest.txt', 'latest');
      await writeAsRun(gone.id, 'out/gone.txt', 'gone');
      // Two runs made at the same moment, and one made after them.
      await setRun(first.id, "created_at = '2026-11-14T08:00:00Z'");
      await setRun(second.id, "created_at = '2026-11-14T08:00:00Z'");
      await setRun(latest.id, "created_at = '2026-11-15T08:00:00Z'");
      await dbAdapter.execute(`DELETE FROM automation_runs WHERE id = $1`, {
        bind: [gone.id],
      });
      // The run list orders runs made at the same moment by id, the greater
      // id first.
      let [ahead, behind] =
        first.id > second.id ? [first, second] : [second, first];

      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });
      assert.strictEqual(response.status, 200, response.text);
      let runsAhead = Object.fromEntries(
        response.body.data.attributes.files.map(
          (f: { run: string; runsAhead: number | null }) => [
            f.run,
            f.runsAhead,
          ],
        ),
      );
      assert.deepEqual(
        runsAhead,
        {
          [latest.id]: 0,
          [ahead.id]: 1,
          [behind.id]: 2,
          [gone.id]: null,
        },
        'the latest run is first, the tie goes to the greater id, and a deleted run has no place',
      );
    });

    test('a payer who shares no grant with the viewer is hidden, and nothing is listed for an automation whose runs created nothing', async function (assert) {
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since) VALUES (',
        param(rri(automationURL())),
        ',',
        param(ri(realm.url)),
        ',',
        param(OUTSIDER),
        ", 'active', '{}'::jsonb, '{}'::jsonb, now())",
      ]);
      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.strictEqual(a.payer, null, 'the payer is hidden');
      assert.false(a.viewerIsPayer);
      assert.notOk(response.text.includes(OUTSIDER), 'the id appears nowhere');
      assert.deepEqual(a.files, []);
      assert.strictEqual(a.fileBytes, 0);
      assert.strictEqual(a.dailyCredits, 0);
      assert.deepEqual(a.charges, []);
    });

    test('an automation row, a file or a charge that records another realm is left out', async function (assert) {
      let elsewhere = ri(OTHER_REALM);
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since) VALUES (',
        param(rri(automationURL())),
        ',',
        param(elsewhere),
        ',',
        param(OWNER),
        ", 'active', '{}'::jsonb, '{}'::jsonb, now())",
      ]);
      let owner = await ownerUser();
      let spent = await spendCredits(dbAdapter, owner.id, 2, {
        kind: 'storage',
        realm: elsewhere,
        automationId: rri(automationURL()),
        day: '2026-11-15',
        pricingVersion: 'test',
      });
      assert.strictEqual(spent, 'charged');
      await dbAdapter.execute(
        `INSERT INTO automation_files (realm_url, file_path, automation_id, run_id) VALUES ($1, 'notes/seed.txt', $2, $3)`,
        { bind: [OTHER_REALM, rri(automationURL()), randomUUID()] },
      );

      let response = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: automationURL(),
      });
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.false(a.switchedOn, 'a row of another realm reads as no row');
      assert.strictEqual(a.payer, null);
      assert.deepEqual(a.files, []);
      assert.deepEqual(a.charges, []);
    });

    test('a caller who is not a direct writer is refused, and an automation outside the realm is a bad request', async function (assert) {
      let reader = await get(AUTOMATION_STORAGE_PATH, READER, {
        automation: automationURL(),
      });
      assert.strictEqual(reader.status, 403, reader.text);
      let outside = await get(AUTOMATION_STORAGE_PATH, WRITER, {
        automation: `${OTHER_REALM}automation/x`,
      });
      assert.strictEqual(outside.status, 400, outside.text);
    });
  });

  module('an automation’s cost', function () {
    const CAPS = { dailyCredits: 500, monthlyCredits: 10_000 };

    async function switchOn(payer = OWNER, realmId = ri(realm.url)) {
      await query(dbAdapter, [
        'INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, trigger_runs, scheduled_since) VALUES (',
        param(rri(automationURL())),
        ',',
        param(realmId),
        ',',
        param(payer),
        ", 'active',",
        param(JSON.stringify(CAPS)),
        "::jsonb, '{}'::jsonb, now())",
      ]);
    }

    // A run's charge splits between run time and outside calls in fractions
    // of a credit, so sums are compared to within rounding.
    function near(
      assert: Assert,
      actual: number,
      expected: number,
      message?: string,
    ) {
      assert.true(
        Math.abs(actual - expected) < 1e-6,
        `${message ?? 'equal'}: ${actual} ≈ ${expected}`,
      );
    }

    // A run of one of the automation's own triggers, started.
    async function triggerRun(): Promise<AutomationRun> {
      let run = await createAutomationRun(dbAdapter, {
        automationId: rri(automationURL()),
        realm: ri(realm.url),
        trigger: 'nightly',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await setRun(run.id, 'started_at = created_at');
      return run;
    }

    // Moves a run, and every ledger row that names it, `days` days back.
    async function backdate(runId: string, days: number) {
      await setRun(runId, `created_at = created_at - interval '${days} days'`);
      await dbAdapter.execute(
        `UPDATE credits_ledger SET created_at = created_at - $2 WHERE run_id = $1`,
        { bind: [runId, days * 24 * 60 * 60] },
      );
    }

    function costGet(user: string) {
      return get(AUTOMATION_COST_PATH, user, { automation: automationURL() });
    }

    test('a direct writer reads each day’s and month’s charges by kind, the ones the caps count', async function (assert) {
      await switchOn();
      let owner = await ownerUser();
      let pricing = currentPricing()!;
      await recordPricing(dbAdapter, pricing);

      // Today: a run whose charge prices tab time and a download, its AI and
      // the indexing of its saved files.
      let today = await triggerRun();
      let usage = { prerender_tab_seconds: 600, downloaded_gb: 0.05 };
      let runCredits = Math.ceil(exactMeteredCredits(usage, pricing));
      assert.strictEqual(
        await spendCredits(
          dbAdapter,
          owner.id,
          runCredits,
          {
            kind: 'run',
            runId: today.id,
            realm: ri(realm.url),
            pricingVersion: pricing.version,
          },
          usage,
        ),
        'charged',
      );
      await spendCredits(dbAdapter, owner.id, 7, {
        kind: 'ai',
        runId: today.id,
        realm: ri(realm.url),
      });
      await spendCredits(dbAdapter, owner.id, 2, {
        kind: 'run_indexing',
        runId: today.id,
        realm: ri(realm.url),
        pricingVersion: pricing.version,
      });
      // Today's storage charge, for yesterday's storage.
      await spendCredits(dbAdapter, owner.id, 1, {
        kind: 'storage',
        realm: ri(realm.url),
        automationId: rri(automationURL()),
        day: daysAgo(1),
        pricingVersion: 'test',
      });
      // Traffic counts on the day it happened, charged or not, and the charge
      // for it doesn't count again on the day after.
      await countedTraffic(daysAgo(0), 5000, 600, 1.5);
      await countedTraffic(daysAgo(2), 5000, 600, 2.5);
      await spendCredits(dbAdapter, owner.id, 3, {
        kind: 'file_traffic',
        realm: ri(realm.url),
        automationId: rri(automationURL()),
        day: daysAgo(2),
        pricingVersion: 'test',
      });
      // A Run now is charged to whoever clicked, so it isn't counted.
      let runNow = await newRun(OWNER);
      await spendCredits(dbAdapter, owner.id, 40, {
        kind: 'ai',
        runId: runNow.id,
        realm: ri(realm.url),
      });
      // Three days ago: a run whose charge names a pricing version with no
      // recorded rates, so the whole charge is run time.
      let earlier = await triggerRun();
      await spendCredits(dbAdapter, owner.id, 5, {
        kind: 'run',
        runId: earlier.id,
        realm: ri(realm.url),
        pricingVersion: 'unrecorded',
      });
      await backdate(earlier.id, 3);

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      assert.strictEqual(response.headers['cache-control'], 'no-store');
      let { data } = response.body;
      assert.strictEqual(data.type, 'automation-cost');
      assert.strictEqual(data.id, automationURL());
      let a = data.attributes;
      assert.strictEqual(a.today, daysAgo(0));
      assert.true(a.switchedOn);
      assert.strictEqual(a.dailyCredits, 500);
      assert.strictEqual(a.monthlyCredits, 10_000);
      assert.strictEqual(a.days.length, 30, 'thirty days are listed');
      assert.strictEqual(a.days[0].day, daysAgo(29), 'oldest first');
      assert.strictEqual(a.months.length, 12, 'twelve months are listed');
      assert.strictEqual(a.months[11].month, daysAgo(0).slice(0, 7));

      let todays = a.days[29];
      let tabUsd =
        usage.prerender_tab_seconds * pricing.prerenderTabUsdPerSecond;
      let downloadUsd = usage.downloaded_gb * pricing.values.usdPerDownloadedGb;
      let outside = (runCredits * downloadUsd) / (tabUsd + downloadUsd);
      assert.strictEqual(todays.runs, 1, 'the Run now is not counted');
      assert.deepEqual(
        todays.byHand,
        { credits: { ai: 40 }, total: 40, runs: 0 },
        'the Run now is given apart; it never started, so no run is counted',
      );
      near(assert, todays.credits.outsideCalls, outside);
      near(assert, todays.credits.runTime, runCredits - outside);
      assert.strictEqual(todays.credits.ai, 7);
      assert.strictEqual(todays.credits.indexing, 2);
      assert.strictEqual(todays.credits.storage, 1);
      assert.strictEqual(todays.credits.fileTraffic, 1.5);
      near(assert, todays.total, runCredits + 11.5);

      let threeDaysAgo = a.days[26];
      assert.deepEqual(threeDaysAgo.credits, { runTime: 5 });
      assert.strictEqual(threeDaysAgo.runs, 1);
      assert.deepEqual(a.days[27].credits, { fileTraffic: 2.5 });
      assert.deepEqual(a.days[28].credits, {}, 'a day with no charge is 0');
      assert.strictEqual(a.days[28].total, 0);

      let spentToday = await automationCreditsSince(
        dbAdapterQuerier(dbAdapter),
        rri(automationURL()),
        utcDayStart(Math.floor(Date.now() / 1000)),
      );
      near(assert, todays.total, spentToday, 'the daily cap counts it');
      let spentThisMonth = await automationCreditsSince(
        dbAdapterQuerier(dbAdapter),
        rri(automationURL()),
        utcMonthStart(Math.floor(Date.now() / 1000)),
      );
      near(
        assert,
        a.months[11].total,
        spentThisMonth,
        'the monthly cap counts it',
      );
      let summed = a.days
        .filter((d: { day: string }) => d.day.startsWith(a.months[11].month))
        .reduce((sum: number, d: { total: number }) => sum + d.total, 0);
      near(assert, a.months[11].total, summed, 'a month sums its days');
    });

    test('each change to the payer, the state or the caps is listed with what it changed', async function (assert) {
      await switchOn();
      let id = rri(automationURL());
      let update = async (set: string) =>
        await dbAdapter.execute(
          `UPDATE automations SET ${set} WHERE automation_id = $1`,
          { bind: [id] },
        );
      await update(`state = 'paused', pause_reason = 'requested'`);
      await update(
        `state = 'active', pause_reason = NULL, payer = '${WRITER}', caps_snapshot = '{"dailyCredits": 800, "monthlyCredits": 10000}'::jsonb`,
      );
      // A change to anything else is not one the chart marks.
      await update(`next_run = now() + interval '1 hour'`);

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.deepEqual(
        a.changes.map(
          (c: {
            kinds: string[];
            state: string;
            pauseReason: string | null;
            dailyCredits: number | null;
          }) => [c.kinds, c.state, c.pauseReason, c.dailyCredits],
        ),
        [
          [['switched-on'], 'active', null, 500],
          [['state'], 'paused', 'requested', 500],
          [['state', 'payer', 'limits'], 'active', null, 800],
        ],
      );
      assert.strictEqual(a.changes[0].day, daysAgo(0));
      assert.notOk(response.text.includes(WRITER), 'no payer is named');
      assert.notOk(response.text.includes(OWNER), 'no payer is named');
      assert.strictEqual(a.dailyCredits, 800, 'the caps are the current ones');
    });

    test('a batch of AI counts once it settles, on the day it was charged, and a Run now’s batch never counts', async function (assert) {
      await switchOn();
      let owner = await ownerUser();
      let batch = async (runId: string, batchId: string) => {
        await recordAIBatch(dbAdapter, {
          batchId,
          runId,
          actsAs: OWNER,
          realm: ri(realm.url),
          automationId: rri(automationURL()),
          model: 'test/model',
          requestCount: 1,
          estimatedUsd: 0.01,
          runAIReservation: `reservation-${batchId}`,
          reservedCredits: 10,
          deadline: new Date(Date.now() + 60 * 60 * 1000),
          expiresAt: null,
          state: 'completed',
        });
        await spendCredits(dbAdapter, owner.id, 9, {
          kind: 'batched_ai',
          realm: ri(realm.url),
          runId,
          batchId,
        });
      };
      let settled = await triggerRun();
      await batch(settled.id, 'batch-settled');
      await recordAIBatchSettled(dbAdapter, 'batch-settled', {
        usd: 0.009,
        estimated: false,
      });
      // Charged, but not settled yet: the caps don't count it until it is.
      let unsettled = await triggerRun();
      await batch(unsettled.id, 'batch-unsettled');
      // A Run now's batch is charged to whoever clicked.
      let runNow = await newRun(OWNER);
      await batch(runNow.id, 'batch-run-now');
      await recordAIBatchSettled(dbAdapter, 'batch-run-now', {
        usd: 0.009,
        estimated: false,
      });

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      let todays = response.body.data.attributes.days[29];
      assert.deepEqual(todays.credits, { ai: 9 }, 'the settled batch alone');
      let spentToday = await automationCreditsSince(
        dbAdapterQuerier(dbAdapter),
        rri(automationURL()),
        utcDayStart(Math.floor(Date.now() / 1000)),
      );
      near(assert, todays.total, spentToday, 'the daily cap counts the same');
    });

    test('a Preview’s and a Run now’s charges are given apart as `byHand`, on the day the ledger wrote them, and the caps’ figures leave them out', async function (assert) {
      await switchOn();
      let owner = await ownerUser();

      // A scheduled run today, which the caps count.
      let scheduled = await triggerRun();
      await spendCredits(dbAdapter, owner.id, 4, {
        kind: 'ai',
        runId: scheduled.id,
        realm: ri(realm.url),
      });
      // Today: a Run now with AI, run time and indexing, and a Preview the
      // writer started. The route reads no payer, so every charge here is
      // on the owner's account.
      let runNow = await newRun(OWNER);
      await setRun(runNow.id, 'started_at = created_at');
      await spendCredits(dbAdapter, owner.id, 6, {
        kind: 'ai',
        runId: runNow.id,
        realm: ri(realm.url),
      });
      await spendCredits(dbAdapter, owner.id, 3, {
        kind: 'run',
        runId: runNow.id,
        realm: ri(realm.url),
        pricingVersion: 'unrecorded',
      });
      await spendCredits(dbAdapter, owner.id, 1, {
        kind: 'run_indexing',
        runId: runNow.id,
        realm: ri(realm.url),
        pricingVersion: 'unrecorded',
      });
      let preview = await newRun(WRITER, { dryRun: true });
      await setRun(preview.id, 'started_at = created_at');
      await spendCredits(dbAdapter, owner.id, 2, {
        kind: 'ai',
        runId: preview.id,
        realm: ri(realm.url),
      });
      // Two days ago: a Run now whose batched AI was billed today, once the
      // batch settled. The run counts on its own day, the batch's charge on
      // the day the ledger wrote it.
      let earlier = await newRun(OWNER);
      await setRun(earlier.id, 'started_at = created_at');
      await spendCredits(dbAdapter, owner.id, 5, {
        kind: 'run',
        runId: earlier.id,
        realm: ri(realm.url),
        pricingVersion: 'unrecorded',
      });
      await backdate(earlier.id, 2);
      await recordAIBatch(dbAdapter, {
        batchId: 'batch-by-hand',
        runId: earlier.id,
        actsAs: OWNER,
        realm: ri(realm.url),
        automationId: rri(automationURL()),
        model: 'test/model',
        requestCount: 1,
        estimatedUsd: 0.01,
        runAIReservation: 'reservation-batch-by-hand',
        reservedCredits: 10,
        deadline: new Date(Date.now() + 60 * 60 * 1000),
        expiresAt: null,
        state: 'completed',
      });
      await spendCredits(dbAdapter, owner.id, 9, {
        kind: 'batched_ai',
        realm: ri(realm.url),
        runId: earlier.id,
        batchId: 'batch-by-hand',
      });
      await recordAIBatchSettled(dbAdapter, 'batch-by-hand', {
        usd: 0.009,
        estimated: false,
      });
      // The file traffic of the Run nows and the Preview, each on its
      // clicker's account.
      await countedTraffic(daysAgo(0), 5000, 600, 0.5, { byHand: true });
      await countedTraffic(daysAgo(0), 5000, 600, 1.5, {
        payer: WRITER,
        byHand: true,
      });
      // A Run now recorded in another realm, whose clicker writes that
      // realm, isn't this realm's.
      let elsewhere = await createAutomationRun(dbAdapter, {
        automationId: rri(automationURL()),
        realm: ri(OTHER_REALM),
        trigger: 'manual',
        slot: randomUUID(),
        actsAs: OWNER,
        dryRun: false,
      });
      await setRun(elsewhere.id, 'started_at = created_at');
      await spendCredits(dbAdapter, owner.id, 50, {
        kind: 'ai',
        runId: elsewhere.id,
        realm: ri(OTHER_REALM),
      });
      await countedTraffic(daysAgo(1), 5000, 600, 8, {
        byHand: true,
        realmURL: OTHER_REALM,
      });

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      let todays = a.days[29];
      assert.deepEqual(
        todays.credits,
        { ai: 4 },
        'the caps count the scheduled run alone',
      );
      assert.strictEqual(todays.total, 4);
      assert.strictEqual(todays.runs, 1);
      assert.deepEqual(
        todays.byHand,
        {
          credits: { ai: 17, runTime: 3, indexing: 1, fileTraffic: 2 },
          total: 23,
          runs: 2,
        },
        'today’s Run now and Preview, with the earlier Run now’s batch',
      );
      assert.deepEqual(
        a.days[27].byHand,
        { credits: { runTime: 5 }, total: 5, runs: 1 },
        'the earlier Run now’s own day',
      );
      assert.deepEqual(
        a.days[28].byHand,
        { credits: {}, total: 0, runs: 0 },
        'a day with no Preview or Run now',
      );
      let month = a.months[11];
      let summed = a.days
        .filter((d: { day: string }) => d.day.startsWith(month.month))
        .reduce(
          (sum: number, d: { byHand: { total: number } }) =>
            sum + d.byHand.total,
          0,
        );
      assert.strictEqual(month.byHand.total, summed, 'a month sums its days');
      let spentToday = await automationCreditsSince(
        dbAdapterQuerier(dbAdapter),
        rri(automationURL()),
        utcDayStart(Math.floor(Date.now() / 1000)),
      );
      assert.strictEqual(
        spentToday,
        todays.total,
        'the daily cap counts what `total` gives, without `byHand`',
      );
    });

    test('an automation that isn’t switched on still gives its Previews’ and Run nows’ charges', async function (assert) {
      let owner = await ownerUser();
      let preview = await newRun(OWNER, { dryRun: true });
      await setRun(preview.id, 'started_at = created_at');
      await spendCredits(dbAdapter, owner.id, 3, {
        kind: 'ai',
        runId: preview.id,
        realm: ri(realm.url),
      });

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.false(a.switchedOn);
      assert.strictEqual(a.days[29].total, 0, 'nothing the caps count');
      assert.deepEqual(a.days[29].byHand, {
        credits: { ai: 3 },
        total: 3,
        runs: 1,
      });
      assert.strictEqual(a.months[11].byHand.total, 3);
    });

    test('an automation switched off and on again keeps its history, with the off and the on listed', async function (assert) {
      await switchOn();
      await dbAdapter.execute(
        `DELETE FROM automations WHERE automation_id = $1`,
        { bind: [rri(automationURL())] },
      );
      await switchOn(WRITER);

      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      assert.deepEqual(
        response.body.data.attributes.changes.map(
          (c: { kinds: string[]; state: string }) => [c.kinds, c.state],
        ),
        [
          [['switched-on'], 'active'],
          [['switched-off'], 'off'],
          [['switched-on'], 'active'],
        ],
      );
    });

    test('`span=days` answers the days alone', async function (assert) {
      await switchOn();
      let response = await get(AUTOMATION_COST_PATH, WRITER, {
        automation: automationURL(),
        span: 'days',
      });
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.strictEqual(a.days.length, 30);
      assert.deepEqual(a.months, [], 'no months');
      assert.strictEqual(a.changes.length, 1, 'today’s switch-on');

      let bad = await get(AUTOMATION_COST_PATH, WRITER, {
        automation: automationURL(),
        span: 'weeks',
      });
      assert.strictEqual(bad.status, 400, bad.text);
    });

    test('an automation that isn’t switched on, or whose row records another realm, has no spending', async function (assert) {
      let response = await costGet(WRITER);
      assert.strictEqual(response.status, 200, response.text);
      let a = response.body.data.attributes;
      assert.false(a.switchedOn);
      assert.strictEqual(a.dailyCredits, null);
      assert.strictEqual(a.monthlyCredits, null);
      assert.strictEqual(a.days.length, 30);
      assert.true(
        a.days.every((d: { total: number }) => d.total === 0),
        'every day is 0',
      );
      assert.strictEqual(a.months.length, 12);
      assert.deepEqual(a.changes, []);

      await switchOn(OWNER, ri(OTHER_REALM));
      let owner = await ownerUser();
      await spendCredits(dbAdapter, owner.id, 3, {
        kind: 'storage',
        realm: ri(OTHER_REALM),
        automationId: rri(automationURL()),
        day: daysAgo(1),
        pricingVersion: 'test',
      });
      let elsewhere = await costGet(WRITER);
      assert.strictEqual(elsewhere.status, 200, elsewhere.text);
      let e = elsewhere.body.data.attributes;
      assert.false(e.switchedOn, 'a row of another realm reads as no row');
      assert.strictEqual(e.days[29].total, 0);
      assert.deepEqual(e.changes, []);
    });

    test('a caller who is not a direct writer is refused, and an automation outside the realm is a bad request', async function (assert) {
      let reader = await costGet(READER);
      assert.strictEqual(reader.status, 403, reader.text);
      let outside = await get(AUTOMATION_COST_PATH, WRITER, {
        automation: `${OTHER_REALM}automation/x`,
      });
      assert.strictEqual(outside.status, 400, outside.text);
    });
  });
});
