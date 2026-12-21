// The run row: one `automation_runs` row per run of an automation, and the
// functions that move a run through its states. The row is the source of
// truth for a run's commit and for its retries, so each function below is one
// conditional statement that reads and changes the row together, and two
// processes racing on a run (a retry and the attempt it replaced, a cancel
// and a commit) can't both win.
//
//   pending ──start──▶ running ──finish──▶ complete | error
//      ▲                  │  └──abandon──▶ complete | error
//      │                  └──wait──▶ waiting      (a pass ended on a batch)
//      └──────next pass─────────────────┘
//   pending, running, waiting ──cancel──▶ canceled (only before the commit
//                                                    is claimed)
//
// A queue attempt takes a run with `startAutomationRunAttempt`, which makes
// it the run's owner. An attempt is the queue's reservation id, which grows
// with each reservation, so only an attempt at least as new as the owner can
// take the run over. Only the owner may record the script, claim the commit
// or finish the run, so an attempt that a retry has replaced is refused at
// each of them. The commit is claimed once (`commit_started_at`) before the
// batch is sent, and recorded (`committed_at`) once it has landed, so a run
// commits at most once however many times its job runs: an attempt that
// takes a run whose commit was already claimed learns that from the start
// and finishes the run without running the script again.
//
// A run whose pass ends on a batch of AI requests waits (ADR 030 §1.2,
// `waitAutomationRun`): it holds no credits and no time limit runs, and the
// files its pass staged are kept as its base (`overlay_base_attempt`), which
// the next pass's attempt starts from. The tick makes it pending again once
// its batch is answered or its deadline passes, and enqueues its job
// (`ai-batch-waits.ts`). A pause, or a wait for a key approval, holds a run
// that has waited rather than dropping it, and so does its admission when it
// refuses for one of those (`holdWaitedAutomationRuns`,
// `returnAutomationRunToWaiting`): the run goes back to waiting with the
// base its last batch left, until its automation is active again (ADR 030
// §1.5). So does a refusal while its script runs: a key approval it needs,
// or the person it acts as losing direct write or their sessions
// (`holdWaitedAutomationRunOnRefusal`), unless the pass has already sent a
// `callApi` call or an AI request, which its next pass would send again
// (`passSentOut`, ADR 030 §1.6). Its next pass's admission then asks again,
// and pauses its automation, holds it, or ends it as it would any later
// pass.

import { v4 as uuidv4 } from '@lukeed/uuid';

import { MANUAL_RUN_TRIGGER } from './automation-declaration.ts';
import { logRunPlatformLine } from './automation-run-log.ts';
import {
  clearRunMilestones,
  closeRunMilestones,
} from './automation-run-milestones.ts';
import {
  emitAutomationRunEvent,
  jobOfRun,
  msBetween,
} from './automation-run-telemetry.ts';
import type {
  AutomationCaps,
  AutomationOperationDeclaration,
} from './automation-declaration.ts';
import type { AutomationJobInput } from './automation-run-command.ts';
import {
  saveRunJournal,
  type RunJournalEntry,
} from './automation-run-journal.ts';
import {
  recordedVersionKey,
  type AutomationVersionKey,
  type CurrentAutomationVersionKey,
} from './automation-key-approval.ts';
import type { DBAdapter } from './db.ts';
import { hasPendingDecidedCommit } from './run-overlay.ts';
import { isDirectWriter } from './db-queries/realm-permission-queries.ts';
import {
  dbAdapterQuerier,
  param,
  query,
  type Expression,
  type Querier,
} from './expression.ts';
import type { PgPrimitive } from './index.ts';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

export type AutomationRunState =
  | 'pending'
  | 'running'
  // A pass ended on a batch of AI requests, and the run waits for its next
  // pass (ADR 030 §1.2).
  | 'waiting'
  | 'complete'
  | 'error'
  | 'canceled';

// What the realm server meters for a run, where it does the work.
export interface AutomationRunCounts {
  callApiCalls: number;
  callApiResponseBytes: number;
  resolveCalls: number;
  writes: number;
}

export interface AutomationRun extends AutomationRunCounts {
  id: string;
  automationId: RealmResourceIdentifier;
  realm: RealmIdentifier;
  // The trigger's label, and the slot it fired for: the scheduled instant,
  // a webhook delivery's id, or a click's.
  trigger: string;
  slot: string;
  // The Matrix user id of the person the run acts as.
  actsAs: string;
  // A Preview: the run stops before its commit, and once it finishes
  // complete the files it staged are kept as the batch it shows
  // (`automation_preview_files`).
  dryRun: boolean;
  // For a complete Preview whose batch a later one by the same person
  // replaced: that Preview.
  previewReplacedBy: string | null;
  // For a complete Preview whose files Boxel dropped (see
  // `dropPreviewFiles`): when, and why.
  previewFilesDropped: {
    at: string;
    reason: PreviewFilesDropReason;
  } | null;
  // The queue attempt (the job's reservation id) that owns the run, once one
  // has started it.
  attempt: number | null;
  scriptId: RealmResourceIdentifier | null;
  scriptHash: string | null;
  // The version of its automation the attempt that owns the run read, with
  // the run's identity as payer (`automation-key-approval.ts`): what a
  // binding's automation approval is compared with, at the run's admission
  // and at each of its calls. Null until that attempt records it.
  version: AutomationVersionKey | null;
  // The operations the automation declared as that attempt read it, which
  // the realm's admission checks. Null until that attempt records them.
  versionOperations: AutomationOperationDeclaration[] | null;
  // The per-run caps the attempt that admitted the run held it to; they stay
  // once the run has ended. Null for a run no attempt admitted.
  heldCaps: AutomationRunHeldCaps | null;
  // The daily and monthly credit caps the run's first pass told its script,
  // which every later pass of a run that waited on a batch tells its script
  // too. Null for a run no attempt admitted.
  scriptCreditCaps: AutomationRunScriptCreditCaps | null;
  state: AutomationRunState;
  // For an error, a code such as `script-error`. A run canceled by a pause no
  // person asked for carries that pause's reason here instead.
  errorReason: string | null;
  errorMessage: string | null;
  // Who canceled the run, when a person did.
  canceledBy: string | null;
  // For a run that ended on a credential refused for a reason a person must
  // fix: the reason, and the share or personal key the refused slot is filled
  // from.
  credentialRefusal: AutomationRunCredentialRefusal | null;
  // Credits the run's finished AI requests cost, and the most its AI requests
  // in flight can cost: the sum of the reservations it holds (see
  // `reserveAutomationRunAICredits`).
  aiCreditsSpent: number;
  aiCreditsReserved: number;
  // Milliseconds of prerender tab time the run's script took, summed over
  // the attempts that ran it (see `addAutomationRunTabTime`).
  prerenderTabMs: number;
  // What the run's admission held against its identity's balance, in whole
  // credits (see `holdAutomationRunCredits`). Null until the spending check
  // admits it.
  costCeilingCredits: number | null;
  // The part of that hold that covers the run's AI: an estimate from its
  // automation's past runs, 0 when there was none. Once the run has spent
  // it, the hold grows with what its AI reserves. Null for a run admitted
  // before runs recorded one, whose hold covers its AI spending cap.
  aiHoldCredits: number | null;
  // When that hold stopped counting (`releaseAutomationRunCreditHold`).
  creditHoldReleasedAt: string | null;
  createdAt: string;
  // When the run's first pass started.
  startedAt: string | null;
  // When the run's current pass started, which its time limit counts from.
  // Null while the run waits for its next pass.
  passStartedAt: string | null;
  // For a run that has waited on a batch: the attempt whose staged files
  // are the base every later pass starts from (ADR 030 §1.2).
  overlayBaseAttempt: number | null;
  // The tab time the run's passes took before its current one, which comes
  // off the time limit its current pass gets: its passes share one limit.
  passesTabMs: number;
  // Whether the run has sent anything out of the realm that its journal
  // doesn't hold: a `callApi` call or an AI request, each counted against
  // its cap (`countAutomationRunCall`), since the run started, last went to
  // waiting, or last kept its journal (`keepRunJournalAndBase`). A later
  // pass replays only the journal, so holding a pass that has sent one would
  // send it again (ADR 030 §1.6).
  passSentOut: boolean;
  // When the attempt that owns the run admitted it (see
  // `automation-admission.ts`). Each attempt admits the run again before it
  // runs the script, so this is the latest admission; an attempt that takes
  // the run over from another clears it until that attempt admits the run.
  admittedAt: string | null;
  // When the script of the attempt that owns the run ended and its commit
  // began (`recordAutomationRunScriptEnded`). Set before any realm is asked
  // to commit, so a commit refused before its claim, or whose claim was
  // released, still has it. An attempt that runs the script again clears it.
  scriptEndedAt: string | null;
  commitStartedAt: string | null;
  committedAt: string | null;
  finishedAt: string | null;
}

export interface NewAutomationRun {
  automationId: RealmResourceIdentifier;
  realm: RealmIdentifier;
  trigger: string;
  slot: string;
  actsAs: string;
  // A Preview; false when absent.
  dryRun?: boolean;
}

// What an attempt that has just taken a run must do with it:
//
// - `run`: run the script.
// - `committed`: an earlier attempt's commit landed; finish the run as
//   complete without running the script.
// - `commit-interrupted`: an earlier attempt claimed the commit and stopped
//   before recording that it landed, so whether its batch landed is unknown.
//   Finish the run as an error without running the script, since running it
//   again could commit twice. If the batch lands later after all, recording
//   it makes the run complete.
// - `superseded`: a newer attempt owns the run. Stop without touching it.
// - `over`: the run is complete, errored, canceled or waiting for its next
//   pass, and the attempt doesn't own it.
// - `missing`: there is no such run.
export type AutomationRunAttemptStart =
  | {
      kind: 'run' | 'committed' | 'commit-interrupted' | 'superseded' | 'over';
      run: AutomationRun;
    }
  | { kind: 'missing' };

export type AutomationRunOutcome =
  | { state: 'complete' }
  | {
      state: 'error';
      reason: string;
      message?: string;
      credential?: AutomationRunCredentialRefusal;
    };

// The error reason of a run that ended on a refused credential: at admission,
// or at one of its `callApi` calls.
export const CREDENTIAL_REJECTED_REASON = 'credential-rejected';

// A credential a run ended on, refused for a reason a person must fix:
// `rejected`, the vendor no longer accepts the key or connection, or
// `needs-admin`, the OAuth client it mints through, or the share it is
// filled from, needs an administrator. `subject` is the share the refused
// slot is filled from, or the personal key that fills it. A token endpoint
// that is only failing for now (`unavailable`) is never one.
export interface AutomationRunCredentialRefusal {
  reason: 'rejected' | 'needs-admin';
  subject: { kind: 'share' | 'key'; id: string };
}

const COUNT_COLUMNS: Record<keyof AutomationRunCounts, string> = {
  callApiCalls: 'call_api_calls',
  callApiResponseBytes: 'call_api_response_bytes',
  resolveCalls: 'resolve_calls',
  writes: 'writes',
};

// Adds a run for its automation, trigger and slot, or returns the run already
// there for them, so enqueueing the same run twice gives one row.
export async function createAutomationRun(
  dbAdapter: DBAdapter,
  run: NewAutomationRun,
): Promise<AutomationRun> {
  return await insertAutomationRun(dbAdapterQuerier(dbAdapter), run);
}

// `createAutomationRun` inside the caller's transaction.
export async function insertAutomationRun(
  querier: Querier,
  run: NewAutomationRun,
): Promise<AutomationRun> {
  return (await insertOrFindAutomationRun(querier, run)).run;
}

// `insertAutomationRun`, saying whether this call created the run or found
// the one already there for its automation, trigger and slot.
export async function insertOrFindAutomationRun(
  querier: Querier,
  run: NewAutomationRun,
): Promise<{ run: AutomationRun; created: boolean }> {
  let [created] = await querier([
    'INSERT INTO automation_runs (automation_id, realm, trigger, slot, acts_as, dry_run) VALUES (',
    param(run.automationId),
    ',',
    param(run.realm),
    ',',
    param(run.trigger),
    ',',
    param(run.slot),
    ',',
    param(run.actsAs),
    ',',
    param(run.dryRun ?? false),
    ') ON CONFLICT ON CONSTRAINT automation_runs_slot_key DO NOTHING RETURNING *',
  ]);
  if (created) {
    return { run: runFromRow(created), created: true };
  }
  let [existing] = await querier([
    'SELECT * FROM automation_runs WHERE automation_id =',
    param(run.automationId),
    'AND trigger =',
    param(run.trigger),
    'AND slot =',
    param(run.slot),
  ]);
  return { run: runFromRow(existing), created: false };
}

export async function getAutomationRun(
  dbAdapter: DBAdapter,
  id: string,
): Promise<AutomationRun | undefined> {
  let [row] = await query(dbAdapter, [
    'SELECT * FROM automation_runs WHERE id =',
    param(id),
  ]);
  return row ? runFromRow(row) : undefined;
}

// One page of an automation's runs, newest first by when they were made:
// every run a trigger, a Preview or a Run now made, from the moment the run
// is made, whether it still waits in the queue, runs or has ended. `page`
// counts from 1, and
// `total` is how many runs the automation has, so a reader can tell how
// many pages there are. Both reads walk the runs' `(automation_id,
// created_at)` index.
export async function listAutomationRuns(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  { page, limit }: { page: number; limit: number },
): Promise<{ runs: AutomationRun[]; total: number }> {
  let [counted] = (await querier([
    'SELECT count(*) AS total FROM automation_runs WHERE automation_id =',
    param(automationId),
  ] as Expression)) as { total: PgPrimitive }[];
  let rows = (await querier([
    'SELECT * FROM automation_runs WHERE automation_id =',
    param(automationId),
    'ORDER BY created_at DESC, id DESC LIMIT',
    param(limit),
    'OFFSET',
    param((page - 1) * limit),
  ] as Expression)) as Record<string, PgPrimitive>[];
  return {
    runs: rows.map(runFromRow),
    total: Number(counted?.total ?? 0),
  };
}

// The page of `listAutomationRuns`, `limit` runs a page, that lists the
// automation's run `runId`, counting from 1; undefined when the automation
// has no such run.
export async function pageOfAutomationRun(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  runId: string,
  limit: number,
): Promise<number | undefined> {
  if (!isAutomationRunId(runId)) {
    return undefined;
  }
  let [row] = (await querier([
    'SELECT (SELECT count(*) FROM automation_runs n WHERE n.automation_id = r.automation_id',
    'AND (n.created_at, n.id) > (r.created_at, r.id)) AS newer',
    'FROM automation_runs r WHERE r.id =',
    param(runId),
    'AND r.automation_id =',
    param(automationId),
  ] as Expression)) as { newer: PgPrimitive }[];
  return row ? Math.floor(Number(row.newer) / limit) + 1 : undefined;
}

// An automation's runs waiting for their first attempt or running, oldest
// first by when they were made: the runs the automation's queue holds, which
// it runs one at a time.
export async function listActiveRuns(
  querier: Querier,
  automationId: RealmResourceIdentifier,
): Promise<AutomationRun[]> {
  let rows = (await querier([
    'SELECT * FROM automation_runs WHERE automation_id =',
    param(automationId),
    "AND state IN ('pending', 'running')",
    'ORDER BY created_at, id',
  ] as Expression)) as Record<string, PgPrimitive>[];
  return rows.map(runFromRow);
}

// Whether `id` can name a run: a run's id is a UUID, so anything else names
// no run, and a read can answer so without asking the database, which would
// refuse to compare it with the column.
export function isAutomationRunId(id: string): boolean {
  return RUN_ID.test(id);
}

const RUN_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Why a run-token call was refused by the run's row: there is no such run,
// it isn't running (it finished, was canceled or hasn't started), or another
// attempt owns it.
export type AutomationRunCallRefusal = 'missing' | 'not-running' | 'superseded';

// The run a run-token call belongs to, when the row lets the call through:
// the run is running and `attempt`, the attempt the token was minted for,
// still owns it. A cancel, a pause that cancels the run, a finish or a
// takeover by a newer attempt refuses every later call. The row is read on
// every call, so a change made by any process takes effect at the next one.
export async function automationRunForCall(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<
  | { ok: true; run: AutomationRun }
  | { ok: false; reason: AutomationRunCallRefusal; run?: AutomationRun }
> {
  let run = await getAutomationRun(dbAdapter, id);
  if (!run) {
    return { ok: false, reason: 'missing' };
  }
  if (run.state !== 'running') {
    return { ok: false, reason: 'not-running', run };
  }
  if (run.attempt !== attempt) {
    return { ok: false, reason: 'superseded', run };
  }
  return { ok: true, run };
}

// Makes `attempt` the owner of a pending or running run, and says what it must
// do next. A running run is taken over by an attempt at least as new as its
// owner: the attempt that owned it is refused from then on. `started_at` keeps
// the first attempt's start.
export async function startAutomationRunAttempt(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<AutomationRunAttemptStart> {
  // The same transaction drops what any other attempt staged, so the attempt
  // that owns the run starts from an empty overlay. The drop is its own
  // statement, which sees a file a replaced attempt staged while it held the
  // run's row, since the takeover waited on that lock. A run whose commit was
  // already claimed keeps its files: the claiming attempt may still be
  // reading them to send its batch. An attempt that takes the run from
  // another also clears the run's admission, the version it was admitted
  // at, and its milestones, since it reads the automation and admits the run
  // again, and the script runs again from its start and reports them
  // afresh. Any attempt that will run the script clears when the script
  // ended (`script_ended_at`), which its own script sets again. The run's
  // row is locked first, the order `appendRunLog` takes the locks in.
  //
  // A run that has waited on a batch starts each pass from the files its
  // last batch left (`overlay_base_attempt`): the attempt gets a copy of
  // them, and the base stays as it is for any attempt that takes the pass
  // over. Its milestones stay too, since a later pass replays its journal
  // and records only what it does past it (ADR 030 §1.6).
  let row = await dbAdapter.withTransaction(async (txQuery) => {
    let [owner] = await txQuery([
      'SELECT attempt FROM automation_runs WHERE id =',
      param(id),
      'FOR UPDATE',
    ]);
    let [started] = await txQuery([
      "UPDATE automation_runs SET state = 'running', attempt =",
      param(attempt),
      ', started_at = COALESCE(started_at, now()), pass_started_at = COALESCE(pass_started_at, now()),',
      'script_ended_at = CASE WHEN commit_started_at IS NULL THEN NULL ELSE script_ended_at END WHERE id =',
      param(id),
      "AND state IN ('pending', 'running') AND (attempt IS NULL OR attempt <=",
      param(attempt),
      ') RETURNING *',
    ]);
    if (started && started.commit_started_at == null) {
      let base =
        started.overlay_base_attempt == null
          ? null
          : Number(started.overlay_base_attempt);
      await txQuery([
        'DELETE FROM run_overlay_files WHERE run_id =',
        param(id),
        'AND attempt <>',
        param(attempt),
        ...(base !== null ? ['AND attempt <>', param(base)] : []),
      ]);
      if (base !== null && base !== attempt) {
        await txQuery([
          'INSERT INTO run_overlay_files (run_id, attempt, granted_realm, path, content, size, removed) SELECT run_id,',
          param(attempt),
          ', granted_realm, path, content, size, removed FROM run_overlay_files WHERE run_id =',
          param(id),
          'AND attempt =',
          param(base),
          'ON CONFLICT (run_id, attempt, granted_realm, path) DO NOTHING',
        ]);
      }
      if (owner?.attempt != null && Number(owner.attempt) !== attempt) {
        if (base === null) {
          await clearRunMilestones(txQuery, id);
        }
        if (
          started.admitted_at != null ||
          started.version_capability_key != null ||
          started.version_scope_key != null
        ) {
          let [readmitting] = await txQuery([
            'UPDATE automation_runs SET admitted_at = NULL, version_scope_key = NULL, version_capability_key = NULL, version_caps = NULL, version_operations = NULL WHERE id =',
            param(id),
            'RETURNING *',
          ]);
          return readmitting;
        }
      }
    }
    return started;
  });
  if (!row) {
    let run = await getAutomationRun(dbAdapter, id);
    if (!run) {
      return { kind: 'missing' };
    }
    return {
      kind:
        run.state === 'pending' || run.state === 'running'
          ? 'superseded'
          : 'over',
      run,
    };
  }
  let run = runFromRow(row);
  if (run.committedAt) {
    return { kind: 'committed', run };
  }
  if (run.commitStartedAt) {
    return { kind: 'commit-interrupted', run };
  }
  return { kind: 'run', run };
}

// Records which script file the run read and the hash of the text it ran.
export async function recordAutomationRunScript(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  script: { scriptId: RealmResourceIdentifier; scriptHash: string },
): Promise<AutomationRun | undefined> {
  return await updateOwned(dbAdapter, id, attempt, [
    'script_id =',
    param(script.scriptId),
    ', script_hash =',
    param(script.scriptHash),
  ]);
}

// Records the version of its automation `attempt` read, and the operations
// it declared, before it asks the realm to admit the run. Refused unless the
// run is running and `attempt` owns it.
export async function recordAutomationRunVersion(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  version: CurrentAutomationVersionKey,
  operations: readonly AutomationOperationDeclaration[],
): Promise<AutomationRun | undefined> {
  return await updateOwned(dbAdapter, id, attempt, [
    'version_scope_key =',
    param(version.capability.key),
    ', version_capability_key =',
    param(version.legacyCapabilityKey),
    ', version_caps =',
    param(JSON.stringify(version.capability.caps)),
    '::jsonb',
    ', version_operations =',
    param(JSON.stringify(operations)),
    '::jsonb',
  ]);
}

// The per-run caps a run is held to: the card's, lowered to its automation's
// caps snapshot, with `seconds` lowered to the longest run the platform
// allows.
export type AutomationRunHeldCaps = Pick<
  AutomationCaps,
  | 'callApiCalls'
  | 'responseBytes'
  | 'resolveCalls'
  | 'aiCredits'
  | 'writes'
  | 'seconds'
>;

// The daily and monthly credit caps a run's script is told: the ones
// admission held its first pass to, null where none holds.
export type AutomationRunScriptCreditCaps = Pick<
  AutomationCaps,
  'dailyCredits' | 'monthlyCredits'
>;

// The time a run's time limit counted, in milliseconds (`ms`). Each pass's
// deadline counts from the pass's start, and the pass gets what the earlier
// passes' tab time (`passesTabMs`) left of the limit, so the limit counts
// those passes' tab time and the wall time of the pass the run is in, or
// last ran, from its start until its script ended. That pass's time takes in
// admission and the wait for a prerender tab. A wait for batched AI between
// passes counts nothing, and neither does the run's commit. While the pass's
// script is still running, `countingSince` is the pass's start and `ms`
// leaves the pass out, so a reader adds the time since. The time is held to
// the run's `seconds` cap when the run holds caps, since a timed-out run
// ends a little after its deadline.
export function automationRunTimeLimitUse(
  run: Pick<
    AutomationRun,
    | 'state'
    | 'startedAt'
    | 'passStartedAt'
    | 'passesTabMs'
    | 'scriptEndedAt'
    | 'finishedAt'
    | 'heldCaps'
  >,
): { ms: number; countingSince: string | null } {
  // A run that never waited counts from its start, as its deadline does.
  let passStart =
    run.passStartedAt ??
    (run.state !== 'waiting' && run.passesTabMs === 0 ? run.startedAt : null);
  let passEnd = run.scriptEndedAt ?? run.finishedAt;
  if (passStart && !passEnd) {
    return { ms: run.passesTabMs, countingSince: passStart };
  }
  let ms =
    run.passesTabMs +
    (passStart && passEnd
      ? Math.max(0, Date.parse(passEnd) - Date.parse(passStart))
      : 0);
  let capMs = run.heldCaps ? run.heldCaps.seconds * 1000 : Infinity;
  return { ms: Math.min(ms, capMs), countingSince: null };
}

// Records that `attempt` admitted the run, with the per-run caps it holds the
// run to (`heldCaps`), in one write. The caps outlast the attempt: every call
// the run makes is held to them (`readRunLimits`), and the automation's view
// reads them back once the run has ended. With `null`, the run has none
// recorded, and its calls are held to the card's caps lowered to the caps
// snapshot. Refused unless the run is running and `attempt` owns it. The
// credit caps the attempt told the run's script (`scriptCreditCaps`) are
// recorded with them, for a later pass to tell its script the same.
export async function recordAutomationRunAdmitted(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  heldCaps: AutomationRunHeldCaps | null,
  scriptCreditCaps?: AutomationRunScriptCreditCaps,
): Promise<AutomationRun | undefined> {
  return await updateOwned(dbAdapter, id, attempt, [
    'admitted_at = now()',
    ...(heldCaps
      ? [
          ', held_caps =',
          param(
            JSON.stringify({
              ...Object.fromEntries(
                HELD_CAP_NAMES.map((name) => [name, heldCaps[name]]),
              ),
              ...(scriptCreditCaps ? { scriptCreditCaps } : {}),
            }),
          ),
          '::jsonb',
        ]
      : []),
  ]);
}

// Holds `credits` against the run's identity's balance and its automation's
// credit caps while it is in flight (see `creditsHeldByRunsInFlight`): the
// most its compute and network can cost, plus `aiHoldCredits`, the estimate
// of its AI, when there is one. Refused unless the run is running and
// `attempt` owns it. A retry's admission holds again, replacing what the
// earlier attempt held.
export async function holdAutomationRunCredits(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  credits: number,
  aiHoldCredits: number | null = null,
): Promise<AutomationRun | undefined> {
  if (!Number.isInteger(credits) || credits < 0) {
    throw new Error(
      `a run's credit hold must be a whole number of credits, got ${credits}`,
    );
  }
  return await updateOwned(dbAdapter, id, attempt, [
    'cost_ceiling_credits =',
    param(credits),
    ', ai_hold_credits =',
    param(aiHoldCredits),
    ', credit_hold_released_at = NULL',
  ]);
}

// Stops the run's hold counting, once the run has ended and its `run` charge
// is written or it had nothing to charge (`chargeAutomationRun`). A run that
// is still pending or running keeps its hold, so a run canceled while its tab
// still runs holds until the attempt has charged what the tab used. Returns
// whether a hold was released.
export async function releaseAutomationRunCreditHold(
  dbAdapter: DBAdapter,
  id: string,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    'UPDATE automation_runs SET credit_hold_released_at = now() WHERE id =',
    param(id),
    "AND state IN ('complete', 'error', 'canceled')",
    'AND cost_ceiling_credits IS NOT NULL AND credit_hold_released_at IS NULL',
    'RETURNING id',
  ]);
  return rows.length > 0;
}

// How long an ended run's hold keeps counting when nothing releases it: its
// charge couldn't be written, or the run was closed without an attempt. The
// attempt releases the hold just after the run ends, so this only bounds a
// hold that release never reaches.
export const UNRELEASED_RUN_HOLD_SECONDS = 60 * 60;

// The credits held by admitted runs whose holds haven't been released, other
// than `excludeRunId` when one is named: those of `actsAs` (the balance check), or those of
// `automationId`'s runs that aren't Previews or Run nows (the credit caps).
//
// A run holds what its admission recorded, less what the ledger has charged
// it for AI, plain and batched: a request is charged as it finishes and a
// batch once it ends, and from then the balance shows it (ADR 067 §1.2).
// What its admission recorded covers its AI with an estimate from its
// automation's past runs (`ai_hold_credits`, 0 with no history). It also
// holds what it has spent and reserved past that estimate, each batch at
// what it holds (`runAICommitted`), since each reservation that goes past it
// is checked against the balance
// (`reserveRunAICreditsWithinBalance`); a request whose cost couldn't be
// learned adds its reservation to `ai_credits_spent` but charges nothing, so
// the hold keeps covering it. A run admitted before runs recorded an estimate
// (`ai_hold_credits` null) holds what its admission recorded, which already
// covers its AI spending cap. A run holds from its admission until its hold is
// released (`releaseAutomationRunCreditHold`), or for at most
// `UNRELEASED_RUN_HOLD_SECONDS` after it ends.
export async function creditsHeldByRunsInFlight(
  querier: Querier,
  filter: (
    | { actsAs: string; automationId?: undefined }
    | { automationId: RealmResourceIdentifier; actsAs?: undefined }
  ) & { excludeRunId?: string },
): Promise<number> {
  return (await creditHoldOfRunsInFlight(querier, filter)).credits;
}

// What a run aliased `r`, joined to its ledger AI charges as `ai`, holds
// before the floor at 0 (see `creditsHeldByRunsInFlight`).
const RUN_HOLD = [
  '(r.cost_ceiling_credits + CASE WHEN r.ai_hold_credits IS NOT NULL THEN GREATEST(',
  ...runAICommitted('r'),
  '- r.ai_hold_credits, 0) ELSE 0 END - COALESCE(ai.charged, 0))',
] as Expression;

// What the run aliased `alias` has spent and reserved on AI, counting each
// of its batches' reservations at what the batch holds (`held_credits`, an
// estimate of its bill) rather than at its worst case. Its AI spending cap
// counts the worst case; holds and balance checks count this.
export function runAICommitted(alias: string): Expression {
  return [
    `(${alias}.ai_credits_spent + ${alias}.ai_credits_reserved - COALESCE((SELECT SUM(GREATEST(CAST(${alias}.ai_reservations ->> hb.run_ai_reservation AS numeric) - hb.held_credits, 0)) FROM ai_batches hb WHERE hb.run_id = ${alias}.id AND hb.held_credits IS NOT NULL), 0))`,
  ] as Expression;
}

// `runAICommitted` for one run, 0 when there is no such run.
export async function runAICreditsCommitted(
  querier: Querier,
  runId: string,
): Promise<number> {
  let [row] = await querier([
    'SELECT',
    ...runAICommitted('r'),
    'AS committed FROM automation_runs r WHERE r.id =',
    param(runId),
  ] as Expression);
  return Number(row?.committed ?? 0);
}

// Credits held, and how many runs hold them.
export interface CreditHold {
  credits: number;
  runs: number;
}

// What `creditsHeldByRunsInFlight` counts, with how many runs hold it, so a
// refusal can say what holds.
export async function creditHoldOfRunsInFlight(
  querier: Querier,
  filter: (
    | { actsAs: string; automationId?: undefined }
    | { automationId: RealmResourceIdentifier; actsAs?: undefined }
  ) & { excludeRunId?: string },
): Promise<CreditHold> {
  let [row] = await querier([
    'SELECT COALESCE(SUM(GREATEST(',
    ...RUN_HOLD,
    ', 0)), 0) AS held,',
    // A run whose hold nets to nothing isn't one of the runs a refusal says
    // hold credits.
    'COALESCE(SUM(CASE WHEN',
    ...RUN_HOLD,
    '> 0 THEN 1 ELSE 0 END), 0) AS runs',
    'FROM automation_runs r LEFT JOIN LATERAL (',
    "SELECT -SUM(l.credit_amount) AS charged FROM credits_ledger l WHERE l.run_id = r.id AND l.charge_kind IN ('ai', 'batched_ai')",
    ') ai ON true',
    'WHERE',
    ...runCreditHoldCounts('r'),
    ...((filter.actsAs !== undefined
      ? ['AND r.acts_as =', param(filter.actsAs)]
      : [
          'AND r.automation_id =',
          param(filter.automationId),
          'AND r.trigger <>',
          param(MANUAL_RUN_TRIGGER),
        ]) as Expression),
    ...((filter.excludeRunId !== undefined
      ? ['AND r.id <>', param(filter.excludeRunId)]
      : []) as Expression),
  ] as Expression);
  return { credits: Number(row?.held ?? 0), runs: Number(row?.runs ?? 0) };
}

// The condition under which the run aliased `alias` holds its cost ceiling
// (`creditsHeldByRunsInFlight`): admitted, its hold not released, and either
// not finished or finished within `UNRELEASED_RUN_HOLD_SECONDS`.
export function runCreditHoldCounts(alias: string): Expression {
  return [
    `(${alias}.cost_ceiling_credits IS NOT NULL AND ${alias}.credit_hold_released_at IS NULL`,
    `AND (${alias}.finished_at IS NULL OR ${alias}.finished_at > now() - make_interval(secs =>`,
    param(UNRELEASED_RUN_HOLD_SECONDS),
    ')))',
  ] as Expression;
}

// Records that the script of `attempt` ended and its commit begins. Refused
// unless the run is running, `attempt` owns it, and no commit was claimed.
export async function recordAutomationRunScriptEnded(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<AutomationRun | undefined> {
  return await updateOwned(
    dbAdapter,
    id,
    attempt,
    ['script_ended_at = now()'],
    ['AND commit_started_at IS NULL'],
  );
}

// Claims the run's one commit for `attempt`. The claim is refused unless the
// run is running, `attempt` owns it, and no commit was claimed before, so a
// caller sends the batch only when this returns the run.
export async function claimAutomationRunCommit(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<AutomationRun | undefined> {
  return await updateOwned(
    dbAdapter,
    id,
    attempt,
    ['commit_started_at = now()'],
    ['AND commit_started_at IS NULL'],
  );
}

// Records that the claimed commit's batch has landed. It needs no owner: the
// batch landed whichever attempt sent it, even one a retry has since
// replaced. A batch can land after its run was finished as an error, when a
// retry found the commit interrupted or the run was abandoned, since nobody
// knew then whether it would land. That run becomes complete, so a run whose
// commit landed never reads as an error.
export async function recordAutomationRunCommitted(
  dbAdapter: DBAdapter,
  id: string,
): Promise<AutomationRun | undefined> {
  let [row] = await query(dbAdapter, [
    'UPDATE automation_runs SET committed_at = now(),',
    "error_reason = CASE WHEN state = 'error' THEN NULL ELSE error_reason END,",
    "error_message = CASE WHEN state = 'error' THEN NULL ELSE error_message END,",
    "state = CASE WHEN state = 'error' THEN 'complete' ELSE state END",
    'WHERE id =',
    param(id),
    "AND state IN ('running', 'error') AND commit_started_at IS NOT NULL AND committed_at IS NULL",
    'RETURNING *, (SELECT state FROM automation_runs WHERE id =',
    param(id),
    ') AS state_before',
  ]);
  if (!row) {
    return undefined;
  }
  let run = runFromRow(row);
  if (row.state_before === 'error') {
    // The run's `finished` telemetry said `error`; this one says how it
    // ended after all.
    emitRunFinished(run, await jobOfRun(dbAdapter, run), true);
  }
  return run;
}

// Ends a running run that `attempt` owns. A run whose commit was claimed can
// finish as complete only once the commit has landed, and a run whose commit
// landed can't finish as an error, since its writes are in the realm. (A
// claimed commit that lands after the run finished as an error makes the run
// complete; see `recordAutomationRunCommitted`.)
export async function finishAutomationRun(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  outcome: AutomationRunOutcome,
): Promise<AutomationRun | undefined> {
  let run =
    outcome.state === 'complete'
      ? await updateOwned(
          dbAdapter,
          id,
          attempt,
          ["state = 'complete', finished_at = now()"],
          ['AND (commit_started_at IS NULL OR committed_at IS NOT NULL)'],
          { ends: true },
        )
      : await updateOwned(
          dbAdapter,
          id,
          attempt,
          [
            "state = 'error', finished_at = now(), error_reason =",
            param(outcome.reason),
            ', error_message =',
            param(outcome.message ?? null),
            ...(outcome.credential
              ? [',', ...credentialColumns(outcome.credential)]
              : []),
          ],
          ['AND committed_at IS NULL'],
          { ends: true },
        );
  if (run) {
    await logAutomationRunEnded(dbAdapter, run);
  }
  return run;
}

// Records on a running run the credential its admission was refused for,
// before the attempt finishes it as an error: the share or key the refused
// slot is filled from, which the run's notices are read against. Owner only;
// a run that already records one keeps it.
export async function recordAutomationRunCredentialRefusal(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  credential: AutomationRunCredentialRefusal,
): Promise<AutomationRun | undefined> {
  return await updateOwned(
    dbAdapter,
    id,
    attempt,
    credentialColumns(credential),
    ['AND credential_reason IS NULL'],
  );
}

function credentialColumns(
  credential: AutomationRunCredentialRefusal,
): Expression {
  return [
    'credential_reason =',
    param(credential.reason),
    ', credential_share_id =',
    param(credential.subject.kind === 'share' ? credential.subject.id : null),
    ', credential_key_id =',
    param(credential.subject.kind === 'key' ? credential.subject.id : null),
  ];
}

// The run log's last line: how the run ended, as its row says. The realm
// server writes it, so a run whose tab can no longer send (its token expired
// at its time limit, say) still ends its log with why. Writing a line locks
// the run's row, so a caller that ended the run inside a transaction of its
// own writes the line once that transaction has committed.
export async function logAutomationRunEnded(
  dbAdapter: DBAdapter,
  run: AutomationRun,
): Promise<void> {
  let job = await jobOfRun(dbAdapter, run);
  emitRunFinished(run, job);
  await closeRunMilestones(dbAdapter, run, job);
  await logRunPlatformLine(
    dbAdapter,
    run.id,
    run.state === 'complete'
      ? { kind: 'finish', level: 'info', message: 'The run finished' }
      : run.state === 'canceled'
        ? {
            kind: 'finish',
            level: 'warn',
            // Only a direct writer cancels a run or pauses an automation.
            // The line names no one: who canceled is the run's
            // `canceled_by`, which each read shows under ADR 011.
            message: run.canceledBy
              ? run.errorReason === 'requested'
                ? 'A realm administrator paused the automation, which canceled the run'
                : 'A realm administrator canceled the run'
              : `The run was canceled${run.errorReason ? ` (${run.errorReason})` : ''}`,
            ...(run.errorReason ? { data: { reason: run.errorReason } } : {}),
          }
        : {
            kind: 'finish',
            level: 'error',
            message: `The run ended with an error (${run.errorReason ?? 'error'})${run.errorMessage ? `: ${run.errorMessage}` : ''}`,
            ...(run.errorReason ? { data: { reason: run.errorReason } } : {}),
          },
    job,
  );
}

// The run's `finished` telemetry event: every timestamp and count its row
// holds as it ends, whichever path ended it.
function emitRunFinished(
  run: AutomationRun,
  job: number | undefined,
  lateCommit = false,
): void {
  emitAutomationRunEvent({
    kind: 'finished',
    ...(lateCommit ? { lateCommit: true as const } : {}),
    automation: run.automationId,
    run: run.id,
    ...(job !== undefined ? { job } : {}),
    ...(run.attempt != null ? { attempt: run.attempt } : {}),
    realm: run.realm,
    trigger: run.trigger,
    dryRun: run.dryRun,
    state: run.state,
    ...(run.errorReason ? { errorReason: run.errorReason } : {}),
    ...(run.canceledBy ? { canceledBy: run.canceledBy } : {}),
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.admittedAt ? { admittedAt: run.admittedAt } : {}),
    ...(run.commitStartedAt ? { commitStartedAt: run.commitStartedAt } : {}),
    ...(run.committedAt ? { committedAt: run.committedAt } : {}),
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...optionalMs('totalMs', msBetween(run.createdAt, run.finishedAt)),
    ...optionalMs('runMs', msBetween(run.startedAt, run.finishedAt)),
    prerenderTabMs: run.prerenderTabMs,
    callApiCalls: run.callApiCalls,
    callApiResponseBytes: run.callApiResponseBytes,
    resolveCalls: run.resolveCalls,
    writes: run.writes,
    aiCreditsSpent: run.aiCreditsSpent,
  });
}

function optionalMs<K extends string>(
  name: K,
  ms: number | undefined,
): Partial<Record<K, number>> {
  return ms === undefined ? {} : ({ [name]: ms } as Record<K, number>);
}

// Closes a pending or running run whose job is gone, such as one whose job ran
// out of retries, whoever owned it. A run whose commit landed finishes as
// complete. Any other run finishes as an error with `reason`, including one
// whose commit was claimed but never recorded as landed. No attempt is left to
// charge the run, so the caller charges it (`chargeAutomationRun`).
export async function abandonAutomationRun(
  dbAdapter: DBAdapter,
  id: string,
  reason: string,
): Promise<AutomationRun | undefined> {
  let row = await endRun(dbAdapter, [
    'UPDATE automation_runs SET finished_at = now(),',
    "state = CASE WHEN committed_at IS NOT NULL THEN 'complete' ELSE 'error' END,",
    'error_reason = CASE WHEN committed_at IS NOT NULL THEN NULL ELSE',
    param(reason),
    'END WHERE id =',
    param(id),
    "AND state IN ('pending', 'running') RETURNING *",
  ]);
  let run = row ? runFromRow(row) : undefined;
  if (run) {
    await logAutomationRunEnded(dbAdapter, run);
  }
  return run;
}

// Cancels a pending, running or waiting run, for `canceledBy`. A waiting
// run's batch stays billed (ADR 030 §1.4). A run whose commit was
// claimed can't be canceled, since its writes may already be landing. The
// cancel discards the run's overlay, so nothing it staged lands; the realm
// server refuses the run's next call, and its tab stops the script once the
// realm answers that the run is not running. A person's cancel goes through
// `cancelAutomationRunFor` in `automations.ts`, which checks they may.
export async function cancelAutomationRun(
  dbAdapter: DBAdapter,
  id: string,
  canceledBy: string,
): Promise<AutomationRun | undefined> {
  let run = await dbAdapter.withTransaction((txQuery) =>
    cancelAutomationRunIn(txQuery, id, canceledBy),
  );
  if (run) {
    await logAutomationRunEnded(dbAdapter, run);
  }
  return run;
}

// `cancelAutomationRun` inside the caller's transaction, which then writes
// the run's last log line with `logAutomationRunEnded` once it commits.
export async function cancelAutomationRunIn(
  txQuery: Querier,
  id: string,
  canceledBy: string,
): Promise<AutomationRun | undefined> {
  let [row] = await txQuery([
    "UPDATE automation_runs SET state = 'canceled', finished_at = now(), canceled_by =",
    param(canceledBy),
    'WHERE id =',
    param(id),
    "AND state IN ('pending', 'running', 'waiting') AND commit_started_at IS NULL RETURNING *",
  ]);
  if (!row) {
    return undefined;
  }
  await discardOverlays(txQuery, [String(row.id)]);
  return runFromRow(row);
}

// Cancels every run of the automation that hasn't ended, as pausing or
// removing the automation does, inside the caller's transaction, and returns
// the runs it canceled. A pending run never starts. A running run is
// canceled as `cancelAutomationRun` cancels it: its overlay is discarded, the
// realm server refuses its next call and its tab stops the script. A running
// run whose commit was claimed is left to finish, since its writes may
// already be landing. A waiting run is canceled with the rest, its batch
// still billed (ADR 030 §1.5). A person's pause or remove names them in
// `canceled_by`, and a person's pause also records its reason (`requested`)
// in `error_reason`, so the run reads as canceled by that pause. A pause no
// person asked for names no one, and records its reason (such as
// `caps-raised`) in `error_reason`. With `pendingOnly`, a running run is left
// to finish and only pending runs are canceled. With `keepWaited`, a run
// that has waited on a batch, waiting or not, is left for the caller to hold
// (`holdWaitedAutomationRuns`) rather than canceled, and so is a running run
// whose first pass has submitted a batch, or is submitting one, which its
// submit hasn't yet made a run that has waited: the pass is left to wait on
// its batch, and its next pass is held (ADR 030 §1.5). The caller writes each
// canceled run's last log line with `logAutomationRunEnded` once its
// transaction commits.
export async function cancelUnfinishedAutomationRuns(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  by:
    | { canceledBy: string; reason?: string }
    | { canceledBy?: undefined; reason: string },
  {
    pendingOnly = false,
    keepWaited = false,
  }: { pendingOnly?: boolean; keepWaited?: boolean } = {},
): Promise<AutomationRun[]> {
  let rows = await querier([
    "UPDATE automation_runs SET state = 'canceled', finished_at = now(), canceled_by =",
    param(by.canceledBy ?? null),
    ', error_reason =',
    param(by.reason ?? null),
    'WHERE automation_id =',
    param(automationId),
    pendingOnly
      ? "AND state = 'pending'"
      : "AND (state IN ('pending', 'waiting') OR (state = 'running' AND commit_started_at IS NULL))",
    ...(keepWaited
      ? [
          'AND overlay_base_attempt IS NULL',
          "AND NOT (state = 'running' AND (",
          'EXISTS (SELECT 1 FROM ai_batch_submits s WHERE s.run_id = automation_runs.id AND s.reported_at IS NULL)',
          'OR EXISTS (SELECT 1 FROM ai_batches b WHERE b.run_id = automation_runs.id)))',
        ]
      : []),
    'RETURNING *',
  ]);
  await discardOverlays(
    querier,
    rows.map((row) => String(row.id)),
  );
  return rows.map(runFromRow);
}

// Cancels a running first pass whose automation was paused while the pass
// ran, and which a pause left running only for its batch submit
// (`cancelUnfinishedAutomationRuns` with `keepWaited`), once the submit
// leaves it nothing to wait on: the pause would have canceled it (ADR 030
// §1.5). The realm server calls it when a submit sends nothing or OpenRouter
// refuses it, before the submit's record is dropped; the worker calls it
// before the pass's commit, which catches a submit of unknown outcome, whose
// record stays, and a batch recorded whose journal couldn't be kept, either
// of which leaves the pass with no base and so going on. A pass that started
// while its automation was already paused, as a Run now run may, is left
// alone, and so is one paused by a pause that leaves running passes to
// finish (`invalid-declaration`) or held by a wait for a key approval.
// Returns the run when it canceled it, once its last log line is written.
export async function cancelRunPauseSparedForSubmit(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<AutomationRun | undefined> {
  let [row] = await query(dbAdapter, [
    "UPDATE automation_runs r SET state = 'canceled', finished_at = now(), canceled_by = a.paused_by, error_reason = a.pause_reason",
    'FROM automations a WHERE a.automation_id = r.automation_id',
    "AND a.state = 'paused' AND a.pause_reason <> 'invalid-declaration'",
    'AND a.updated_at > COALESCE(r.pass_started_at, r.started_at)',
    'AND r.id =',
    param(id),
    "AND r.state = 'running' AND r.commit_started_at IS NULL AND r.overlay_base_attempt IS NULL AND r.attempt =",
    param(attempt),
    'AND (EXISTS (SELECT 1 FROM ai_batch_submits s WHERE s.run_id = r.id)',
    'OR EXISTS (SELECT 1 FROM ai_batches b WHERE b.run_id = r.id))',
    'RETURNING r.*',
  ]);
  if (!row) {
    return undefined;
  }
  await discardOverlays(dbAdapterQuerier(dbAdapter), [String(row.id)]);
  let run = runFromRow(row);
  await logAutomationRunEnded(dbAdapter, run);
  return run;
}

// Holds the automation's runs that have waited on a batch and haven't ended,
// inside the caller's transaction (ADR 030 §1.5): each pending one, or with
// `pendingOnly` off each running one too, goes back to waiting
// (`WAITING_RUN`), its pass's staged files discarded and its base kept, so
// the realm server refuses its pass's next call and its tab stops the
// script. A pause and a wait for a key approval hold only pending ones,
// since a running pass held would send its calls again when the run
// replays. A waiting one stays as it is. One whose commit was claimed is
// left to finish, since its writes may already be landing. With `runId`,
// only that run is held; with `pendingOnly`, a running one is left to
// finish. A running one is held only once it has gone to waiting before
// (`HAS_WAITED`) and its pass has sent nothing out of the realm its journal
// doesn't hold, as a refusal mid-pass holds it: its next pass would send the
// rest again (ADR 030 §1.6). With `jobInput` too, a running first pass
// that has kept its batch's journal and base but hasn't gone to waiting is
// held as well, and keeps `jobInput` as the input its next pass starts from,
// as its wait would have kept it. Returns the runs it put back to waiting,
// which the caller logs and reports once its transaction commits; the tick
// starts each again once its automation is active.
export async function holdWaitedAutomationRuns(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  {
    runId,
    pendingOnly = false,
    jobInput,
  }: {
    runId?: string;
    pendingOnly?: boolean;
    // Only with `runId`.
    jobInput?: AutomationJobInput;
  } = {},
): Promise<AutomationRun[]> {
  let firstPass = Boolean(runId && jobInput);
  let rows = await querier([
    'UPDATE automation_runs SET',
    ...WAITING_RUN,
    'WHERE automation_id =',
    param(automationId),
    'AND overlay_base_attempt IS NOT NULL',
    ...(pendingOnly
      ? ["AND state = 'pending'"]
      : [
          "AND (state = 'pending' OR (state = 'running' AND commit_started_at IS NULL AND NOT pass_sent_out",
          ...(firstPass ? [] : ['AND', ...HAS_WAITED]),
          '))',
        ]),
    ...(runId ? ['AND id =', param(runId)] : []),
    'RETURNING *',
  ]);
  let held = rows.map(runFromRow);
  for (let [index, run] of held.entries()) {
    await dropPassFiles(querier, run);
    if (firstPass) {
      await keepJobInputUnlessKept(
        querier,
        run.id,
        jobInput!,
        rows[index].script_hash,
      );
    }
  }
  return held;
}

// Puts a run that has waited on a batch back to waiting, once the admission
// of `attempt`, which owns it, found its automation paused or waiting for a
// key approval (ADR 030 §1.5), or once the pass's tab couldn't read the
// answers of a batch that completed. Refused unless the run is running and
// `attempt` owns it. With `midPass`, for a refusal while the pass runs, it
// is also refused unless the run has gone to waiting before
// (`HAS_WAITED`), and once the pass has sent anything out of the realm
// (`passSentOut`), which its next pass would send again.
//
// `jobInput` is what the attempt's job carries. It is kept with the run's
// journal when the journal keeps none: an attempt that took a pass over
// right after its batch submit, before that pass's worker waited the run,
// holds a run whose job input only the jobs carry (ADR 030 §1.2).
export async function returnAutomationRunToWaiting(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  {
    midPass = false,
    jobInput,
  }: { midPass?: boolean; jobInput?: AutomationJobInput } = {},
): Promise<AutomationRun | undefined> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery([
      'UPDATE automation_runs SET',
      ...WAITING_RUN,
      'WHERE id =',
      param(id),
      "AND state = 'running' AND commit_started_at IS NULL AND overlay_base_attempt IS NOT NULL AND attempt =",
      param(attempt),
      ...(midPass ? ['AND NOT pass_sent_out AND', ...HAS_WAITED] : []),
      'RETURNING *',
    ]);
    if (!row) {
      return undefined;
    }
    let run = runFromRow(row);
    await dropPassFiles(txQuery, run);
    if (jobInput) {
      await keepJobInputUnlessKept(txQuery, id, jobInput, row.script_hash);
    }
    return run;
  });
}

// Makes `payer` the identity of a run that has waited on a batch and still
// acts as `from`, as a resume that made `payer` the automation's payer while
// the run's pass was going leaves it (ADR 030 §1.5). Returns the run, or
// undefined when it doesn't act as `from`, or hasn't waited.
export async function actAsPayerFromResume(
  dbAdapter: DBAdapter,
  id: string,
  from: string,
  payer: string,
): Promise<AutomationRun | undefined> {
  let [row] = await query(dbAdapter, [
    'UPDATE automation_runs SET acts_as =',
    param(payer),
    'WHERE id =',
    param(id),
    'AND acts_as =',
    param(from),
    'AND overlay_base_attempt IS NOT NULL',
    'RETURNING *',
  ]);
  return row ? runFromRow(row) : undefined;
}

// Keeps `jobInput`, and the hash of the script the run's passes ran, with
// the run's journal, unless the journal keeps a job input already.
async function keepJobInputUnlessKept(
  txQuery: Querier,
  id: string,
  jobInput: AutomationJobInput,
  scriptHash: unknown,
) {
  await txQuery([
    'INSERT INTO automation_run_journals (run_id, entries, chars, job_input, script_hash) VALUES (',
    param(id),
    ", '[]'::jsonb, 0,",
    param(JSON.stringify(jobInput)),
    '::jsonb,',
    param(scriptHash == null ? null : String(scriptHash)),
    ') ON CONFLICT (run_id) DO UPDATE SET job_input = COALESCE(automation_run_journals.job_input, EXCLUDED.job_input), script_hash = COALESCE(automation_run_journals.script_hash, EXCLUDED.script_hash)',
  ]);
}

// Puts a run that has waited on a batch back to waiting once its pass is
// refused (`reason`, said as `message`) for a key approval its script needs,
// or for the person it acts as losing direct write or their sessions. A
// credential the vendor rejects still ends the run, since admission would
// refuse its next pass the same way. Ending it would leave its batch's
// results unread (ADR 030 §1.5). The pass's staged files are dropped, as a
// pause drops them, and the realm server refuses the pass's next call, which
// stops its tab. The run's next pass replays the journal its last batch
// saved, and is admitted as any later pass is, which pauses its automation
// and holds it again, or ends it, while the refusal still stands. Returns
// the run when it was held: undefined for a run that never waited (a first
// pass that has submitted its batch hasn't: its worker waits it once the
// tab answers), one `attempt` doesn't own, one whose commit is claimed, or
// one whose pass has sent a `callApi` call or an AI request its journal
// doesn't hold, which its next pass would send again (ADR 030 §1.6). The
// caller ends each of those.
export async function holdWaitedAutomationRunOnRefusal(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  { reason, message }: { reason: string; message: string },
): Promise<AutomationRun | undefined> {
  let held = await returnAutomationRunToWaiting(dbAdapter, id, attempt, {
    midPass: true,
  });
  if (held) {
    await logRunPlatformLine(dbAdapter, id, {
      kind: 'admission',
      level: 'info',
      message: `The run was held (${reason}): ${message}`,
      data: { admitted: false, held: true, reason },
    });
  }
  return held;
}

// Ends `attempt`'s pass on the batch it sent (ADR 030 §1.2): the run waits,
// with nothing owning it, holding no credits and with no time limit running,
// and the files the pass staged become the base its next pass starts from,
// in place of any earlier base. `jobInput` is what the next pass's job
// carries, kept with the run's journal, which the batch's submit saved.
// Refused unless the run is running, `attempt` owns it and its commit isn't
// claimed.
export async function waitAutomationRun(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  jobInput: AutomationJobInput,
): Promise<AutomationRun | undefined> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery([
      'UPDATE automation_runs SET',
      ...WAITING_RUN,
      ', overlay_base_attempt =',
      param(attempt),
      'WHERE id =',
      param(id),
      "AND state = 'running' AND commit_started_at IS NULL AND attempt =",
      param(attempt),
      'RETURNING *',
    ]);
    if (!row) {
      return undefined;
    }
    await txQuery([
      'DELETE FROM run_overlay_files WHERE run_id =',
      param(id),
      'AND attempt <>',
      param(attempt),
    ]);
    await txQuery([
      'INSERT INTO automation_run_journals (run_id, entries, chars, job_input, script_hash) VALUES (',
      param(id),
      ", '[]'::jsonb, 0,",
      param(JSON.stringify(jobInput)),
      '::jsonb,',
      param(row.script_hash == null ? null : String(row.script_hash)),
      ') ON CONFLICT (run_id) DO UPDATE SET job_input = EXCLUDED.job_input, script_hash = EXCLUDED.script_hash',
    ]);
    return runFromRow(row);
  });
}

// Keeps `entries` as the run's journal and the files `attempt` staged as the
// base its next pass starts from, together, once the batch its pass ends with
// is submitted (ADR 030 §1.2). Taking both at once keeps an attempt that
// takes the pass over, or a pause, from replaying this journal over the
// files an earlier batch left. Refused unless `attempt` owns the running
// run and its commit isn't claimed. Answers whether it kept them.
export async function keepRunJournalAndBase(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  entries: RunJournalEntry[],
): Promise<boolean> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery([
      'UPDATE automation_runs SET overlay_base_attempt =',
      param(attempt),
      // The journal now holds everything the pass sent, so its next pass
      // sends none of it again.
      ', pass_sent_out = false',
      'WHERE id =',
      param(id),
      "AND state = 'running' AND commit_started_at IS NULL AND attempt =",
      param(attempt),
      'RETURNING id',
    ]);
    if (!row) {
      return false;
    }
    await txQuery([
      'DELETE FROM run_overlay_files WHERE run_id =',
      param(id),
      'AND attempt <>',
      param(attempt),
    ]);
    await saveRunJournal(txQuery, id, entries);
    return true;
  });
}

// Whether the run has gone to waiting on a batch: its wait kept the job
// input its next pass starts from (`waitAutomationRun`). The base a batch
// submit keeps (`overlay_base_attempt`) isn't enough, since a first pass
// keeps it while it still runs.
const HAS_WAITED: Expression = [
  'EXISTS (SELECT 1 FROM automation_run_journals j WHERE j.run_id = automation_runs.id AND j.job_input IS NOT NULL)',
];

// Whether a refusal now, while the run's pass runs, would hold it rather
// than end it (`holdWaitedAutomationRunOnRefusal`): it has gone to waiting
// before, and its pass has sent nothing out of the realm its journal
// doesn't hold.
export async function automationRunHoldsOnRefusal(
  dbAdapter: DBAdapter,
  id: string,
): Promise<boolean> {
  let [row] = await query(dbAdapter, [
    'SELECT 1 AS holds FROM automation_runs WHERE id =',
    param(id),
    'AND NOT pass_sent_out AND',
    ...HAS_WAITED,
  ]);
  return Boolean(row);
}

// The columns of a run that waits: no pass going, so no time limit running;
// no admission or version, which its next pass's attempt records again; no
// script end, since its next pass runs the script again; and
// no credit hold, which that attempt's admission takes again, so a waiting
// run holds nothing against its identity's balance. The attempt stays, which
// keeps an attempt that ran it from taking it again.
const WAITING_RUN: Expression = [
  "state = 'waiting', pass_started_at = NULL, admitted_at = NULL, script_ended_at = NULL, passes_tab_ms = prerender_tab_ms, pass_sent_out = false,",
  'version_scope_key = NULL, version_capability_key = NULL, version_caps = NULL, version_operations = NULL,',
  'credit_hold_released_at = CASE WHEN cost_ceiling_credits IS NULL THEN credit_hold_released_at ELSE now() END',
];

// Drops the files the run's pass staged, keeping its base.
async function dropPassFiles(querier: Querier, run: AutomationRun) {
  await querier([
    'DELETE FROM run_overlay_files WHERE run_id =',
    param(run.id),
    ...(run.overlayBaseAttempt !== null
      ? ['AND attempt <>', param(run.overlayBaseAttempt)]
      : []),
  ]);
}

// Adds the prerender tab time one attempt's script took to the run. The tab
// was held whatever state the run is in by then, so the time is added in any
// state, like the counts below. A run that has waited on a batch and was put
// back to waiting while the pass ran (`holdWaitedAutomationRunOnRefusal`)
// adds it to its passes' tab time too, so its next pass gets only what is
// left of its time limit. The next pass's job shares this run's concurrency
// lane, so it isn't claimed until this attempt's job ends. Only a job whose
// reservation lapsed while its handler ran can let the next pass start
// first, and that pass misses this time until its own wait.
export async function addAutomationRunTabTime(
  dbAdapter: DBAdapter,
  id: string,
  ms: number,
): Promise<void> {
  let whole = Math.ceil(ms);
  if (!Number.isSafeInteger(whole) || whole < 0) {
    throw new Error(
      `a run's tab time can only grow by 0 ms or more, not ${ms}`,
    );
  }
  if (whole === 0) {
    return;
  }
  await query(dbAdapter, [
    'UPDATE automation_runs SET prerender_tab_ms = prerender_tab_ms +',
    param(whole),
    ", passes_tab_ms = CASE WHEN overlay_base_attempt IS NOT NULL AND state IN ('waiting', 'pending') THEN passes_tab_ms +",
    param(whole),
    'ELSE passes_tab_ms END',
    'WHERE id =',
    param(id),
  ]);
}

// Adds to the run's metered counts. The work they count was done whatever
// state the run is in, so the counts are added in any state.
export async function addAutomationRunCounts(
  dbAdapter: DBAdapter,
  id: string,
  counts: Partial<AutomationRunCounts>,
): Promise<void> {
  let sets: Expression = [];
  for (let [key, column] of Object.entries(COUNT_COLUMNS) as [
    keyof AutomationRunCounts,
    string,
  ][]) {
    let amount = counts[key];
    if (amount === undefined || amount === 0) {
      continue;
    }
    if (!Number.isSafeInteger(amount) || amount < 0) {
      throw new Error(
        `a run's ${key} count can only grow by a whole number, not ${amount}`,
      );
    }
    sets.push(sets.length ? ',' : '', `${column} = ${column} +`, param(amount));
  }
  if (!sets.length) {
    return;
  }
  await query(dbAdapter, [
    'UPDATE automation_runs SET',
    ...sets,
    'WHERE id =',
    param(id),
  ]);
}

// Adds bytes a run's `callApi` responses read to its total, and answers the
// total after the add. Responses read at once each add their own bytes to the
// one row, so the total each sees counts all of them.
export async function addAutomationRunResponseBytes(
  dbAdapter: DBAdapter,
  id: string,
  bytes: number,
): Promise<number | undefined> {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(
      `a run's callApiResponseBytes count can only grow by a whole number, not ${bytes}`,
    );
  }
  let [row] = await query(dbAdapter, [
    `UPDATE automation_runs SET ${COUNT_COLUMNS.callApiResponseBytes} = ${COUNT_COLUMNS.callApiResponseBytes} +`,
    param(bytes),
    'WHERE id =',
    param(id),
    `RETURNING ${COUNT_COLUMNS.callApiResponseBytes} AS total`,
  ]);
  return row ? Number(row.total) : undefined;
}

// The counts a run's caps bound one call at a time: each `callApi` and each
// `resolve` is one call against its cap.
export type AutomationRunCallCounter = 'callApiCalls' | 'resolveCalls';

// What came of counting one call against a run's cap:
//
// - `counted`: the call is within the cap and is counted. Make it.
// - `over-cap`: the run has made as many of these calls as its cap allows.
//   Refuse the call.
// - `not-running`: the run is pending, finished or canceled, or another
//   attempt owns it.
// - `missing`: there is no such run.
export type AutomationRunCallCount =
  | { kind: 'counted'; run: AutomationRun }
  | { kind: 'over-cap' | 'not-running'; run: AutomationRun }
  | { kind: 'missing' };

// Counts `calls` calls (one unless given) against a running run's cap on
// `counter`, for the attempt that owns it: a batch of AI requests counts each
// of its requests. The check and the count are one statement, so two calls
// racing for a run's last call can't both make it, and calls that would pass
// the cap together are none of them counted. A counted call is about to be
// sent out of the realm, so it marks the pass as having sent one
// (`passSentOut`).
export async function countAutomationRunCall(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  counter: AutomationRunCallCounter,
  cap: number,
  calls = 1,
): Promise<AutomationRunCallCount> {
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw new Error(
      `a run's ${counter} cap must be a whole number, not ${cap}`,
    );
  }
  if (!Number.isSafeInteger(calls) || calls < 1) {
    throw new Error(
      `a run counts a whole number of calls, 1 or more, not ${calls}`,
    );
  }
  let column = COUNT_COLUMNS[counter];
  let run = await updateOwned(
    dbAdapter,
    id,
    attempt,
    [`${column} = ${column} +`, param(calls), ', pass_sent_out = true'],
    [`AND ${column} +`, param(calls), '<=', param(cap)],
  );
  if (run) {
    return { kind: 'counted', run };
  }
  let current = await getAutomationRun(dbAdapter, id);
  if (!current) {
    return { kind: 'missing' };
  }
  return {
    kind:
      current.state === 'running' && current.attempt === attempt
        ? 'over-cap'
        : 'not-running',
    run: current,
  };
}

// The error reason of a run that a call past one of its caps ended.
export const HIT_A_CAP_REASON = 'hit-a-cap';

// The message a run past one of its caps ends with, naming the cap.
// `endAutomationRunAtCap` writes it and `capInErrorText` reads the cap back,
// so the run list's `cap` and the stored message share one format.
export function capErrorText(cap: string): string {
  return `The run hit its ${cap} cap`;
}

const CAP_ERROR_TEXT = /^The run hit its (\w+) cap$/;

// The cap `capErrorText` named in `text`, or null for any other message.
export function capInErrorText(text: string): string | null {
  return CAP_ERROR_TEXT.exec(text)?.[1] ?? null;
}

// Ends a run that a call past one of its caps stopped: an error with reason
// `hit-a-cap`, whose message names the cap (`capErrorText`). Owner only, like any finish; a
// run that already finished, or that another attempt took over, is left as
// it is.
export async function endAutomationRunAtCap(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  cap: string,
): Promise<AutomationRun | undefined> {
  return await finishAutomationRun(dbAdapter, id, attempt, {
    state: 'error',
    reason: HIT_A_CAP_REASON,
    message: capErrorText(cap),
  });
}

// Whether the person a run acts as is a direct writer of the run's realm,
// which the run's admission and every one of its calls must find (ADR 026
// §1.5): the realm's calls (`Realm.handleAutomation`), the realm server's
// routes that take run tokens, and the worker's admission all ask it here.
// Permission rows are keyed by served URL, so the realm is resolved to the URL
// it is served at; a realm that resolves to none has no direct writer. One
// primary-key read of the person's permission row, read fresh on each call.
export async function runActsAsDirectWriter(
  {
    dbAdapter,
    virtualNetwork,
    matrixServerName,
  }: {
    dbAdapter: DBAdapter;
    virtualNetwork: VirtualNetwork;
    matrixServerName: string;
  },
  run: { realm: RealmIdentifier; actsAs: string },
): Promise<boolean> {
  let realmURL: URL;
  try {
    realmURL = virtualNetwork.toURL(run.realm);
  } catch {
    return false;
  }
  return await isDirectWriter(
    dbAdapter,
    realmURL,
    run.actsAs,
    matrixServerName,
  );
}

// The error reason of a run whose person was not a direct writer of its
// realm at one of its calls, or at its commit (ADR 026 §1.5).
export const NOT_A_DIRECT_WRITER_REASON = 'not-a-direct-writer';

// Stops a run that a call refused because the person it acts as is not a
// direct writer of its realm. A run that has waited on a batch, and whose
// pass has sent nothing out of the realm since, goes back to waiting
// (`holdWaitedAutomationRunOnRefusal`); any other run ends as an error with
// reason `not-a-direct-writer`. Either way the run stops running,
// rather than the call alone being refused, so every later call answers that
// the run is not running, which is what stops the script in its tab, and a
// run that catches the refusal can't keep its tab busy until its time limit.
// Owner only, like any finish; a run that already finished, or that another
// attempt took over, is left as it is.
export async function stopAutomationRunNotADirectWriter(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
): Promise<AutomationRun | undefined> {
  let held = await holdWaitedAutomationRunOnRefusal(dbAdapter, id, attempt, {
    reason: NOT_A_DIRECT_WRITER_REASON,
    message:
      "The person this run acts as stopped being a direct writer of the automation's workspace, so the run waits with its batch's results until its next pass is admitted",
  });
  if (held) {
    return held;
  }
  return await finishAutomationRun(dbAdapter, id, attempt, {
    state: 'error',
    reason: NOT_A_DIRECT_WRITER_REASON,
    message:
      "The person this run acts as stopped being a direct writer of the automation's workspace, so the run was stopped and its writes were not saved",
  });
}

// What came of asking to reserve credits for one of a run's AI requests:
//
// - `reserved`: the credits count against the run's AI spending cap.
//   Send the request, then settle it with `settleAutomationRunAICredits`.
// - `over-cap`: what the run has spent on AI, plus what its requests in
//   flight have reserved, plus this request's credits, would pass the cap.
//   Refuse the request.
// - `not-running`: the run is pending, finished or canceled.
// - `missing`: there is no such run.
export type AutomationRunAIReservation =
  | { kind: 'reserved'; reservationId: string; run: AutomationRun }
  | { kind: 'over-cap' | 'not-running'; run: AutomationRun }
  | { kind: 'missing' };

// Reserves `credits`, the most an AI request can cost, against a running
// run's AI spending cap, `cap` (ADR 029 §1.5). The check and the reservation
// are one statement, so two requests racing for the last of a run's AI
// credits can't both get them. Each reservation is held on the row under its
// own id (`ai_reservations`) and counts against the cap until
// `settleAutomationRunAICredits` replaces it with what the request cost.
//
// With `attempt`, only that attempt may reserve: a request admitted for an
// attempt a retry has since taken the run over from is refused as
// `not-running`.
export async function reserveAutomationRunAICredits(
  dbAdapter: DBAdapter,
  id: string,
  credits: number,
  cap: number,
  { attempt }: { attempt?: number } = {},
): Promise<AutomationRunAIReservation> {
  assertCredits('reserve', credits);
  assertCredits('cap a run at', cap);
  let reservationId = uuidv4();
  let [row] = await query(dbAdapter, [
    'UPDATE automation_runs SET ai_credits_reserved = ai_credits_reserved +',
    param(credits),
    ', ai_reservations = ai_reservations || jsonb_build_object(CAST(',
    param(reservationId),
    'AS text), CAST(',
    param(credits),
    'AS numeric)) WHERE id =',
    param(id),
    "AND state = 'running'",
    ...(attempt !== undefined ? ['AND attempt =', param(attempt)] : []),
    'AND ai_credits_spent + ai_credits_reserved +',
    param(credits),
    '<=',
    param(cap),
    'RETURNING *',
  ]);
  if (row) {
    return { kind: 'reserved', reservationId, run: runFromRow(row) };
  }
  let run = await getAutomationRun(dbAdapter, id);
  if (!run) {
    return { kind: 'missing' };
  }
  let owned =
    run.state === 'running' &&
    (attempt === undefined || run.attempt === attempt);
  return { kind: owned ? 'over-cap' : 'not-running', run };
}

// Settles the AI request that holds `reservationId`: releases its
// reservation and adds `cost`, what the request cost in credits, to the
// run's AI spending. A request that was never sent, or cost nothing, settles
// with a `cost` of 0. A request whose cost can't be learned settles with an
// undefined `cost`, which spends its whole reservation, the most it could
// have cost. It applies in any state, since the request was paid for whether
// or not the run is still going. The reservation is removed in the same
// statement, so a second settle of it changes nothing and returns false.
export async function settleAutomationRunAICredits(
  dbAdapter: DBAdapter,
  id: string,
  reservationId: string,
  cost: number | undefined,
): Promise<boolean> {
  if (cost !== undefined) {
    assertCredits('spend', cost);
  }
  let held = [
    'CAST(ai_reservations ->> CAST(',
    param(reservationId),
    'AS text) AS numeric)',
  ];
  let rows = await query(dbAdapter, [
    'UPDATE automation_runs SET ai_credits_reserved = ai_credits_reserved -',
    ...held,
    ', ai_credits_spent = ai_credits_spent + COALESCE(CAST(',
    param(cost ?? null),
    'AS numeric),',
    ...held,
    '), ai_reservations = ai_reservations - CAST(',
    param(reservationId),
    'AS text) WHERE id =',
    param(id),
    'AND jsonb_exists(ai_reservations, CAST(',
    param(reservationId),
    'AS text)) RETURNING id',
  ]);
  return rows.length > 0;
}

// Gives back part of the reservation `reservationId` holds, keeping at most
// `keepCredits` of it, in any state. A batch reserves its requests' worst
// case at the batch price plus their worst case at the normal price on its
// run's AI spending cap, once for the batch and once for sending the same
// requests at the normal price when it misses its deadline (ADR 067 §1.1).
// When a later pass of the run sends them, the requests reserve on the same
// cap, so the batch keeps only its own worst case, what it can still be
// billed. Returns false when the reservation is gone, as one the settle job
// already settled is.
export async function shrinkAutomationRunAIReservation(
  dbAdapter: DBAdapter,
  id: string,
  reservationId: string,
  keepCredits: number,
): Promise<boolean> {
  assertCredits('keep', keepCredits);
  let held = [
    'CAST(ai_reservations ->> CAST(',
    param(reservationId),
    'AS text) AS numeric)',
  ];
  let kept = ['LEAST(', ...held, ', CAST(', param(keepCredits), 'AS numeric))'];
  let rows = await query(dbAdapter, [
    'UPDATE automation_runs SET ai_credits_reserved = ai_credits_reserved - (',
    ...held,
    '-',
    ...kept,
    '), ai_reservations = jsonb_set(ai_reservations, ARRAY[CAST(',
    param(reservationId),
    'AS text)], to_jsonb(',
    ...kept,
    ')) WHERE id =',
    param(id),
    'AND jsonb_exists(ai_reservations, CAST(',
    param(reservationId),
    'AS text)) RETURNING id',
  ]);
  return rows.length > 0;
}

function assertCredits(action: string, credits: number) {
  if (!Number.isFinite(credits) || credits < 0) {
    throw new Error(
      `a run can only ${action} a finite number of AI credits, 0 or more, not ${credits}`,
    );
  }
}

// Changes a running run that `attempt` owns, and returns it, or returns
// undefined when the run isn't running or `attempt` doesn't own it. With
// `ends`, the change ends the run, and the same statement discards its
// overlay.
async function updateOwned(
  dbAdapter: DBAdapter,
  id: string,
  attempt: number,
  set: Expression,
  where: Expression = [],
  { ends = false }: { ends?: boolean } = {},
): Promise<AutomationRun | undefined> {
  let update: Expression = [
    'UPDATE automation_runs SET',
    ...set,
    'WHERE id =',
    param(id),
    "AND state = 'running' AND attempt =",
    param(attempt),
    ...where,
    'RETURNING *',
  ];
  let row = ends
    ? await endRun(dbAdapter, update)
    : (await query(dbAdapter, update))[0];
  return row ? runFromRow(row) : undefined;
}

// Runs an `UPDATE … RETURNING *` that ends a run, and in the same transaction
// discards the overlay of the run it ended (`run-overlay.ts`), so a run never
// ends with staged files left behind. The discard is its own statement after
// the update: a file staged while the update waited on the run's row lock has
// committed by then, and a later stage waits on the lock and then finds the
// run no longer running.
//
// A Preview that finishes complete first keeps the files its owning attempt
// staged, as the batch it shows (`keepPreviewBatch`).
async function endRun(
  dbAdapter: DBAdapter,
  update: Expression,
): Promise<Record<string, PgPrimitive> | undefined> {
  return await dbAdapter.withTransaction(async (txQuery) => {
    let [row] = await txQuery(update);
    if (row) {
      if (
        row.dry_run === true &&
        row.state === 'complete' &&
        row.attempt != null
      ) {
        await keepPreviewBatch(txQuery, row);
      }
      await discardOverlays(txQuery, [String(row.id)]);
    }
    return row;
  });
}

// Deletes what the runs staged, and the journals of runs that waited on a
// batch, as statements of their own after the update that ended them (see
// `endRun`).
async function discardOverlays(querier: Querier, runIds: string[]) {
  for (let runId of runIds) {
    // A decided commit whose realms haven't all landed keeps the files the
    // realms still write (`decideRunCommit`).
    if (await hasPendingDecidedCommit(querier, runId)) {
      continue;
    }
    await querier([
      'DELETE FROM run_overlay_files WHERE run_id =',
      param(runId),
    ]);
    await querier([
      'DELETE FROM automation_run_journals WHERE run_id =',
      param(runId),
    ]);
  }
}

// Copies a complete Preview's staged files into `automation_preview_files`,
// inside the transaction that finishes it. Only a person's latest complete
// Preview of an automation, ordered by when each was asked for, keeps its
// batch: keeping one deletes the batch of every earlier one and records it
// in their `preview_replaced_by`, and a Preview that finishes after a later
// one has completed keeps nothing and records that one. The finishes of one
// person's Previews of one automation take a transaction-scoped advisory
// lock, so two finishing together can't both keep a batch, and each sees
// the other's finish once it has the lock.
async function keepPreviewBatch(
  txQuery: Querier,
  row: Record<string, PgPrimitive>,
): Promise<void> {
  let runId = String(row.id);
  let samePerson: Expression = [
    'automation_id =',
    param(String(row.automation_id)),
    'AND acts_as =',
    param(String(row.acts_as)),
    "AND dry_run AND state = 'complete' AND id <>",
    param(runId),
  ];
  await txQuery([
    'SELECT pg_advisory_xact_lock(hashtext(',
    param(`automation-preview:${row.automation_id}:${row.acts_as}`),
    '))',
  ]);
  let [later] = await txQuery([
    'SELECT id FROM automation_runs WHERE',
    ...samePerson,
    'AND (created_at, id) > (SELECT created_at, id FROM automation_runs WHERE id =',
    param(runId),
    ') ORDER BY created_at DESC, id DESC LIMIT 1',
  ]);
  if (later) {
    await txQuery([
      'UPDATE automation_runs SET preview_replaced_by =',
      param(String(later.id)),
      'WHERE id =',
      param(runId),
    ]);
    return;
  }
  let earlier = [
    'SELECT id FROM automation_runs WHERE',
    ...samePerson,
    'AND preview_replaced_by IS NULL',
  ];
  await txQuery([
    'DELETE FROM automation_preview_files WHERE run_id IN (',
    ...earlier,
    ')',
  ]);
  await txQuery([
    'UPDATE automation_runs SET preview_replaced_by =',
    param(runId),
    'WHERE id IN (',
    ...earlier,
    ')',
  ]);
  await txQuery([
    'INSERT INTO automation_preview_files (run_id, granted_realm, path, content, size, removed) SELECT run_id, granted_realm, path, content, size, removed FROM run_overlay_files WHERE run_id =',
    param(runId),
    'AND attempt =',
    param(Number(row.attempt)),
  ]);
}

function runFromRow(row: Record<string, PgPrimitive>): AutomationRun {
  return {
    id: String(row.id),
    automationId: row.automation_id as RealmResourceIdentifier,
    realm: row.realm as RealmIdentifier,
    trigger: String(row.trigger),
    slot: String(row.slot),
    actsAs: String(row.acts_as),
    dryRun: row.dry_run === true || row.dry_run === 1,
    previewReplacedBy: (row.preview_replaced_by as string | null) ?? null,
    previewFilesDropped:
      row.preview_files_dropped_at == null
        ? null
        : {
            at: new Date(row.preview_files_dropped_at as string).toISOString(),
            reason: row.preview_files_dropped_reason as PreviewFilesDropReason,
          },
    attempt: row.attempt == null ? null : Number(row.attempt),
    scriptId: (row.script_id as RealmResourceIdentifier | null) ?? null,
    scriptHash: (row.script_hash as string | null) ?? null,
    version:
      row.version_scope_key == null
        ? null
        : recordedVersionKey({
            capabilityKey: row.version_scope_key,
            caps: row.version_caps,
          }),
    versionOperations: jsonColumn<AutomationOperationDeclaration[]>(
      row.version_operations,
    ),
    heldCaps: heldCapsFromColumn(row.held_caps),
    scriptCreditCaps: scriptCreditCapsFromColumn(row.held_caps),
    state: row.state as AutomationRunState,
    errorReason: (row.error_reason as string | null) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    canceledBy: (row.canceled_by as string | null) ?? null,
    credentialRefusal: credentialRefusalFromRow(row),
    callApiCalls: Number(row.call_api_calls),
    callApiResponseBytes: Number(row.call_api_response_bytes),
    resolveCalls: Number(row.resolve_calls),
    writes: Number(row.writes),
    aiCreditsSpent: Number(row.ai_credits_spent ?? 0),
    aiCreditsReserved: Number(row.ai_credits_reserved ?? 0),
    prerenderTabMs: Number(row.prerender_tab_ms ?? 0),
    costCeilingCredits:
      row.cost_ceiling_credits == null
        ? null
        : Number(row.cost_ceiling_credits),
    aiHoldCredits:
      row.ai_hold_credits == null ? null : Number(row.ai_hold_credits),
    creditHoldReleasedAt: iso(row.credit_hold_released_at),
    createdAt: iso(row.created_at)!,
    startedAt: iso(row.started_at),
    passStartedAt: iso(row.pass_started_at),
    overlayBaseAttempt:
      row.overlay_base_attempt == null
        ? null
        : Number(row.overlay_base_attempt),
    passesTabMs: Number(row.passes_tab_ms ?? 0),
    passSentOut: Boolean(row.pass_sent_out),
    admittedAt: iso(row.admitted_at),
    scriptEndedAt: iso(row.script_ended_at),
    commitStartedAt: iso(row.commit_started_at),
    committedAt: iso(row.committed_at),
    finishedAt: iso(row.finished_at),
  };
}

// A run's `held_caps` column as the caps it holds, or null when it is empty
// or any cap in it isn't a number.
export function heldCapsFromColumn(
  value: PgPrimitive | undefined,
): AutomationRunHeldCaps | null {
  let caps = jsonColumn<unknown>(value);
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return null;
  }
  let held = {} as AutomationRunHeldCaps;
  for (let name of HELD_CAP_NAMES) {
    let cap = (caps as Record<string, unknown>)[name];
    if (typeof cap !== 'number' || !Number.isFinite(cap)) {
      return null;
    }
    held[name] = cap;
  }
  return held;
}

// The credit caps a run's `held_caps` column records its script was told, or
// null when it records none or either isn't a number or null.
export function scriptCreditCapsFromColumn(
  value: PgPrimitive | undefined,
): AutomationRunScriptCreditCaps | null {
  let caps = jsonColumn<unknown>(value);
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
    return null;
  }
  let recorded = (caps as Record<string, unknown>).scriptCreditCaps;
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) {
    return null;
  }
  let isCap = (cap: unknown): cap is number | null =>
    cap === null || (typeof cap === 'number' && Number.isFinite(cap));
  let { dailyCredits, monthlyCredits } = recorded as Record<string, unknown>;
  return isCap(dailyCredits) && isCap(monthlyCredits)
    ? { dailyCredits, monthlyCredits }
    : null;
}

const HELD_CAP_NAMES: readonly (keyof AutomationRunHeldCaps)[] = [
  'callApiCalls',
  'responseBytes',
  'resolveCalls',
  'aiCredits',
  'writes',
  'seconds',
];

// A jsonb column as the driver hands it back: parsed, or as its text.
function jsonColumn<T>(value: PgPrimitive | undefined): T | null {
  if (value == null) {
    return null;
  }
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}

function credentialRefusalFromRow(
  row: Record<string, PgPrimitive>,
): AutomationRunCredentialRefusal | null {
  let reason = row.credential_reason;
  if (reason !== 'rejected' && reason !== 'needs-admin') {
    return null;
  }
  if (row.credential_share_id != null) {
    return {
      reason,
      subject: { kind: 'share', id: String(row.credential_share_id) },
    };
  }
  if (row.credential_key_id != null) {
    return {
      reason,
      subject: { kind: 'key', id: String(row.credential_key_id) },
    };
  }
  return null;
}

function iso(value: PgPrimitive | undefined): string | null {
  if (value == null) {
    return null;
  }
  return new Date(value as string).toISOString();
}

// A Preview's staged files are temporary: Boxel keeps a complete Preview's
// files for this many days after the Preview finishes, or until the
// automation is turned off, whichever comes first. A Preview stores nothing
// in the realm, so its files never count toward the automation's storage.
export const PREVIEW_FILES_KEPT_DAYS = 5;

// Why Boxel dropped a complete Preview's files: they outlived
// `PREVIEW_FILES_KEPT_DAYS` (`expired`), or the automation was turned off
// (`turned-off`). A later Preview replacing them is recorded apart, in
// `preview_replaced_by`.
export type PreviewFilesDropReason = 'expired' | 'turned-off';

// When a complete Preview that finished at `finishedAt` (ISO) loses its
// files, unless the automation is turned off first.
export function previewFilesKeptUntil(finishedAt: string): string {
  return new Date(
    Date.parse(finishedAt) + PREVIEW_FILES_KEPT_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
}

// Drops the files of the Previews that still keep them, and records on each
// Preview's run when and why: every such Preview of `automationId` (the
// automation was turned off), or every one that finished before `olderThan`
// (Unix seconds; the files expired). One statement, so a Preview's run and
// its files change together. Returns the runs whose files were dropped.
export async function dropPreviewFiles(
  querier: Querier,
  which:
    | { automationId: RealmResourceIdentifier; reason: 'turned-off' }
    | { olderThan: number; reason: 'expired' },
): Promise<string[]> {
  let rows = await querier([
    'WITH dropped AS (UPDATE automation_runs SET preview_files_dropped_at = now(), preview_files_dropped_reason =',
    param(which.reason),
    'WHERE dry_run AND preview_files_dropped_at IS NULL AND id IN (SELECT run_id FROM automation_preview_files) AND',
    ...(('automationId' in which
      ? ['automation_id =', param(which.automationId)]
      : [
          'finished_at <',
          param(new Date(which.olderThan * 1000).toISOString()),
          '::timestamptz',
        ]) as Expression),
    'RETURNING id), gone AS (DELETE FROM automation_preview_files WHERE run_id IN (SELECT id FROM dropped))',
    'SELECT id FROM dropped',
  ]);
  return rows.map((row) => String(row.id));
}

// Drops the files of every complete Preview that finished more than
// `PREVIEW_FILES_KEPT_DAYS` before `now` (Unix seconds). The minute tick runs
// this.
export async function dropExpiredPreviewFiles(
  dbAdapter: DBAdapter,
  now: number,
): Promise<string[]> {
  return await dropPreviewFiles(dbAdapterQuerier(dbAdapter), {
    olderThan: now - PREVIEW_FILES_KEPT_DAYS * 24 * 60 * 60,
    reason: 'expired',
  });
}
