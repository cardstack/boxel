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
  previewFilesKeptUntil,
  returnAutomationRunToWaiting,
  startAutomationRunAttempt,
  waitAutomationRun,
} from '@cardstack/runtime-common/automation-runs';
import {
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
import { resolveLogLine } from '../handlers/handle-request-forward.ts';
import { exactMeteredCredits } from '../lib/metered-charge.ts';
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
});
