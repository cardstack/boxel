import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { randomUUID } from 'crypto';
import type { SuperTest, Test } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import {
  addToCreditsLedger,
  getUserByMatrixUserId,
  sumUpAvailableCredits,
} from '@cardstack/billing/billing-queries';
import {
  archiveRealm,
  automationRunDedupeKey,
  automationRunStep,
  chargeAutomationRun,
  createAutomationRun,
  creditsHeldByRunsInFlight,
  AI_BATCH_HOLD_SECONDS,
  creditsHeldByUnsettledAIBatches,
  aiBatchHoldEstimate,
  runAICreditsCommitted,
  recordAIBatch,
  recordAIBatchSubmit,
  recordAIBatchSettled,
  dbAdapterQuerier,
  holdAutomationRunCredits,
  holdWaitedAutomationRunOnRefusal,
  getAutomationRun,
  finishAutomationRun,
  startAutomationRunAttempt,
  keepRunJournalAndBase,
  logger,
  param,
  query,
  ri,
  rri,
  runAutomationAttempt,
  CachingDefinitionLookup,
  type AutomationRun,
  insertPermissions,
  type AutomationScriptInput,
  type AutomationScriptOutcome,
  type Job,
  type JobInfo,
  type QueuePublisher,
  type Prerenderer,
  type Realm,
  type ReportAutomationChange,
  type ReportRunChange,
  type RunCommandArgs,
  type SpendCharge,
  type VirtualNetwork,
  countAutomationRunCall,
} from '@cardstack/runtime-common';
import type { AutomationAdmissionChecks } from '@cardstack/runtime-common/automation-admission';
import {
  automationRef,
  readAutomationDeclaration,
} from '@cardstack/runtime-common/automation-declaration';
import { readRunLog } from '@cardstack/runtime-common/automation-run-log';
import { readRunMilestones } from '@cardstack/runtime-common/automation-run-milestones';
import { readAutomationRunSummary } from '@cardstack/runtime-common/automation-manual-runs';
import {
  MAX_AUTOMATION_SCRIPT_CHARS,
  MAX_AUTOMATION_SCRIPT_ENCODED_CHARS,
} from '@cardstack/runtime-common/automation-run-command';
import {
  startDueWaitingRuns,
  startResumedWaitingRuns,
} from '@cardstack/runtime-common/ai-batch-waits';
import {
  getRunJournal,
  MAX_RUN_BATCHES,
  saveRunJournal,
  type RunJournalEntry,
} from '@cardstack/runtime-common/automation-run-journal';
import {
  decideRunCommit,
  RUN_COMMIT_CHECK_PATH,
  stageRunOverlayFile,
} from '@cardstack/runtime-common/run-overlay';
import {
  readRunDeclaration,
  readRunLimits,
} from '@cardstack/runtime-common/automation-run-limits';
import { versionKeyOf } from '@cardstack/runtime-common/automation-key-approval';
import { automationCreditsSince } from '@cardstack/runtime-common/automation-spend';
import {
  endCoveredCreditWaits,
  getAutomation,
  pauseAutomation,
  readAutomationFailures,
  removeAutomation,
  resumeAutomation,
  setAutomationWaitingForCredits,
  switchOnAutomation,
} from '@cardstack/runtime-common/automations';
import { internalKeyFor } from '@cardstack/runtime-common';
import {
  ROOMY_AUTOMATION_CAPS,
  admitAnyPayer,
  ensureTestUser,
  realmSecretSeed,
  createJWT,
  setupPermissionedRealmCached,
  testAccountStandings,
  testAutomationAdmissionChecks,
  testCreatePrerenderAuth,
  testPricing,
} from './helpers/index.ts';
import { setupCatalogTestSubset } from './helpers/catalog-test-subset.ts';
import { runCostCeiling } from '../lib/automation-estimate.ts';
import {
  buildAdmitSpending,
  buildEndCreditWaits,
  reserveRunAICreditsWithinBalance,
} from '../lib/automation-spending.ts';
import { automationTick } from '@cardstack/runtime-common/tasks/automation-tick';
import { meteredChargesFor } from '../lib/metered-charge.ts';
import { buildMintRunToken, mintRunToken } from '../lib/run-token.ts';

// An automation run's admission: before a run costs anything, the worker
// checks the automation's row, the person the run acts as, the script, every
// operation the card declares, and the run's spending. A refused run ends as
// an error named by the refusal's code, its tab is never asked to run the
// script, and its log says admission refused it.

const realmURL = new URL('http://127.0.0.1:4444/automation-admission-test/');
const OWNER = '@admission-owner:localhost';
const WRITER = '@admission-writer:localhost';
const READER = '@admission-reader:localhost';
const REALM_USER = '@node-test_realm:localhost';
const VENDOR = 'http://127.0.0.1:4542';
const INBOX = { module: `${realmURL.href}inbox`, name: 'Inbox' };

const log = logger('automation-admission-test');

const inboxModule = `
  import { CardDef } from "@cardstack/base/card-api";
  import { operation } from "@cardstack/base/operations";

  export class Inbox extends CardDef {
    @operation static list = {
      base: 'callApi',
      url: '${VENDOR}/echo/list',
      headers: { authorization: 'Bearer {{userKey}}' },
    };
  }
`;

const SCRIPT = `await realm.fs.writeText('out/result.txt', 'from the run');
return 'done';
`;

// An automation card at `path`, with a nightly cron trigger, its script
// beside it, and the operations it declares.
function automationCard(
  path: string,
  {
    operations = [],
    script = SCRIPT,
    caps = {},
    batchedAI = false,
    realms = [],
  }: {
    operations?: { targetType: typeof INBOX; operation: string }[];
    script?: string;
    caps?: Partial<Record<keyof typeof ROOMY_AUTOMATION_CAPS, number | null>>;
    batchedAI?: boolean;
    // A realm the runs read, or `{ realm, access }`.
    realms?: (string | { realm: string; access: string })[];
  } = {},
): Record<string, string> {
  let scriptName = `${path.split('/').pop()}-script.js`;
  return {
    [`${path}.json`]: JSON.stringify({
      data: {
        type: 'card',
        attributes: {
          cardInfo: { name: 'Admission test automation' },
          triggers: [
            {
              kind: 'cron',
              label: 'nightly',
              expression: '30 5 * * *',
              timeZone: 'America/Chicago',
            },
          ],
          operations,
          caps: { ...ROOMY_AUTOMATION_CAPS, seconds: 300, ...caps },
          params: [],
          realms: realms.map((realm) =>
            typeof realm === 'string' ? { realm } : realm,
          ),
          ...(batchedAI ? { batchedAI: true } : {}),
        },
        relationships: {
          script: { links: { self: `./${scriptName}` } },
        },
        meta: { adoptsFrom: automationRef },
      },
    }),
    [`${path}-script.js`]: script,
  };
}

const CLEAN = 'automation/clean';
// Reads another realm besides its own.
const READS_ROSTER = 'automation/reads-roster';
const ROSTER_URL = 'http://127.0.0.1:4444/admission-roster/';
// Writes the roster realm besides its own.
const WRITES_ROSTER = 'automation/writes-roster';
// Writes two other realms, which the card names out of alphabetical order.
const WRITES_TWO = 'automation/writes-two';
const ZETA_URL = 'http://127.0.0.1:4444/admission-zeta/';
const ALPHA_URL = 'http://127.0.0.1:4444/admission-alpha/';
const NEEDS_APPROVAL = 'automation/needs-approval';
const BROKEN = 'automation/broken';
// `SCRIPT` padded with a comment to `length` characters.
function scriptOfLength(length: number): string {
  let padding = length - SCRIPT.length;
  return `${SCRIPT}//${'x'.repeat(padding - 3)}\n`;
}
// A script the size of one that carries its own library: well over the
// interactive surface's 100,000 characters.
const LIBRARY_SIZED = 'automation/library-sized';
const LIBRARY_SIZED_SCRIPT = scriptOfLength(150_000);
// One character over the longest script a run takes.
const TOO_LONG = 'automation/too-long';
// Within the character limit, but a comment of control characters, each
// encoded as six, takes it past what the tab's storage entry holds.
const ENCODES_TOO_LONG = 'automation/encodes-too-long';
const ENCODES_TOO_LONG_SCRIPT = `${SCRIPT}/*${'\u0001'.repeat(
  Math.ceil(MAX_AUTOMATION_SCRIPT_ENCODED_CHARS / 6) + 1,
)}*/\n`;
// Caps small enough that one run's cost ceiling (505 credits at the test
// prices) is below the minimum balance floor (1,000 credits).
const SPENDING_CAPS = {
  seconds: 300,
  responseBytes: 1024 * 1024,
  aiCredits: 500,
  dailyCredits: null,
  monthlyCredits: 2_000,
};
const SPENDING = 'automation/spending';
const DAILY = 'automation/daily';
const NO_DAILY_CREDITS = 'automation/no-daily-credits';
// The spending card with `batchedAI` on, with an AI spending cap large enough
// that one run's cost ceiling (1,005 credits) is above the floor.
const BATCHED = 'automation/batched';
const BATCHED_CAPS = { ...SPENDING_CAPS, aiCredits: 1_000 };

// What a stub tab answers for the script input it is given.
type TabAnswer = (
  input: AutomationScriptInput,
) => AutomationScriptOutcome | Promise<AutomationScriptOutcome>;

// A tab whose script completes. Like the host, it replays the run's journal
// on a later pass, and says so by echoing the pass's `replayFrom`.
const completes: TabAnswer = (input) =>
  ({
    state: 'complete',
    result: 'done',
    ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
  }) as AutomationScriptOutcome;

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let virtualNetwork: VirtualNetwork;
  let request: SuperTest<Test>;

  setupCatalogTestSubset(hooks);
  setupPermissionedRealmCached(hooks, {
    realmURL,
    permissions: {
      [OWNER]: ['read', 'write'],
      [WRITER]: ['read', 'write'],
      [READER]: ['read'],
      [REALM_USER]: ['read', 'write', 'realm-owner'],
    },
    fileSystem: {
      'inbox.gts': inboxModule,
      ...automationCard(CLEAN),
      ...automationCard(NEEDS_APPROVAL, {
        operations: [{ targetType: INBOX, operation: 'list' }],
      }),
      ...automationCard(BROKEN, { script: 'await realm.fs.writeText(\n' }),
      ...automationCard(LIBRARY_SIZED, { script: LIBRARY_SIZED_SCRIPT }),
      ...automationCard(ENCODES_TOO_LONG, { script: ENCODES_TOO_LONG_SCRIPT }),
      ...automationCard(TOO_LONG, {
        script: scriptOfLength(MAX_AUTOMATION_SCRIPT_CHARS + 1),
      }),
      ...automationCard(SPENDING, { caps: SPENDING_CAPS }),
      ...automationCard(DAILY, {
        caps: { ...SPENDING_CAPS, dailyCredits: 600 },
      }),
      ...automationCard(NO_DAILY_CREDITS, {
        caps: { ...SPENDING_CAPS, dailyCredits: 0 },
      }),
      ...automationCard(BATCHED, { caps: BATCHED_CAPS, batchedAI: true }),
      ...automationCard(READS_ROSTER, { realms: [ROSTER_URL] }),
      ...automationCard(WRITES_ROSTER, {
        realms: [{ realm: ROSTER_URL, access: 'write' }],
      }),
      ...automationCard(WRITES_TWO, {
        realms: [
          { realm: ZETA_URL, access: 'write' },
          { realm: ALPHA_URL, access: 'write' },
        ],
      }),
    },
    onRealmSetup(args) {
      realm = args.testRealm;
      dbAdapter = args.dbAdapter;
      virtualNetwork = args.virtualNetwork;
      request = args.request;
    },
  });

  hooks.afterEach(function () {
    testAccountStandings.clear();
  });

  function automationId(path: string) {
    return rri(`${realm.url}${path}`);
  }

  // Records that the run's script reached milestone `name`, as its
  // `/_run-log` line does.
  async function reachMilestone(runId: string, name: string) {
    await query(dbAdapter, [
      'INSERT INTO automation_run_milestones (run_id, position, name, started_at) VALUES (',
      param(runId),
      ', 0,',
      param(name),
      ', now())',
    ]);
  }

  // Asserts that the ended run `runId` failed in its commit: its script's
  // end is recorded, its step is the commit, and the milestone the script
  // was in ended there rather than at the run's end.
  async function assertFailedInCommit(assert: Assert, runId: string) {
    let row = await getAutomationRun(dbAdapter, runId);
    assert.strictEqual(row?.state, 'error');
    assert.ok(row?.scriptEndedAt, "the script's end is recorded");
    assert.strictEqual(automationRunStep(row!), 'commit');
    let milestones = await readRunMilestones(dbAdapter, runId);
    assert.true(milestones?.commitStarted, 'the run got past its script');
    assert.strictEqual(
      milestones?.failedIn,
      null,
      'the run failed in no milestone',
    );
    assert.strictEqual(
      milestones?.milestones.at(-1)?.endedAt,
      row!.scriptEndedAt,
      "the script's last milestone ends where the script did",
    );
  }

  async function newRun(
    path: string,
    {
      trigger = 'manual',
      actsAs = OWNER,
      dryRun = false,
    }: { trigger?: string; actsAs?: string; dryRun?: boolean } = {},
  ): Promise<AutomationRun> {
    return await createAutomationRun(dbAdapter, {
      automationId: automationId(path),
      realm: ri(realm.url),
      trigger,
      slot: randomUUID(),
      actsAs,
      dryRun,
    });
  }

  // The automation at `path` as its card is indexed.
  async function declarationOf(path: string) {
    let id = automationId(path);
    let card = await realm.realmIndexQueryEngine.instanceSource(
      new URL(`${realm.url}${path}`),
    );
    let read = readAutomationDeclaration(
      {
        url: id,
        realmURL: card!.realmURL,
        types: card!.types,
        instance: card!.instance!,
      },
      {
        automationTypeKey: internalKeyFor(
          automationRef,
          undefined,
          virtualNetwork,
        ),
        virtualNetwork,
      },
    );
    if (!read.ok) {
      throw new Error(`the card doesn't read: ${JSON.stringify(read)}`);
    }
    return read.declaration;
  }

  // Switches the automation at `path` on for `payer`, from its card as
  // indexed.
  async function switchOn(path: string, payer = OWNER) {
    let switched = await switchOnAutomation(
      dbAdapter,
      {
        automationId: automationId(path),
        realm: ri(realm.url),
        user: payer,
        declaration: await declarationOf(path),
      },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    if (!switched.ok) {
      throw new Error(`switch-on refused: ${switched.reason}`);
    }
    return switched.automation;
  }

  // Records that `user`'s sessions were revoked at `seconds`.
  async function revokeSessionsAt(user: string, seconds: number) {
    await query(dbAdapter, [
      'INSERT INTO users (matrix_user_id, sessions_revoked_at) VALUES (',
      param(user),
      ',',
      param(seconds),
      ') ON CONFLICT (matrix_user_id) DO UPDATE SET sessions_revoked_at = EXCLUDED.sessions_revoked_at',
    ]);
  }

  // A tab that answers what `answer` makes of the script input it is given,
  // counting how often it is asked. It reports a fixed tab time, so a run it
  // runs always has compute to charge.
  function stubTab(calls: RunCommandArgs[], answer: TabAnswer): Prerenderer {
    return {
      async runCommand(args: RunCommandArgs) {
        calls.push(args);
        let input = (args.commandInput as { json: AutomationScriptInput }).json;
        let outcome = await answer(input);
        return {
          status: 'ready',
          // As the host's report through the tab's run channel says of a
          // script that ended this way.
          scriptEnded:
            outcome.state === 'complete' || outcome.state === 'waiting'
              ? outcome.state
              : undefined,
          cardResultString: JSON.stringify({
            data: { type: 'card', attributes: { json: outcome } },
          }),
          meta: { diagnostics: { renderElapsedMs: 250 } },
        };
      },
    } as unknown as Prerenderer;
  }

  async function attempt(
    run: AutomationRun,
    {
      checks,
      realmAdmission,
      realmAnswer,
      triggerKind,
      calls = [],
      reportAutomationChange,
      reportRunChange,
      answer = completes,
      reservationId = 7,
    }: {
      // The job's `triggerKind`; by default a run labeled `manual` says so,
      // and any other is its trigger's.
      triggerKind?: 'manual';
      // Stands in for the worker's admission checks; undefined for a worker
      // that has none.
      checks?: (
        real: AutomationAdmissionChecks,
      ) => AutomationAdmissionChecks | undefined;
      // Stands in for the realm's answer to the run's admission request.
      realmAdmission?: () => Response;
      // Stands in for a realm's answer to any other request the worker
      // sends; undefined lets the request through.
      realmAnswer?: (href: string) => Response | undefined;
      calls?: RunCommandArgs[];
      reportAutomationChange?: ReportAutomationChange;
      reportRunChange?: ReportRunChange;
      // What the run's tab answers.
      answer?: TabAnswer;
      // The queue attempt, which owns the run; each pass of a run is a
      // later one.
      reservationId?: number;
    } = {},
  ) {
    let prerenderer = stubTab(calls, answer);
    let definitionLookup = new CachingDefinitionLookup(
      dbAdapter,
      prerenderer,
      virtualNetwork,
      testCreatePrerenderAuth,
    );
    let real = testAutomationAdmissionChecks;
    let network =
      realmAdmission || realmAnswer
        ? (new Proxy(virtualNetwork, {
            get(target, property) {
              if (property === 'fetch') {
                return (url: string | URL | Request, init?: RequestInit) => {
                  let href = String(url instanceof Request ? url.url : url);
                  if (
                    realmAdmission &&
                    new URL(href).pathname.endsWith('_run-admission')
                  ) {
                    return Promise.resolve(realmAdmission());
                  }
                  let answered = realmAnswer?.(href);
                  return answered
                    ? Promise.resolve(answered)
                    : target.fetch(url, init);
                };
              }
              let value = Reflect.get(target, property, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }) as VirtualNetwork)
        : virtualNetwork;
    let jobInfo: JobInfo = {
      jobId: 1,
      reservationId,
      priority: 5,
      queueWaitMs: null,
      concurrencyGroup: null,
      laneFamily: null,
    };
    return await runAutomationAttempt(
      {
        dbAdapter,
        definitionLookup,
        virtualNetwork: network,
        prerenderer,
        mintRunToken: buildMintRunToken(realmSecretSeed),
        matrixServerName: 'localhost',
        admissionChecks: checks ? checks(real) : real,
        reportAutomationChange,
        reportRunChange,
        log,
      },
      {
        runId: run.id,
        scheduledAt: new Date().toISOString(),
        dryRun: run.dryRun,
        // A run started by hand says so; any other run is its trigger's.
        ...(triggerKind
          ? { triggerKind }
          : run.trigger === 'manual'
            ? { triggerKind: 'manual' as const }
            : {}),
      },
      automationRunDedupeKey(run),
      jobInfo,
    );
  }

  // The realm's answer to a run's admission request, refusing with
  // `refusal`.
  function admissionAnswer(refusal: {
    code: string;
    detail: string;
    operation?: string;
    targetType?: { module: string; name: string };
    shareId?: string;
  }) {
    return new Response(
      JSON.stringify({
        data: {
          type: 'run-admission',
          id: 'run',
          attributes: { refusal },
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/vnd.api+json' },
      },
    );
  }

  // A served realm's registry row, written without the notice that would
  // have the realm server mount it.
  async function registerRealm(url: string) {
    await dbAdapter.execute(
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned)
       VALUES ($1, 'source', $2, 'owner', false) ON CONFLICT (url) DO NOTHING`,
      { bind: [url, `/persistent/${randomUUID()}`] },
    );
  }

  async function admissionLines(runId: string) {
    let runLog = await readRunLog(dbAdapter, runId);
    return (runLog?.lines ?? [])
      .filter((line) => line.kind === 'admission')
      .map((line) => ({ level: line.level, data: line.data }));
  }

  // Every direct writer of the realm reads a run's row and log, and a
  // person's Matrix id shows only to a viewer who shares a named realm grant
  // with that person (ADR 011 §1.2). So neither names the person the run acts
  // as or the automation's payer.
  async function assertNamesNoOne(assert: Assert, run: AutomationRun) {
    let [automation] = await query(dbAdapter, [
      'SELECT payer FROM automations WHERE automation_id =',
      param(run.automationId),
    ]);
    let people = [run.actsAs, automation?.payer].filter(
      (person): person is string => typeof person === 'string',
    );
    let row = await getAutomationRun(dbAdapter, run.id);
    let texts = [
      row?.errorMessage ?? '',
      ...((await readRunLog(dbAdapter, run.id))?.lines ?? []).map(
        (line) => line.message,
      ),
    ];
    assert.deepEqual(
      people.filter((person) => texts.some((text) => text.includes(person))),
      [],
      'neither the run’s error message nor its log names a person',
    );
  }

  // Asserts that the attempt put `run`, which has waited on a batch, back to
  // waiting at admission for `reason`: its tab was never asked anything, it
  // keeps the base its last batch left, and its log says why it was held.
  async function assertHeld(
    assert: Assert,
    run: AutomationRun,
    result: Awaited<ReturnType<typeof attempt>>,
    calls: RunCommandArgs[],
    reason: string,
  ) {
    assert.deepEqual(result, { state: 'waiting', reason });
    assert.strictEqual(calls.length, 0, 'the script never ran');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      {
        state: row?.state,
        passStartedAt: row?.passStartedAt,
        admittedAt: row?.admittedAt,
        overlayBaseAttempt: row?.overlayBaseAttempt,
      },
      {
        state: 'waiting',
        passStartedAt: null,
        admittedAt: null,
        overlayBaseAttempt: run.overlayBaseAttempt,
      },
      'admission holds the run rather than ending it',
    );
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      [reason],
      'the run’s log says admission held it, and why',
    );
    await assertNamesNoOne(assert, run);
  }

  // The admission lines of the run's log that say a pass was held.
  async function heldLines(runId: string) {
    return (await admissionLines(runId)).filter((line) => line.data?.held);
  }

  // Asserts that the run ended at admission with `reason`, before its tab
  // was asked anything.
  async function assertRefused(
    assert: Assert,
    run: AutomationRun,
    result: Awaited<ReturnType<typeof attempt>>,
    calls: RunCommandArgs[],
    reason: string,
  ) {
    assert.strictEqual(result.state, 'error');
    assert.strictEqual(result.reason, reason);
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.state, 'error');
    assert.strictEqual(row?.errorReason, reason);
    assert.strictEqual(row?.admittedAt, null, 'the run was never admitted');
    assert.strictEqual(calls.length, 0, 'the script never ran');
    assert.deepEqual(
      (await admissionLines(run.id)).map((line) => line.data?.reason),
      [reason],
      'the run’s log says admission refused it, and why',
    );
    await assertNamesNoOne(assert, run);
  }

  test('a run that passes every check is admitted, recorded on its row and in its log, and runs', async function (assert) {
    let run = await newRun(CLEAN);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.ok(row?.admittedAt, 'the admission is on the run row');
    // Approvals record the version the realm computes from the card and the
    // script it holds; the attempt's, from the script it fetched as source,
    // has to be the same one, or no approval would ever serve a run.
    let read = await readRunDeclaration({
      dbAdapter,
      definitionLookup: {} as CachingDefinitionLookup,
      virtualNetwork,
      automationId: automationId(CLEAN),
    });
    if (!read.ok) {
      throw new Error(`the card doesn't read: ${read.message}`);
    }
    let realmVersion = await realm.automationVersionOf({
      declaration: read.declaration,
      payer: OWNER,
    });
    assert.deepEqual(
      row?.version,
      { capability: (await versionKeyOf(realmVersion!)).capability },
      'the attempt recorded the version the realm records approvals at',
    );
    assert.deepEqual(
      row?.versionOperations,
      read.declaration.operations,
      'and the operations it read',
    );
    assert.deepEqual(
      row?.heldCaps,
      {
        callApiCalls: ROOMY_AUTOMATION_CAPS.callApiCalls,
        responseBytes: ROOMY_AUTOMATION_CAPS.responseBytes,
        resolveCalls: ROOMY_AUTOMATION_CAPS.resolveCalls,
        aiCredits: ROOMY_AUTOMATION_CAPS.aiCredits,
        writes: ROOMY_AUTOMATION_CAPS.writes,
        seconds: 300,
      },
      'and the per-run caps it held the run to, which the automation’s view judges the run by',
    );
    assert.strictEqual(calls.length, 1, 'the script ran');
    assert.deepEqual(await admissionLines(run.id), [
      {
        level: 'info',
        data: { admitted: true, actsAs: OWNER, operations: 0 },
      },
    ]);
  });

  test('a scheduled run of a switched-on automation is admitted', async function (assert) {
    await switchOn(CLEAN);
    let run = await newRun(CLEAN, { trigger: 'nightly' });
    let result = await attempt(run);
    assert.strictEqual(result.state, 'complete');
  });

  test('a run is held to the card’s caps lowered to the caps snapshot as admission found them, whatever the snapshot or card says after', async function (assert) {
    await switchOn(CLEAN);
    // The payer agreed to fewer saves and AI requests than the card sets.
    let lowerSnapshot = async (writes: number, resolveCalls: number) =>
      await query(dbAdapter, [
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('writes',`,
        param(writes),
        `::int, 'resolveCalls',`,
        param(resolveCalls),
        '::int) WHERE automation_id =',
        param(automationId(CLEAN)),
      ]);
    await lowerSnapshot(7, 9);
    let run = await newRun(CLEAN, { trigger: 'nightly' });
    let result = await attempt(run);
    assert.strictEqual(result.state, 'complete');
    let held = {
      callApiCalls: ROOMY_AUTOMATION_CAPS.callApiCalls,
      responseBytes: ROOMY_AUTOMATION_CAPS.responseBytes,
      resolveCalls: 9,
      aiCredits: ROOMY_AUTOMATION_CAPS.aiCredits,
      writes: 7,
      seconds: 300,
    };
    assert.deepEqual(
      (await getAutomationRun(dbAdapter, run.id))?.heldCaps,
      held,
      'the run records each cap as the lower of the card’s and the snapshot’s',
    );

    // The snapshot then drops again. New runs read the lower caps; the run's
    // own calls stay held to what admission recorded.
    await lowerSnapshot(2, 3);
    let limitsOf = async (runId?: string) => {
      let read = await readRunLimits({
        dbAdapter,
        definitionLookup: {} as CachingDefinitionLookup,
        virtualNetwork,
        automationId: automationId(CLEAN),
        ...(runId ? { runId } : {}),
      });
      if (!read.ok) {
        throw new Error(`the card doesn't read: ${read.message}`);
      }
      return read.caps;
    };
    let fresh = await limitsOf();
    assert.deepEqual(
      [fresh.writes, fresh.resolveCalls],
      [2, 3],
      'a run admitted now is held to the lower caps',
    );
    let ofRun = await limitsOf(run.id);
    assert.deepEqual(
      [ofRun.writes, ofRun.resolveCalls, ofRun.seconds],
      [7, 9, 300],
      'the admitted run’s calls are held to the caps its admission recorded',
    );
  });

  test('a scheduled run of an automation that isn’t switched on is refused', async function (assert) {
    let run = await newRun(CLEAN, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'not-switched-on');
  });

  test('a scheduled run enqueued before its automation was paused or removed doesn’t start', async function (assert) {
    await switchOn(CLEAN);
    let paused = await newRun(CLEAN, { trigger: 'nightly' });
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(CLEAN), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    // Pausing cancels a pending run; this one stands for a run its worker
    // had already taken when the pause landed.
    await query(dbAdapter, [
      "UPDATE automation_runs SET state = 'pending', finished_at = NULL, error_reason = NULL WHERE id =",
      param(paused.id),
    ]);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(paused, { calls });
    await assertRefused(assert, paused, result, calls, 'automation-paused');

    await removeAutomation(
      dbAdapter,
      { automationId: automationId(CLEAN), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    let removed = await newRun(CLEAN, { trigger: 'nightly' });
    result = await attempt(removed, { calls });
    await assertRefused(assert, removed, result, calls, 'not-switched-on');
  });

  test('a run someone started by hand needs no switch-on, and runs while its automation is paused', async function (assert) {
    await switchOn(CLEAN);
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(CLEAN), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    let result = await attempt(await newRun(CLEAN));
    assert.strictEqual(result.state, 'complete');
  });

  test('a payer who lost direct write is refused, and the automation pauses with payer-lost-access', async function (assert) {
    await switchOn(CLEAN, WRITER);
    await query(dbAdapter, [
      'UPDATE realm_user_permissions SET write = false WHERE realm_url =',
      param(realm.url),
      'AND username =',
      param(WRITER),
    ]);
    let run = await newRun(CLEAN, { trigger: 'nightly', actsAs: WRITER });
    let next = await newRun(CLEAN, { trigger: 'nightly', actsAs: WRITER });
    let calls: RunCommandArgs[] = [];
    let reports: string[] = [];
    let result = await attempt(run, {
      calls,
      reportAutomationChange: async ({ automationId }) => {
        reports.push(`automation ${automationId}`);
      },
      reportRunChange: async (runId) => {
        reports.push(`run ${runId}`);
      },
    });
    await assertRefused(assert, run, result, calls, 'not-a-direct-writer');
    let automation = await getAutomation(dbAdapter, automationId(CLEAN));
    assert.strictEqual(automation?.state, 'paused');
    assert.strictEqual(automation?.pauseReason, 'payer-lost-access');
    assert.deepEqual(
      reports.filter((r) => r.startsWith('automation ')),
      [`automation ${automationId(CLEAN)}`],
      "the attempt reports the automation its admission paused, through the worker's reporter",
    );
    assert.true(
      reports.includes(`run ${next.id}`),
      'and the pending run the pause canceled',
    );
    let pending = await getAutomationRun(dbAdapter, next.id);
    assert.strictEqual(
      pending?.state,
      'canceled',
      'the pause cancels the automation’s other pending runs',
    );
    assert.strictEqual(pending?.errorReason, 'payer-lost-access');
  });

  test('a run of an automation that reads another realm carries that realm in its token, and its admission says so', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    let run = await newRun(READS_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    let [token] = Object.values(JSON.parse(calls[0].auth)) as string[];
    let claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    assert.deepEqual(claims.run.grantedRealms, [ROSTER_URL]);
    assert.deepEqual(await admissionLines(run.id), [
      {
        level: 'info',
        data: {
          admitted: true,
          actsAs: OWNER,
          operations: 0,
          readRealms: [ROSTER_URL],
        },
      },
    ]);
  });

  test('a run of an automation that writes another realm carries that realm as one it writes, and its admission says so', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    let [token] = Object.values(JSON.parse(calls[0].auth)) as string[];
    let claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    assert.deepEqual(claims.run.grantedRealms, [ROSTER_URL]);
    assert.deepEqual(claims.run.writeRealms, [ROSTER_URL]);
    assert.deepEqual(await admissionLines(run.id), [
      {
        level: 'info',
        data: {
          admitted: true,
          actsAs: OWNER,
          operations: 0,
          readRealms: [ROSTER_URL],
          writeRealms: [ROSTER_URL],
        },
      },
    ]);
  });

  test('a run whose other realm can’t be reached saves nothing in any realm', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    // The roster realm is registered but not served here, so its commit
    // can't land.
    let result = await attempt(run, {
      answer: async (input) => {
        let started = await getAutomationRun(dbAdapter, run.id);
        await stageRunOverlayFile(
          dbAdapter,
          {
            runId: run.id,
            attempt: started!.attempt!,
            grantedRealm: ROSTER_URL,
          },
          'people.txt',
          new TextEncoder().encode('Ada\n'),
          10,
        );
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: started!.attempt!, grantedRealm: '' },
          'out/synced.txt',
          new TextEncoder().encode('synced'),
          10,
        );
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'error');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.committedAt, null, 'the run didn’t commit');
    let fileRead = (await realm.handle(
      new Request(`${realmURL.href}out/synced.txt`, {
        headers: {
          Accept: 'application/vnd.card+source',
          Authorization: `Bearer ${createJWT(realm, OWNER, ['read', 'write'])}`,
        },
      }),
    ))!;
    assert.strictEqual(
      fileRead.status,
      404,
      'the automation’s own realm saved nothing',
    );
    let claims = (await dbAdapter.execute(
      `SELECT realm_url FROM automation_run_realm_commits WHERE run_id = $1`,
      { bind: [run.id] },
    )) as { realm_url: string }[];
    assert.deepEqual(claims, [], 'no commit was decided');
    let runLog = await readRunLog(dbAdapter, run.id);
    let refused = (runLog?.lines ?? []).find(
      (line) =>
        line.kind === 'commit' &&
        typeof (line.data as { refusedBy?: unknown })?.refusedBy === 'string',
    );
    assert.strictEqual(
      (refused?.data as { refusedBy?: string })?.refusedBy,
      ROSTER_URL,
      'the log names the realm that couldn’t take the writes',
    );
  });

  test('a realm that answers the commit check with a 404 refuses the run’s writes, so no realm saves anything', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let result = await attempt(run, {
      // The roster realm is registered and unarchived, and answers its
      // commit check as a realm with no such route would.
      realmAnswer: (href) =>
        href === new URL(RUN_COMMIT_CHECK_PATH.slice(1), ROSTER_URL).href
          ? new Response('not found', { status: 404 })
          : undefined,
      answer: async (input) => {
        let started = await getAutomationRun(dbAdapter, run.id);
        await stageRunOverlayFile(
          dbAdapter,
          {
            runId: run.id,
            attempt: started!.attempt!,
            grantedRealm: ROSTER_URL,
          },
          'people.txt',
          new TextEncoder().encode('Ada\n'),
          10,
        );
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: started!.attempt!, grantedRealm: '' },
          'out/synced.txt',
          new TextEncoder().encode('synced'),
          10,
        );
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'error');
    let claims = (await dbAdapter.execute(
      `SELECT realm_url FROM automation_run_realm_commits WHERE run_id = $1`,
      { bind: [run.id] },
    )) as { realm_url: string }[];
    assert.deepEqual(claims, [], 'no commit was decided');
    let runLog = await readRunLog(dbAdapter, run.id);
    let refused = (runLog?.lines ?? []).find(
      (line) =>
        line.kind === 'commit' &&
        typeof (line.data as { refusedBy?: unknown })?.refusedBy === 'string',
    );
    assert.strictEqual(
      (refused?.data as { refusedBy?: string })?.refusedBy,
      ROSTER_URL,
      'the log names the realm that didn’t confirm',
    );
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.true(
      row?.errorMessage?.includes(
        `The workspace at ${ROSTER_URL} didn't answer whether it would take the run's writes (404)`,
      ),
      'the realm is served, so the message doesn’t say no workspace is there',
    );
  });

  test('a run checks the realms it writes in the card’s order, the automation’s own realm last, before any realm writes', async function (assert) {
    for (let url of [ZETA_URL, ALPHA_URL]) {
      await insertPermissions(dbAdapter, new URL(url), {
        [OWNER]: ['read', 'write'],
      });
      await registerRealm(url);
    }
    await switchOn(WRITES_TWO);
    let run = await newRun(WRITES_TWO, { trigger: 'nightly' });
    // Neither realm is served here, so the first commit can't land.
    let result = await attempt(run, {
      answer: async (input) => {
        let started = await getAutomationRun(dbAdapter, run.id);
        for (let grantedRealm of [ALPHA_URL, ZETA_URL, '']) {
          await stageRunOverlayFile(
            dbAdapter,
            { runId: run.id, attempt: started!.attempt!, grantedRealm },
            'out/synced.txt',
            new TextEncoder().encode('synced'),
            10,
          );
        }
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'error');
    let runLog = await readRunLog(dbAdapter, run.id);
    let refused = (runLog?.lines ?? []).find(
      (line) =>
        line.kind === 'commit' &&
        typeof (line.data as { refusedBy?: unknown })?.refusedBy === 'string',
    );
    let data = refused?.data as
      | { refusedBy?: string; notCommittedRealms?: string[] }
      | undefined;
    assert.strictEqual(
      data?.refusedBy,
      ZETA_URL,
      'the realms are checked in the card’s order, not alphabetically',
    );
    assert.deepEqual(data?.notCommittedRealms, [
      ZETA_URL,
      ALPHA_URL,
      realmURL.href,
    ]);
  });

  test('a run whose own realm would refuse its writes saves nothing in any realm', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let result = await attempt(run, {
      answer: async (input) => {
        let started = await getAutomationRun(dbAdapter, run.id);
        await reachMilestone(run.id, 'Sync the roster');
        await stageRunOverlayFile(
          dbAdapter,
          {
            runId: run.id,
            attempt: started!.attempt!,
            grantedRealm: ROSTER_URL,
          },
          'people.txt',
          new TextEncoder().encode('Ada\n'),
          10,
        );
        // A file the automation's own realm refuses, put in the overlay
        // directly, as a realm that changed since staging would leave it.
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: started!.attempt!, grantedRealm: '' },
          'realm.json',
          new TextEncoder().encode('{}'),
          10,
        );
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'error');
    let claims = (await dbAdapter.execute(
      `SELECT realm_url FROM automation_run_realm_commits WHERE run_id = $1`,
      { bind: [run.id] },
    )) as { realm_url: string }[];
    assert.deepEqual(claims, [], 'no realm claimed, so no realm saved');
    let runLog = await readRunLog(dbAdapter, run.id);
    let line = (runLog?.lines ?? []).find(
      (each) =>
        each.kind === 'commit' &&
        typeof (each.data as { refusedBy?: unknown })?.refusedBy === 'string',
    );
    assert.ok(line, 'the log says which realm would refuse');
    assert.true((line?.message ?? '').includes('Boxel saved nothing'));
    await assertFailedInCommit(assert, run.id);
  });

  test('a run whose own realm refuses its commit before the run claims it fails in its commit, not in its last milestone', async function (assert) {
    await switchOn(CLEAN);
    let run = await newRun(CLEAN, { trigger: 'nightly' });
    let result = await attempt(run, {
      answer: async (input) => {
        let started = await getAutomationRun(dbAdapter, run.id);
        await reachMilestone(run.id, 'Write the result');
        // A file the realm refuses, put in the overlay directly, as a realm
        // that changed since staging would leave it.
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: started!.attempt!, grantedRealm: '' },
          'realm.json',
          new TextEncoder().encode('{}'),
          10,
        );
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'error');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(row?.commitStartedAt, null, 'no commit was claimed');
    await assertFailedInCommit(assert, run.id);
  });

  test('a run doesn’t start while an earlier run of the automation is still saving', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    // An earlier run decided its commit, and the roster realm, which isn't
    // served here, never took its part.
    let first = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let started = await startAutomationRunAttempt(dbAdapter, first.id, 1);
    assert.strictEqual(started.kind, 'run');
    await stageRunOverlayFile(
      dbAdapter,
      { runId: first.id, attempt: 1, grantedRealm: ROSTER_URL },
      'people.txt',
      new TextEncoder().encode('Ada\n'),
      10,
    );
    assert.strictEqual(
      await decideRunCommit(dbAdapter, { runId: first.id, attempt: 1 }, [
        ROSTER_URL,
        realmURL.href,
      ]),
      'decided',
    );
    assert.ok(
      await finishAutomationRun(dbAdapter, first.id, 1, {
        state: 'error',
        reason: 'commit-pending',
      }),
    );

    let next = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(next, { calls });
    assert.strictEqual(result.state, 'error');
    assert.strictEqual(
      (result as { reason?: string }).reason,
      'earlier-commit-pending',
    );
    assert.deepEqual(calls, [], 'the later run’s script never ran');
    let pending = (await dbAdapter.execute(
      `SELECT realm_url FROM automation_run_realm_commits
         WHERE run_id = $1 AND committed_at IS NULL ORDER BY realm_url`,
      { bind: [first.id] },
    )) as { realm_url: string }[];
    assert.strictEqual(pending.length, 2, 'the earlier commit still waits');
  });

  test('an attempt that takes over a run whose commit was decided finishes the commit rather than abandoning it', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    assert.strictEqual(
      (await startAutomationRunAttempt(dbAdapter, run.id, 1)).kind,
      'run',
    );
    await stageRunOverlayFile(
      dbAdapter,
      { runId: run.id, attempt: 1, grantedRealm: ROSTER_URL },
      'people.txt',
      new TextEncoder().encode('Ada\n'),
      10,
    );
    assert.strictEqual(
      await decideRunCommit(dbAdapter, { runId: run.id, attempt: 1 }, [
        ROSTER_URL,
        realmURL.href,
      ]),
      'decided',
    );
    // The first attempt stopped after the decision; a retry takes the run
    // over. The roster realm isn't served here, so the commit can't land
    // yet, and the run waits on it rather than ending as interrupted.
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls, reservationId: 2 });
    assert.deepEqual(calls, [], 'the retry runs no script');
    assert.strictEqual(
      (result as { reason?: string }).reason,
      'commit-pending',
    );
    let overlay = (await dbAdapter.execute(
      `SELECT count(*)::int AS n FROM run_overlay_files WHERE run_id = $1`,
      { bind: [run.id] },
    )) as { n: number }[];
    assert.strictEqual(
      overlay[0].n,
      1,
      'the run keeps the files still to land',
    );
  });

  test('a run that acts as the payer writes only the realms the payer agreed it may write, whatever the card gives', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(WRITES_ROSTER);
    // A card edit the index hook hasn't paused the automation for yet: the
    // card gives write where the snapshot agreed only to read.
    await query(dbAdapter, [
      "UPDATE automations SET caps_snapshot = jsonb_set(caps_snapshot, '{writeRealms}', '[]'::jsonb) WHERE automation_id =",
      param(automationId(WRITES_ROSTER)),
    ]);
    let run = await newRun(WRITES_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    let [token] = Object.values(JSON.parse(calls[0].auth)) as string[];
    let claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    assert.deepEqual(claims.run.grantedRealms, [ROSTER_URL]);
    assert.deepEqual(claims.run.writeRealms, []);
  });

  test('a run that acts as the payer reaches only the realms the payer agreed to, whatever the card names', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    // A card edit the index hook hasn't paused the automation for yet: the
    // card names a realm the snapshot lacks.
    await query(dbAdapter, [
      "UPDATE automations SET caps_snapshot = jsonb_set(caps_snapshot, '{readRealms}', '[]'::jsonb) WHERE automation_id =",
      param(automationId(READS_ROSTER)),
    ]);
    let run = await newRun(READS_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    let [token] = Object.values(JSON.parse(calls[0].auth)) as string[];
    let claims = JSON.parse(
      Buffer.from(token.split('.')[1], 'base64url').toString(),
    );
    assert.deepEqual(claims.run.grantedRealms, []);
  });

  test('a payer who no longer administers a realm the automation reads is refused, and the automation pauses with realm-access-lost', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    await query(dbAdapter, [
      'UPDATE realm_user_permissions SET write = false WHERE realm_url =',
      param(ROSTER_URL),
      'AND username =',
      param(OWNER),
    ]);
    let run = await newRun(READS_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'realm-not-administered');
    let automation = await getAutomation(dbAdapter, automationId(READS_ROSTER));
    assert.strictEqual(automation?.state, 'paused');
    assert.strictEqual(automation?.pauseReason, 'realm-access-lost');
    assert.deepEqual(
      automation?.pauseProblems?.map(({ code, realm }) => ({ code, realm })),
      [{ code: 'realm-not-administered', realm: ROSTER_URL }],
      'the pause names the realm',
    );
  });

  test('a scheduled run of an automation that reads an archived realm is refused, and the automation pauses naming the realm', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    await archiveRealm(dbAdapter, new URL(ROSTER_URL));
    let run = await newRun(READS_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'read-realm-archived');
    let automation = await getAutomation(dbAdapter, automationId(READS_ROSTER));
    assert.strictEqual(automation?.pauseReason, 'read-realm-archived');
    assert.deepEqual(
      automation?.pauseProblems?.map(({ realm }) => realm),
      [ROSTER_URL],
    );
  });

  test('a scheduled run of an automation that reads a deleted realm is refused, and the automation pauses naming the realm', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    await query(dbAdapter, [
      'DELETE FROM realm_registry WHERE url =',
      param(ROSTER_URL),
    ]);
    await query(dbAdapter, [
      'DELETE FROM realm_user_permissions WHERE realm_url =',
      param(ROSTER_URL),
    ]);
    let run = await newRun(READS_ROSTER, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'read-realm-deleted');
    let automation = await getAutomation(dbAdapter, automationId(READS_ROSTER));
    assert.strictEqual(
      automation?.pauseReason,
      'read-realm-deleted',
      'a deleted realm reads as deleted, not as one the payer lost',
    );
  });

  test('a run started by hand by someone who doesn’t administer a realm the automation reads is refused, and no automation pauses', async function (assert) {
    await insertPermissions(dbAdapter, new URL(ROSTER_URL), {
      [OWNER]: ['read', 'write'],
      [WRITER]: ['read'],
    });
    await registerRealm(ROSTER_URL);
    await switchOn(READS_ROSTER);
    let run = await newRun(READS_ROSTER, { actsAs: WRITER });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'realm-not-administered');
    let automation = await getAutomation(dbAdapter, automationId(READS_ROSTER));
    assert.strictEqual(automation?.state, 'active', 'the payer still pays');
  });

  test('someone who isn’t a direct writer is refused a run they started, and no automation pauses', async function (assert) {
    await switchOn(CLEAN);
    let run = await newRun(CLEAN, { actsAs: READER });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'not-a-direct-writer');
    let automation = await getAutomation(dbAdapter, automationId(CLEAN));
    assert.strictEqual(automation?.state, 'active', 'the payer still pays');
  });

  test('a run whose identity’s sessions were revoked after the run was given their authority is refused', async function (assert) {
    let run = await newRun(CLEAN);
    await revokeSessionsAt(
      OWNER,
      Math.floor(Date.parse(run.createdAt) / 1000) + 60,
    );
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'session-revoked');
  });

  test('sessions revoked before the run was given its identity’s authority don’t refuse it', async function (assert) {
    let run = await newRun(CLEAN);
    await revokeSessionsAt(
      OWNER,
      Math.floor(Date.parse(run.createdAt) / 1000) - 60,
    );
    let result = await attempt(run);
    assert.strictEqual(result.state, 'complete');
  });

  test('a scheduled run whose trigger the card no longer names is still held to the automation’s row', async function (assert) {
    await switchOn(CLEAN);
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(CLEAN), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    let run = await newRun(CLEAN, { trigger: 'renamed-since' });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'automation-paused');
  });

  test('a scheduled run enqueued before a resume made someone else the payer doesn’t start as the old payer', async function (assert) {
    await switchOn(CLEAN, OWNER);
    let run = await newRun(CLEAN, { trigger: 'nightly', actsAs: WRITER });
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'payer-changed');
  });

  test('a payer whose sessions were revoked or whose account can’t sign in pauses the automation with payer-lost-access', async function (assert) {
    let automation = await switchOn(CLEAN);
    await revokeSessionsAt(OWNER, automation.scheduledSince + 60);
    // The run was enqueued well after the revocation, so only the payer's
    // switch-on, not the run's own start, places the revocation after the
    // run was given the payer's authority.
    let revoked = await newRun(CLEAN, { trigger: 'nightly' });
    await query(dbAdapter, [
      'UPDATE automation_runs SET created_at = to_timestamp(',
      param(automation.scheduledSince + 3600),
      ') WHERE id =',
      param(revoked.id),
    ]);
    let calls: RunCommandArgs[] = [];
    let paused: string[] = [];
    let result = await attempt(revoked, {
      calls,
      reportAutomationChange: async ({ automationId }) => {
        paused.push(automationId);
      },
    });
    await assertRefused(assert, revoked, result, calls, 'session-revoked');
    let row = await getAutomation(dbAdapter, automationId(CLEAN));
    assert.strictEqual(row?.state, 'paused');
    assert.strictEqual(row?.pauseReason, 'payer-lost-access');
    assert.deepEqual(
      paused,
      [automationId(CLEAN)],
      'pauseForPayerLostAccess reports the automation it paused',
    );

    await removeAutomation(
      dbAdapter,
      { automationId: automationId(CLEAN), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    await revokeSessionsAt(OWNER, 0);
    await switchOn(CLEAN);
    testAccountStandings.set(OWNER, 'deactivated');
    let deactivated = await newRun(CLEAN, { trigger: 'nightly' });
    result = await attempt(deactivated, { calls });
    await assertRefused(
      assert,
      deactivated,
      result,
      calls,
      'account-deactivated',
    );
    row = await getAutomation(dbAdapter, automationId(CLEAN));
    assert.strictEqual(row?.pauseReason, 'payer-lost-access');
  });

  test('a run whose identity’s account is deactivated, locked or gone is refused', async function (assert) {
    for (let standing of ['deactivated', 'locked', 'missing'] as const) {
      testAccountStandings.set(OWNER, standing);
      let run = await newRun(CLEAN);
      let calls: RunCommandArgs[] = [];
      let result = await attempt(run, { calls });
      await assertRefused(assert, run, result, calls, 'account-deactivated');
    }
  });

  test('a worker that can’t ask about the account refuses the run', async function (assert) {
    let calls: RunCommandArgs[] = [];
    let run = await newRun(CLEAN);
    let result = await attempt(run, { calls, checks: () => undefined });
    await assertRefused(assert, run, result, calls, 'account-unverifiable');

    let failing = await newRun(CLEAN);
    result = await attempt(failing, {
      calls,
      checks: (real) => ({
        ...real,
        accountStanding: async () => {
          throw new Error('the Matrix server is down');
        },
      }),
    });
    await assertRefused(assert, failing, result, calls, 'account-unverifiable');
    let row = await getAutomationRun(dbAdapter, failing.id);
    assert.false(
      row?.errorMessage?.includes('the Matrix server is down'),
      'what the Matrix server answered stays out of the run, which the realm’s writers read',
    );
  });

  // A batch `run` sent, in `state`, as the batch submit records it.
  async function sentBatch(
    run: AutomationRun,
    { state = 'validating' }: { state?: string } = {},
  ) {
    return await recordAIBatch(dbAdapter, {
      batchId: `batch_${randomUUID()}`,
      runId: run.id,
      actsAs: run.actsAs,
      realm: run.realm,
      automationId: run.automationId,
      model: 'openai/gpt-4o-mini',
      requestCount: 1,
      estimatedUsd: 0.01,
      runAIReservation: randomUUID(),
      reservedCredits: 0,
      deadline: new Date(Date.now() + 3600 * 1000),
      expiresAt: null,
      state,
    });
  }

  // The journal of a pass whose script wrote a file and then waits on one AI
  // request, as its tab hands it to the realm server with the batch.
  const JOURNAL: RunJournalEntry[] = [
    {
      method: 'fs.writeText',
      args: JSON.stringify(['out/first-pass.txt', 'before the batch']),
      value: 'null',
    },
    {
      method: 'resolve',
      args: JSON.stringify([{ prompt: 'summarize the inbox' }]),
      customId: 'request-0',
    },
  ];

  // A tab whose script, in attempt `attempt` of `run`, writes a file and
  // then waits on nothing but an AI request. Like the host, it stages the
  // file, sends the request as a batch with the run's journal, and answers
  // that the run waits on that batch.
  function sendsBatch(run: AutomationRun, attempt: number): TabAnswer {
    return async (input) => {
      await stageRunOverlayFile(
        dbAdapter,
        { runId: run.id, attempt, grantedRealm: '' },
        'out/first-pass.txt',
        new TextEncoder().encode('before the batch'),
        10,
      );
      let batch = await sentBatch(run);
      await saveRunJournal(dbAdapterQuerier(dbAdapter), run.id, JOURNAL);
      return {
        state: 'waiting',
        batchId: batch.batchId,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      };
    };
  }

  // Runs `run`'s first pass, as attempt `reservationId`, to the batch it
  // ends on, and marks the batch completed: the run waits for its next pass.
  async function waitOnBatch(run: AutomationRun, reservationId = 7) {
    let result = await attempt(run, {
      reservationId,
      answer: sendsBatch(run, reservationId),
    });
    if (result.state !== 'waiting') {
      throw new Error(`the first pass didn't wait: ${JSON.stringify(result)}`);
    }
    await query(dbAdapter, [
      "UPDATE ai_batches SET state = 'completed' WHERE run_id =",
      param(run.id),
    ]);
    return (await getAutomationRun(dbAdapter, run.id))!;
  }

  // Makes the waiting run pending again, as the tick does when it enqueues
  // the job of the run's next pass.
  async function pendAgain(run: AutomationRun) {
    await query(dbAdapter, [
      "UPDATE automation_runs SET state = 'pending' WHERE id =",
      param(run.id),
      "AND state = 'waiting'",
    ]);
    return (await getAutomationRun(dbAdapter, run.id))!;
  }

  // The files staged for the run, as `attempt:path`.
  async function stagedFiles(runId: string) {
    let rows = await query(dbAdapter, [
      'SELECT attempt, path FROM run_overlay_files WHERE run_id =',
      param(runId),
      'ORDER BY attempt, path',
    ]);
    return rows.map((row) => `${row.attempt}:${row.path}`);
  }

  // The script input the tab was given on its `index`th call.
  function inputOf(calls: RunCommandArgs[], index = 0) {
    return (calls[index].commandInput as { json: AutomationScriptInput }).json;
  }

  // A queue that keeps what it is asked to publish.
  function recordingQueue(published: unknown[] = []) {
    return {
      publish: async (args: unknown) => {
        published.push(args);
        return {
          id: published.length,
          done: new Promise(() => {}),
        } as unknown as Job<any>;
      },
      destroy: async () => {},
    } as unknown as QueuePublisher;
  }

  test('a pass that sends its AI requests as a batch leaves the run waiting, with what it staged as the base of the next pass and its job’s input kept with the journal', async function (assert) {
    await switchOn(BATCHED);
    let run = await newRun(BATCHED, { trigger: 'nightly' });
    let calls: RunCommandArgs[] = [];
    let reports: string[] = [];
    let result = await attempt(run, {
      calls,
      answer: sendsBatch(run, 7),
      reportRunChange: async (runId) => {
        reports.push(runId);
      },
    });

    assert.deepEqual(result, { state: 'waiting' });
    assert.true(
      inputOf(calls).batching,
      'the card and the automation turn batched AI on, so the pass may batch',
    );
    assert.strictEqual(inputOf(calls).replayFrom, null, 'a first pass');
    let waiting = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      {
        state: waiting?.state,
        passStartedAt: waiting?.passStartedAt,
        admittedAt: waiting?.admittedAt,
        overlayBaseAttempt: waiting?.overlayBaseAttempt,
        finishedAt: waiting?.finishedAt,
      },
      {
        state: 'waiting',
        passStartedAt: null,
        admittedAt: null,
        overlayBaseAttempt: 7,
        finishedAt: null,
      },
      'the run waits, with no pass going, and the attempt’s staged files as its base',
    );
    assert.ok(waiting?.startedAt, 'the run keeps its first start');
    assert.deepEqual(
      await stagedFiles(run.id),
      ['7:out/first-pass.txt'],
      'what the pass staged is kept',
    );
    let journal = await getRunJournal(dbAdapter, run.id);
    assert.deepEqual(journal?.entries, JOURNAL);
    let { scheduledAt, ...jobInput } = journal!.jobInput!;
    assert.deepEqual(
      jobInput,
      { runId: run.id, dryRun: false },
      'the journal keeps the job input the next pass is enqueued with',
    );
    assert.false(Number.isNaN(Date.parse(scheduledAt)));
    let [batch] = await query(dbAdapter, [
      'SELECT batch_id FROM ai_batches WHERE run_id =',
      param(run.id),
    ]);
    let runLog = await readRunLog(dbAdapter, run.id);
    assert.deepEqual(
      runLog?.lines
        .filter((line) => line.data?.waiting)
        .map((line) => line.data?.batch),
      [String(batch.batch_id)],
      'the run’s log says which batch it waits on',
    );
    assert.true(reports.includes(run.id), 'the wait is reported');
  });

  test('a later pass is held to the caps its first pass was admitted with, and tells its script those, when the card’s caps are lowered while the run waits', async function (assert) {
    await switchOn(BATCHED);
    let waiting = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    let firstCaps = waiting.heldCaps;
    assert.strictEqual(firstCaps?.responseBytes, SPENDING_CAPS.responseBytes);

    // The card's response size cap is lowered while the run waits on its
    // batch, which doesn't pause the automation.
    await realm.write(
      `${BATCHED}.json`,
      automationCard(BATCHED, {
        caps: { ...BATCHED_CAPS, responseBytes: 1024 },
        batchedAI: true,
      })[`${BATCHED}.json`],
    );
    await realm.indexing();

    let calls: RunCommandArgs[] = [];
    let result = await attempt(await pendAgain(waiting), {
      calls,
      reservationId: 8,
      answer: completes,
    });

    assert.strictEqual(result.state, 'complete', JSON.stringify(result));
    assert.strictEqual(
      inputOf(calls).replayFrom,
      waiting.startedAt,
      'a later pass',
    );
    assert.strictEqual(
      inputOf(calls).automation.caps.responseBytes,
      SPENDING_CAPS.responseBytes,
      'the replay’s script gets the caps its first pass got, so it takes the same path',
    );
    assert.deepEqual(
      (await getAutomationRun(dbAdapter, waiting.id))?.heldCaps,
      firstCaps,
      'the run stays held to the caps it was first admitted with',
    );
  });

  test('a later pass tells its script the credit caps its first pass did, when the card’s credit cap is lowered while the run waits', async function (assert) {
    await switchOn(BATCHED);
    let first: RunCommandArgs[] = [];
    let run = await newRun(BATCHED, { trigger: 'nightly' });
    let result = await attempt(run, {
      calls: first,
      reservationId: 7,
      answer: sendsBatch(run, 7),
    });
    assert.strictEqual(result.state, 'waiting', JSON.stringify(result));
    let told = {
      dailyCredits: null,
      monthlyCredits: SPENDING_CAPS.monthlyCredits,
    };
    let { dailyCredits, monthlyCredits } = inputOf(first).automation.caps;
    assert.deepEqual(
      { dailyCredits, monthlyCredits },
      told,
      'the first pass’s script is told the card’s credit caps',
    );
    let waiting = (await getAutomationRun(dbAdapter, run.id))!;
    assert.deepEqual(
      waiting.scriptCreditCaps,
      told,
      'and the run records them',
    );
    await query(dbAdapter, [
      "UPDATE ai_batches SET state = 'completed' WHERE run_id =",
      param(run.id),
    ]);

    // The card's monthly credit cap is lowered while the run waits on its
    // batch, which doesn't pause the automation.
    await realm.write(
      `${BATCHED}.json`,
      automationCard(BATCHED, {
        caps: { ...BATCHED_CAPS, monthlyCredits: 1_500 },
        batchedAI: true,
      })[`${BATCHED}.json`],
    );
    await realm.indexing();

    let later: RunCommandArgs[] = [];
    result = await attempt(await pendAgain(waiting), {
      calls: later,
      reservationId: 8,
      answer: completes,
    });
    assert.strictEqual(result.state, 'complete', JSON.stringify(result));
    assert.strictEqual(
      inputOf(later).replayFrom,
      waiting.startedAt,
      'a later pass',
    );
    ({ dailyCredits, monthlyCredits } = inputOf(later).automation.caps);
    assert.deepEqual(
      { dailyCredits, monthlyCredits },
      told,
      'the replay’s script is told the credit caps its first pass was, so it takes the same path',
    );
    assert.deepEqual(
      (await getAutomationRun(dbAdapter, run.id))?.scriptCreditCaps,
      told,
      'the run keeps them recorded',
    );
  });

  test('a later pass replays the run from its first start, and one whose tab doesn’t replay it puts the run back to waiting with its base as it was', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    // A tab on a host that doesn't replay a run's journal: its script runs
    // from the start, as a first pass, and stages what it writes.
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      reservationId: 8,
      answer: async () => {
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: 8, grantedRealm: '' },
          'out/second-pass.txt',
          new TextEncoder().encode('never lands'),
          10,
        );
        return { state: 'complete' } as AutomationScriptOutcome;
      },
    });

    assert.deepEqual(result, {
      state: 'waiting',
      reason: 'replay-tab-too-old',
    });
    assert.strictEqual(
      inputOf(calls).replayFrom,
      run.startedAt,
      'the pass replays the run from its first start',
    );
    assert.true(inputOf(calls).batching, 'the run has batches left');
    let held = (await getAutomationRun(dbAdapter, run.id))!;
    assert.deepEqual(
      [held.state, held.overlayBaseAttempt, held.passStartedAt],
      ['waiting', 7, null],
    );
    assert.deepEqual(
      await stagedFiles(run.id),
      ['7:out/first-pass.txt'],
      'nothing the pass staged lands, and the base stays',
    );
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      ['replay-tab-too-old'],
      'the run’s log says why the pass was held',
    );

    // A tab that replays the journal: its pass starts from the base, and the
    // run commits once its script finishes.
    run = await pendAgain(held);
    let startedWith: string[] = [];
    result = await attempt(run, {
      reservationId: 9,
      answer: async (input) => {
        startedWith = await stagedFiles(run.id);
        return completes(input);
      },
    });
    assert.strictEqual(result.state, 'complete');
    assert.deepEqual(
      startedWith.filter((file) => file.startsWith('9:')),
      ['9:out/first-pass.txt'],
      'the pass starts from what the first pass staged',
    );
    let done = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(done?.state, 'complete');
    assert.ok(done?.committedAt, 'the run commits once');
    assert.strictEqual(
      await getRunJournal(dbAdapter, run.id),
      undefined,
      'the journal goes once the run ends',
    );
  });

  test('a later pass whose person’s sessions are revoked once its script has finished, before its commit, puts the run back to waiting rather than ending it', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );
    let finished = false;

    let result = await attempt(run, {
      reservationId: 8,
      answer: async (input) => {
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: 8, grantedRealm: '' },
          'out/second-pass.txt',
          new TextEncoder().encode('never lands'),
          10,
        );
        finished = true;
        return completes(input);
      },
      // The run's change is reported once its script's end is recorded,
      // right before its commit: the revocation lands between the two.
      reportRunChange: async () => {
        if (!finished) {
          return;
        }
        finished = false;
        await revokeSessionsAt(OWNER, Math.floor(Date.now() / 1000) + 10);
      },
    });

    assert.deepEqual(result, { state: 'waiting', reason: 'session-revoked' });
    let held = (await getAutomationRun(dbAdapter, run.id))!;
    assert.deepEqual(
      [held.state, held.overlayBaseAttempt, held.committedAt ?? null],
      ['waiting', 7, null],
      'the run waits with the base its batch left, and nothing is committed',
    );
    assert.deepEqual(
      await stagedFiles(run.id),
      ['7:out/first-pass.txt'],
      'nothing the pass staged lands, and the base stays',
    );
  });

  test('a later pass whose commit is refused for revoked sessions after the commit was claimed ends, rather than staying running', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );
    let finished = false;

    let result = await attempt(run, {
      reservationId: 8,
      answer: async (input) => {
        finished = true;
        return completes(input);
      },
      // Once the script's end is recorded: an earlier try of the commit
      // claimed it, and the sessions are revoked, so the realm refuses the
      // commit and the run can't go back to waiting.
      reportRunChange: async () => {
        if (!finished) {
          return;
        }
        finished = false;
        await query(dbAdapter, [
          'UPDATE automation_runs SET commit_started_at = now() WHERE id =',
          param(run.id),
        ]);
        await revokeSessionsAt(OWNER, Math.floor(Date.now() / 1000) + 10);
      },
    });

    assert.notStrictEqual(result.state, 'waiting', JSON.stringify(result));
    let ended = await getAutomationRun(dbAdapter, run.id);
    assert.notStrictEqual(
      ended?.state,
      'running',
      'the commit’s refusal finishes the run',
    );
    assert.notStrictEqual(ended?.state, 'waiting');
  });

  test('a later pass whose person’s sessions are revoked while its script runs puts the run back to waiting with its base, rather than ending it', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: async (input) => {
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: 8, grantedRealm: '' },
          'out/second-pass.txt',
          new TextEncoder().encode('never lands'),
          10,
        );
        // The revocation refuses the pass's calls, and the tab stops the
        // script.
        await query(dbAdapter, [
          `INSERT INTO users (matrix_user_id, sessions_revoked_at)
             VALUES (`,
          param(OWNER),
          `, EXTRACT(EPOCH FROM now())::bigint + 10)
             ON CONFLICT (matrix_user_id)
             DO UPDATE SET sessions_revoked_at = EXCLUDED.sessions_revoked_at`,
        ]);
        return {
          state: 'error',
          reason: 'stopped',
          message: 'The run stopped running',
          ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
        } as AutomationScriptOutcome;
      },
    });

    assert.deepEqual(result, { state: 'waiting', reason: 'session-revoked' });
    let held = (await getAutomationRun(dbAdapter, run.id))!;
    assert.deepEqual(
      [held.state, held.overlayBaseAttempt, held.errorReason],
      ['waiting', 7, null],
      'the run waits with the base its batch left',
    );
    assert.deepEqual(
      await stagedFiles(run.id),
      ['7:out/first-pass.txt'],
      'nothing the pass staged lands, and the base stays',
    );
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      ['session-revoked'],
      'the run’s log says why the pass was held',
    );
    assert.notStrictEqual(
      await getRunJournal(dbAdapter, run.id),
      undefined,
      'the journal its batch left stays for the next pass',
    );
  });

  test('a later pass the realm server put back to waiting while its script ran is left waiting, whatever its tab answers, and nothing it staged lands', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: async (input) => {
        await stageRunOverlayFile(
          dbAdapter,
          { runId: run.id, attempt: 8, grantedRealm: '' },
          'out/second-pass.txt',
          new TextEncoder().encode('never lands'),
          10,
        );
        // A call the pass made was refused for something only a person can
        // fix, and the script caught the refusal and finished.
        await holdWaitedAutomationRunOnRefusal(dbAdapter, run.id, 8, {
          reason: 'not-a-direct-writer',
          message: 'refused',
        });
        return completes(input);
      },
    });

    assert.deepEqual(result, { state: 'waiting' });
    let held = (await getAutomationRun(dbAdapter, run.id))!;
    assert.deepEqual(
      [held.state, held.overlayBaseAttempt, held.committedAt],
      ['waiting', 7, null],
      'the run waits with its base, and nothing commits',
    );
    assert.deepEqual(await stagedFiles(run.id), ['7:out/first-pass.txt']);
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      ['not-a-direct-writer'],
      'the run’s log says why the pass was held, once',
    );
  });

  test('a later pass whose person’s sessions are revoked after it sent a call out of the realm ends the run, since its next pass would send the call again', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: async (input) => {
        // The pass makes a `callApi` call, which its journal holds only
        // until the pass ends, and then the revocation refuses its calls.
        let counted = await countAutomationRunCall(
          dbAdapter,
          run.id,
          8,
          'callApiCalls',
          10,
        );
        assert.strictEqual(counted.kind, 'counted');
        await query(dbAdapter, [
          `INSERT INTO users (matrix_user_id, sessions_revoked_at)
             VALUES (`,
          param(OWNER),
          `, EXTRACT(EPOCH FROM now())::bigint + 10)
             ON CONFLICT (matrix_user_id)
             DO UPDATE SET sessions_revoked_at = EXCLUDED.sessions_revoked_at`,
        ]);
        return {
          state: 'error',
          reason: 'stopped',
          message: 'The run stopped running',
          ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
        } as AutomationScriptOutcome;
      },
    });

    assert.deepEqual([result.state, result.reason], ['error', 'stopped']);
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.state,
      'error',
      'the run ends rather than waiting',
    );
    assert.deepEqual(await heldLines(run.id), [], 'nothing says it was held');
  });

  test('a first pass whose person’s sessions are revoked while its script runs still ends the run', async function (assert) {
    await switchOn(BATCHED);
    let run = await newRun(BATCHED, { trigger: 'nightly' });
    let result = await attempt(run, {
      answer: async () => {
        await query(dbAdapter, [
          `INSERT INTO users (matrix_user_id, sessions_revoked_at)
             VALUES (`,
          param(OWNER),
          `, EXTRACT(EPOCH FROM now())::bigint + 10)
             ON CONFLICT (matrix_user_id)
             DO UPDATE SET sessions_revoked_at = EXCLUDED.sessions_revoked_at`,
        ]);
        return {
          state: 'error',
          reason: 'stopped',
          message: 'The run stopped running',
        } as AutomationScriptOutcome;
      },
    });
    assert.deepEqual([result.state, result.reason], ['error', 'stopped']);
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.state,
      'error',
    );
  });

  test('a pass that finds its batch still being answered and not yet due puts the run back to waiting, with no backoff', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: (input) => ({
        state: 'waiting',
        batchNotDue: true,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      }),
    });

    assert.deepEqual(result, { state: 'waiting', reason: 'batch-not-due' });
    let held = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      [held?.state, held?.overlayBaseAttempt],
      ['waiting', 7],
      'the run waits with the base its batch left',
    );
    let [batch] = await query(dbAdapter, [
      'SELECT unreadable_count, retry_at FROM ai_batches WHERE run_id =',
      param(run.id),
    ]);
    assert.deepEqual(
      [Number(batch.unreadable_count), batch.retry_at],
      [0, null],
      'the batch gets no backoff',
    );
  });

  test('an attempt that takes a pass over right after its batch submit keeps the run’s job input when it puts the run back to waiting', async function (assert) {
    await switchOn(BATCHED);
    let run = await newRun(BATCHED);
    let started = await startAutomationRunAttempt(dbAdapter, run.id, 7);
    if (started.kind !== 'run') {
      throw new Error(`expected the attempt to run, got ${started.kind}`);
    }
    // The first pass submitted its batch, which kept its journal and base,
    // and its worker stopped before it waited the run.
    await sentBatch(started.run);
    assert.true(
      await keepRunJournalAndBase(dbAdapter, run.id, 7, JOURNAL),
      'the submit kept the journal and base',
    );
    assert.strictEqual(
      (await getRunJournal(dbAdapter, run.id))?.jobInput,
      null,
      'the submit keeps no job input',
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: (input) => ({
        state: 'waiting',
        batchNotDue: true,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      }),
    });

    assert.deepEqual(result, { state: 'waiting', reason: 'batch-not-due' });
    let journal = await getRunJournal(dbAdapter, run.id);
    assert.strictEqual(
      journal?.jobInput?.triggerKind,
      'manual',
      'the run keeps its job’s input, so its next pass starts as a Run now',
    );
    assert.strictEqual(journal?.jobInput?.runId, run.id);
    assert.notStrictEqual(
      journal?.scriptHash,
      null,
      'and the hash of the script its passes run',
    );
    assert.deepEqual(
      journal?.entries,
      JOURNAL,
      'the journal the batch carried is kept as it was',
    );
  });

  test('a trigger’s run whose pass was going when a resume changed the payer acts as the new payer from its next pass', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );
    // The resume made someone else the payer while the run's pass went on,
    // and the pass ended on its batch again.
    await query(dbAdapter, [
      'UPDATE automations SET payer =',
      param(WRITER),
      'WHERE automation_id =',
      param(automationId(BATCHED)),
    ]);

    let result = await attempt(run, { reservationId: 8 });

    assert.strictEqual(result.state, 'complete', JSON.stringify(result));
    let done = await getAutomationRun(dbAdapter, run.id);
    assert.strictEqual(done?.actsAs, WRITER, 'the run acts as the new payer');
  });

  test('a Run now run started while its automation was already paused commits after a batch submit that doesn’t become a batch', async function (assert) {
    await switchOn(BATCHED);
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(BATCHED), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    let run = await newRun(BATCHED);

    let result = await attempt(run, {
      answer: async (input) => {
        await recordAIBatchSubmit(dbAdapter, {
          runId: run.id,
          actsAs: run.actsAs,
          realm: run.realm,
          automationId: run.automationId,
          model: 'openai/gpt-4o-mini',
          requestCount: 1,
          estimatedUsd: 0.01,
          runAIReservation: randomUUID(),
          answerBy: new Date(Date.now() + 60_000),
        });
        return completes(input);
      },
    });

    assert.strictEqual(result.state, 'complete', JSON.stringify(result));
  });

  test('a first pass a pause left running for its batch submit is canceled before its commit once the submit doesn’t become a batch', async function (assert) {
    await switchOn(BATCHED);
    let run = await newRun(BATCHED, { trigger: 'nightly' });

    let result = await attempt(run, {
      answer: async (input) => {
        await recordAIBatchSubmit(dbAdapter, {
          runId: run.id,
          actsAs: run.actsAs,
          realm: run.realm,
          automationId: run.automationId,
          model: 'openai/gpt-4o-mini',
          requestCount: 1,
          estimatedUsd: 0.01,
          runAIReservation: randomUUID(),
          answerBy: new Date(Date.now() + 60_000),
        });
        await pauseAutomation(
          dbAdapter,
          { automationId: run.automationId, user: OWNER },
          { matrixServerName: 'localhost', virtualNetwork },
        );
        assert.strictEqual(
          (await getAutomationRun(dbAdapter, run.id))?.state,
          'running',
          'the pause leaves the pass running while its submit is in flight',
        );
        // The submit didn't become a batch, and the pass went on.
        return completes(input);
      },
    });

    assert.deepEqual(result, { state: 'left', reason: 'canceled' });
    let canceled = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      [canceled?.state, canceled?.canceledBy, canceled?.committedAt ?? null],
      ['canceled', OWNER, null],
      'the run is canceled by the pause, and commits nothing',
    );
  });

  test('a later pass whose script changed while the run waited ends the run, and the script never runs again', async function (assert) {
    await switchOn(BATCHED);
    let waiting = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    let [journal] = await query(dbAdapter, [
      'SELECT script_hash FROM automation_run_journals WHERE run_id =',
      param(waiting.id),
    ]);
    assert.ok(journal?.script_hash, 'the wait keeps the script’s hash');
    await query(dbAdapter, [
      "UPDATE automation_run_journals SET script_hash = 'another script' WHERE run_id =",
      param(waiting.id),
    ]);

    let calls: RunCommandArgs[] = [];
    let result = await attempt(await pendAgain(waiting), {
      calls,
      reservationId: 8,
    });

    assert.deepEqual(
      [result.state, result.reason],
      ['error', 'script-changed'],
    );
    assert.strictEqual(calls.length, 0, 'the script never ran again');
  });

  test('a pass that finds its batch completed but unreadable puts the run back to waiting, and the tick starts it again once the batch’s backoff has passed', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: (input) => ({
        state: 'waiting',
        batchUnreadable: true,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      }),
    });

    assert.deepEqual(result, { state: 'waiting', reason: 'batch-unreadable' });
    let held = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      [held?.state, held?.overlayBaseAttempt],
      ['waiting', 7],
      'the run waits with the base its batch left',
    );
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      ['batch-unreadable'],
      'the run’s log says why the pass was held',
    );
    let [batch] = await query(dbAdapter, [
      'SELECT batch_id, deadline_missed_at, unreadable_count, EXTRACT(EPOCH FROM retry_at - now()) AS wait FROM ai_batches WHERE run_id =',
      param(run.id),
    ]);
    assert.strictEqual(
      batch.deadline_missed_at,
      null,
      'nothing fell back to the normal price',
    );
    assert.strictEqual(Number(batch.unreadable_count), 1);
    let wait = Number(batch.wait);
    let aboutAMinute = wait > 50 && wait <= 60;
    assert.true(aboutAMinute, `the first wait is a minute (${wait})`);

    // The tick waits out the batch's backoff before it starts the run's next
    // pass, so a batch that stays unreadable doesn't cost a tab a minute.
    let now = Math.floor(Date.now() / 1000);
    let early = await startDueWaitingRuns(dbAdapter, {
      queue: recordingQueue(),
      virtualNetwork,
      now: now + 30,
      automationId: automationId(BATCHED),
    });
    assert.deepEqual(early, [], 'the run waits within its backoff');
    let later = await startDueWaitingRuns(dbAdapter, {
      queue: recordingQueue(),
      virtualNetwork,
      now: now + 90,
      automationId: automationId(BATCHED),
    });
    assert.deepEqual(
      later.map((outcome) => [outcome.kind, outcome.runId, outcome.batchId]),
      [['started', run.id, batch.batch_id]],
      'once the backoff has passed, the tick starts its next pass',
    );
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.state,
      'pending',
    );
  });

  test('a pass whose journal read never reached the realm server puts the run back to waiting on its batch’s backoff, rather than ending it', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let result = await attempt(run, {
      reservationId: 8,
      answer: (input) => ({
        state: 'waiting',
        journalUnreachable: true,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      }),
    });

    assert.deepEqual(result, {
      state: 'waiting',
      reason: 'journal-unreachable',
    });
    let held = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      [held?.state, held?.overlayBaseAttempt],
      ['waiting', 7],
      'the run waits with the base its batch left',
    );
    assert.deepEqual(
      (await heldLines(run.id)).map((line) => line.data?.reason),
      ['journal-unreachable'],
      'the run’s log says why the pass was held',
    );
    let [batch] = await query(dbAdapter, [
      'SELECT unreadable_count, retry_at IS NOT NULL AS backing_off FROM ai_batches WHERE run_id =',
      param(run.id),
    ]);
    assert.deepEqual(
      [Number(batch.unreadable_count), batch.backing_off],
      [1, true],
      'the tick waits out the batch’s backoff before the next pass',
    );

    // A tab that answers so after its pass sent a request ran its script,
    // and holding it would send the request again.
    let sentOut = await pendAgain(held!);
    let ended = await attempt(sentOut, {
      reservationId: 9,
      answer: async (input) => {
        await query(dbAdapter, [
          'UPDATE automation_runs SET pass_sent_out = true WHERE id =',
          param(sentOut.id),
        ]);
        return {
          state: 'waiting',
          journalUnreachable: true,
          ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
        };
      },
    });
    assert.deepEqual(
      [ended.state, ended.reason],
      ['error', 'journal-unreachable'],
      'a pass that sent a request ends the run',
    );

    // The tick starts only a waiting run that has a batch, so one with none
    // ends rather than waiting with nothing to start it again.
    let orphan = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );
    await query(dbAdapter, [
      'DELETE FROM ai_batches WHERE run_id =',
      param(orphan.id),
    ]);
    let orphaned = await attempt(orphan, {
      reservationId: 10,
      answer: (input) => ({
        state: 'waiting',
        journalUnreachable: true,
        ...(input.replayFrom ? { replayedFrom: input.replayFrom } : {}),
      }),
    });
    assert.deepEqual(
      [orphaned.state, orphaned.reason],
      ['error', 'journal-unreachable'],
      'a run with no batch to wait on ends',
    );
    assert.true(
      (await getAutomationRun(dbAdapter, orphan.id))?.errorMessage?.includes(
        'no batch to wait on',
      ),
      'the run says it ended for having no batch, not for having sent requests',
    );
  });

  test('a pause leaves a waiting run as it is, and a pass that starts while its automation is paused or waiting for a key approval is held rather than ended', async function (assert) {
    await switchOn(BATCHED);
    let waiting = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(BATCHED), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, waiting.id))?.state,
      'waiting',
      'the pause keeps the run',
    );

    // Stands for a pass the tick started before the pause landed.
    let run = await pendAgain(waiting);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls, reservationId: 8 });
    await assertHeld(assert, run, result, calls, 'automation-paused');
    assert.deepEqual(
      await stagedFiles(run.id),
      ['7:out/first-pass.txt'],
      'the run keeps the base its batch left',
    );

    await query(dbAdapter, [
      "UPDATE automations SET state = 'waiting-for-key-approval', pause_reason = NULL, paused_by = NULL, next_run = NULL WHERE automation_id =",
      param(automationId(BATCHED)),
    ]);
    run = await pendAgain(run);
    calls = [];
    result = await attempt(run, { calls, reservationId: 9 });
    assert.deepEqual(result, {
      state: 'waiting',
      reason: 'waiting-for-key-approval',
    });
    assert.strictEqual(calls.length, 0, 'the script never ran');
    assert.strictEqual(
      (await getAutomationRun(dbAdapter, run.id))?.state,
      'waiting',
      'the run waits with its automation',
    );
  });

  test('a pass whose payer lost access pauses the automation, and the pause holds the run rather than ending it', async function (assert) {
    let automation = await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );
    // The run acts as the payer, on their authority from the switch-on.
    await revokeSessionsAt(OWNER, automation.scheduledSince + 60);

    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls, reservationId: 8 });

    await assertHeld(assert, run, result, calls, 'session-revoked');
    let paused = await getAutomation(dbAdapter, automationId(BATCHED));
    assert.deepEqual(
      [paused?.state, paused?.pauseReason],
      ['paused', 'payer-lost-access'],
    );
  });

  test('a pass whose key approval ended is held by the wait for a key approval it starts, not ended', async function (assert) {
    await switchOn(BATCHED);
    let run = await pendAgain(
      await waitOnBatch(await newRun(BATCHED, { trigger: 'nightly' })),
    );

    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      reservationId: 8,
      realmAdmission: () =>
        admissionAnswer({
          code: 'key-approval-ended',
          detail: 'the approval no longer matches',
        }),
    });

    assert.strictEqual(result.state, 'waiting');
    assert.strictEqual(calls.length, 0, 'the script never ran');
    assert.strictEqual(
      (await getAutomation(dbAdapter, automationId(BATCHED)))?.state,
      'waiting-for-key-approval',
    );
    let held = await getAutomationRun(dbAdapter, run.id);
    assert.deepEqual(
      [held?.state, held?.overlayBaseAttempt],
      ['waiting', 7],
      'the run waits with the automation',
    );
  });

  test('a resume makes the direct writer who resumed the identity of each waiting run, on their authority from the resume, and starts the runs whose batches are answered', async function (assert) {
    await switchOn(BATCHED);
    let waiting = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    let options = { matrixServerName: 'localhost', virtualNetwork };
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(BATCHED), user: OWNER },
      options,
    );
    // The submitter's sessions are revoked during the pause, and the
    // writer's before the resume: neither strands the batch's results.
    let pausedAt = Math.floor(Date.now() / 1000);
    await revokeSessionsAt(OWNER, pausedAt);
    await revokeSessionsAt(WRITER, pausedAt - 60);
    let resumed = await resumeAutomation(
      dbAdapter,
      {
        automationId: automationId(BATCHED),
        user: WRITER,
        declaration: await declarationOf(BATCHED),
        admit: admitAnyPayer,
      },
      { ...options, now: pausedAt + 1 },
    );
    assert.true(resumed.ok);
    let row = await getAutomationRun(dbAdapter, waiting.id);
    assert.deepEqual([row?.state, row?.actsAs], ['waiting', WRITER]);
    let [batch] = await query(dbAdapter, [
      'SELECT acts_as FROM ai_batches WHERE run_id =',
      param(waiting.id),
    ]);
    assert.strictEqual(
      batch.acts_as,
      OWNER,
      'the batch stays billed to the identity of the run that submitted it',
    );

    let published: unknown[] = [];
    let started = await startResumedWaitingRuns(
      dbAdapter,
      automationId(BATCHED),
      { queue: recordingQueue(published), virtualNetwork },
    );
    assert.deepEqual(
      started.map((outcome) => [outcome.kind, outcome.runId]),
      [['started', waiting.id]],
      'the run’s next pass is enqueued at once',
    );
    assert.strictEqual(published.length, 1);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(
      (await getAutomationRun(dbAdapter, waiting.id))!,
      { calls, reservationId: 8 },
    );
    assert.strictEqual(result.state, 'complete');
    assert.strictEqual(
      calls[0].userId,
      WRITER,
      'the run’s tab acts as whoever resumed',
    );
  });

  test('a run’s passes share its time limit: each pass gets what the earlier passes left, counted from the pass’s start', async function (assert) {
    await switchOn(BATCHED);
    let waiting = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    // The run's first pass started an hour ago and its passes took 100 s
    // of its 300-second limit.
    await query(dbAdapter, [
      "UPDATE automation_runs SET started_at = now() - interval '1 hour', passes_tab_ms = 100000 WHERE id =",
      param(waiting.id),
    ]);
    let run = await pendAgain(waiting);
    let before = Date.now();
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls, reservationId: 8 });
    assert.strictEqual(result.state, 'complete');
    let input = inputOf(calls);
    assert.strictEqual(
      input.replayFrom,
      run.startedAt,
      'the script’s clock reads from the run’s first start',
    );
    let leftOver = input.secondsCap > 190 && input.secondsCap <= 200;
    assert.true(
      leftOver,
      `the pass gets what the earlier passes left (${input.secondsCap} s)`,
    );
    assert.true(Date.parse(input.endsAt) >= before + 190_000);

    // A run whose passes used the whole limit is over.
    let spent = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    await query(dbAdapter, [
      'UPDATE automation_runs SET passes_tab_ms = 300000 WHERE id =',
      param(spent.id),
    ]);
    calls = [];
    result = await attempt(await pendAgain(spent), {
      calls,
      reservationId: 8,
    });
    assert.deepEqual(
      [result.state, result.reason],
      ['error', 'timed-out'],
      'a run whose passes used its limit is over',
    );
    assert.strictEqual(calls.length, 0, 'its script never ran again');

    // A retry of a pass gets what is left of the pass's time.
    let retried = await waitOnBatch(
      await newRun(BATCHED, { trigger: 'nightly' }),
    );
    await query(dbAdapter, [
      "UPDATE automation_runs SET state = 'pending', pass_started_at = now() - interval '400 seconds' WHERE id =",
      param(retried.id),
    ]);
    calls = [];
    result = await attempt((await getAutomationRun(dbAdapter, retried.id))!, {
      calls,
      reservationId: 8,
    });
    assert.deepEqual(
      [result.state, result.reason],
      ['error', 'timed-out'],
      'a pass that has used its time is over',
    );
    assert.strictEqual(calls.length, 0, 'the script never ran');
  });

  test('the realm server refuses a batch submit once the card turns batched AI off, though the caps snapshot still has it on', async function (assert) {
    let submitsEnabled = process.env.AI_BATCH_SUBMITS_ENABLED;
    process.env.AI_BATCH_SUBMITS_ENABLED = 'true';
    let original = automationCard(BATCHED, {
      caps: SPENDING_CAPS,
      batchedAI: true,
    })[`${BATCHED}.json`];
    try {
      await switchOn(BATCHED);
      let pending = await newRun(BATCHED, { trigger: 'nightly' });
      let started = await startAutomationRunAttempt(dbAdapter, pending.id, 1);
      if (started.kind !== 'run') {
        throw new Error(`expected the attempt to run, got ${started.kind}`);
      }
      let token = mintRunToken({
        realmSecretSeed,
        run: started.run,
        realmURL: realm.url,
        readRealms: [],
        writesCap: 10,
        realmServerURL: new URL('/', realm.url).href,
        timeLimitSeconds: 600,
      });
      let submit = () =>
        request
          .post('/_ai-batches')
          .set('Accept', 'application/json')
          .set('Content-Type', 'application/json')
          .set('Authorization', `Bearer ${token}`)
          .send({
            model: 'openai/gpt-4o-mini',
            deadlineSeconds: 3600,
            requests: [
              {
                customId: 'r1',
                body: { messages: [{ role: 'user', content: 'hi' }] },
              },
            ],
            journal: [{ method: 'resolve', args: '[{}]', customId: 'r1' }],
          });
      let optedIn = await submit();
      assert.notOk(
        optedIn.text.includes("hasn't turned on batched AI"),
        `a card with batched AI on passes the opt-in: ${optedIn.status} ${optedIn.text}`,
      );

      let doc = JSON.parse(original);
      delete doc.data.attributes.batchedAI;
      await realm.write(`${BATCHED}.json`, JSON.stringify(doc, null, 2));
      assert.true(
        (await getAutomation(dbAdapter, automationId(BATCHED)))?.capsSnapshot
          .batchedAI,
        'the caps snapshot still has batched AI on',
      );
      let optedOut = await submit();
      assert.strictEqual(optedOut.status, 403, optedOut.text);
      assert.true(
        optedOut.text.includes("hasn't turned on batched AI"),
        optedOut.text,
      );

      // A card whose declaration no longer reads pauses the automation as
      // `invalid-declaration`, which leaves the pass running: its submit is
      // refused, since the card no longer says it opts in.
      await realm.write(`${BATCHED}.json`, original);
      await query(dbAdapter, [
        "UPDATE automations SET state = 'paused', pause_reason = 'invalid-declaration' WHERE automation_id =",
        param(automationId(BATCHED)),
      ]);
      let broken = await submit();
      assert.strictEqual(broken.status, 403, broken.text);
      assert.true(
        broken.text.includes("hasn't turned on batched AI"),
        broken.text,
      );
    } finally {
      await realm.write(`${BATCHED}.json`, original);
      if (submitsEnabled === undefined) {
        delete process.env.AI_BATCH_SUBMITS_ENABLED;
      } else {
        process.env.AI_BATCH_SUBMITS_ENABLED = submitsEnabled;
      }
    }
  });

  test('a pass batches only for a run, not a Preview, whose card and automation both turn batched AI on, while the run has batches left, and a pass of such a card that can’t batch says why', async function (assert) {
    // Whether the run's pass was given batching, and the reasons its log
    // gives for sending its AI requests at the normal price.
    async function batching(run: AutomationRun) {
      let calls: RunCommandArgs[] = [];
      let result = await attempt(run, { calls });
      assert.strictEqual(result.state, 'complete');
      let lines = (await readRunLog(dbAdapter, run.id))?.lines ?? [];
      return {
        batching: inputOf(calls).batching,
        unbatched: lines
          .filter((line) => line.data?.unbatchedReason !== undefined)
          .map((line) => line.data?.unbatchedReason),
      };
    }
    // The reason the run's report gives.
    async function reported(run: AutomationRun) {
      let read = await readAutomationRunSummary(
        dbAdapter,
        { runId: run.id, user: OWNER },
        { matrixServerName: 'localhost', virtualNetwork },
      );
      if (!read.ok) {
        throw new Error(`the run's report doesn't read: ${read.reason}`);
      }
      return read.summary.unbatchedAI?.reason;
    }

    // A Run now of an automation that isn't switched on.
    let offRunNow = await newRun(BATCHED);
    assert.deepEqual(
      await batching(offRunNow),
      { batching: false, unbatched: ['not-switched-on'] },
      'a Run now of an automation that isn’t switched on sends its AI requests at the normal price, and says why',
    );
    assert.strictEqual(
      await reported(offRunNow),
      'not-switched-on',
      'its report gives the reason',
    );

    await switchOn(BATCHED);
    await switchOn(CLEAN);
    assert.deepEqual(
      await batching(await newRun(BATCHED, { trigger: 'nightly' })),
      { batching: true, unbatched: [] },
      'a run of an automation that batches AI',
    );
    let onRunNow = await newRun(BATCHED);
    assert.deepEqual(
      await batching(onRunNow),
      { batching: true, unbatched: [] },
      'a Run now of that automation batches, as its scheduled runs do',
    );
    assert.strictEqual(
      await reported(onRunNow),
      undefined,
      'its report gives no reason',
    );
    assert.deepEqual(
      await batching(await newRun(BATCHED, { dryRun: true })),
      { batching: false, unbatched: ['preview'] },
      'a Preview sends its AI requests at the normal price',
    );
    assert.deepEqual(
      await batching(await newRun(CLEAN, { trigger: 'nightly' })),
      { batching: false, unbatched: [] },
      'a card that doesn’t turn batched AI on has no reason to give',
    );

    // Runs whose earlier passes sent batches.
    let oneLeft = await newRun(BATCHED, { trigger: 'nightly' });
    let noneLeft = await newRun(BATCHED, { trigger: 'nightly' });
    for (let sent = 0; sent < MAX_RUN_BATCHES; sent++) {
      if (sent < MAX_RUN_BATCHES - 1) {
        await sentBatch(oneLeft, { state: 'completed' });
      }
      await sentBatch(noneLeft, { state: 'completed' });
    }
    assert.deepEqual(
      await batching(oneLeft),
      { batching: true, unbatched: [] },
      'a run with a batch left',
    );
    assert.deepEqual(
      await batching(noneLeft),
      { batching: false, unbatched: ['no-batches-left'] },
      `a run that has sent ${MAX_RUN_BATCHES} batches sends its AI requests at the normal price`,
    );

    // The card turns batched AI on, and the caps its payer agreed to don't.
    await query(dbAdapter, [
      "UPDATE automations SET caps_snapshot = jsonb_set(caps_snapshot, '{batchedAI}', 'false') WHERE automation_id =",
      param(automationId(BATCHED)),
    ]);
    assert.deepEqual(
      await batching(await newRun(BATCHED, { trigger: 'nightly' })),
      { batching: false, unbatched: ['switched-on-without-batched-ai'] },
      'an automation whose caps snapshot doesn’t turn batched AI on',
    );
    assert.deepEqual(
      await batching(await newRun(BATCHED)),
      { batching: false, unbatched: ['switched-on-without-batched-ai'] },
      'a Run now of that automation',
    );

    // A Run now while the automation is paused: a run that waited on a batch
    // would wait for the resume, so it doesn't batch.
    await query(dbAdapter, [
      "UPDATE automations SET caps_snapshot = jsonb_set(caps_snapshot, '{batchedAI}', 'true') WHERE automation_id =",
      param(automationId(BATCHED)),
    ]);
    await pauseAutomation(
      dbAdapter,
      { automationId: automationId(BATCHED), user: OWNER },
      { matrixServerName: 'localhost', virtualNetwork },
    );
    let pausedRunNow = await newRun(BATCHED);
    assert.deepEqual(
      await batching(pausedRunNow),
      { batching: false, unbatched: ['automation-not-active'] },
      'a Run now of a paused automation sends its AI requests at the normal price, and says why',
    );
    assert.strictEqual(await reported(pausedRunNow), 'automation-not-active');
  });

  test('a script that doesn’t parse is refused before it runs', async function (assert) {
    let run = await newRun(BROKEN);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'script-error');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.true(row?.errorMessage?.includes("doesn't parse"));
  });

  test('a script that carries its own library is admitted and reaches the tab whole', async function (assert) {
    assert.strictEqual(LIBRARY_SIZED_SCRIPT.length, 150_000);
    let run = await newRun(LIBRARY_SIZED);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    assert.strictEqual(result.state, 'complete');
    assert.strictEqual(calls.length, 1, 'the script ran');
    let input = (calls[0].commandInput as { json: AutomationScriptInput }).json;
    assert.strictEqual(
      input.code,
      LIBRARY_SIZED_SCRIPT,
      'the tab is given the whole script',
    );
  });

  test('a script longer than a run takes is refused before it runs', async function (assert) {
    let run = await newRun(TOO_LONG);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'script-error');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.true(
      row?.errorMessage?.endsWith(
        `must be between 1 and ${MAX_AUTOMATION_SCRIPT_CHARS} characters`,
      ),
      'the run says how long a script may be',
    );
  });

  test('a script too long once encoded for the tab is refused before it runs', async function (assert) {
    assert.true(ENCODES_TOO_LONG_SCRIPT.length < MAX_AUTOMATION_SCRIPT_CHARS);
    let run = await newRun(ENCODES_TOO_LONG);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'script-error');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.true(
      row?.errorMessage?.includes(
        `more than the ${MAX_AUTOMATION_SCRIPT_ENCODED_CHARS} a run takes`,
      ),
      'the run says the encoded script is too long',
    );
  });

  test('an operation that isn’t approved for automations refuses the run', async function (assert) {
    let run = await newRun(NEEDS_APPROVAL);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, { calls });
    await assertRefused(assert, run, result, calls, 'binding-not-approved');
    let row = await getAutomationRun(dbAdapter, run.id);
    assert.true(
      row?.errorMessage?.startsWith('The declared operation "list" on Inbox'),
      'the run says which operation was refused',
    );
  });

  test('each refusal of a declared operation ends the run with its code', async function (assert) {
    for (let code of [
      'share-suspended',
      'binding-needs-reapproval',
      'credential-rejected',
    ]) {
      let run = await newRun(NEEDS_APPROVAL);
      let calls: RunCommandArgs[] = [];
      let result = await attempt(run, {
        calls,
        realmAdmission: () =>
          admissionAnswer({
            code,
            detail: `refused with ${code}`,
            operation: 'list',
            targetType: INBOX,
          }),
      });
      await assertRefused(assert, run, result, calls, code);
    }
  });

  test('a scheduled run enqueued before its automation began waiting for key approval doesn’t start, and a run by hand still does', async function (assert) {
    await switchOn(CLEAN);
    let scheduled = await newRun(CLEAN, { trigger: 'nightly' });
    await query(dbAdapter, [
      "UPDATE automations SET state = 'waiting-for-key-approval', next_run = NULL WHERE automation_id =",
      param(automationId(CLEAN)),
    ]);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(scheduled, { calls });
    await assertRefused(
      assert,
      scheduled,
      result,
      calls,
      'waiting-for-key-approval',
    );
    result = await attempt(await newRun(CLEAN));
    assert.strictEqual(result.state, 'complete');
  });

  test('a scheduled run the realm refuses for a key approval moves its automation to waiting for key approval, and the refusal counts toward no failure streak', async function (assert) {
    for (let code of [
      'key-approval-ended',
      'binding-not-approved',
      'binding-needs-reapproval',
      'share-suspended',
    ]) {
      await switchOn(NEEDS_APPROVAL);
      let run = await newRun(NEEDS_APPROVAL, { trigger: 'nightly' });
      let pending = await newRun(NEEDS_APPROVAL, { trigger: 'nightly' });
      let changed: string[] = [];
      let calls: RunCommandArgs[] = [];
      let result = await attempt(run, {
        calls,
        realmAdmission: () =>
          admissionAnswer({
            code,
            detail: `refused with ${code}`,
            operation: 'list',
            targetType: INBOX,
          }),
        reportAutomationChange: async ({ automationId }) => {
          changed.push(automationId);
        },
      });
      await assertRefused(assert, run, result, calls, code);
      let row = await getAutomation(dbAdapter, automationId(NEEDS_APPROVAL));
      assert.strictEqual(row?.state, 'waiting-for-key-approval', code);
      assert.strictEqual(row?.nextRun, null, code);
      assert.deepEqual(changed, [automationId(NEEDS_APPROVAL)], code);
      let other = await getAutomationRun(dbAdapter, pending.id);
      assert.strictEqual(other?.state, 'canceled', `${code}: pending runs end`);
      assert.strictEqual(other?.errorReason, 'waiting-for-key-approval');
      let failures = await readAutomationFailures(
        dbAdapterQuerier(dbAdapter),
        automationId(NEEDS_APPROVAL),
      );
      assert.strictEqual(failures.inARow, 0, `${code} isn't a failure`);
      await removeAutomation(
        dbAdapter,
        { automationId: automationId(NEEDS_APPROVAL), user: OWNER },
        { matrixServerName: 'localhost', virtualNetwork },
      );
    }
  });

  test('the admission line of a run a share refused names the share', async function (assert) {
    let run = await newRun(NEEDS_APPROVAL);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      realmAdmission: () =>
        admissionAnswer({
          code: 'share-suspended',
          detail: 'the share is suspended',
          operation: 'list',
          targetType: INBOX,
          shareId: 'share-1',
        }),
    });
    await assertRefused(assert, run, result, calls, 'share-suspended');
    let [line] = await admissionLines(run.id);
    assert.strictEqual(
      line?.data?.shareId,
      'share-1',
      'the admission line keeps the share, which a notice opens the fix for',
    );
    assert.strictEqual(line?.data?.operation, 'list');
  });

  test('a run started by hand that the realm refuses for a key approval leaves its automation as it is', async function (assert) {
    await switchOn(NEEDS_APPROVAL);
    let run = await newRun(NEEDS_APPROVAL);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      realmAdmission: () =>
        admissionAnswer({
          code: 'binding-not-approved',
          detail: 'refused',
          operation: 'list',
          targetType: INBOX,
        }),
    });
    await assertRefused(assert, run, result, calls, 'binding-not-approved');
    let [line] = await admissionLines(run.id);
    assert.deepEqual(
      {
        operation: line?.data?.operation,
        targetModule: line?.data?.targetModule,
        targetName: line?.data?.targetName,
      },
      {
        operation: 'list',
        targetModule: INBOX.module,
        targetName: INBOX.name,
      },
      'the admission line names the operation refused and the type it is declared on, which a notice links its fix to',
    );
    assert.strictEqual(
      line?.data?.shareId,
      undefined,
      'a refusal no share raised names none',
    );
    assert.strictEqual(
      (await getAutomation(dbAdapter, automationId(NEEDS_APPROVAL)))?.state,
      'active',
    );
  });

  test('a realm that can’t be asked about the operations refuses the run', async function (assert) {
    let run = await newRun(NEEDS_APPROVAL);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      realmAdmission: () => new Response('down', { status: 503 }),
    });
    await assertRefused(assert, run, result, calls, 'run-admission-failed');
  });

  test('the realm refuses an admission request that doesn’t carry a run’s token', async function (assert) {
    let response = await request
      .get(`/${new URL(realm.url).pathname.split('/')[1]}/_run-admission`)
      .set('Accept', 'application/vnd.api+json')
      .set(
        'Authorization',
        `Bearer ${createJWT(realm, OWNER, ['read', 'write'])}`,
      );
    assert.strictEqual(response.status, 403);
    assert.strictEqual(response.body.errors[0].code, 'not-a-run');
  });

  test('the spending check runs last, and its refusal ends the run', async function (assert) {
    let asked: string[] = [];
    let run = await newRun(CLEAN);
    let calls: RunCommandArgs[] = [];
    let result = await attempt(run, {
      calls,
      checks: (real) => ({
        ...real,
        admitSpending: async ({ run: admitted }) => {
          asked.push(admitted.id);
          return {
            reason: 'insufficient-credits',
            message: 'The balance is below the minimum',
          };
        },
      }),
    });
    await assertRefused(assert, run, result, calls, 'insufficient-credits');
    assert.deepEqual(asked, [run.id]);

    asked.length = 0;
    testAccountStandings.set(OWNER, 'deactivated');
    await attempt(await newRun(CLEAN), {
      checks: (real) => ({
        ...real,
        admitSpending: async ({ run: admitted }) => {
          asked.push(admitted.id);
          return undefined;
        },
      }),
    });
    assert.deepEqual(asked, [], 'a run refused earlier is never priced');
  });
  module('the spending check', function (hooks) {
    let ceiling: number;

    hooks.beforeEach(function () {
      ceiling = Math.ceil(
        runCostCeiling({ ...SPENDING_CAPS, aiCredits: 0 }, testPricing())
          .totalCredits,
      );
    });

    // The real spending check, at the test prices and, when given, the
    // clock `now` (unix seconds).
    function spending({
      now,
      pricing = testPricing,
    }: {
      now?: number;
      pricing?: () => ReturnType<typeof testPricing> | undefined;
    } = {}) {
      return (real: AutomationAdmissionChecks) => ({
        ...real,
        admitSpending: buildAdmitSpending({
          dbAdapter,
          pricing,
          ...(now !== undefined ? { now: () => now } : {}),
        }),
      });
    }

    // Gives `user` `credits` more credits to spend.
    async function fund(user: string, credits: number) {
      await ensureTestUser(dbAdapter, user);
      let { id } = (await getUserByMatrixUserId(dbAdapter, user))!;
      await addToCreditsLedger(dbAdapter, {
        userId: id,
        creditAmount: credits,
        creditType: 'extra_credit',
        subscriptionCycleId: null,
      });
      return id;
    }

    // Charges `credits` to `user` as `what`, dated `seconds` (unix).
    async function charge(
      user: string,
      credits: number,
      seconds: number,
      what: SpendCharge,
    ) {
      await ensureTestUser(dbAdapter, user);
      let { id: userId } = (await getUserByMatrixUserId(dbAdapter, user))!;
      let chargeId = randomUUID();
      await addToCreditsLedger(dbAdapter, {
        userId,
        creditAmount: -credits,
        creditType: 'extra_credit_used',
        subscriptionCycleId: null,
        charge: what,
        chargeId,
      });
      await query(dbAdapter, [
        'UPDATE credits_ledger SET created_at =',
        param(seconds),
        'WHERE charge_id =',
        param(chargeId),
      ]);
    }

    test('the minimum balance is one run’s cost ceiling, never below the floor', async function (assert) {
      assert.true(
        ceiling < testPricing().values.minimumBalanceFloorCredits,
        'the test card’s ceiling is below the floor',
      );
      await fund(OWNER, 999);
      let calls: RunCommandArgs[] = [];
      let short = await newRun(SPENDING);
      let result = await attempt(short, { calls, checks: spending() });
      await assertRefused(assert, short, result, calls, 'insufficient-credits');
      let message = (await getAutomationRun(dbAdapter, short.id))?.errorMessage;
      assert.true(
        message?.includes('1,000 credits'),
        'the refusal names the minimum',
      );
      assert.false(
        message?.includes('999'),
        'the refusal never says what the person holds, since every direct writer reads it',
      );

      await fund(OWNER, 1);
      let run = await newRun(SPENDING);
      result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.costCeilingCredits,
        ceiling,
        'the admitted run holds its cost ceiling',
      );
    });

    test('file traffic a person hasn’t been charged for yet holds their credits, whoever’s automation it was', async function (assert) {
      await fund(OWNER, 1_000);
      let countTraffic = async (payer: string, credits: number) =>
        await query(dbAdapter, [
          'INSERT INTO automation_file_traffic_days (automation_id, day, payer, by_hand, realm, read_bytes, written_bytes, credits) VALUES (',
          param(automationId(DAILY)),
          ", '2026-11-14',",
          param(payer),
          ', true,',
          param(ri(realm.url)),
          ', 0, 0,',
          param(credits),
          ')',
        ]);
      await countTraffic(OWNER, 1);
      let calls: RunCommandArgs[] = [];
      let short = await newRun(SPENDING);
      let result = await attempt(short, { calls, checks: spending() });
      await assertRefused(assert, short, result, calls, 'insufficient-credits');

      // The charge for it draws the credits it held, and someone else's
      // traffic holds nothing of this person's.
      await countTraffic(WRITER, 400);
      await fund(OWNER, 1);
      await charge(OWNER, 1, Math.floor(Date.now() / 1000), {
        kind: 'file_traffic',
        realm: ri(realm.url),
        automationId: automationId(DAILY),
        day: '2026-11-14',
        pricingVersion: 'test',
      });
      result = await attempt(await newRun(SPENDING), { checks: spending() });
      assert.strictEqual(result.state, 'complete');
    });

    test('a payer’s short balance puts the automation into waiting for credits, and it continues at its next due run once the balance recovers', async function (assert) {
      await switchOn(SPENDING);
      await fund(OWNER, 500);
      let calls: RunCommandArgs[] = [];
      let short = await newRun(SPENDING, { trigger: 'nightly' });
      let result = await attempt(short, { calls, checks: spending() });
      await assertRefused(assert, short, result, calls, 'insufficient-credits');
      let automation = await getAutomation(dbAdapter, automationId(SPENDING));
      assert.strictEqual(automation?.state, 'waiting-for-credits');
      assert.strictEqual(automation?.pauseReason, null);

      // Still short: the next due run waits too.
      let stillShort = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(stillShort, { checks: spending() });
      assert.strictEqual(result.reason, 'insufficient-credits');
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SPENDING)))?.state,
        'waiting-for-credits',
      );

      await fund(OWNER, 500);
      let next = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(next, { checks: spending() });
      assert.strictEqual(result.state, 'complete');
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SPENDING)))?.state,
        'active',
        'the first run admitted once the balance recovers makes it active',
      );
    });

    test('the tick ends waits for credits, oldest first, only while the payer’s available credits cover each one’s minimum balance on top of the others', async function (assert) {
      let older = automationId(SPENDING);
      let newer = automationId(DAILY);
      await switchOn(SPENDING);
      await switchOn(DAILY);
      // Nothing is due, so the tick only checks the waits.
      await query(dbAdapter, [
        'UPDATE automations SET next_run = NULL WHERE automation_id IN (',
        param(older),
        ',',
        param(newer),
        ')',
      ]);
      let minimumOf = async (id: typeof older) => {
        let { seconds, responseBytes } = (await getAutomation(dbAdapter, id))!
          .capsSnapshot;
        return Math.max(
          Math.ceil(
            runCostCeiling(
              { seconds, responseBytes, aiCredits: 0 },
              testPricing(),
            ).totalCredits,
          ),
          testPricing().values.minimumBalanceFloorCredits,
        );
      };
      let olderMinimum = await minimumOf(older);
      let newerMinimum = await minimumOf(newer);
      // Enough for either minimum alone, but not both.
      await fund(OWNER, olderMinimum + newerMinimum - 1);
      // Another run holds credits, leaving too few for either.
      let other = await newRun(SPENDING);
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', attempt = 7 WHERE id =",
        param(other.id),
      ]);
      await holdAutomationRunCredits(dbAdapter, other.id, 7, newerMinimum);
      for (let id of [older, newer]) {
        await setAutomationWaitingForCredits(dbAdapter, id, {
          payer: OWNER,
          waiting: true,
        });
      }
      await query(dbAdapter, [
        "UPDATE automations SET updated_at = updated_at + interval '1 second' WHERE automation_id =",
        param(newer),
      ]);
      let tick = async () =>
        await automationTick({
          dbAdapter,
          queuePublisher: { publish: async () => ({}) },
          virtualNetwork,
          definitionLookup: {},
          log,
          reportStatus: () => {},
          reportRealmEvent: () => {},
          automationAdmissionChecks: {
            endCreditWaits: buildEndCreditWaits({
              dbAdapter,
              pricing: testPricing,
            }),
          },
        } as any)({ jobInfo: { jobId: 1, reservationId: 1 } } as any);
      let state = async (id: typeof older) =>
        (await getAutomation(dbAdapter, id))?.state;

      assert.strictEqual((await tick()).creditWaitsEnded, 0);
      assert.strictEqual(await state(older), 'waiting-for-credits');
      assert.strictEqual(await state(newer), 'waiting-for-credits');

      // The other run ends and its charge releases the hold. Nothing is
      // added to the balance.
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'canceled', finished_at = now() WHERE id =",
        param(other.id),
      ]);
      await chargeAutomationRun({
        dbAdapter,
        meteredCharges: meteredChargesFor(dbAdapter, testPricing),
        runId: other.id,
        log,
      });
      assert.strictEqual(
        (await tick()).creditWaitsEnded,
        1,
        'one run’s worth of credits ends one wait',
      );
      assert.strictEqual(await state(older), 'active', 'the older wait ends');
      assert.strictEqual(
        await state(newer),
        'waiting-for-credits',
        'the newer wait stands, since the older one’s minimum is spoken for',
      );

      await fund(OWNER, 1);
      assert.strictEqual((await tick()).creditWaitsEnded, 1);
      assert.strictEqual(await state(newer), 'active');
    });

    test('a payer whose credit check throws leaves the payer’s waits standing and is reported, rather than throwing', async function (assert) {
      let id = automationId(SPENDING);
      await switchOn(SPENDING);
      await setAutomationWaitingForCredits(dbAdapter, id, {
        payer: OWNER,
        waiting: true,
      });
      let { ended, failed } = await endCoveredCreditWaits(
        dbAdapter,
        async () => {
          throw new Error('boom');
        },
      );
      assert.deepEqual(ended, []);
      assert.deepEqual(
        failed.map(({ payer }) => payer),
        [OWNER],
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, id))?.state,
        'waiting-for-credits',
      );
    });

    test('a move into or out of waiting for credits reports the automation once, and a run that moves nothing reports nothing', async function (assert) {
      let id = automationId(SPENDING);
      await switchOn(SPENDING);
      await fund(OWNER, 500);
      // Each report with the state the row holds when it arrives.
      let reports: string[] = [];
      let reportAutomationChange: ReportAutomationChange = async ({
        automationId: reported,
        realm,
      }) => {
        let automation = await getAutomation(dbAdapter, reported);
        reports.push(`${reported} in ${realm} ${automation?.state}`);
      };

      let short = await newRun(SPENDING, { trigger: 'nightly' });
      let result = await attempt(short, {
        checks: spending(),
        reportAutomationChange,
      });
      assert.strictEqual(result.reason, 'insufficient-credits');
      assert.deepEqual(
        reports,
        [`${id} in ${short.realm} waiting-for-credits`],
        'a short run that moves the automation to waiting reports it',
      );

      reports = [];
      let stillShort = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(stillShort, {
        checks: spending(),
        reportAutomationChange,
      });
      assert.strictEqual(result.reason, 'insufficient-credits');
      assert.deepEqual(
        reports,
        [],
        'a short run of an automation already waiting reports nothing',
      );

      // Enough for two runs: the first holds up to a run's ceiling, and the
      // second still has the minimum balance left.
      await fund(OWNER, 1500);
      let funded = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(funded, {
        checks: spending(),
        reportAutomationChange,
      });
      assert.strictEqual(result.state, 'complete');
      assert.deepEqual(
        reports,
        [`${id} in ${funded.realm} active`],
        'the funded run that makes it active again reports it',
      );

      reports = [];
      let again = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(again, {
        checks: spending(),
        reportAutomationChange,
      });
      assert.strictEqual(result.state, 'complete');
      assert.deepEqual(
        reports,
        [],
        'a funded run of an active automation reports nothing',
      );
    });

    test('waiting for credits never moves a paused or done automation, or one whose payer changed', async function (assert) {
      let id = automationId(SPENDING);
      await switchOn(SPENDING);
      let setState = async (state: string, pauseReason: string | null) =>
        await query(dbAdapter, [
          'UPDATE automations SET state =',
          param(state),
          ', pause_reason =',
          param(pauseReason),
          'WHERE automation_id =',
          param(id),
        ]);
      let state = async () => (await getAutomation(dbAdapter, id))?.state;

      await setState('paused', 'requested');
      assert.strictEqual(
        await setAutomationWaitingForCredits(dbAdapter, id, {
          payer: OWNER,
          waiting: true,
        }),
        undefined,
      );
      assert.strictEqual(
        await state(),
        'paused',
        'a short run never resurrects a paused automation',
      );

      await setState('done', null);
      await setAutomationWaitingForCredits(dbAdapter, id, {
        payer: OWNER,
        waiting: true,
      });
      assert.strictEqual(await state(), 'done');

      await setState('active', null);
      assert.strictEqual(
        await setAutomationWaitingForCredits(dbAdapter, id, {
          payer: WRITER,
          waiting: true,
        }),
        undefined,
      );
      assert.strictEqual(
        await state(),
        'active',
        'a run that acts as someone other than the payer doesn’t move it',
      );

      await setState('waiting-for-credits', null);
      await setAutomationWaitingForCredits(dbAdapter, id, {
        payer: WRITER,
        waiting: false,
      });
      assert.strictEqual(await state(), 'waiting-for-credits');
      await setAutomationWaitingForCredits(dbAdapter, id, {
        payer: OWNER,
        waiting: false,
      });
      assert.strictEqual(
        await state(),
        'active',
        'only the payer’s run moves it',
      );
    });

    test('a Run now on a short balance is refused without changing the automation’s state', async function (assert) {
      await switchOn(SPENDING);
      await fund(WRITER, 10);
      let run = await newRun(SPENDING, { actsAs: WRITER });
      let result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.reason, 'insufficient-credits');
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SPENDING)))?.state,
        'active',
        'the clicker’s balance says nothing about the payer’s',
      );
    });

    test('two runs at once can’t both pass on one run’s worth of balance', async function (assert) {
      await fund(OWNER, 1_000);
      let runs = [await newRun(SPENDING), await newRun(SPENDING)];
      let results = await Promise.all(
        runs.map((run) => attempt(run, { checks: spending() })),
      );
      assert.deepEqual(
        results.map((r) => r.reason ?? r.state).sort(),
        ['complete', 'insufficient-credits'],
        'one run holds its ceiling, and the other is short by it',
      );

      // With the minimum free beside one run's hold, the next one passes.
      await fund(OWNER, ceiling);
      let third = await newRun(SPENDING);
      let result = await attempt(third, { checks: spending() });
      assert.strictEqual(result.state, 'complete');
    });

    test('the monthly cap counts every charge kind and the automation’s runs in flight, and leaves a Run now alone', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(SPENDING);
      await fund(OWNER, 10_000);
      // 1,700 credits this month across every kind. Each is large enough that
      // leaving any one out would let the capped run below through.
      let earlier = await newRun(SPENDING, { trigger: 'nightly' });
      await charge(OWNER, 500, now - 60, {
        kind: 'run',
        realm: ri(realm.url),
        runId: earlier.id,
        pricingVersion: testPricing().version,
      });
      await charge(OWNER, 300, now - 60, {
        kind: 'run_indexing',
        realm: ri(realm.url),
        runId: earlier.id,
        pricingVersion: testPricing().version,
      });
      await charge(OWNER, 400, now - 60, {
        kind: 'ai',
        realm: ri(realm.url),
        runId: earlier.id,
      });
      await charge(OWNER, 500, now - 60, {
        kind: 'storage',
        realm: ri(realm.url),
        automationId: automationId(SPENDING),
        day: '2026-11-15',
        pricingVersion: testPricing().version,
      });
      // A charge last month doesn't count.
      await charge(OWNER, 5_000, Date.UTC(2026, 9, 31, 23) / 1000, {
        kind: 'run',
        realm: ri(realm.url),
        runId: (await newRun(SPENDING, { trigger: 'nightly' })).id,
        pricingVersion: testPricing().version,
      });

      let first = await newRun(SPENDING, { trigger: 'nightly' });
      let result = await attempt(first, { checks: spending({ now }) });
      assert.strictEqual(
        result.state,
        'complete',
        '1,700 charged is under the 2,000 cap',
      );
      await reserveAI(first, 500);

      // The first run still holds its ceiling and the 500 credits its AI
      // reserved (nothing has charged it yet): 1,700 + 505 reaches the cap. The automation was waiting for credits,
      // but its balance passes, so the cap's refusal makes it active.
      await query(dbAdapter, [
        "UPDATE automations SET state = 'waiting-for-credits' WHERE automation_id =",
        param(automationId(SPENDING)),
      ]);
      let calls: RunCommandArgs[] = [];
      let capped = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(capped, {
        calls,
        checks: spending({ now }),
      });
      await assertRefused(
        assert,
        capped,
        result,
        calls,
        'monthly-credit-cap-reached',
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent 1,700 credits this month, but 1 run in flight holds 505 credits, what it is likely to cost. Runs start again once Boxel charges that run, if what it costs leaves room under the limit, or else once the next UTC month begins. A realm administrator can also raise the limit in this automation and then resume the automation.',
        'the refusal says what was spent and what holds the rest',
      );
      assert.strictEqual(
        (await getAutomation(dbAdapter, automationId(SPENDING)))?.state,
        'active',
        'a run refused only for a cap had balance enough, so the automation isn’t waiting for credits',
      );

      let runNow = await newRun(SPENDING);
      result = await attempt(runNow, { checks: spending({ now }) });
      assert.strictEqual(
        result.state,
        'complete',
        'a Run now is charged to whoever clicked, outside the payer’s cap',
      );

      let nextMonth = Date.UTC(2026, 11, 1, 0, 5) / 1000;
      let december = await newRun(SPENDING, { trigger: 'nightly' });
      result = await attempt(december, {
        checks: spending({ now: nextMonth }),
      });
      assert.strictEqual(result.state, 'complete');
    });

    test('the daily cap stops the automation’s runs until the UTC day turns', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(DAILY);
      await fund(OWNER, 10_000);
      await charge(OWNER, 600, now - 60, {
        kind: 'run',
        realm: ri(realm.url),
        runId: (await newRun(DAILY, { trigger: 'nightly' })).id,
        pricingVersion: testPricing().version,
      });

      let capped = await newRun(DAILY, { trigger: 'nightly' });
      let result = await attempt(capped, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'daily-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.errorMessage,
        'This automation will reach its daily limit of 600 Boxel credits. Its runs have spent 600 credits today. Runs start again once the next UTC day begins, or once a realm administrator raises the limit in this automation and then resumes the automation.',
      );

      let tomorrow = Date.UTC(2026, 10, 17, 0, 5) / 1000;
      let next = await newRun(DAILY, { trigger: 'nightly' });
      result = await attempt(next, { checks: spending({ now: tomorrow }) });
      assert.strictEqual(result.state, 'complete');
    });

    test('a run is held to the card’s credit cap when it is below the one its payer agreed to', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(DAILY);
      // The payer agreed to a higher daily cap than the card now sets, as
      // after the card lowers its cap without a resume.
      await query(dbAdapter, [
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('dailyCredits', 5000) WHERE automation_id =`,
        param(automationId(DAILY)),
      ]);
      await fund(OWNER, 10_000);
      await charge(OWNER, 600, now - 60, {
        kind: 'run',
        realm: ri(realm.url),
        runId: (await newRun(DAILY, { trigger: 'nightly' })).id,
        pricingVersion: testPricing().version,
      });

      let capped = await newRun(DAILY, { trigger: 'nightly' });
      let result = await attempt(capped, { checks: spending({ now }) });
      assert.strictEqual(
        result.reason,
        'daily-credit-cap-reached',
        'the card’s 600-credit cap holds, not the 5,000 agreed to',
      );
    });

    test('a scheduled run’s script is told each credit cap admission holds it to, the lower of the card’s and the one its payer agreed to', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(DAILY);
      // The payer agreed to a higher daily cap than the card sets, and a
      // lower monthly one.
      await query(dbAdapter, [
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('dailyCredits', 5000, 'monthlyCredits', 1500) WHERE automation_id =`,
        param(automationId(DAILY)),
      ]);
      await fund(OWNER, 10_000);

      let calls: RunCommandArgs[] = [];
      let result = await attempt(await newRun(DAILY, { trigger: 'nightly' }), {
        calls,
        checks: spending({ now }),
      });
      assert.strictEqual(result.state, 'complete');
      let { dailyCredits, monthlyCredits } = inputOf(calls).automation.caps;
      assert.deepEqual(
        { dailyCredits, monthlyCredits },
        { dailyCredits: 600, monthlyCredits: 1500 },
        'the card’s 600-credit daily cap and the agreed 1,500-credit monthly one',
      );
    });

    test('a daily limit of 0 credits says no run starts, without promising the next day', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(NO_DAILY_CREDITS);
      await fund(OWNER, 10_000);

      let capped = await newRun(NO_DAILY_CREDITS, { trigger: 'nightly' });
      let result = await attempt(capped, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'daily-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.errorMessage,
        'This automation’s daily limit is 0 Boxel credits, so no run starts. A realm administrator should raise the limit in this automation and then resume the automation.',
      );
    });

    // Records a batch `run` submitted, reserving `reservedCredits`, as the
    // batch path leaves it.
    async function submittedBatch(
      run: AutomationRun,
      reservedCredits: number,
      estimatedUsd = 0.1,
    ) {
      return await recordAIBatch(dbAdapter, {
        batchId: `batch_${randomUUID()}`,
        runId: run.id,
        actsAs: run.actsAs,
        realm: run.realm,
        automationId: run.automationId,
        model: 'openai/gpt-4o-mini',
        requestCount: 3,
        estimatedUsd,
        runAIReservation: randomUUID(),
        reservedCredits,
        deadline: new Date(Date.now() + 3600 * 1000),
        expiresAt: null,
        state: 'validating',
      });
    }

    // Records `credits` reserved on `run`'s AI spending cap, as its AI
    // requests and batches leave it while they are in flight.
    async function reserveAI(run: AutomationRun, credits: number) {
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_reserved =',
        param(credits),
        'WHERE id =',
        param(run.id),
      ]);
    }

    test('a run’s minimum balance and hold leave out its AI spending cap, and grow with each AI reservation it makes', async function (assert) {
      await switchOn(BATCHED);
      let hold = Math.ceil(
        runCostCeiling({ ...BATCHED_CAPS, aiCredits: 0 }, testPricing())
          .totalCredits,
      );
      let minimum = Math.max(
        hold,
        testPricing().values.minimumBalanceFloorCredits,
      );
      await fund(OWNER, minimum);
      let run = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete', JSON.stringify(result));
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.costCeilingCredits,
        hold,
        'the run holds its compute and network, not its 1,000-credit AI cap',
      );

      // A run in flight whose hold is its compute and network, plus 300
      // credits its AI requests have reserved and 200 its batch has.
      let inFlight = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', attempt = 3 WHERE id =",
        param(inFlight.id),
      ]);
      await holdAutomationRunCredits(dbAdapter, inFlight.id, 3, hold, 0);
      let querier = dbAdapterQuerier(dbAdapter);
      let held = () =>
        creditsHeldByRunsInFlight(querier, {
          actsAs: OWNER,
          excludeRunId: randomUUID(),
        });
      let before = await held();
      let reserved = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: inFlight.id,
        credits: 300,
        cap: 1_000,
      });
      assert.strictEqual(reserved.kind, 'reserved');
      assert.strictEqual(
        (await held()) - before,
        300,
        'the reservation adds to the run’s hold',
      );

      // The balance covers the run's hold and 300 credits more, and no
      // further: a reservation past that is refused even under the AI cap.
      let { id: ownerId } = (await getUserByMatrixUserId(dbAdapter, OWNER))!;
      let available =
        (await sumUpAvailableCredits(dbAdapter, ownerId)) - (await held());
      let refused = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: inFlight.id,
        credits: available + 1,
        cap: 1_000_000,
      });
      assert.strictEqual(
        refused.kind,
        'insufficient-credits',
        'a reservation the balance doesn’t cover is refused',
      );
      let fits = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: inFlight.id,
        credits: available,
        cap: 1_000_000,
      });
      assert.strictEqual(fits.kind, 'reserved', 'one the balance covers isn’t');
    });

    test('a run holds twice the most its automation’s recent runs spent on AI, no more than its AI spending cap, and checks the balance for what it reserves past that', async function (assert) {
      await switchOn(BATCHED);
      let hold = Math.ceil(
        runCostCeiling({ ...BATCHED_CAPS, aiCredits: 0 }, testPricing())
          .totalCredits,
      );
      // Two finished runs, a Run now among them, spent 120 and 250 on AI. A
      // run still waiting on its batch isn't read.
      for (let [spent, trigger] of [
        [120, 'nightly'],
        [250, undefined],
      ] as const) {
        let earlier = await newRun(BATCHED, trigger ? { trigger } : {});
        await query(dbAdapter, [
          "UPDATE automation_runs SET state = 'complete', finished_at = now(), ai_credits_spent =",
          param(spent),
          'WHERE id =',
          param(earlier.id),
        ]);
      }
      let unfinished = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'waiting', ai_credits_spent = 900 WHERE id =",
        param(unfinished.id),
      ]);
      await fund(OWNER, 10_000);

      let run = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete', JSON.stringify(result));
      let admitted = await getAutomationRun(dbAdapter, run.id);
      assert.strictEqual(admitted?.aiHoldCredits, 500, 'twice the 250');
      assert.strictEqual(
        admitted?.costCeilingCredits,
        hold + 500,
        'the run holds its compute and network and the estimate',
      );

      // What it reserves within the estimate doesn't add to its hold, and
      // its batches between passes hold what they reserved.
      let querier = dbAdapterQuerier(dbAdapter);
      let runsHeld = () =>
        creditsHeldByRunsInFlight(querier, {
          actsAs: OWNER,
          excludeRunId: randomUUID(),
        });
      let before = await runsHeld();
      await reserveAI(run, 300);
      assert.strictEqual(
        await runsHeld(),
        before,
        'a reservation within the estimate is covered by it',
      );
      await submittedBatch(run, 300);
      await query(dbAdapter, [
        'UPDATE automation_runs SET credit_hold_released_at = now() WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { actsAs: OWNER }),
        300,
        'the run’s batch holds what it reserved',
      );

      // A batch far past the estimate is checked against the balance before
      // anything the run reserved has settled.
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', credit_hold_released_at = NULL WHERE id =",
        param(run.id),
      ]);
      let tooBig = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: 50_000,
        cap: 10_000_000,
      });
      assert.strictEqual(
        tooBig.kind,
        'insufficient-credits',
        'a reservation past the estimate stops at the balance, though the run has spent nothing',
      );

      // An AI spending cap below twice the history bounds the estimate.
      await query(dbAdapter, [
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('aiCredits', 300) WHERE automation_id =`,
        param(run.automationId),
      ]);
      let capped = await newRun(BATCHED, { trigger: 'nightly' });
      result = await attempt(capped, { checks: spending() });
      assert.strictEqual(result.state, 'complete', JSON.stringify(result));
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.aiHoldCredits,
        300,
      );

      // Once the run has spent and reserved past its estimate, what is past
      // it adds to its hold, and each reservation checks the balance.
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', credit_hold_released_at = NULL WHERE id =",
        param(run.id),
      ]);
      before = await runsHeld();
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_spent = 600, ai_credits_reserved = 0 WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        (await runsHeld()) - before,
        100,
        'the 100 spent past the estimate, which the ledger hasn’t charged',
      );
      let refused = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: 1_000_000,
        cap: 10_000_000,
      });
      assert.strictEqual(
        refused.kind,
        'insufficient-credits',
        'a run past its estimate stops at the balance, not its cap',
      );
      let fits = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: 1_000,
        cap: 10_000_000,
      });
      assert.strictEqual(fits.kind, 'reserved');
      assert.strictEqual((await runsHeld()) - before, 1_100);
      await query(dbAdapter, [
        'UPDATE automation_runs SET credit_hold_released_at = now() WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { actsAs: OWNER }),
        300,
        'and its batches hold their whole reservations',
      );
    });

    test('a batch holds twice the most its automation’s recent batches billed per request, not its worst case, which only its AI spending cap counts', async function (assert) {
      await switchOn(BATCHED);
      let earlier = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'complete', finished_at = now(), ai_credits_spent = 250 WHERE id =",
        param(earlier.id),
      ]);
      await fund(OWNER, 10_000);
      let run = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete', JSON.stringify(result));
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running' WHERE id =",
        param(run.id),
      ]);
      let querier = dbAdapterQuerier(dbAdapter);
      let worstCase = 50_000;

      // No batch of the automation billed yet: a batch holds its worst case,
      // which the balance doesn't cover past the run's estimate of 500.
      assert.strictEqual(
        await aiBatchHoldEstimate(
          querier,
          run.automationId,
          'openai/gpt-4o-mini',
          19,
          worstCase,
        ),
        worstCase,
      );
      let refused = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: worstCase,
        cap: 60_000,
      });
      assert.strictEqual(refused.kind, 'insufficient-credits');

      // An earlier batch billed $0.03 for its 3 requests, so $0.01 a
      // request. One billed at its estimate because it expired without a
      // reported cost isn't read.
      let billed = await submittedBatch(earlier, 100);
      let expired = await submittedBatch(earlier, 100);
      await query(dbAdapter, [
        'UPDATE ai_batches SET settled_at = now(), billed_usd = 0.03 WHERE batch_id =',
        param(billed.batchId),
      ]);
      await query(dbAdapter, [
        'UPDATE ai_batches SET settled_at = now(), billed_usd = 30, billed_at_estimate = true WHERE batch_id =',
        param(expired.batchId),
      ]);
      let held = await aiBatchHoldEstimate(
        querier,
        run.automationId,
        'openai/gpt-4o-mini',
        19,
        worstCase,
      );
      assert.strictEqual(held, 380, 'twice $0.01, for 19 requests');
      assert.strictEqual(
        await aiBatchHoldEstimate(
          querier,
          run.automationId,
          'anthropic/claude-sonnet-4.6',
          19,
          worstCase,
        ),
        worstCase,
        'a model the automation’s batches haven’t been billed for has no history',
      );

      // The batch reserves its worst case on the cap, and fits the run's
      // estimate at what it holds, so it asks the balance nothing.
      let runsHeld = () =>
        creditsHeldByRunsInFlight(querier, {
          actsAs: OWNER,
          excludeRunId: randomUUID(),
        });
      let reserved = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: worstCase,
        cap: 60_000,
        held,
      });
      assert.strictEqual(reserved.kind, 'reserved');
      let reservationId =
        reserved.kind === 'reserved' ? reserved.reservationId : '';
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.aiCreditsReserved,
        worstCase,
        'the cap counts the worst case',
      );
      let before = await runsHeld();
      await recordAIBatch(dbAdapter, {
        batchId: `batch_${randomUUID()}`,
        runId: run.id,
        actsAs: run.actsAs,
        realm: run.realm,
        automationId: run.automationId,
        model: 'openai/gpt-4o-mini',
        requestCount: 19,
        estimatedUsd: 10,
        runAIReservation: reservationId,
        reservedCredits: worstCase,
        heldCredits: held,
        deadline: new Date(Date.now() + 3600 * 1000),
        expiresAt: null,
        state: 'validating',
      });
      assert.strictEqual(await runAICreditsCommitted(querier, run.id), held);
      assert.true(
        (await runsHeld()) < before,
        'once recorded, the batch counts at what it holds',
      );
      let settledBefore = await creditsHeldByUnsettledAIBatches(querier, {
        actsAs: OWNER,
      });
      await query(dbAdapter, [
        'UPDATE automation_runs SET credit_hold_released_at = now() WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        (await creditsHeldByUnsettledAIBatches(querier, { actsAs: OWNER })) -
          settledBefore,
        held,
        'between passes, the batch holds its estimate, not its worst case',
      );
    });

    test('a run admitted before runs recorded an AI estimate keeps the hold it was admitted with, and reserves without a balance check', async function (assert) {
      await fund(OWNER, 600);
      let run = await newRun(SPENDING, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', attempt = 3 WHERE id =",
        param(run.id),
      ]);
      // Its ceiling counted its whole AI cap, and it recorded no estimate.
      await holdAutomationRunCredits(dbAdapter, run.id, 3, 505);
      let querier = dbAdapterQuerier(dbAdapter);
      let held = () =>
        creditsHeldByRunsInFlight(querier, {
          actsAs: OWNER,
          excludeRunId: randomUUID(),
        });
      let reserved = await reserveRunAICreditsWithinBalance(dbAdapter, {
        runId: run.id,
        credits: 400,
        cap: 500,
      });
      assert.strictEqual(
        reserved.kind,
        'reserved',
        'its reservation isn’t checked against a balance its own hold already takes',
      );
      assert.strictEqual(await held(), 505, 'and doesn’t add to its hold');
    });

    test('a run resuming after its own batch is held to that batch once, while another run’s batch still counts', async function (assert) {
      let hold = Math.ceil(
        runCostCeiling({ ...BATCHED_CAPS, aiCredits: 0 }, testPricing())
          .totalCredits,
      );
      let minimum = Math.max(
        hold,
        testPricing().values.minimumBalanceFloorCredits,
      );
      await switchOn(BATCHED);
      // The run's first pass submitted a batch that reserved 900 credits on
      // its AI spending cap, and the run waits on it, holding nothing itself.
      let waiting = await waitOnBatch(
        await newRun(BATCHED, { trigger: 'nightly' }),
      );
      await query(dbAdapter, [
        'UPDATE ai_batches SET reserved_credits = 900 WHERE run_id =',
        param(waiting.id),
      ]);
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_reserved = 900 WHERE id =',
        param(waiting.id),
      ]);
      // Another run finished meanwhile, so the next pass has an estimate,
      // 200, below the batch.
      let finished = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'complete', finished_at = now(), ai_credits_spent = 100 WHERE id =",
        param(finished.id),
      ]);
      let querier = dbAdapterQuerier(dbAdapter);
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { actsAs: OWNER }),
        900,
        'between passes, the batch holds what it reserved',
      );

      // A monthly limit below the batch's reservation: the batch is part of
      // the run its first pass was admitted for, so it doesn't count against
      // the limit again when the run resumes.
      await query(dbAdapter, [
        `UPDATE automations SET caps_snapshot = caps_snapshot || jsonb_build_object('monthlyCredits', 500) WHERE automation_id =`,
        param(waiting.automationId),
      ]);

      // Exactly the run's minimum plus its batch: the batch counts against
      // the balance once.
      await fund(OWNER, minimum + 900);
      let result = await attempt(await pendAgain(waiting), {
        reservationId: 8,
        checks: spending(),
      });
      assert.strictEqual(
        result.state,
        'complete',
        `the resuming run is admitted on its minimum plus its batch: ${JSON.stringify(result)}`,
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, waiting.id))?.aiHoldCredits,
        900,
        'the pass holds its batch, not the smaller estimate',
      );

      // A batch of another run of the same payer still holds against a new
      // run.
      let other = await newRun(BATCHED, { trigger: 'nightly' });
      await submittedBatch(other, 900);
      let next = await newRun(BATCHED, { trigger: 'nightly' });
      result = await attempt(next, { checks: spending() });
      assert.strictEqual(
        result.reason,
        'insufficient-credits',
        'another run’s unsettled batch counts against a run’s minimum',
      );
    });

    test('an automation that doesn’t batch AI counts its AI once', async function (assert) {
      await switchOn(SPENDING);
      await fund(OWNER, 10_000);
      let run = await newRun(SPENDING, { trigger: 'nightly' });
      let result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, run.id))?.costCeilingCredits,
        ceiling,
      );
    });

    test('an unsettled batch holds what it reserved against its payer’s balance once its run stops holding, until the settle job bills it', async function (assert) {
      let querier = dbAdapterQuerier(dbAdapter);
      let held = () =>
        creditsHeldByUnsettledAIBatches(querier, { actsAs: OWNER });
      await switchOn(BATCHED);
      let submitter = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'running', attempt = 3 WHERE id =",
        param(submitter.id),
      ]);
      await holdAutomationRunCredits(dbAdapter, submitter.id, 3, 1005);
      let batch = await submittedBatch(submitter, 300);
      assert.strictEqual(
        await held(),
        0,
        'while its run holds its ceiling, that hold covers the batch',
      );

      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'complete', finished_at = now(), credit_hold_released_at = now() WHERE id =",
        param(submitter.id),
      ]);
      assert.strictEqual(
        await held(),
        300,
        'once the run’s hold is released, the batch holds its reservation',
      );
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { actsAs: WRITER }),
        0,
        'a batch holds only against the person it is billed to',
      );

      // The floor is 1,000, so 1,299 less the batch's 300 is short.
      await fund(OWNER, 1_299);
      let short = await newRun(SPENDING);
      let result = await attempt(short, { checks: spending() });
      assert.strictEqual(
        result.reason,
        'insufficient-credits',
        'the unsettled batch reduces the balance a run is admitted against',
      );
      assert.true(
        (await getAutomationRun(dbAdapter, short.id))?.errorMessage?.includes(
          'unsettled AI batches',
        ),
        'the refusal says unsettled batches count',
      );

      await recordAIBatchSettled(dbAdapter, batch.batchId, {
        usd: 0.05,
        estimated: false,
      });
      assert.strictEqual(await held(), 0, 'a settled batch holds nothing');
      let run = await newRun(SPENDING);
      result = await attempt(run, { checks: spending() });
      assert.strictEqual(result.state, 'complete');

      // Rows with no `reserved_credits`, as code that doesn't set it writes
      // them.
      let unrecorded = await newRun(BATCHED, { trigger: 'nightly' });
      let unrecordedBatch = await submittedBatch(unrecorded, 400, 0.25);
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_reservations = jsonb_build_object(CAST(',
        param(unrecordedBatch.runAIReservation),
        'AS text), 400) WHERE id =',
        param(unrecorded.id),
      ]);
      await query(dbAdapter, [
        'UPDATE ai_batches SET reserved_credits = NULL WHERE run_id =',
        param(unrecorded.id),
      ]);
      assert.strictEqual(
        await held(),
        400,
        'a batch with no reservation recorded holds the one its run’s row names',
      );
      await query(dbAdapter, [
        'DELETE FROM automation_runs WHERE id =',
        param(unrecorded.id),
      ]);
      assert.strictEqual(
        await held(),
        500,
        'one whose run is gone holds twice its estimate',
      );

      // OpenRouter deletes a batch's results 30 days after submit, and the
      // settle job bills the `410` at its estimate, so a batch still
      // unsettled past the hold's lapse is one OpenRouter doesn't know.
      await query(dbAdapter, [
        'UPDATE ai_batches SET submitted_at = now() - make_interval(secs =>',
        param(AI_BATCH_HOLD_SECONDS - 60),
        ') WHERE batch_id =',
        param(unrecordedBatch.batchId),
      ]);
      assert.strictEqual(
        await held(),
        500,
        'a batch holds until its hold lapses…',
      );
      await query(dbAdapter, [
        'UPDATE ai_batches SET submitted_at = now() - make_interval(secs =>',
        param(AI_BATCH_HOLD_SECONDS + 60),
        ') WHERE batch_id =',
        param(unrecordedBatch.batchId),
      ]);
      assert.strictEqual(
        await held(),
        0,
        '…and one the settle job never settles stops holding then',
      );
    });

    test('the credit caps count an automation’s unsettled batches, and leave out a Run now’s', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      let querier = dbAdapterQuerier(dbAdapter);
      await switchOn(BATCHED);
      await fund(OWNER, 10_000);
      let scheduled = await newRun(BATCHED, { trigger: 'nightly' });
      await submittedBatch(scheduled, 1_500);
      let runNow = await newRun(BATCHED);
      await submittedBatch(runNow, 700);
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, {
          automationId: automationId(BATCHED),
        }),
        1_500,
      );

      let next = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(next, { checks: spending({ now }) });
      assert.strictEqual(
        result.state,
        'complete',
        '1,500 held is under the 2,000 cap',
      );
      await reserveAI(next, 1_000);
      let over = await newRun(BATCHED, { trigger: 'nightly' });
      result = await attempt(over, { checks: spending({ now }) });
      assert.strictEqual(
        result.reason,
        'monthly-credit-cap-reached',
        'the batch and the run in flight reach the cap',
      );
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, over.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent no credits yet this month, but 1 run in flight holds 1,005 credits, what it is likely to cost, and 1 run waiting for batched AI holds 1,500 credits (what a batch is likely to be billed, from what the automation’s recent batches billed, or the most it could cost before any has been billed). Runs start again once Boxel charges that run and the batches settle, if what they cost leaves room under the limit, or else once the next UTC month begins. A realm administrator can also raise the limit in this automation and then resume the automation.',
        'the refusal names both the run in flight and the waiting batch',
      );
    });

    test('a credit cap refusal counts every run in flight, and one whose AI charges reached its ceiling holds nothing', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(SPENDING);
      await fund(OWNER, 10_000);
      // Each admitted run holds its ceiling and the 500 credits its AI
      // reserved, 505 in all, until Boxel charges it.
      let admitted: AutomationRun[] = [];
      for (let i = 0; i < 4; i++) {
        let run = await newRun(SPENDING, { trigger: 'nightly' });
        let result = await attempt(run, { checks: spending({ now }) });
        assert.strictEqual(result.state, 'complete', `run ${i + 1} fits`);
        await reserveAI(run, 500);
        admitted.push(run);
      }
      // A run whose AI charges reached what it holds holds nothing more.
      await charge(OWNER, 505, now - 60, {
        kind: 'ai',
        realm: ri(realm.url),
        runId: admitted[0].id,
      });
      let capped = await newRun(SPENDING, { trigger: 'nightly' });
      let result = await attempt(capped, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'monthly-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent 505 credits this month, but 3 runs in flight hold 1,515 credits, what they are likely to cost. Runs start again once Boxel charges those runs, if what they cost leaves room under the limit, or else once the next UTC month begins. A realm administrator can also raise the limit in this automation and then resume the automation.',
        'the refusal counts only the runs that still hold credits',
      );
    });

    test('a credit cap that batches below the limit help reach says runs start once the batches settle', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(BATCHED);
      await fund(OWNER, 10_000);
      let earlier = await newRun(BATCHED, { trigger: 'nightly' });
      await charge(OWNER, 600, now - 60, {
        kind: 'run',
        realm: ri(realm.url),
        runId: earlier.id,
        pricingVersion: testPricing().version,
      });
      await submittedBatch(earlier, 1_500);
      let capped = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(capped, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'monthly-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, capped.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent 600 credits this month, but 1 run waiting for batched AI holds 1,500 credits (what a batch is likely to be billed, from what the automation’s recent batches billed, or the most it could cost before any has been billed). Runs start again once the batches settle, if what they cost leaves room under the limit, or else once the next UTC month begins. A realm administrator can also raise the limit in this automation and then resume the automation.',
        'a batch below the limit clears when it settles',
      );
    });

    test('a credit cap that only batches’ holds reach says the limit is below what the batches hold, in whole credits', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      await switchOn(BATCHED);
      await fund(OWNER, 10_000);
      // Two waiting runs whose batches each reserve a fraction of a credit
      // over 1,914: together past the 2,000 monthly cap, though nothing has
      // been spent and neither alone reaches it.
      let first = await newRun(BATCHED, { trigger: 'nightly' });
      let firstBatch = await submittedBatch(first, 1_914.084);
      let second = await newRun(BATCHED, { trigger: 'nightly' });
      let secondBatch = await submittedBatch(second, 1_914.084);

      let refused = await newRun(BATCHED, { trigger: 'nightly' });
      let result = await attempt(refused, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'monthly-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, refused.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent no credits yet this month, but 2 runs waiting for batched AI hold 3,829 credits (what a batch is likely to be billed, from what the automation’s recent batches billed, or the most it could cost before any has been billed). The monthly limit is below what the waiting batches hold, so no run starts until the batches settle. A monthly limit of about 3,900 credits would probably fit better. A realm administrator should raise the limit in this automation and then resume the automation.',
        'whole credits, what holds them and why, and a limit that fits: 3,829 held (rounded up) and one 5-credit run, its AI unmeasured, rounded up to a hundred',
      );

      // One run's batches alone reserve more than the limit, beside a
      // smaller run's: the refusal names the larger run's, not the average.
      for (let batch of [firstBatch, secondBatch]) {
        await recordAIBatchSettled(dbAdapter, batch.batchId, {
          usd: 0,
          estimated: false,
        });
      }
      let big = await newRun(BATCHED, { trigger: 'nightly' });
      await submittedBatch(big, 2_100.4);
      let small = await newRun(BATCHED, { trigger: 'nightly' });
      await submittedBatch(small, 300);
      let again = await newRun(BATCHED, { trigger: 'nightly' });
      result = await attempt(again, { checks: spending({ now }) });
      assert.strictEqual(result.reason, 'monthly-credit-cap-reached');
      assert.strictEqual(
        (await getAutomationRun(dbAdapter, again.id))?.errorMessage,
        'This automation will reach its monthly limit of 2,000 Boxel credits. Its runs have spent no credits yet this month, but 2 runs waiting for batched AI hold 2,401 credits (what a batch is likely to be billed, from what the automation’s recent batches billed, or the most it could cost before any has been billed). The monthly limit is below what one waiting run’s batches hold (about 2,101 credits), so no run starts until the batches settle. A monthly limit of about 2,500 credits would probably fit better. A realm administrator should raise the limit in this automation and then resume the automation.',
      );
    });

    test('the credit caps count a batch’s charge by when it was billed, however long after its run, and once', async function (assert) {
      let now = Date.UTC(2026, 10, 16, 12) / 1000;
      let querier = dbAdapterQuerier(dbAdapter);
      let id = automationId(BATCHED);
      await switchOn(BATCHED);
      // A run created 40 days ago whose batch the settle job bills now, as
      // after a `410` or a wait on the platform's OpenRouter balance.
      let old = await newRun(BATCHED, { trigger: 'nightly' });
      await query(dbAdapter, [
        'UPDATE automation_runs SET created_at = to_timestamp(',
        param(now - 40 * 24 * 60 * 60),
        ') WHERE id =',
        param(old.id),
      ]);
      let batch = await submittedBatch(old, 600);
      await charge(OWNER, 250, now - 60, {
        kind: 'batched_ai',
        realm: ri(realm.url),
        runId: old.id,
        batchId: batch.batchId,
      });
      assert.strictEqual(
        await automationCreditsSince(querier, id, now - 3600),
        0,
        'a charge whose batch isn’t recorded as settled yet isn’t spent…',
      );
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { automationId: id }),
        600,
        '…it is held as unsettled, so the cap still counts it',
      );
      await recordAIBatchSettled(dbAdapter, batch.batchId, {
        usd: 0.25,
        estimated: false,
      });
      assert.strictEqual(
        await automationCreditsSince(querier, id, now - 3600),
        250,
        'the late charge counts toward the cap',
      );
      assert.strictEqual(
        await creditsHeldByUnsettledAIBatches(querier, { automationId: id }),
        0,
      );

      // A recent run's batch counts once, not again through its run.
      let recent = await newRun(BATCHED, { trigger: 'nightly' });
      let recentBatch = await submittedBatch(recent, 600);
      await charge(OWNER, 100, now - 60, {
        kind: 'run',
        realm: ri(realm.url),
        runId: recent.id,
        pricingVersion: testPricing().version,
      });
      await charge(OWNER, 40, now - 60, {
        kind: 'batched_ai',
        realm: ri(realm.url),
        runId: recent.id,
        batchId: recentBatch.batchId,
      });
      await recordAIBatchSettled(dbAdapter, recentBatch.batchId, {
        usd: 0.04,
        estimated: false,
      });
      assert.strictEqual(
        await automationCreditsSince(querier, id, now - 3600),
        390,
      );

      // A Run now's batch is charged to whoever clicked, outside the cap.
      let runNow = await newRun(BATCHED);
      let runNowBatch = await submittedBatch(runNow, 600);
      await charge(OWNER, 70, now - 60, {
        kind: 'batched_ai',
        realm: ri(realm.url),
        runId: runNow.id,
        batchId: runNowBatch.batchId,
      });
      await recordAIBatchSettled(dbAdapter, runNowBatch.batchId, {
        usd: 0.07,
        estimated: false,
      });
      assert.strictEqual(
        await automationCreditsSince(querier, id, now - 3600),
        390,
      );
      assert.strictEqual(
        await automationCreditsSince(querier, id, now),
        0,
        'a charge billed before the period began doesn’t count',
      );
    });

    test('a worker without prices admits no run', async function (assert) {
      await fund(OWNER, 10_000);
      let calls: RunCommandArgs[] = [];
      let run = await newRun(SPENDING);
      let result = await attempt(run, {
        calls,
        checks: spending({ pricing: () => undefined }),
      });
      await assertRefused(assert, run, result, calls, 'pricing-unavailable');
    });

    test('a run holds its ceiling and the AI it reserved and spent, less the AI the ledger charged it, until its charge releases the hold', async function (assert) {
      let querier = dbAdapterQuerier(dbAdapter);
      let held = (excludeRunId: string = randomUUID()) =>
        creditsHeldByRunsInFlight(querier, { actsAs: OWNER, excludeRunId });
      let meteredCharges = meteredChargesFor(dbAdapter, testPricing);
      await fund(OWNER, 10_000);
      let running = async (path: string) => {
        let run = await newRun(path);
        await query(dbAdapter, [
          "UPDATE automation_runs SET state = 'running', attempt = 7 WHERE id =",
          param(run.id),
        ]);
        return run;
      };

      let run = await running(SPENDING);
      assert.strictEqual(
        await held(),
        0,
        'a run not yet admitted holds nothing',
      );
      await holdAutomationRunCredits(dbAdapter, run.id, 7, 505, 0);
      assert.strictEqual(await held(), 505);
      assert.strictEqual(
        await held(run.id),
        0,
        'a run’s own hold isn’t counted against it',
      );

      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_reserved = 85 WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        await held(),
        590,
        'AI the run has reserved adds to its hold',
      );
      await query(dbAdapter, [
        'UPDATE automation_runs SET ai_credits_reserved = 0, ai_credits_spent = 205 WHERE id =',
        param(run.id),
      ]);
      assert.strictEqual(
        await held(),
        710,
        'AI the run recorded but the ledger never charged (a cost that couldn’t be learned) stays held',
      );
      await charge(OWNER, 120, Math.floor(Date.now() / 1000), {
        kind: 'ai',
        realm: ri(realm.url),
        runId: run.id,
      });
      assert.strictEqual(
        await held(),
        590,
        'AI the ledger charged is out of the balance already, so it isn’t held twice',
      );
      await charge(OWNER, 85, Math.floor(Date.now() / 1000), {
        kind: 'batched_ai',
        realm: ri(realm.url),
        runId: run.id,
        batchId: `batch_${randomUUID()}`,
      });
      assert.strictEqual(
        await held(),
        505,
        'and neither is a batch of the run that the ledger charged',
      );

      // Canceled while its tab still runs: no tab time is on the row yet.
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'canceled', finished_at = now() WHERE id =",
        param(run.id),
      ]);
      assert.strictEqual(
        await held(),
        505,
        'a run that ended keeps its hold until its charge releases it',
      );
      await query(dbAdapter, [
        'UPDATE automation_runs SET prerender_tab_ms = 1500 WHERE id =',
        param(run.id),
      ]);
      await chargeAutomationRun({
        dbAdapter,
        meteredCharges,
        runId: run.id,
        log,
      });
      assert.strictEqual(await held(), 0, 'its run charge releases the hold');
      let charged = await getAutomationRun(dbAdapter, run.id);
      assert.ok(charged?.creditHoldReleasedAt, 'the release is on the row');

      let unused = await running(SPENDING);
      await holdAutomationRunCredits(dbAdapter, unused.id, 7, 505);
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'canceled', finished_at = now() WHERE id =",
        param(unused.id),
      ]);
      assert.strictEqual(await held(), 505);
      await chargeAutomationRun({
        dbAdapter,
        meteredCharges,
        runId: unused.id,
        log,
      });
      assert.strictEqual(
        await held(),
        0,
        'a run with nothing to charge releases its hold once it is charged nothing',
      );

      let stale = await running(SPENDING);
      await holdAutomationRunCredits(dbAdapter, stale.id, 7, 505);
      await query(dbAdapter, [
        "UPDATE automation_runs SET state = 'error', finished_at = now() - interval '2 hours' WHERE id =",
        param(stale.id),
      ]);
      assert.strictEqual(
        await held(),
        0,
        'a hold nothing released lapses an hour after its run ended',
      );
    });
  });
});
