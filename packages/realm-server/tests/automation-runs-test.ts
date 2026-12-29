import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomUUID } from 'crypto';
import {
  abandonAutomationRun,
  addAutomationRunCounts,
  addAutomationRunTabTime,
  automationRunStep,
  cancelAutomationRun,
  claimAutomationRunCommit,
  countAutomationRunCall,
  createAutomationRun,
  finishAutomationRun,
  getAutomationRun,
  holdWaitedAutomationRuns,
  holdWaitedAutomationRunOnRefusal,
  dbAdapterQuerier,
  readJobEvent,
  recordAutomationRunAdmitted,
  recordAutomationRunCommitted,
  recordAutomationRunScript,
  recordAutomationRunScriptEnded,
  ri,
  rri,
  startAutomationRunAttempt,
  stopAutomationRunNotADirectWriter,
  type AutomationRun,
  type DBAdapter,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import { setupDB } from './helpers/index.ts';
import { removeRealmDatabaseArtifacts } from '../handlers/realm-destruction-utils.ts';

const REALM = ri('http://127.0.0.1:4444/payroll/');
const AUTOMATION = rri('http://127.0.0.1:4444/payroll/Automation/nightly-sync');
const SCRIPT = rri('http://127.0.0.1:4444/payroll/scripts/nightly-sync.js');
const PAYER = '@payer:localhost';
const SLOT = '2026-11-10T05:30:00.000Z';

module(basename(import.meta.filename), function () {
  module('the automation run row', function (hooks) {
    let dbAdapter: DBAdapter;

    setupDB(hooks, {
      beforeEach: async (_dbAdapter) => {
        dbAdapter = _dbAdapter;
      },
    });

    async function newRun(slot = SLOT): Promise<AutomationRun> {
      return await createAutomationRun(dbAdapter, {
        automationId: AUTOMATION,
        realm: REALM,
        trigger: 'nightly',
        slot,
        actsAs: PAYER,
      });
    }

    async function startedRun(attempt = 1): Promise<AutomationRun> {
      let run = await newRun();
      let start = await startAutomationRunAttempt(dbAdapter, run.id, attempt);
      if (start.kind !== 'run') {
        throw new Error(`expected the run to start, got ${start.kind}`);
      }
      return start.run;
    }

    test('a new run is pending, and stores its automation, realm and identity as given', async function (assert) {
      let run = await newRun();
      assert.strictEqual(run.state, 'pending');
      assert.strictEqual(run.automationId, AUTOMATION);
      assert.strictEqual(run.realm, REALM);
      assert.strictEqual(run.trigger, 'nightly');
      assert.strictEqual(run.slot, SLOT);
      assert.strictEqual(run.actsAs, PAYER);
      assert.strictEqual(run.attempt, null);
      assert.strictEqual(run.startedAt, null);
      assert.deepEqual(
        [
          run.callApiCalls,
          run.callApiResponseBytes,
          run.resolveCalls,
          run.writes,
        ],
        [0, 0, 0, 0],
      );
      assert.deepEqual(await getAutomationRun(dbAdapter, run.id), run);
    });

    test('enqueueing the same trigger and slot again returns the same run', async function (assert) {
      let first = await newRun();
      let again = await newRun();
      let other = await newRun('2026-11-11T05:30:00.000Z');
      assert.strictEqual(again.id, first.id);
      assert.notStrictEqual(other.id, first.id);
      let [{ count }] = await dbAdapter.execute(
        'SELECT count(*)::int AS count FROM automation_runs',
      );
      assert.strictEqual(count, 2);
    });

    test('an attempt starts a pending run and owns it', async function (assert) {
      let run = await newRun();
      let start = await startAutomationRunAttempt(dbAdapter, run.id, 1);
      assert.strictEqual(start.kind, 'run');
      let started = 'run' in start ? start.run : undefined;
      assert.strictEqual(started?.state, 'running');
      assert.strictEqual(started?.attempt, 1);
      assert.ok(started?.startedAt, 'the start is timestamped');
    });

    test('the owning attempt records the script it ran', async function (assert) {
      let run = await startedRun();
      let recorded = await recordAutomationRunScript(dbAdapter, run.id, 1, {
        scriptId: SCRIPT,
        scriptHash: 'sha256:abc',
      });
      assert.strictEqual(recorded?.scriptId, SCRIPT);
      assert.strictEqual(recorded?.scriptHash, 'sha256:abc');
      assert.strictEqual(
        await recordAutomationRunScript(dbAdapter, run.id, 0, {
          scriptId: SCRIPT,
          scriptHash: 'sha256:other',
        }),
        undefined,
        'an attempt that does not own the run is refused',
      );
    });

    test('a run commits once and finishes complete', async function (assert) {
      let run = await startedRun();
      let claimed = await claimAutomationRunCommit(dbAdapter, run.id, 1);
      assert.ok(claimed?.commitStartedAt, 'the commit is claimed');
      assert.strictEqual(
        await claimAutomationRunCommit(dbAdapter, run.id, 1),
        undefined,
        'a second claim is refused',
      );
      let committed = await recordAutomationRunCommitted(dbAdapter, run.id);
      assert.ok(committed?.committedAt, 'the landed commit is recorded');
      let finished = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'complete',
      });
      assert.strictEqual(finished?.state, 'complete');
      assert.ok(finished?.finishedAt, 'the finish is timestamped');
    });

    test('a run that never commits, such as a Preview, finishes complete', async function (assert) {
      let run = await startedRun();
      let finished = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'complete',
      });
      assert.strictEqual(finished?.state, 'complete');
      assert.strictEqual(finished?.commitStartedAt, null);
    });

    test('a run finishes as an error with its reason', async function (assert) {
      let run = await startedRun();
      let finished = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'script-error',
        message: 'TypeError: rows is undefined (line 12)',
      });
      assert.strictEqual(finished?.state, 'error');
      assert.strictEqual(finished?.errorReason, 'script-error');
      assert.strictEqual(
        finished?.errorMessage,
        'TypeError: rows is undefined (line 12)',
      );
    });

    test('a stale attempt is refused at commit once a retry has taken the run over', async function (assert) {
      let run = await startedRun(1);
      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'run', 'the retry runs the script');
      assert.strictEqual(
        await claimAutomationRunCommit(dbAdapter, run.id, 1),
        undefined,
        'the replaced attempt cannot commit',
      );
      assert.strictEqual(
        await finishAutomationRun(dbAdapter, run.id, 1, {
          state: 'complete',
        }),
        undefined,
        'the replaced attempt cannot finish the run',
      );
      let claimed = await claimAutomationRunCommit(dbAdapter, run.id, 2);
      assert.strictEqual(claimed?.attempt, 2, 'the retry commits');
    });

    test('a retry after a commit finishes without running the script again', async function (assert) {
      let run = await startedRun(1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      await recordAutomationRunCommitted(dbAdapter, run.id);

      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'committed');
      assert.strictEqual(
        await claimAutomationRunCommit(dbAdapter, run.id, 2),
        undefined,
        'the retry cannot commit again',
      );
      let finished = await finishAutomationRun(dbAdapter, run.id, 2, {
        state: 'complete',
      });
      assert.strictEqual(finished?.state, 'complete');
    });

    test('a retry after a claimed commit that never landed finishes as an error', async function (assert) {
      let run = await startedRun(1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);

      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'commit-interrupted');
      assert.strictEqual(
        await finishAutomationRun(dbAdapter, run.id, 2, {
          state: 'complete',
        }),
        undefined,
        'the run cannot read complete while its commit is unaccounted for',
      );
      let finished = await finishAutomationRun(dbAdapter, run.id, 2, {
        state: 'error',
        reason: 'commit-interrupted',
      });
      assert.strictEqual(finished?.state, 'error');
      assert.strictEqual(finished?.errorReason, 'commit-interrupted');
    });

    test('the batch of a replaced attempt is still recorded as landed', async function (assert) {
      let run = await startedRun(1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      await startAutomationRunAttempt(dbAdapter, run.id, 2);
      let committed = await recordAutomationRunCommitted(dbAdapter, run.id);
      assert.ok(committed?.committedAt);
      assert.strictEqual(
        await recordAutomationRunCommitted(dbAdapter, run.id),
        undefined,
        'a commit is recorded once',
      );
    });

    test('a replaced attempt whose batch lands after the run errored makes the run complete', async function (assert) {
      let run = await startedRun(1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'commit-interrupted');
      await finishAutomationRun(dbAdapter, run.id, 2, {
        state: 'error',
        reason: 'commit-interrupted',
      });

      let landed = await recordAutomationRunCommitted(dbAdapter, run.id);
      assert.strictEqual(landed?.state, 'complete');
      assert.ok(landed?.committedAt);
      assert.strictEqual(landed?.errorReason, null);
      assert.strictEqual(landed?.errorMessage, null);
      assert.ok(landed?.finishedAt, 'the run keeps the time it finished');
    });

    test('a claimed batch that lands after the run was abandoned makes the run complete', async function (assert) {
      let run = await startedRun(1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      let abandoned = await abandonAutomationRun(dbAdapter, run.id, 'job-gone');
      assert.strictEqual(abandoned?.state, 'error');

      let landed = await recordAutomationRunCommitted(dbAdapter, run.id);
      assert.strictEqual(landed?.state, 'complete');
      assert.strictEqual(landed?.errorReason, null);
    });

    test('an errored run that never claimed a commit cannot be recorded as committed', async function (assert) {
      let run = await startedRun(1);
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'script-error',
      });
      assert.strictEqual(
        await recordAutomationRunCommitted(dbAdapter, run.id),
        undefined,
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'error',
      );
    });

    test("a run's step follows its row: admission, then the script, then the commit", async function (assert) {
      let run = await newRun();
      assert.strictEqual(
        automationRunStep(run),
        null,
        'a pending run has none',
      );
      let started = await startedRun();
      assert.strictEqual(automationRunStep(started), 'admission');
      let admitted = await recordAutomationRunAdmitted(
        dbAdapter,
        run.id,
        1,
        null,
      );
      assert.strictEqual(automationRunStep(admitted!), 'script');
      let claimed = await claimAutomationRunCommit(dbAdapter, run.id, 1);
      assert.strictEqual(automationRunStep(claimed!), 'commit');
      await recordAutomationRunCommitted(dbAdapter, run.id);
      let finished = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'complete',
      });
      assert.strictEqual(
        automationRunStep(finished!),
        'commit',
        'an ended run keeps the step it got to',
      );
    });

    test('a run whose script ended is at its commit before it claims one, and stays there when a realm refuses it', async function (assert) {
      let run = await startedRun(1);
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, null);
      let ended = await recordAutomationRunScriptEnded(dbAdapter, run.id, 1);
      assert.ok(ended?.scriptEndedAt, "the script's end is recorded");
      assert.strictEqual(ended?.commitStartedAt, null, 'nothing is claimed');
      assert.strictEqual(automationRunStep(ended!), 'commit');
      let refused = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'commit-refused',
      });
      assert.strictEqual(
        automationRunStep(refused!),
        'commit',
        'a commit refused before its claim ends the run at the commit',
      );
      assert.strictEqual(refused?.scriptEndedAt, ended?.scriptEndedAt);
    });

    test("only the attempt that owns a running run records its script's end, and not once the commit is claimed", async function (assert) {
      let run = await startedRun(2);
      assert.strictEqual(
        await recordAutomationRunScriptEnded(dbAdapter, run.id, 1),
        undefined,
        'a replaced attempt is refused',
      );
      await claimAutomationRunCommit(dbAdapter, run.id, 2);
      assert.strictEqual(
        await recordAutomationRunScriptEnded(dbAdapter, run.id, 2),
        undefined,
        'a claimed commit is refused',
      );
    });

    test('an attempt that runs the script again clears when the script ended', async function (assert) {
      let run = await startedRun(1);
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, null);
      await recordAutomationRunScriptEnded(dbAdapter, run.id, 1);
      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'run');
      let taken = (retry as { run: AutomationRun }).run;
      assert.strictEqual(taken.scriptEndedAt, null);
      assert.strictEqual(automationRunStep(taken), 'admission');
    });

    test('a run held back to waiting before its commit is claimed forgets when its script ended', async function (assert) {
      let run = await startedRun(1);
      // A run that has waited on a batch, on its last pass: its wait kept
      // the job input its next pass starts from.
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [run.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
        { bind: [run.id] },
      );
      await recordAutomationRunScriptEnded(dbAdapter, run.id, 1);
      let [held] = await holdWaitedAutomationRuns(
        dbAdapterQuerier(dbAdapter),
        AUTOMATION,
      );
      assert.strictEqual(held?.state, 'waiting');
      assert.strictEqual(
        held?.scriptEndedAt,
        null,
        'its next pass runs the script again',
      );
      assert.strictEqual(automationRunStep(held!), 'script');
    });

    test('a refusal puts a run that has waited on a batch back to waiting, and the tab time its pass took counts toward its passes', async function (assert) {
      let run = await startedRun(2);
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [run.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
        { bind: [run.id] },
      );
      assert.strictEqual(
        await holdWaitedAutomationRunOnRefusal(dbAdapter, run.id, 1, {
          reason: 'not-a-direct-writer',
          message: 'refused',
        }),
        undefined,
        'a replaced attempt is refused',
      );
      let held = await holdWaitedAutomationRunOnRefusal(dbAdapter, run.id, 2, {
        reason: 'not-a-direct-writer',
        message: 'refused',
      });
      assert.deepEqual(
        [held?.state, held?.overlayBaseAttempt, held?.passesTabMs],
        ['waiting', 1, 0],
      );
      // The pass's tab answers once the run is held.
      await addAutomationRunTabTime(dbAdapter, run.id, 4_000);
      let after = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [after?.prerenderTabMs, after?.passesTabMs],
        [4_000, 4_000],
        'its next pass gets what is left of its time limit',
      );

      let first = await newRun(`${SLOT}-another`);
      await startAutomationRunAttempt(dbAdapter, first.id, 1);
      assert.strictEqual(
        await holdWaitedAutomationRunOnRefusal(dbAdapter, first.id, 1, {
          reason: 'not-a-direct-writer',
          message: 'refused',
        }),
        undefined,
        'a run that never waited on a batch is not held',
      );
      // A first pass that has submitted its batch keeps the batch's base
      // while it still runs, but hasn't waited yet.
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [first.id] },
      );
      assert.strictEqual(
        await holdWaitedAutomationRunOnRefusal(dbAdapter, first.id, 1, {
          reason: 'not-a-direct-writer',
          message: 'refused',
        }),
        undefined,
        'a first pass that kept its batch’s base is not held',
      );
      await addAutomationRunTabTime(dbAdapter, first.id, 4_000);
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, first.id))?.passesTabMs,
        0,
        'a running run’s tab time counts toward its passes only once it waits',
      );
    });

    test('a refusal ends a run that has waited on a batch once its pass has sent a call out of the realm, which its next pass would send again', async function (assert) {
      let run = await startedRun(1);
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [run.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
        { bind: [run.id] },
      );
      assert.false(
        (await getAutomationRun(dbAdapter, run.id))?.passSentOut,
        'nothing is sent yet',
      );
      let counted = await countAutomationRunCall(
        dbAdapter,
        run.id,
        1,
        'callApiCalls',
        10,
      );
      assert.strictEqual(counted.kind, 'counted');
      assert.true(
        (await getAutomationRun(dbAdapter, run.id))?.passSentOut,
        'a counted call marks the pass as having sent one',
      );
      assert.strictEqual(
        await holdWaitedAutomationRunOnRefusal(dbAdapter, run.id, 1, {
          reason: 'not-a-direct-writer',
          message: 'refused',
        }),
        undefined,
        'a pass that has sent a call is not held',
      );
      let stopped = await stopAutomationRunNotADirectWriter(
        dbAdapter,
        run.id,
        1,
      );
      assert.deepEqual(
        [stopped?.state, stopped?.errorReason],
        ['error', 'not-a-direct-writer'],
        'the run ends instead',
      );

      let resolving = await newRun(`${SLOT}-resolving`);
      await startAutomationRunAttempt(dbAdapter, resolving.id, 1);
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [resolving.id] },
      );
      await dbAdapter.execute(
        `INSERT INTO automation_run_journals (run_id, entries, chars, job_input) VALUES ($1, '[]'::jsonb, 0, '{}'::jsonb)`,
        { bind: [resolving.id] },
      );
      let [beforeSending] = await holdWaitedAutomationRuns(
        dbAdapterQuerier(dbAdapter),
        AUTOMATION,
        { runId: resolving.id },
      );
      assert.deepEqual(
        [beforeSending?.state, beforeSending?.passSentOut],
        ['waiting', false],
        'a pass that has sent nothing goes back to waiting',
      );
      await dbAdapter.execute(
        `UPDATE automation_runs SET state = 'running', attempt = 2 WHERE id = $1`,
        { bind: [resolving.id] },
      );
      await countAutomationRunCall(
        dbAdapter,
        resolving.id,
        2,
        'resolveCalls',
        10,
      );
      assert.deepEqual(
        await holdWaitedAutomationRuns(
          dbAdapterQuerier(dbAdapter),
          AUTOMATION,
          { runId: resolving.id },
        ),
        [],
        'a pass that has sent an AI request is not held, since its next pass would send it again',
      );
    });

    test('a run that has waited on a batch, with its next pass queued, is in its script', async function (assert) {
      let run = await startedRun(1);
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, null);
      await dbAdapter.execute(
        `UPDATE automation_runs SET overlay_base_attempt = 1 WHERE id = $1`,
        { bind: [run.id] },
      );
      await holdWaitedAutomationRuns(dbAdapterQuerier(dbAdapter), AUTOMATION);
      // The tick queues the run's next pass: the run is pending again, with
      // no admission, since a run that waits gives up its admission.
      await dbAdapter.execute(
        `UPDATE automation_runs SET state = 'pending', admitted_at = NULL WHERE id = $1`,
        { bind: [run.id] },
      );
      let queued = await getAutomationRun(dbAdapter, run.id);
      assert.strictEqual(queued?.state, 'pending');
      assert.strictEqual(automationRunStep(queued!), 'script');
      assert.strictEqual(
        automationRunStep({ ...queued!, overlayBaseAttempt: null }),
        'admission',
        'a pending run that never waited on a batch is not in its script',
      );
    });

    test('an attempt that takes a run whose commit was claimed keeps when its script ended', async function (assert) {
      let run = await startedRun(1);
      let ended = await recordAutomationRunScriptEnded(dbAdapter, run.id, 1);
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'commit-interrupted');
      assert.strictEqual(
        (retry as { run: AutomationRun }).run.scriptEndedAt,
        ended?.scriptEndedAt,
      );
    });

    test('an attempt that takes a run over admits it again', async function (assert) {
      let run = await startedRun(1);
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, null);
      let retry = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(retry.kind, 'run');
      let taken = (retry as { run: AutomationRun }).run;
      assert.strictEqual(taken.admittedAt, null, 'the admission is cleared');
      assert.strictEqual(automationRunStep(taken), 'admission');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.admittedAt,
        null,
        'on the row too',
      );
    });

    test("a run's job event names the run, its automation, state, step and last milestone, and no person", async function (assert) {
      let virtualNetwork = { toURLHref: (id: string) => String(id) };
      let run = await newRun();
      assert.deepEqual(await readJobEvent(dbAdapter, run.id, virtualNetwork), {
        eventName: 'job',
        runId: run.id,
        automation: AUTOMATION,
        state: 'pending',
        step: null,
        milestone: null,
        realmURL: REALM,
      });
      await startAutomationRunAttempt(dbAdapter, run.id, 1);
      await recordAutomationRunAdmitted(dbAdapter, run.id, 1, null);
      await dbAdapter.execute(
        `INSERT INTO automation_run_milestones (run_id, position, name, started_at) VALUES ($1, 0, 'Fetch', now()), ($1, 1, 'Write', now())`,
        { bind: [run.id] },
      );
      let event = await readJobEvent(dbAdapter, run.id, virtualNetwork);
      assert.strictEqual(event?.state, 'running');
      assert.strictEqual(event?.step, 'script');
      assert.strictEqual(event?.milestone, 'Write', 'the last one reached');
      assert.notOk(
        JSON.stringify(event).includes(PAYER),
        'who the run acts as is not in it',
      );
      assert.strictEqual(
        await readJobEvent(dbAdapter, randomUUID(), virtualNetwork),
        undefined,
        'no run, no event',
      );
    });

    test('a pending run can be canceled, and then never starts', async function (assert) {
      let run = await newRun();
      let canceled = await cancelAutomationRun(dbAdapter, run.id, PAYER);
      assert.strictEqual(canceled?.state, 'canceled');
      assert.strictEqual(canceled?.canceledBy, PAYER);
      assert.ok(canceled?.finishedAt);
      let start = await startAutomationRunAttempt(dbAdapter, run.id, 1);
      assert.strictEqual(start.kind, 'over');
    });

    test('a running run canceled before its commit cannot commit', async function (assert) {
      let run = await startedRun();
      let canceled = await cancelAutomationRun(
        dbAdapter,
        run.id,
        '@admin:localhost',
      );
      assert.strictEqual(canceled?.state, 'canceled');
      assert.strictEqual(
        await claimAutomationRunCommit(dbAdapter, run.id, 1),
        undefined,
      );
      assert.strictEqual(
        await finishAutomationRun(dbAdapter, run.id, 1, {
          state: 'complete',
        }),
        undefined,
        'a canceled run stays canceled',
      );
    });

    test('a run whose commit was claimed cannot be canceled', async function (assert) {
      let run = await startedRun();
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      assert.strictEqual(
        await cancelAutomationRun(dbAdapter, run.id, PAYER),
        undefined,
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.state,
        'running',
      );
    });

    test('a finished run is over for every later attempt', async function (assert) {
      let run = await startedRun();
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'error',
        reason: 'timed-out',
      });
      let start = await startAutomationRunAttempt(dbAdapter, run.id, 2);
      assert.strictEqual(start.kind, 'over');
      if (start.kind === 'over') {
        assert.strictEqual(start.run.state, 'error');
        assert.strictEqual(start.run.attempt, 1);
      }
      assert.strictEqual(
        await cancelAutomationRun(dbAdapter, run.id, PAYER),
        undefined,
        'a finished run cannot be canceled',
      );
    });

    test('an attempt at a run that does not exist finds nothing', async function (assert) {
      let start = await startAutomationRunAttempt(dbAdapter, randomUUID(), 1);
      assert.strictEqual(start.kind, 'missing');
    });

    test('an attempt older than the owner that starts late is superseded', async function (assert) {
      let run = await startedRun(1);
      await startAutomationRunAttempt(dbAdapter, run.id, 2);
      let late = await startAutomationRunAttempt(dbAdapter, run.id, 1);
      assert.strictEqual(late.kind, 'superseded');
      assert.strictEqual(
        'run' in late ? late.run.attempt : undefined,
        2,
        'the newer attempt keeps the run',
      );
      let claimed = await claimAutomationRunCommit(dbAdapter, run.id, 2);
      assert.strictEqual(claimed?.attempt, 2, 'the newer attempt commits');
    });

    test('a run whose commit landed cannot finish as an error', async function (assert) {
      let run = await startedRun();
      await claimAutomationRunCommit(dbAdapter, run.id, 1);
      await recordAutomationRunCommitted(dbAdapter, run.id);
      assert.strictEqual(
        await finishAutomationRun(dbAdapter, run.id, 1, {
          state: 'error',
          reason: 'script-error',
        }),
        undefined,
      );
      let finished = await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'complete',
      });
      assert.strictEqual(finished?.state, 'complete');
    });

    test('abandoning a run whose job is gone finishes it whoever owned it', async function (assert) {
      let uncommitted = await startedRun();
      let abandoned = await abandonAutomationRun(
        dbAdapter,
        uncommitted.id,
        'job-lost',
      );
      assert.strictEqual(abandoned?.state, 'error');
      assert.strictEqual(abandoned?.errorReason, 'job-lost');
      assert.ok(abandoned?.finishedAt);
      assert.strictEqual(
        await abandonAutomationRun(dbAdapter, uncommitted.id, 'job-lost'),
        undefined,
        'a finished run is left as it is',
      );

      let landed = await newRun('2026-11-11T05:30:00.000Z');
      await startAutomationRunAttempt(dbAdapter, landed.id, 1);
      await claimAutomationRunCommit(dbAdapter, landed.id, 1);
      await recordAutomationRunCommitted(dbAdapter, landed.id);
      let completed = await abandonAutomationRun(
        dbAdapter,
        landed.id,
        'job-lost',
      );
      assert.strictEqual(
        completed?.state,
        'complete',
        'a landed commit completes',
      );
      assert.strictEqual(completed?.errorReason, null);

      let claimed = await newRun('2026-11-12T05:30:00.000Z');
      await startAutomationRunAttempt(dbAdapter, claimed.id, 1);
      await claimAutomationRunCommit(dbAdapter, claimed.id, 1);
      let interrupted = await abandonAutomationRun(
        dbAdapter,
        claimed.id,
        'job-lost',
      );
      assert.strictEqual(
        interrupted?.state,
        'error',
        'a claimed commit that never landed is an error',
      );
    });

    test('deleting a realm removes its runs, so a realm made at the same URL starts afresh', async function (assert) {
      let run = await startedRun();
      await finishAutomationRun(dbAdapter, run.id, 1, { state: 'complete' });
      await removeRealmDatabaseArtifacts({
        dbAdapter,
        realmURL: REALM,
        virtualNetwork: new VirtualNetwork(),
      });
      assert.strictEqual(await getAutomationRun(dbAdapter, run.id), undefined);
      let again = await newRun();
      assert.notStrictEqual(again.id, run.id);
      assert.strictEqual(again.state, 'pending');
    });

    test('metered counts add up, in any state', async function (assert) {
      let run = await startedRun();
      await addAutomationRunCounts(dbAdapter, run.id, {
        callApiCalls: 2,
        callApiResponseBytes: 4096,
      });
      await addAutomationRunCounts(dbAdapter, run.id, {
        callApiCalls: 1,
        resolveCalls: 3,
        writes: 5,
      });
      await finishAutomationRun(dbAdapter, run.id, 1, {
        state: 'complete',
      });
      await addAutomationRunCounts(dbAdapter, run.id, { writes: 1 });
      let counted = await getAutomationRun(dbAdapter, run.id);
      assert.deepEqual(
        [
          counted?.callApiCalls,
          counted?.callApiResponseBytes,
          counted?.resolveCalls,
          counted?.writes,
        ],
        [3, 4096, 3, 6],
      );
      await assert.rejects(
        addAutomationRunCounts(dbAdapter, run.id, { writes: -1 }),
        /whole number/,
        'a count never shrinks',
      );
    });
  });
});
