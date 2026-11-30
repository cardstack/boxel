import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  automationInitiatedPriority,
  cancelAutomationRun,
  createAutomationRun,
  finishAutomationRun,
  param,
  startAutomationRunAttempt,
  recordAIBatch,
  getAutomationRun,
  insertPermissions,
  query,
  ri,
  rri,
  VirtualNetwork,
  type AutomationRun,
  type DBAdapter,
  type QueuePublisher,
} from '@cardstack/runtime-common';
import {
  checkAutomationCaps,
  getAutomation,
  pauseAfterRepeatedFailures,
  pauseAutomation,
  pauseForPayerLostAccess,
  pauseRealmAutomations,
  removeAutomation,
  resumeAutomation,
  switchOnAutomation,
  waitForKeyApproval,
  type AutomationRow,
} from '@cardstack/runtime-common/automations';
import type {
  AutomationCaps,
  AutomationDeclaration,
} from '@cardstack/runtime-common/automation-declaration';
import {
  tickAutomations,
  type AutomationDeclarationRead,
  type AutomationTickOutcome,
} from '@cardstack/runtime-common/automation-tick';
import {
  readRunLog,
  setRunLogLokiSink,
} from '@cardstack/runtime-common/automation-run-log';
import {
  setAutomationRunTelemetrySink,
  type AutomationRunEvent,
} from '@cardstack/runtime-common/automation-run-telemetry';
import {
  AUTOMATION_COMMAND,
  automationJobTimeoutSec,
} from '@cardstack/runtime-common/automation-run-command';
import { enqueueAutomationRunJob } from '@cardstack/runtime-common/jobs/run-command';
import {
  startDueAIBatchFollowUps,
  startResumedAIBatchFollowUps,
} from '@cardstack/runtime-common/ai-batch-follow-ups';
import { listUnsettledAIBatches } from '@cardstack/runtime-common/ai-batches';
import type {
  ChangedAutomation,
  ReportAutomationChange,
} from '@cardstack/runtime-common/automation-change-events';
import {
  insertIncomingWebhookRow,
  setupDB,
  setupSecretsKeyring,
} from './helpers/index.ts';
import type { PgAdapter } from '@cardstack/postgres';

const REALM_URL = 'http://127.0.0.1:4444/payroll/';
const REALM = ri(REALM_URL);
const AUTOMATION = rri(`${REALM_URL}Automation/hourly-sync`);
const OWNER = '@owner:localhost';

function at(iso: string): number {
  return Date.parse(iso) / 1000;
}

// Switched on a minute before the hour, so the hourly trigger's first slot is
// 12:00 UTC.
const SWITCHED_ON = at('2026-11-10T11:59:00Z');
const NOON = at('2026-11-10T12:00:00Z');
const NOON_SLOT = '2026-11-10T12:00:00.000Z';
const ONE = at('2026-11-10T13:00:00Z');

const CAPS: AutomationCaps = {
  callApiCalls: 20,
  responseBytes: 1_000_000,
  resolveCalls: 5,
  aiCredits: 100,
  writes: 50,
  seconds: 300,
  dailyCredits: 100,
  monthlyCredits: 2_000,
};

const HOURLY = {
  kind: 'cron' as const,
  label: 'hourly',
  expression: '0 * * * *',
  timeZone: 'UTC',
};

function declaration(
  overrides: Partial<AutomationDeclaration> = {},
): AutomationDeclaration {
  return {
    url: AUTOMATION,
    realmURL: REALM_URL,
    script: rri(`${REALM_URL}scripts/hourly-sync.js`),
    triggers: [HOURLY],
    operations: [],
    caps: CAPS,
    params: {},
    batchedAI: false,
    batchDeadlineMinutes: 60,
    ...overrides,
  };
}

interface QueuedRun {
  id: number;
  concurrencyGroup: string;
  priority: number;
  timeout: number;
  runAs: string;
  realmURL: string;
  command: string;
  dedupeKey: string;
  input: {
    runId: string;
    scheduledAt: string;
    dryRun: boolean;
    triggerKind?: string;
  };
}

module(basename(import.meta.filename), function (hooks) {
  setupSecretsKeyring(hooks);
  let dbAdapter: DBAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;
  // The card as the index holds it, which the tick reads.
  let card: AutomationDeclarationRead;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter, _publisher) => {
      dbAdapter = _dbAdapter;
      publisher = _publisher;
      virtualNetwork = new VirtualNetwork();
      card = { ok: true, declaration: declaration() };
      await insertPermissions(dbAdapter, new URL(REALM_URL), {
        [OWNER]: ['read', 'write', 'realm-owner'],
      });
    },
  });

  async function switchOn(
    triggers: AutomationDeclaration['triggers'] = [HOURLY],
  ): Promise<AutomationRow> {
    card = { ok: true, declaration: declaration({ triggers }) };
    let result = await switchOnAutomation(
      dbAdapter,
      {
        automationId: AUTOMATION,
        realm: REALM,
        user: OWNER,
        declaration: card.declaration,
      },
      { matrixServerName: 'localhost', virtualNetwork, now: SWITCHED_ON },
    );
    if (!result.ok) {
      throw new Error(`expected switch-on, got ${result.reason}`);
    }
    return result.automation;
  }

  async function tick(
    now: number,
    reportAutomationChange?: ReportAutomationChange,
  ): Promise<AutomationTickOutcome[]> {
    return await tickAutomations(dbAdapter, {
      queue: publisher,
      virtualNetwork,
      readDeclaration: async () => card,
      now,
      reportAutomationChange,
    });
  }

  async function row(): Promise<AutomationRow> {
    return (await getAutomation(dbAdapter, AUTOMATION))!;
  }

  async function runs(): Promise<AutomationRun[]> {
    let rows = await query(dbAdapter, [
      'SELECT id FROM automation_runs ORDER BY trigger, slot',
    ]);
    return await Promise.all(
      rows.map(async ({ id }) => (await getAutomationRun(dbAdapter, `${id}`))!),
    );
  }

  async function queuedRuns(): Promise<QueuedRun[]> {
    let rows = await query(dbAdapter, [
      `SELECT id, concurrency_group, priority, timeout, args FROM jobs WHERE job_type = 'run-command' ORDER BY id`,
    ]);
    return rows.map((r) => {
      let args = (
        typeof r.args === 'string' ? JSON.parse(r.args) : r.args
      ) as Record<string, any>;
      return {
        id: Number(r.id),
        concurrencyGroup: String(r.concurrency_group),
        priority: Number(r.priority),
        timeout: Number(r.timeout),
        runAs: args.runAs,
        realmURL: args.realmURL,
        command: args.command,
        dedupeKey: args.dedupeKey,
        input: args.commandInput,
      };
    });
  }

  function counts(automation: AutomationRow) {
    return Object.fromEntries(
      Object.entries(automation.triggerRuns).map(
        ([label, { runs, lastSlot }]) => [label, { runs, lastSlot }],
      ),
    );
  }

  test("a started run's enqueue is one telemetry event carrying its job, and its trigger line carries the job too", async function (assert) {
    await switchOn();
    let events: AutomationRunEvent[] = [];
    let lokiLines: string[] = [];
    setAutomationRunTelemetrySink((event) => events.push(event));
    setRunLogLokiSink((line) => lokiLines.push(line));
    try {
      await tick(NOON + 30);
    } finally {
      setAutomationRunTelemetrySink(undefined);
      setRunLogLokiSink(undefined);
    }
    let [run] = await runs();
    let [job] = await queuedRuns();
    assert.deepEqual(
      events.map((event) =>
        event.kind === 'enqueued'
          ? {
              kind: event.kind,
              automation: event.automation,
              run: event.run,
              job: event.job,
              trigger: event.trigger,
              triggerKind: event.triggerKind,
              scheduledAt: event.scheduledAt,
              lagged: event.scheduleLagMs >= 0,
            }
          : { kind: event.kind },
      ),
      [
        {
          kind: 'enqueued',
          automation: AUTOMATION,
          run: run.id,
          job: job.id,
          trigger: 'hourly',
          triggerKind: 'cron',
          scheduledAt: NOON_SLOT,
          lagged: true,
        },
      ],
      'one enqueued event for the run, naming its job',
    );
    assert.true(
      lokiLines.some((line) =>
        line.startsWith(
          `[automation-run-log] automation=${AUTOMATION} run=${run.id} job=${job.id} `,
        ),
      ),
      "the trigger's run log line carries the job the tick enqueued",
    );

    // Canceled before any worker claimed it, the run still names its job.
    let finished: AutomationRunEvent[] = [];
    setAutomationRunTelemetrySink((event) => finished.push(event));
    try {
      await cancelAutomationRun(dbAdapter, run.id, OWNER);
    } finally {
      setAutomationRunTelemetrySink(undefined);
    }
    assert.deepEqual(
      finished.map((event) => ({
        kind: event.kind,
        job: (event as { job?: number }).job,
      })),
      [{ kind: 'finished', job: job.id }],
      'a run canceled while pending names the job it was enqueued as',
    );
  });

  test('nothing is enqueued before a trigger comes due', async function (assert) {
    await switchOn();
    assert.deepEqual(await tick(NOON - 1), [], 'no automation is due');
    assert.deepEqual(await runs(), []);
    assert.deepEqual(await queuedRuns(), []);
  });

  test("a due trigger's run is made and enqueued as its payer, in its concurrency group, at the automation tier, with a timeout from its seconds cap", async function (assert) {
    await switchOn();
    let outcomes = await tick(NOON + 30);

    let [run] = await runs();
    assert.ok(run, 'a run is made');
    assert.strictEqual(run.trigger, 'hourly');
    assert.strictEqual(
      run.slot,
      NOON_SLOT,
      'its slot is the scheduled instant',
    );
    assert.strictEqual(run.actsAs, OWNER, 'it acts as the payer');
    assert.strictEqual(run.state, 'pending');

    let [job] = await queuedRuns();
    assert.deepEqual(job, {
      id: job.id,
      concurrencyGroup: `automation:${AUTOMATION}`,
      priority: automationInitiatedPriority,
      timeout: automationJobTimeoutSec(CAPS.seconds),
      runAs: OWNER,
      realmURL: REALM_URL,
      command: AUTOMATION_COMMAND,
      dedupeKey: `automation:${AUTOMATION}:hourly:${NOON_SLOT}`,
      input: { runId: run.id, scheduledAt: NOON_SLOT, dryRun: false },
    });

    assert.deepEqual(outcomes, [
      {
        kind: 'enqueued',
        automationId: AUTOMATION,
        triggers: [
          {
            kind: 'started',
            trigger: 'hourly',
            slot: NOON_SLOT,
            runId: run.id,
            jobId: job.id,
          },
        ],
        state: 'active',
        nextRun: ONE,
      },
    ]);

    let automation = await row();
    assert.deepEqual(counts(automation), {
      hourly: { runs: 1, lastSlot: NOON },
    });
    assert.strictEqual(automation.nextRun, ONE, 'the next run moves on');
    assert.ok(automation.lastEnqueuedAt, 'the enqueue is recorded');

    let log = await readRunLog(dbAdapter, run.id);
    assert.deepEqual(
      log?.lines.map(({ kind, source, message }) => ({
        kind,
        source,
        message,
      })),
      [
        {
          kind: 'trigger',
          source: 'platform',
          message: `The hourly trigger started this run for ${NOON_SLOT}`,
        },
      ],
      "the run's log says which trigger started it",
    );
  });

  test('a due automation is enqueued once across two ticks', async function (assert) {
    await switchOn();
    await tick(NOON + 30);
    let second = await tick(NOON + 90);
    assert.deepEqual(second, [], 'the second tick finds nothing due');
    assert.strictEqual((await runs()).length, 1, 'one run');
    assert.strictEqual((await queuedRuns()).length, 1, 'one job');
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
    });
  });

  test('two ticks at once enqueue a due automation once', async function (assert) {
    await switchOn();
    let [a, b] = await Promise.all([tick(NOON + 30), tick(NOON + 30)]);
    assert.strictEqual(
      a.length + b.length,
      1,
      'one tick claims the automation; the other skips it or finds it handled',
    );
    assert.strictEqual((await runs()).length, 1, 'one run');
    assert.strictEqual((await queuedRuns()).length, 1, 'one job');
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
    });
  });

  test('two triggers due at once start two runs, one after the other in the automation’s concurrency group', async function (assert) {
    await switchOn([
      HOURLY,
      {
        kind: 'cron',
        label: 'noon',
        expression: '0 12 * * *',
        timeZone: 'UTC',
      },
    ]);
    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind, trigger, slot }) => ({
            kind,
            trigger,
            slot,
          }))
        : outcome,
      [
        { kind: 'started', trigger: 'hourly', slot: NOON_SLOT },
        { kind: 'started', trigger: 'noon', slot: NOON_SLOT },
      ],
      'each trigger starts its own run',
    );
    let made = await runs();
    assert.deepEqual(
      made.map(({ trigger, slot }) => ({ trigger, slot })),
      [
        { trigger: 'hourly', slot: NOON_SLOT },
        { trigger: 'noon', slot: NOON_SLOT },
      ],
    );
    let jobs = await queuedRuns();
    assert.strictEqual(jobs.length, 2, 'two jobs');
    assert.deepEqual(
      jobs.map(({ concurrencyGroup }) => concurrencyGroup),
      [`automation:${AUTOMATION}`, `automation:${AUTOMATION}`],
      'both jobs are in the automation’s concurrency group, so the queue runs one after the other',
    );
    assert.notStrictEqual(
      jobs[0].dedupeKey,
      jobs[1].dedupeKey,
      'their keys differ by trigger',
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
      noon: { runs: 1, lastSlot: NOON },
    });
  });

  test('a slot that comes due while a run is still pending joins it, and its trigger’s run count stays as it was', async function (assert) {
    await switchOn();
    await tick(NOON + 30);
    let [pending] = await runs();

    // The noon run is still waiting for a worker when 13:00 comes due.
    let [outcome] = await tick(ONE + 30);
    assert.deepEqual(outcome, {
      kind: 'enqueued',
      automationId: AUTOMATION,
      triggers: [
        {
          kind: 'skipped',
          trigger: 'hourly',
          slot: '2026-11-10T13:00:00.000Z',
          joinedRunId: pending.id,
        },
      ],
      state: 'active',
      nextRun: at('2026-11-10T14:00:00Z'),
    });
    assert.strictEqual((await runs()).length, 1, 'no run is made');
    assert.strictEqual((await queuedRuns()).length, 1, 'no job is enqueued');
    assert.deepEqual(
      counts(await row()),
      { hourly: { runs: 1, lastSlot: ONE } },
      'the skipped slot moves the cursor and is not counted',
    );
    let log = await readRunLog(dbAdapter, pending.id);
    assert.deepEqual(
      log?.lines.map(({ kind, message, data }) => ({ kind, message, data })),
      [
        {
          kind: 'trigger',
          message: `The hourly trigger started this run for ${NOON_SLOT}`,
          data: { trigger: 'hourly', slot: NOON_SLOT },
        },
        {
          kind: 'trigger',
          message:
            "The hourly trigger's 2026-11-10T13:00:00.000Z slot joined this run, which was still pending",
          data: {
            trigger: 'hourly',
            slot: '2026-11-10T13:00:00.000Z',
            skipped: true,
          },
        },
      ],
      "the pending run's log names the slot that joined it",
    );
  });

  test('a run that has started is not joined: the next slot starts its own run', async function (assert) {
    await switchOn();
    await tick(NOON + 30);
    let [first] = await runs();
    await query(dbAdapter, [
      `UPDATE automation_runs SET state = 'running', started_at = now() WHERE id = '${first.id}'`,
    ]);
    await tick(ONE + 30);
    assert.deepEqual(
      (await runs()).map(({ slot, state }) => ({ slot, state })),
      [
        { slot: NOON_SLOT, state: 'running' },
        { slot: '2026-11-10T13:00:00.000Z', state: 'pending' },
      ],
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 2, lastSlot: ONE },
    });
  });

  test('a tick that stopped after enqueueing and before advancing the row is finished by the next tick, with the same run and job', async function (assert) {
    await switchOn();
    // What a tick writes before it advances the row.
    let run = await createAutomationRun(dbAdapter, {
      automationId: AUTOMATION,
      realm: REALM,
      trigger: 'hourly',
      slot: NOON_SLOT,
      actsAs: OWNER,
    });
    let job = await enqueueAutomationRunJob(publisher, {
      automationId: AUTOMATION,
      realmURL: REALM_URL,
      actsAs: OWNER,
      trigger: 'hourly',
      slot: NOON_SLOT,
      secondsCap: CAPS.seconds,
      input: { runId: run.id, scheduledAt: NOON_SLOT, dryRun: false },
    });

    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued' ? outcome.triggers : outcome,
      [
        {
          kind: 'started',
          trigger: 'hourly',
          slot: NOON_SLOT,
          runId: run.id,
          jobId: job.id,
        },
      ],
      'the pending run for this very slot is the run the trigger starts, not one it joins',
    );
    assert.strictEqual((await runs()).length, 1, 'one run');
    assert.strictEqual((await queuedRuns()).length, 1, 'one job');
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
    });
  });

  // What a tick writes for a trigger's slot before it advances the row.
  async function writtenBeforeAdvance(trigger: string, slot: string) {
    let run = await createAutomationRun(dbAdapter, {
      automationId: AUTOMATION,
      realm: REALM,
      trigger,
      slot,
      actsAs: OWNER,
    });
    let job = await enqueueAutomationRunJob(publisher, {
      automationId: AUTOMATION,
      realmURL: REALM_URL,
      actsAs: OWNER,
      trigger,
      slot,
      secondsCap: CAPS.seconds,
      input: { runId: run.id, scheduledAt: slot, dryRun: false },
    });
    return { run, job };
  }

  const NOON_DAILY = {
    kind: 'cron' as const,
    label: 'noon',
    expression: '0 12 * * *',
    timeZone: 'UTC',
  };

  test("a tick that stopped after writing two triggers' runs is finished by the next tick, which counts each run once", async function (assert) {
    await switchOn([HOURLY, NOON_DAILY]);
    let hourly = await writtenBeforeAdvance('hourly', NOON_SLOT);
    let noon = await writtenBeforeAdvance('noon', NOON_SLOT);

    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind, trigger, ...rest }) => ({
            kind,
            trigger,
            runId: 'runId' in rest ? rest.runId : undefined,
          }))
        : outcome,
      [
        { kind: 'started', trigger: 'hourly', runId: hourly.run.id },
        { kind: 'started', trigger: 'noon', runId: noon.run.id },
      ],
      'both runs are adopted as started; neither is reported as joining the other',
    );
    assert.strictEqual((await runs()).length, 2, 'two runs');
    assert.strictEqual((await queuedRuns()).length, 2, 'two jobs');
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
      noon: { runs: 1, lastSlot: NOON },
    });
  });

  test("a tick that stopped after writing one of two triggers' runs is finished by the next tick, which starts the other trigger's own run", async function (assert) {
    await switchOn([HOURLY, NOON_DAILY]);
    let hourly = await writtenBeforeAdvance('hourly', NOON_SLOT);

    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind, trigger }) => ({ kind, trigger }))
        : outcome,
      [
        { kind: 'started', trigger: 'hourly' },
        { kind: 'started', trigger: 'noon' },
      ],
    );
    let made = await runs();
    assert.deepEqual(
      made.map(({ id, trigger, slot }) => ({ id, trigger, slot })),
      [
        { id: hourly.run.id, trigger: 'hourly', slot: NOON_SLOT },
        { id: made[1].id, trigger: 'noon', slot: NOON_SLOT },
      ],
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
      noon: { runs: 1, lastSlot: NOON },
    });
  });

  test('a run left by a stopped tick is counted, and a later slot joins it while it is still pending', async function (assert) {
    await switchOn();
    let noon = await writtenBeforeAdvance('hourly', NOON_SLOT);

    let [outcome] = await tick(ONE + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind, slot }) => ({ kind, slot }))
        : outcome,
      [
        { kind: 'started', slot: NOON_SLOT },
        { kind: 'skipped', slot: '2026-11-10T13:00:00.000Z' },
      ],
    );
    assert.deepEqual(
      (await runs()).map(({ id }) => id),
      [noon.run.id],
      'no other run is made',
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: ONE },
    });
  });

  test('a pending Preview or Run now is never joined: a due slot starts its own run', async function (assert) {
    await switchOn();
    await createAutomationRun(dbAdapter, {
      automationId: AUTOMATION,
      realm: REALM,
      trigger: 'manual',
      slot: 'a-click',
      actsAs: '@someone-else:localhost',
    });
    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind }) => kind)
        : outcome,
      ['started'],
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: NOON },
    });
  });

  test('a tick skips an automation another tick holds, without waiting for it', async function (assert) {
    assert.timeout(30_000);
    await switchOn();
    let outcomes: AutomationTickOutcome[] | undefined;
    await dbAdapter.withTransaction(async (txQuery) => {
      await txQuery([
        `SELECT automation_id FROM automations WHERE automation_id = '${AUTOMATION}' FOR UPDATE`,
      ]);
      outcomes = await tick(NOON + 30);
    });
    assert.deepEqual(outcomes, [], 'the held automation is skipped');
    assert.deepEqual(await runs(), [], 'no run is made');
    assert.deepEqual(await queuedRuns(), [], 'no job is enqueued');
    assert.strictEqual(
      (await row()).nextRun,
      NOON,
      'the automation stays due for the next tick',
    );
  });

  test('`count` stops a trigger: its last run makes the automation done', async function (assert) {
    await switchOn([{ ...HOURLY, count: 2 }]);
    await tick(NOON + 30);
    await query(dbAdapter, [
      `UPDATE automation_runs SET state = 'complete', finished_at = now()`,
    ]);
    let [outcome] = await tick(ONE + 30);
    assert.strictEqual(outcome.kind, 'enqueued');
    let automation = await row();
    assert.deepEqual(counts(automation), {
      hourly: { runs: 2, lastSlot: ONE },
    });
    assert.strictEqual(automation.state, 'done', 'every trigger is spent');
    assert.strictEqual(automation.nextRun, null, 'no next run is left');
    assert.false(
      automation.triggerRuns.hourly.live,
      'the trigger is recorded as not live',
    );

    assert.deepEqual(
      await tick(at('2026-11-10T14:00:30Z')),
      [],
      'a done automation is not due',
    );
    assert.strictEqual((await runs()).length, 2, 'two runs in all');
  });

  test('a tick that makes an automation done reports the automation, and a tick that leaves its state reports nothing', async function (assert) {
    await switchOn([{ ...HOURLY, count: 2 }]);
    let reported: ChangedAutomation[] = [];
    let report: ReportAutomationChange = async (automation) => {
      reported.push(automation);
    };
    await tick(NOON + 30, report);
    assert.deepEqual(
      reported,
      [],
      'the first run leaves the automation active',
    );
    await query(dbAdapter, [
      `UPDATE automation_runs SET state = 'complete', finished_at = now()`,
    ]);
    await tick(ONE + 30, report);
    assert.strictEqual((await row()).state, 'done');
    assert.deepEqual(
      reported.map(({ automationId, realm }) => [automationId, realm]),
      [[AUTOMATION, REALM]],
      'the last run makes it done, which is reported',
    );
  });

  test('a tick whose due slot joins a pending run reports the automation, since its next run moved with no run to announce it', async function (assert) {
    await switchOn();
    let reported: string[] = [];
    let report: ReportAutomationChange = async ({ automationId }) => {
      reported.push(automationId);
    };
    await tick(NOON + 30, report);
    assert.deepEqual(
      reported,
      [],
      'the tick that starts a run leaves it to the run',
    );
    // The noon run is still pending, so the 13:00 slot joins it.
    let [outcome] = await tick(ONE + 30, report);
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind }) => kind)
        : outcome.kind,
      ['skipped'],
    );
    assert.strictEqual((await row()).nextRun, at('2026-11-10T14:00:00Z'));
    assert.deepEqual(reported, [AUTOMATION]);
  });

  test('`until` stops a trigger: no slot after it runs', async function (assert) {
    await insertIncomingWebhookRow(dbAdapter as PgAdapter, {
      username: OWNER,
      webhookPath: 'hooks/push',
      signingSecret: 'owner-secret',
    });
    await switchOn([
      { ...HOURLY, until: at('2026-11-10T13:30:00Z') },
      { kind: 'webhook', label: 'push', webhookPath: 'hooks/push' },
    ]);
    await tick(NOON + 30);
    await query(dbAdapter, [
      `UPDATE automation_runs SET state = 'complete', finished_at = now()`,
    ]);
    await tick(ONE + 30);
    let automation = await row();
    assert.deepEqual(counts(automation), {
      hourly: { runs: 2, lastSlot: ONE },
      push: { runs: 0, lastSlot: undefined },
    });
    assert.strictEqual(
      automation.nextRun,
      null,
      'the 14:00 slot is past `until`',
    );
    assert.strictEqual(
      automation.state,
      'active',
      'a webhook trigger keeps the automation from being done',
    );
    assert.deepEqual(await tick(at('2026-11-10T14:00:30Z')), []);
    assert.strictEqual((await runs()).length, 2);
  });

  test('a one-time trigger runs once', async function (assert) {
    await switchOn([
      { kind: 'once', label: 'backfill', at: NOON, timeZone: 'UTC' },
    ]);
    await tick(NOON + 30);
    let automation = await row();
    assert.deepEqual(counts(automation), {
      backfill: { runs: 1, lastSlot: NOON },
    });
    assert.strictEqual(automation.state, 'done');
    assert.strictEqual((await runs()).length, 1);
  });

  test('after an outage, a trigger owes one make-up run at its latest missed slot', async function (assert) {
    await switchOn();
    let [outcome] = await tick(at('2026-11-10T15:20:00Z'));
    assert.deepEqual(
      outcome.kind === 'enqueued'
        ? outcome.triggers.map(({ kind, slot }) => ({ kind, slot }))
        : outcome,
      [{ kind: 'started', slot: '2026-11-10T15:00:00.000Z' }],
    );
    assert.deepEqual(counts(await row()), {
      hourly: { runs: 1, lastSlot: at('2026-11-10T15:00:00Z') },
    });
    assert.strictEqual((await row()).nextRun, at('2026-11-10T16:00:00Z'));
  });

  test("the tick keeps each trigger's timing record, so a later edit to the trigger is still noticed", async function (assert) {
    let before = await switchOn();
    await tick(NOON + 30);
    let after = await row();
    assert.strictEqual(
      after.triggerRuns.hourly.timing,
      before.triggerRuns.hourly.timing,
      'the timing switch-on recorded is kept',
    );
    assert.true(after.triggerRuns.hourly.live);
  });

  test('a card edit the index hook has not applied yet moves the edited trigger’s cursor, so a slot from before the edit does not run', async function (assert) {
    await switchOn();
    // The card now runs at half past instead; 12:30 came due before the
    // row followed the edit.
    card = {
      ok: true,
      declaration: declaration({
        triggers: [{ ...HOURLY, expression: '30 * * * *' }],
      }),
    };
    let [outcome] = await tick(at('2026-11-10T12:30:30Z'));
    assert.deepEqual(outcome, {
      kind: 'not-due',
      automationId: AUTOMATION,
      state: 'active',
      nextRun: at('2026-11-10T13:30:00Z'),
    });
    assert.deepEqual(await runs(), []);
    assert.strictEqual(
      (await row()).triggerRuns.hourly.since,
      at('2026-11-10T12:30:30Z'),
    );
  });

  test('a card with nothing indexed to read leaves the row due and unchanged', async function (assert) {
    let before = await switchOn();
    card = {
      ok: false,
      message: 'the automation card has no indexed document',
    };
    let outcomes = await tick(NOON + 30);
    assert.deepEqual(outcomes, [
      {
        kind: 'unreadable',
        automationId: AUTOMATION,
        message: 'the automation card has no indexed document',
        paused: false,
      },
    ]);
    assert.deepEqual(await runs(), []);
    let after = await row();
    assert.strictEqual(after.state, 'active');
    assert.strictEqual(after.nextRun, before.nextRun);
    assert.deepEqual(after.triggerRuns, before.triggerRuns);
  });

  test('a card that indexed but does not read as a declaration pauses the automation with the problems, and reports it', async function (assert) {
    await switchOn();
    let problems = [
      {
        code: 'cron-too-frequent' as const,
        path: 'triggers.0.expression',
        message:
          '"58,1 0,23 * * *" can fire twice 3 minutes apart, and Boxel runs an automation\'s cron trigger at most once every 5 minutes',
      },
    ];
    card = { ok: false, message: 'too frequent', problems };
    let reported: ChangedAutomation[] = [];
    let outcomes = await tick(NOON + 30, async (automation) => {
      reported.push(automation);
    });
    assert.deepEqual(outcomes, [
      {
        kind: 'unreadable',
        automationId: AUTOMATION,
        message: 'too frequent',
        paused: true,
      },
    ]);
    assert.deepEqual(await runs(), [], 'nothing is enqueued');
    let after = await row();
    assert.strictEqual(after.state, 'paused');
    assert.strictEqual(after.pauseReason, 'invalid-declaration');
    assert.deepEqual(after.pauseProblems, problems);
    assert.deepEqual(
      reported.map(({ automationId }) => automationId),
      [AUTOMATION],
      'the pause is reported, so the automation event fires',
    );
    assert.deepEqual(
      await tick(NOON + 90),
      [],
      'a paused automation is not due',
    );
  });

  test('a card fixed before the tick re-reads it under the lock does not pause the automation', async function (assert) {
    await switchOn();
    let reads = 0;
    let outcomes = await tickAutomations(dbAdapter, {
      queue: publisher,
      virtualNetwork,
      now: NOON + 30,
      readDeclaration: async () =>
        reads++ === 0
          ? {
              ok: false,
              message: 'too frequent',
              problems: [
                {
                  code: 'cron-too-frequent',
                  path: 'triggers.0.expression',
                  message: 'too frequent',
                },
              ],
            }
          : { ok: true, declaration: declaration() },
    });
    assert.deepEqual(
      outcomes.map((o) => [o.kind, o.kind === 'unreadable' && o.paused]),
      [['unreadable', false]],
    );
    assert.strictEqual((await row()).state, 'active');
  });

  test('a card that no longer adopts from Automation is left for the index hook to remove', async function (assert) {
    await switchOn();
    card = {
      ok: false,
      message: 'not an automation',
      problems: [
        { code: 'not-an-automation', path: '', message: 'not an automation' },
      ],
    };
    let [outcome] = await tick(NOON + 30);
    assert.deepEqual(
      [outcome.kind, outcome.kind === 'unreadable' && outcome.paused],
      ['unreadable', false],
    );
    assert.strictEqual((await row()).state, 'active');
  });

  test('a card that raises a cap above the snapshot enqueues nothing', async function (assert) {
    await switchOn();
    card = {
      ok: true,
      declaration: declaration({ caps: { ...CAPS, writes: 500 } }),
    };
    let outcomes = await tick(NOON + 30);
    assert.deepEqual(outcomes, [
      { kind: 'caps-raised', automationId: AUTOMATION, reason: 'caps-raised' },
    ]);
    assert.deepEqual(await runs(), []);
    assert.deepEqual(await queuedRuns(), []);
  });

  test('a paused automation is not due', async function (assert) {
    await switchOn();
    await query(dbAdapter, [
      `UPDATE automations SET state = 'paused', pause_reason = 'requested'`,
    ]);
    assert.deepEqual(await tick(NOON + 30), []);
    assert.deepEqual(await runs(), []);
  });

  test('an automation waiting for credits is still due, and keeps its state', async function (assert) {
    await switchOn();
    await query(dbAdapter, [
      `UPDATE automations SET state = 'waiting-for-credits'`,
    ]);
    let [outcome] = await tick(NOON + 30);
    assert.strictEqual(outcome.kind, 'enqueued');
    assert.strictEqual((await runs()).length, 1, 'its run is enqueued');
    assert.strictEqual((await row()).state, 'waiting-for-credits');
  });

  test('every due automation is handled, across pages', async function (assert) {
    let ids = [0, 1, 2].map((n) => rri(`${REALM_URL}Automation/sync-${n}`));
    for (let automationId of ids) {
      let result = await switchOnAutomation(
        dbAdapter,
        {
          automationId,
          realm: REALM,
          user: OWNER,
          declaration: declaration({ url: automationId }),
        },
        { matrixServerName: 'localhost', virtualNetwork, now: SWITCHED_ON },
      );
      assert.true(result.ok);
    }
    let outcomes = await tickAutomations(dbAdapter, {
      queue: publisher,
      virtualNetwork,
      readDeclaration: async (automationId) => ({
        ok: true,
        declaration: declaration({ url: automationId }),
      }),
      now: NOON + 30,
      pageSize: 2,
    });
    assert.deepEqual(
      outcomes.map(({ automationId }) => automationId).sort(),
      [...ids].sort(),
    );
    assert.strictEqual((await queuedRuns()).length, 3);
  });

  module('batch follow-ups', function () {
    const DEADLINE = '2026-11-10T13:00:00.000Z';

    // A batch the automation's noon run submitted, due back at one.
    async function submitBatch(batchId = 'batch_1') {
      let submitting = await createAutomationRun(dbAdapter, {
        automationId: AUTOMATION,
        realm: REALM,
        trigger: 'hourly',
        slot: `${NOON_SLOT}#${batchId}`,
        actsAs: OWNER,
      });
      await recordAIBatch(dbAdapter, {
        batchId,
        runId: submitting.id,
        actsAs: OWNER,
        realm: REALM,
        automationId: AUTOMATION,
        model: 'openai/gpt-4.1-mini',
        requestCount: 3,
        estimatedUsd: 0.01,
        runAIReservation: 'reservation-1',
        reservedCredits: 2,
        deadline: new Date(DEADLINE),
        expiresAt: null,
        state: 'in_progress',
        // Submitted by the database's clock, as the batch path records it,
        // so after the automation's switch-on.
      });
      return submitting;
    }

    async function followUps(now: number) {
      return await startDueAIBatchFollowUps(dbAdapter, {
        queue: publisher,
        virtualNetwork,
        now,
      });
    }

    async function followUpRuns(): Promise<AutomationRun[]> {
      return (await runs()).filter((run) => run.trigger === 'batch');
    }

    test('a batch whose deadline has not come starts nothing', async function (assert) {
      await switchOn();
      await submitBatch();

      assert.deepEqual(await followUps(ONE - 1), []);
      assert.deepEqual(await followUpRuns(), []);
    });

    test('a batch whose deadline passed starts one follow-up run, acting as the submitting run’s identity, in the automation’s concurrency group', async function (assert) {
      await switchOn();
      let submitting = await submitBatch();

      let [outcome] = await followUps(ONE + 30);

      assert.strictEqual(outcome.kind, 'started');
      let [followUp] = await followUpRuns();
      assert.deepEqual(
        {
          trigger: followUp.trigger,
          slot: followUp.slot,
          actsAs: followUp.actsAs,
          state: followUp.state,
          dryRun: followUp.dryRun,
        },
        {
          trigger: 'batch',
          slot: 'batch_1',
          actsAs: submitting.actsAs,
          state: 'pending',
          dryRun: false,
        },
        'the run row is the batch’s, with its id as the slot',
      );
      let [job] = (await queuedRuns()).filter(
        (queued) => queued.input.runId === followUp.id,
      );
      assert.deepEqual(
        {
          concurrencyGroup: job.concurrencyGroup,
          priority: job.priority,
          timeout: job.timeout,
          runAs: job.runAs,
          command: job.command,
          dedupeKey: job.dedupeKey,
          input: job.input,
        },
        {
          concurrencyGroup: `automation:${AUTOMATION}`,
          priority: automationInitiatedPriority,
          timeout: automationJobTimeoutSec(CAPS.seconds),
          runAs: OWNER,
          command: AUTOMATION_COMMAND,
          dedupeKey: `automation:${AUTOMATION}:batch:batch_1`,
          input: {
            runId: followUp.id,
            scheduledAt: DEADLINE,
            dryRun: false,
            triggerKind: 'batch',
          },
        },
      );
      let log = await readRunLog(dbAdapter, followUp.id);
      assert.true(
        (log?.lines ?? []).some(
          (line) =>
            line.kind === 'trigger' &&
            line.message.includes('batch_1') &&
            line.message.includes(submitting.id),
        ),
        'the follow-up’s log names its batch and the run that submitted it',
      );
    });

    test('a batch gets one follow-up, however many passes see its deadline pass', async function (assert) {
      await switchOn();
      await submitBatch();

      let [first, second] = await Promise.all([
        followUps(ONE + 30),
        followUps(ONE + 30),
      ]);
      let third = await followUps(ONE + 90);

      assert.strictEqual(
        [...first, ...second].filter((o) => o.kind === 'started').length,
        1,
        'one pass starts the follow-up',
      );
      assert.deepEqual(third, [], 'a later pass finds nothing due');
      assert.strictEqual((await followUpRuns()).length, 1);
      assert.strictEqual(
        (await queuedRuns()).filter((job) => job.input.triggerKind === 'batch')
          .length,
        1,
        'one job is enqueued',
      );
    });

    test('each batch gets its own follow-up', async function (assert) {
      await switchOn();
      await submitBatch('batch_1');
      await submitBatch('batch_2');

      let outcomes = await followUps(ONE + 30);

      assert.deepEqual(
        outcomes.map((o) => [o.kind, o.batchId]),
        [
          ['started', 'batch_1'],
          ['started', 'batch_2'],
        ],
      );
      assert.deepEqual((await followUpRuns()).map((run) => run.slot).sort(), [
        'batch_1',
        'batch_2',
      ]);
    });

    test('a paused automation’s batch starts its follow-up once the automation is no longer paused', async function (assert) {
      await switchOn();
      await submitBatch();
      await query(dbAdapter, [
        `UPDATE automations SET state = 'paused', pause_reason = 'requested'`,
      ]);

      assert.deepEqual(await followUps(ONE + 30), []);
      assert.deepEqual(await followUpRuns(), []);

      await query(dbAdapter, [
        `UPDATE automations SET state = 'active', pause_reason = NULL`,
      ]);
      let [outcome] = await followUps(ONE + 90);
      assert.strictEqual(outcome.kind, 'started');
      assert.strictEqual((await followUpRuns()).length, 1);
    });

    test('a batch of an automation that is not switched on gets no follow-up, and is marked dropped', async function (assert) {
      await switchOn();
      await submitBatch();
      await query(dbAdapter, ['DELETE FROM automations']);

      assert.deepEqual(await followUps(ONE + 30), []);
      assert.deepEqual(await followUpRuns(), []);
      let [batch] = await query(dbAdapter, [
        `SELECT follow_up_dropped_at FROM ai_batches WHERE batch_id = 'batch_1'`,
      ]);
      assert.notStrictEqual(
        batch.follow_up_dropped_at,
        null,
        'it leaves the tick’s search',
      );
    });

    test('a pause that lands while the tick starts follow-ups holds the follow-ups it has not reached', async function (assert) {
      await switchOn();
      await submitBatch('batch_1');
      await submitBatch('batch_2');
      // Pause the automation from another connection the moment the first
      // follow-up's job is published. The pause waits for the tick's hold on
      // the automation's row, then commits ahead of the second batch's.
      let paused: Promise<unknown> | undefined;
      let pausingQueue: QueuePublisher = {
        ...publisher,
        publish: async (...args: Parameters<QueuePublisher['publish']>) => {
          let job = await publisher.publish(...args);
          if (!paused) {
            paused = query(dbAdapter, [
              `UPDATE automations SET state = 'paused', pause_reason = 'requested'`,
            ]);
            // Return only once the pause is queued on the row's lock, so it
            // is ahead of the second batch's hold.
            for (let waited = 0; waited < 100; waited++) {
              let [{ waiting }] = await query(dbAdapter, [
                "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE automations SET state%'",
              ]);
              if (Number(waiting) > 0) {
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
          }
          return job;
        },
      } as QueuePublisher;

      let outcomes = await startDueAIBatchFollowUps(dbAdapter, {
        queue: pausingQueue,
        virtualNetwork,
        now: ONE + 30,
      });
      await paused;

      assert.deepEqual(
        outcomes.map((o) => [o.kind, o.batchId]),
        [
          ['started', 'batch_1'],
          ['held', 'batch_2'],
        ],
      );
      assert.deepEqual(
        (await followUpRuns()).map((run) => run.slot),
        ['batch_1'],
        'no follow-up is made for the held batch',
      );
      await query(dbAdapter, [
        `UPDATE automations SET state = 'active', pause_reason = NULL`,
      ]);
      let [resumed] = await followUps(ONE + 90);
      assert.deepEqual(
        [resumed.kind, resumed.batchId],
        ['started', 'batch_2'],
        'the held batch starts once the automation is active again',
      );
    });

    test('a paused automation’s batch starts its follow-up however long the pause lasted', async function (assert) {
      await switchOn();
      await submitBatch();
      await query(dbAdapter, [
        `UPDATE automations SET state = 'paused', pause_reason = 'requested'`,
      ]);
      let fortyDaysOn = ONE + 40 * 24 * 60 * 60;
      assert.deepEqual(await followUps(fortyDaysOn), []);

      await query(dbAdapter, [
        `UPDATE automations SET state = 'active', pause_reason = NULL`,
      ]);
      let [outcome] = await followUps(fortyDaysOn + 60);
      assert.strictEqual(outcome.kind, 'started');
    });

    test('an automation waiting for a key approval holds its batch’s follow-up until it is active again', async function (assert) {
      await switchOn();
      await submitBatch();
      await query(dbAdapter, [
        `UPDATE automations SET state = 'waiting-for-key-approval'`,
      ]);

      assert.deepEqual(await followUps(ONE + 30), []);

      await query(dbAdapter, [`UPDATE automations SET state = 'active'`]);
      let [outcome] = await followUps(ONE + 90);
      assert.strictEqual(outcome.kind, 'started');
    });

    test('a batch submitted before the automation was last switched on gets no follow-up', async function (assert) {
      await switchOn();
      await submitBatch();
      // Removed and switched on again after the batch was submitted.
      await query(dbAdapter, [
        `UPDATE automations SET switched_on_at = now() + interval '1 minute'`,
      ]);

      assert.deepEqual(await followUps(ONE + 30), []);
      assert.deepEqual(await followUpRuns(), []);
    });

    test('a follow-up whose run row a stopped tick made, with no job, has its job enqueued by the next tick', async function (assert) {
      await switchOn();
      await submitBatch();
      // A tick that stopped after making the row, before enqueueing.
      let orphan = await createAutomationRun(dbAdapter, {
        automationId: AUTOMATION,
        realm: REALM,
        trigger: 'batch',
        slot: 'batch_1',
        actsAs: OWNER,
      });

      let [outcome] = await followUps(ONE + 30);

      assert.deepEqual(
        { kind: outcome.kind, runId: (outcome as { runId: string }).runId },
        { kind: 'resumed', runId: orphan.id },
      );
      let jobs = (await queuedRuns()).filter(
        (job) => job.input.runId === orphan.id,
      );
      assert.strictEqual(jobs.length, 1, 'its job is enqueued');
      assert.strictEqual(jobs[0].input.triggerKind, 'batch');
      let [batch] = await query(dbAdapter, [
        `SELECT follow_up_run_id FROM ai_batches WHERE batch_id = 'batch_1'`,
      ]);
      assert.strictEqual(
        String(batch.follow_up_run_id),
        orphan.id,
        'the follow-up is recorded on the batch',
      );
      assert.deepEqual(await followUps(ONE + 90), [], 'and is not due again');
    });

    module('a pause holds the follow-up, and a resume starts it', function () {
      const ADMIN = '@admin:localhost';
      let options = () => ({ matrixServerName: 'localhost', virtualNetwork });

      async function followUpRun(): Promise<AutomationRun> {
        let [run] = await followUpRuns();
        return run;
      }

      async function batchRow(batchId = 'batch_1') {
        let [row] = await query(dbAdapter, [
          'SELECT follow_up_held_at, follow_up_acts_as, follow_up_resumed_at, settled_at FROM ai_batches WHERE batch_id =',
          param(batchId),
        ]);
        return row;
      }

      async function resume(user: string, now: number) {
        await insertPermissions(dbAdapter, new URL(REALM_URL), {
          [user]: ['read', 'write'],
        });
        let resumed = await resumeAutomation(
          dbAdapter,
          {
            automationId: AUTOMATION,
            user,
            declaration: card.ok ? card.declaration : declaration(),
            admit: async () => undefined,
          },
          { ...options(), now },
        );
        if (!resumed.ok) {
          throw new Error(`expected a resume, got ${resumed.reason}`);
        }
        return await startResumedAIBatchFollowUps(dbAdapter, AUTOMATION, {
          queue: publisher,
          virtualNetwork,
          now,
        });
      }

      function jobsOf(run: AutomationRun) {
        return queuedRuns().then((jobs) =>
          jobs.filter((job) => job.input.runId === run.id),
        );
      }

      test('a pause keeps a pending follow-up, admission’s hold leaves it pending, and a resume by another direct writer starts it acting as them', async function (assert) {
        await switchOn();
        let submitting = await submitBatch();
        await followUps(ONE + 30);
        let followUp = await followUpRun();

        let paused = await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );
        assert.true(paused.ok);
        let held = await getAutomationRun(dbAdapter, followUp.id);
        assert.strictEqual(
          held?.state,
          'pending',
          'the pause doesn’t cancel it',
        );
        assert.notStrictEqual(
          (await batchRow()).follow_up_held_at,
          null,
          'its batch records the hold',
        );
        assert.deepEqual(
          await followUps(ONE + 120),
          [],
          'the tick doesn’t start it while paused',
        );

        let started = await resume(ADMIN, ONE + 180);
        assert.deepEqual(
          started.map((outcome) => [outcome.kind, outcome.batchId]),
          [['resumed', 'batch_1']],
        );
        let resumed = (await getAutomationRun(dbAdapter, followUp.id))!;
        assert.deepEqual(
          { state: resumed.state, actsAs: resumed.actsAs },
          { state: 'pending', actsAs: ADMIN },
          'the follow-up acts as whoever resumed',
        );
        let batch = await batchRow();
        assert.strictEqual(
          batch.follow_up_held_at,
          null,
          'the hold is cleared',
        );
        assert.strictEqual(batch.follow_up_acts_as, ADMIN);
        let [ownBatch] = await query(dbAdapter, [
          `SELECT acts_as FROM ai_batches WHERE batch_id = 'batch_1'`,
        ]);
        assert.strictEqual(
          ownBatch.acts_as,
          submitting.actsAs,
          'the batch stays billed to the submitting run’s identity',
        );
        let jobs = await jobsOf(followUp);
        assert.strictEqual(
          jobs[jobs.length - 1].input.triggerKind,
          'batch',
          'its job is a follow-up’s',
        );
        assert.deepEqual(
          await followUps(ONE + 240),
          [],
          'nothing is left for the tick to start',
        );
      });

      test('a follow-up running when the pause came is held, not dropped: what it used stays billed to whom it acted as, and a new run of the batch acts as whoever resumes', async function (assert) {
        await switchOn();
        await submitBatch();
        await followUps(ONE + 30);
        let followUp = await followUpRun();
        let start = await startAutomationRunAttempt(dbAdapter, followUp.id, 3);
        assert.strictEqual(start.kind, 'run');
        // The script ran for a while before the pause.
        await query(dbAdapter, [
          'UPDATE automation_runs SET prerender_tab_ms = 4000, call_api_response_bytes = 2048 WHERE id =',
          param(followUp.id),
        ]);

        await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );

        let ended = (await getAutomationRun(dbAdapter, followUp.id))!;
        assert.deepEqual(
          {
            state: ended.state,
            errorReason: ended.errorReason,
            actsAs: ended.actsAs,
            prerenderTabMs: ended.prerenderTabMs,
            slot: ended.slot,
          },
          {
            state: 'canceled',
            errorReason: 'follow-up-held',
            actsAs: OWNER,
            prerenderTabMs: 4000,
            slot: `batch_1:held:${followUp.id}`,
          },
          'the run that ran ends, keeping what it used for its charge to whom it acted as, and frees the batch’s slot',
        );
        assert.strictEqual(
          await finishAutomationRun(dbAdapter, followUp.id, 3, {
            state: 'complete',
          }),
          undefined,
          'the attempt that ran it no longer owns it',
        );
        let replacement = await followUpRun();
        assert.notStrictEqual(replacement.id, followUp.id);
        assert.deepEqual(
          {
            slot: replacement.slot,
            state: replacement.state,
            prerenderTabMs: replacement.prerenderTabMs,
            callApiResponseBytes: replacement.callApiResponseBytes,
          },
          {
            slot: 'batch_1',
            state: 'pending',
            prerenderTabMs: 0,
            callApiResponseBytes: 0,
          },
          'a new pending run of the batch takes its place, having used nothing',
        );
        let [batch] = await query(dbAdapter, [
          `SELECT follow_up_run_id, follow_up_held_at FROM ai_batches WHERE batch_id = 'batch_1'`,
        ]);
        assert.strictEqual(String(batch.follow_up_run_id), replacement.id);
        assert.notStrictEqual(batch.follow_up_held_at, null);
        let log = await readRunLog(dbAdapter, replacement.id);
        assert.true(
          (log?.lines ?? []).some((line) => line.data?.held === true),
          'its log says the pause held it',
        );

        await resume(ADMIN, ONE + 180);
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, replacement.id))?.actsAs,
          ADMIN,
          'the new run acts as whoever resumed',
        );
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, followUp.id))?.actsAs,
          OWNER,
          'the run that ran before the pause still acts as, and is billed to, its own identity',
        );
        let again = await startAutomationRunAttempt(
          dbAdapter,
          replacement.id,
          9,
        );
        assert.strictEqual(again.kind, 'run', 'a new attempt takes it');
      });

      test('a resume makes whoever resumed the identity of a held follow-up that a job enqueued before the pause took just before the resume', async function (assert) {
        await switchOn();
        await submitBatch();
        await followUps(ONE + 30);
        let followUp = await followUpRun();
        await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );
        // The job enqueued before the pause takes the run, and hasn't reached
        // admission when the resume lands.
        let start = await startAutomationRunAttempt(dbAdapter, followUp.id, 4);
        assert.strictEqual(start.kind, 'run');

        await resume(ADMIN, ONE + 180);

        let [batch] = await query(dbAdapter, [
          `SELECT follow_up_acts_as FROM ai_batches WHERE batch_id = 'batch_1'`,
        ]);
        assert.strictEqual(
          batch.follow_up_acts_as,
          ADMIN,
          'the batch names whoever resumed, so admission holds the run that still acts as the submitter',
        );
      });

      test('the platform’s own pauses hold the follow-up too', async function (assert) {
        for (let pauseIt of [
          async () =>
            await checkAutomationCaps(dbAdapter, AUTOMATION, {
              caps: { ...CAPS, resolveCalls: CAPS.resolveCalls + 1 },
              batchedAI: false,
            }),
          async () => {
            await query(dbAdapter, [
              'DELETE FROM realm_user_permissions WHERE username =',
              param(OWNER),
            ]);
            await pauseForPayerLostAccess(dbAdapter, AUTOMATION, OWNER);
            await insertPermissions(dbAdapter, new URL(REALM_URL), {
              [OWNER]: ['read', 'write', 'realm-owner'],
            });
          },
          async () => await pauseRealmAutomations(dbAdapter, REALM),
          async () => {
            let failed = await createAutomationRun(dbAdapter, {
              automationId: AUTOMATION,
              realm: REALM,
              trigger: 'hourly',
              slot: NOON_SLOT,
              actsAs: OWNER,
            });
            await query(dbAdapter, [
              "UPDATE automation_runs SET state = 'error', error_reason = 'script-error', started_at = now(), finished_at = now() WHERE id =",
              param(failed.id),
            ]);
            await pauseAfterRepeatedFailures(dbAdapter, AUTOMATION, {
              failuresBeforePause: 1,
            });
          },
        ]) {
          await query(dbAdapter, ['DELETE FROM automation_runs']);
          await query(dbAdapter, ['DELETE FROM ai_batches']);
          await query(dbAdapter, ['DELETE FROM automations']);
          await switchOn();
          await submitBatch();
          await followUps(ONE + 30);
          let followUp = await followUpRun();
          await pauseIt();
          let automation = await row();
          assert.strictEqual(automation.state, 'paused');
          assert.strictEqual(
            (await getAutomationRun(dbAdapter, followUp.id))?.state,
            'pending',
            `a ${automation.pauseReason} pause holds the follow-up`,
          );
          assert.notStrictEqual((await batchRow()).follow_up_held_at, null);
        }
      });

      test('a resume starts at once the follow-up of a batch past its deadline or in a final state, and leaves the rest to their deadline', async function (assert) {
        await switchOn();
        await submitBatch('batch_due');
        await submitBatch('batch_completed');
        await submitBatch('batch_open');
        await query(dbAdapter, [
          `UPDATE ai_batches SET deadline = deadline + interval '1 day' WHERE batch_id IN ('batch_completed', 'batch_open')`,
        ]);
        await query(dbAdapter, [
          `UPDATE ai_batches SET state = 'completed' WHERE batch_id = 'batch_completed'`,
        ]);
        await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );

        let started = await resume(ADMIN, ONE + 60);

        assert.deepEqual(
          started.map((outcome) => [outcome.kind, outcome.batchId]).sort(),
          [
            ['started', 'batch_completed'],
            ['started', 'batch_due'],
          ],
        );
        let runs = await followUpRuns();
        assert.deepEqual(
          runs.map((run) => [run.slot, run.actsAs]).sort(),
          [
            ['batch_completed', ADMIN],
            ['batch_due', ADMIN],
          ],
          'each acts as whoever resumed',
        );
        let [open] = await query(dbAdapter, [
          `SELECT follow_up_acts_as FROM ai_batches WHERE batch_id = 'batch_open'`,
        ]);
        assert.strictEqual(
          open.follow_up_acts_as,
          ADMIN,
          'the open batch’s follow-up will act as them too',
        );
        let [later] = await followUps(ONE + 24 * 60 * 60 + 30);
        assert.strictEqual(later.kind, 'started');
        let openRun = (await followUpRuns()).find(
          (run) => run.slot === 'batch_open',
        );
        assert.strictEqual(
          openRun?.actsAs,
          ADMIN,
          'at its deadline, it starts acting as whoever resumed',
        );
      });

      test('a wait for a key approval holds a pending follow-up, and the tick starts it once the automation is active', async function (assert) {
        await switchOn();
        await submitBatch();
        await followUps(ONE + 30);
        let followUp = await followUpRun();

        await waitForKeyApproval(dbAdapter, AUTOMATION, { payer: OWNER });
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, followUp.id))?.state,
          'pending',
        );
        assert.deepEqual(await followUps(ONE + 60), []);

        await query(dbAdapter, [`UPDATE automations SET state = 'active'`]);
        let [outcome] = await followUps(ONE + 120);
        assert.deepEqual(
          [outcome.kind, (outcome as { runId: string }).runId],
          ['resumed', followUp.id],
        );
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, followUp.id))?.actsAs,
          OWNER,
          'with no resume, it acts as the submitting run’s identity',
        );
        let restart = (await readRunLog(dbAdapter, followUp.id))?.lines.find(
          (line) => line.kind === 'trigger' && line.data?.held === false,
        );
        assert.strictEqual(
          restart?.message,
          `This held follow-up of batch ${followUp.slot} starts again`,
          'the restart line names no one, and no resume',
        );
      });

      test('remove drops a held follow-up, and its batch is still settled', async function (assert) {
        await switchOn();
        await submitBatch();
        await followUps(ONE + 30);
        let followUp = await followUpRun();
        await pauseAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );

        await removeAutomation(
          dbAdapter,
          { automationId: AUTOMATION, user: OWNER },
          options(),
        );

        assert.strictEqual(
          (await getAutomationRun(dbAdapter, followUp.id))?.state,
          'canceled',
        );
        assert.strictEqual((await batchRow()).follow_up_held_at, null);
        assert.deepEqual(await followUps(ONE + 120), []);
        assert.deepEqual(
          (await listUnsettledAIBatches(dbAdapter, { limit: 10 })).map(
            (batch) => batch.batchId,
          ),
          ['batch_1'],
          'the settle job still finds the batch to bill',
        );
      });
    });
  });
});
