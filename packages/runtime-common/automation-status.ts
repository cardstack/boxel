// What an automation card's view shows from the server: whether the
// automation is switched on, its state, its payer, and how far each trigger
// has got. The card is the definition and the row is the state (ADR 028
// §1.3), so the view reads the row through the realm's
// `_automation-status` route, which shows the row only to the realm's direct
// writers.
//
// The payer is a Matrix id, so the route names the payer only to a viewer
// who shares a realm grant with them (ADR 011 §1.2), or who is the payer.
// Anyone else learns that someone pays, never who.

import {
  readAutomationDeclaration,
  type AutomationDeclaration,
  type AutomationProblem,
} from './automation-declaration.ts';
import {
  computeAutomationSchedule,
  type TriggerRunState,
} from './automation-schedule.ts';
import {
  getAutomation,
  lastDeclaredLabels,
  readAutomationFailures,
  type AutomationFailure,
  type AutomationFailures,
  type AutomationPauseReason,
  type AutomationRow,
  type AutomationRunResult,
  type AutomationState,
} from './automations.ts';
import {
  automationRunTimeLimitUse,
  heldCapsFromColumn,
  type AutomationRunHeldCaps,
  type AutomationRunState,
} from './automation-runs.ts';
import {
  readCurrentRunMilestones,
  readLastRunMilestones,
  type RunMilestones,
} from './automation-run-milestones.ts';
import {
  automationCreditsSince,
  utcDayStart,
  utcMonthStart,
} from './automation-spend.ts';
import {
  automationNotices,
  type AutomationNotice,
  type CredentialNotices,
} from './automation-notices.ts';
import { readOpenAIBatches, type OpenAIBatch } from './ai-batches.ts';
import { now as clockNow } from './clock.ts';
import type { DBAdapter } from './db.ts';
import { dbAdapterQuerier, param, type Querier } from './expression.ts';
import {
  isDirectWriter,
  shareARealmGrant,
} from './db-queries/realm-permission-queries.ts';
import type { IndexedInstanceSource } from './index-query-engine.ts';
import type { PgPrimitive } from './index.ts';
import { withHiddenIdentities } from './automation-identities.ts';
import type { AutomationKeyApprovals } from './automation-key-approval.ts';
import {
  keyApprovalStatus,
  type AutomationKeyApprovalStatus,
} from './automation-key-approval-status.ts';
import { RealmPaths } from './paths.ts';
import type { VirtualNetwork } from './virtual-network.ts';

export { automationRef } from './automation-declaration.ts';

export const AUTOMATION_STATUS_PATH = '_automation-status';
// The query parameter naming the automation card, by its URL.
export const AUTOMATION_STATUS_PARAM = 'automation';
// The query parameter that asks for the automation's key approvals
// (`keyApprovals=true`). Checking them looks up each declared operation's
// definition, so only a view that shows them asks.
export const AUTOMATION_STATUS_KEY_APPROVALS_PARAM = 'keyApprovals';
export const AUTOMATION_STATUS_TYPE = 'automation-status';

export interface AutomationTriggerStatus {
  label: string;
  // Runs the trigger has started.
  runs: number;
  // For a bounded trigger (`once`, or `cron` with `until` or `count`): runs
  // left, the next one included. Absent for an unbounded trigger, and when
  // the card no longer reads as a declaration.
  runsLeft?: number;
  // `runsLeft` stopped counting at its limit, so there are at least that
  // many left.
  runsLeftAtLeast?: boolean;
  // ISO time: the last instant the trigger may fire, for a cron trigger with
  // `until` or a `once` trigger.
  until?: string;
  // ISO time: the trigger's next run, absent when it has none.
  nextRun?: string;
  spent?: boolean;
}

// The automation's last run that started and has ended, with the milestones
// its script reported: what the card shows under _Run milestones_.
export type AutomationLastRun = RunMilestones;

// The automation's run in progress, with the milestones its script has
// reported so far (`readCurrentRunMilestones`): a run that is running, whose
// milestone the card shows as running, one waiting for batched AI, whose
// milestone the card shows as waiting, or one whose wait is over and whose
// next pass is queued (`pending`), whose milestone the card shows as going
// on.
export type AutomationCurrentRun = RunMilestones;

// What the automation's last ended run used of each per-run cap, read from
// the run's row: the counts the realm holds the run to, and the seconds its
// time limit counted (`automationRunTimeLimitUse`), which the `seconds` cap
// bounds. A wait for batched AI between passes doesn't count against the
// cap, so `seconds` leaves it out: a run can take far longer from start to
// finish than its cap.
export interface AutomationRunUsage {
  callApiCalls: number;
  responseBytes: number;
  resolveCalls: number;
  aiCredits: number;
  writes: number;
  seconds: number;
}

// The per-run caps the automation's last ended run was held to, as its
// admission recorded them: the card's caps when the run started, lowered to
// what the payer agreed to and to the longest run the platform allows. The
// view judges `lastRunUsage` against them, since a card edited after the run
// changes what later runs are held to, not what that run was.
export type AutomationRunLimits = AutomationRunHeldCaps;

export type AutomationStatusAttributes =
  | {
      switchedOn: false;
      lastRun: AutomationLastRun | null;
      currentRun: AutomationCurrentRun | null;
      // What `lastRun` used of each per-run cap, or null without a last run.
      lastRunUsage: AutomationRunUsage | null;
      // The per-run caps `lastRun` was held to, or null without a last run
      // or for a run that ended before it was admitted.
      lastRunLimits: AutomationRunLimits | null;
    }
  | {
      switchedOn: true;
      lastRun: AutomationLastRun | null;
      currentRun: AutomationCurrentRun | null;
      lastRunUsage: AutomationRunUsage | null;
      lastRunLimits: AutomationRunLimits | null;
      state: AutomationState;
      pauseReason: AutomationPauseReason | null;
      // What the declaration reader found wrong with the card, when
      // `pauseReason` is `invalid-declaration`, or the realms the runs can't
      // read, each in `realm`, when it is `realm-access-lost`,
      // `read-realm-archived` or `read-realm-deleted`; null otherwise. Each
      // problem has a `path` into the card (`triggers.0.expression`) and a
      // message for a person.
      pauseProblems: AutomationProblem[] | null;
      // The payer's Matrix id, or null when the viewer may not see who pays.
      payer: string | null;
      viewerIsPayer: boolean;
      // ISO time: the earliest next run across the triggers, or null.
      nextRun: string | null;
      lastResult: AutomationRunResult | null;
      lastFinishedAt: string | null;
      // How many of the automation's own runs (not a Preview or a Run now)
      // have failed since its last complete one, counting from its
      // switch-on or last resume, and the latest of them. An automation
      // pauses itself with `repeated-failures` once the count reaches
      // `AUTOMATION_FAILURES_BEFORE_PAUSE`, and `lastFailure` then says
      // why its last run failed.
      failuresInARow: number;
      lastFailure: AutomationFailure | null;
      // The monthly credit cap the payer agreed to (the caps snapshot), or
      // null when the snapshot sets none, and what the automation was
      // charged this UTC month, the month that cap counts.
      monthlyCredits: number | null;
      spentThisMonth: number;
      // The daily credit cap the payer agreed to, or null when the snapshot
      // sets none, and what the automation was charged this UTC day.
      dailyCredits: number | null;
      spentToday: number;
      triggers: AutomationTriggerStatus[];
      // Each declared operation's key approvals with the payer as payer,
      // and who acts on each one missing. Absent when the realm can't check
      // them (its card doesn't read as an automation, or its script can't
      // be read).
      keyApprovals?: AutomationKeyApprovalStatus;
      // What tells the realm's direct writers the automation stopped doing
      // its job, and what fixes it (`automation-notices.ts`), or null.
      notice: AutomationNotice | null;
      // The automation's batches of AI requests whose runs wait on them,
      // earliest deadline first, at most `OPEN_AI_BATCHES_LISTED` of them,
      // and how many there are in all. A pause holds each such run until a
      // resume (`held`), and a remove cancels it, while the platform still
      // bills the batch either way (ADR 030 §1.5).
      openBatches: OpenAIBatch[];
      openBatchCount: number;
    };

// The answer to a direct writer of the realm.
export interface AutomationStatusDocument {
  data: {
    type: typeof AUTOMATION_STATUS_TYPE;
    id: string;
    attributes: AutomationStatusAttributes;
  };
  meta: { directWriter: true };
}

// The answer to any other caller the realm admits: it says the caller isn't a
// direct writer, and carries nothing about the automation.
export interface AutomationStatusNotDirectWriterDocument {
  data: null;
  meta: { directWriter: false };
}

export type AutomationStatusAnswer =
  | {
      status: 200;
      document:
        | AutomationStatusDocument
        | AutomationStatusNotDirectWriterDocument;
    }
  | { status: 400; message: string };

// Answers `GET <realm>/_automation-status?automation=<card URL>` for
// `viewer`. Only a direct writer of the realm is shown the automation's row,
// since direct writers are who switch automations on, pause them and pay for
// them. Any other caller the realm ACL lets read, a reader or a writer by
// the `*` or `users` row, is told it isn't a direct writer and shown
// nothing, and the card's view shows the card's own fields alone. The answer
// isn't an HTTP refusal, so the card's own read never counts as an auth
// failure: the host sends an auth-error event for any 401 or 403 that comes
// back through `authedFetch`, and wherever an auth-error guard listens, as in
// the in-page indexer the host's tests run, that fails whatever is rendering
// or loading at the time. A caller the realm hands to its policy, whom a
// grant may admit to the card but never to the row, asks as no one, so they
// get the same answer, as does a caller who isn't signed in where the policy
// opens `read` or `query` to such callers.
export async function answerAutomationStatus({
  dbAdapter,
  realmURL,
  matrixServerName,
  virtualNetwork,
  automationTypeKey,
  viewer,
  automation,
  readInstance,
  checkKeyApprovals,
  credentialNotices,
  now = Math.floor(clockNow() / 1000),
}: {
  dbAdapter: DBAdapter;
  realmURL: URL;
  matrixServerName: string;
  virtualNetwork: VirtualNetwork;
  // `automationRef` as `internalKeyFor` spells it in this realm.
  automationTypeKey: string;
  // The Matrix id the request was authenticated as, if any.
  viewer: string | undefined;
  // The `automation` query parameter.
  automation: string | null;
  readInstance: (url: URL) => Promise<IndexedInstanceSource | undefined>;
  // Checks the automation's key approvals with `payer` as its payer, against
  // its card read as `declaration` and its script as the realm holds it;
  // undefined when the realm can't check them. A realm that can't check
  // leaves it out, and the answer carries no key approvals.
  checkKeyApprovals?: (args: {
    automationId: string;
    declaration: AutomationDeclaration;
    payer: string;
  }) => Promise<AutomationKeyApprovals | undefined>;
  // Reads who a rejected credential's notice is for; absent where no realm
  // server can (`automation-notices.ts`).
  credentialNotices?: CredentialNotices;
  // Unix seconds; the realm's clock when absent.
  now?: number;
}): Promise<AutomationStatusAnswer> {
  if (
    !viewer ||
    !(await isDirectWriter(dbAdapter, realmURL, viewer, matrixServerName))
  ) {
    return {
      status: 200,
      document: { data: null, meta: { directWriter: false } },
    };
  }
  let url: URL;
  try {
    url = new URL(automation ?? '');
  } catch {
    return {
      status: 400,
      message: `name the automation card by its URL in the "${AUTOMATION_STATUS_PARAM}" query parameter`,
    };
  }
  if (!new RealmPaths(realmURL).inRealm(url)) {
    return {
      status: 400,
      message: `${url.href} is not in ${realmURL.href}`,
    };
  }
  let automationId = virtualNetwork.unresolveURL(url.href);
  let row = await getAutomation(dbAdapter, automationId);
  // A run can end before the automation is switched on (a Preview, a Run
  // now), so the last run is read either way.
  let lastRun = (await readLastRunMilestones(dbAdapter, automationId)) ?? null;
  let currentRun =
    (await readCurrentRunMilestones(dbAdapter, automationId)) ?? null;
  let declaration: AutomationDeclaration | undefined;
  let keyApprovals: AutomationKeyApprovalStatus | undefined;
  let payerShown = false;
  let failures: AutomationFailures | undefined;
  let notice: AutomationNotice | null = null;
  let spentThisMonth = 0;
  let spentToday = 0;
  let openBatches: { batches: OpenAIBatch[]; count: number } | undefined;
  let { usage: lastRunUsage, limits: lastRunLimits } = lastRun
    ? await readRunUsage(dbAdapterQuerier(dbAdapter), lastRun.runId)
    : { usage: null, limits: null };
  if (row) {
    spentThisMonth = await automationCreditsSince(
      dbAdapterQuerier(dbAdapter),
      automationId,
      utcMonthStart(now),
    );
    spentToday = await automationCreditsSince(
      dbAdapterQuerier(dbAdapter),
      automationId,
      utcDayStart(now),
    );
    failures = await readAutomationFailures(
      dbAdapterQuerier(dbAdapter),
      automationId,
    );
    if (failures.last) {
      failures = {
        ...failures,
        last: {
          ...failures.last,
          message: await withHiddenIdentities(
            dbAdapter,
            viewer,
            failures.last.message,
          ),
        },
      };
    }
    openBatches = await readOpenAIBatches(dbAdapter, automationId);
    let entry = await readInstance(url);
    let read = entry
      ? readAutomationDeclaration(entry, { automationTypeKey, virtualNetwork })
      : undefined;
    declaration = read?.ok ? read.declaration : undefined;
    let approvals =
      declaration && checkKeyApprovals
        ? await checkKeyApprovals({
            automationId,
            declaration,
            payer: row.payer,
          })
        : undefined;
    keyApprovals = approvals
      ? await keyApprovalStatus(dbAdapter, {
          viewer,
          realmURL: realmURL.href,
          approvals,
        })
      : undefined;
    payerShown =
      row.payer === viewer ||
      (await shareARealmGrant(dbAdapter, viewer, row.payer));
    notice =
      (
        await automationNotices(dbAdapter, [row], {
          viewer,
          virtualNetwork,
          credentialNotices,
        })
      ).get(row.automationId) ?? null;
  }
  return {
    status: 200,
    document: automationStatusDocument({
      url: url.href,
      row,
      declaration,
      viewer,
      payerShown,
      now,
      lastRun,
      currentRun,
      failures,
      spentThisMonth,
      spentToday,
      lastRunUsage,
      lastRunLimits,
      keyApprovals,
      notice,
      openBatches,
    }),
  };
}

// Builds the route's answer for the automation at `url`. `row` is its
// automation row, absent when it isn't switched on. `declaration` is the
// card as indexed, absent when the card doesn't read as one; then each
// trigger reports only its run count. `payerShown` says whether the viewer
// may see the payer's Matrix id. `lastRun` is the automation's last ended
// run, if it has one, `failures` its failure streak, and `spentThisMonth`
// what it was charged this UTC month.
export function automationStatusDocument({
  url,
  row,
  declaration,
  viewer,
  payerShown,
  now,
  lastRun = null,
  currentRun = null,
  failures,
  spentThisMonth = 0,
  spentToday = 0,
  lastRunUsage = null,
  lastRunLimits = null,
  keyApprovals,
  notice = null,
  openBatches,
}: {
  url: string;
  row: AutomationRow | undefined;
  declaration: AutomationDeclaration | undefined;
  viewer: string;
  payerShown: boolean;
  // Unix seconds.
  now: number;
  lastRun?: AutomationLastRun | null;
  currentRun?: AutomationCurrentRun | null;
  // Read only for a switched-on automation, so absent when `row` is.
  failures: AutomationFailures | undefined;
  spentThisMonth?: number;
  spentToday?: number;
  lastRunUsage?: AutomationRunUsage | null;
  lastRunLimits?: AutomationRunLimits | null;
  // Read only for a switched-on automation, so absent when `row` is.
  keyApprovals?: AutomationKeyApprovalStatus;
  // Read only for a switched-on automation.
  notice?: AutomationNotice | null;
  // Read only for a switched-on automation.
  openBatches?: { batches: OpenAIBatch[]; count: number };
}): AutomationStatusDocument {
  return {
    data: {
      type: AUTOMATION_STATUS_TYPE,
      id: url,
      attributes: row
        ? {
            switchedOn: true,
            state: row.state,
            pauseReason: row.pauseReason,
            pauseProblems: row.pauseProblems,
            payer: payerShown || row.payer === viewer ? row.payer : null,
            viewerIsPayer: row.payer === viewer,
            nextRun: isoOrNull(row.nextRun),
            lastResult: lastRunResult(lastRun),
            lastFinishedAt: lastRun?.finishedAt ?? null,
            failuresInARow: failures?.inARow ?? 0,
            lastFailure: failures?.last ?? null,
            monthlyCredits:
              typeof row.capsSnapshot.monthlyCredits === 'number'
                ? row.capsSnapshot.monthlyCredits
                : null,
            spentThisMonth,
            dailyCredits:
              typeof row.capsSnapshot.dailyCredits === 'number'
                ? row.capsSnapshot.dailyCredits
                : null,
            spentToday,
            triggers: triggerStatuses(row, declaration, now),
            lastRun,
            currentRun,
            lastRunUsage,
            lastRunLimits,
            ...(keyApprovals ? { keyApprovals } : {}),
            notice,
            openBatches: openBatches?.batches ?? [],
            openBatchCount: openBatches?.count ?? 0,
          }
        : {
            switchedOn: false,
            lastRun,
            currentRun,
            lastRunUsage,
            lastRunLimits,
          },
    },
    meta: { directWriter: true },
  };
}

// What a run used of each per-run cap, and the caps it was held to, from its
// row.
async function readRunUsage(
  querier: Querier,
  runId: string,
): Promise<{
  usage: AutomationRunUsage | null;
  limits: AutomationRunLimits | null;
}> {
  let [run] = (await querier([
    'SELECT call_api_calls, call_api_response_bytes, resolve_calls, ai_credits_spent, writes, held_caps,',
    'state, started_at, pass_started_at, passes_tab_ms, script_ended_at, finished_at',
    'FROM automation_runs WHERE id =',
    param(runId),
  ])) as {
    call_api_calls: number;
    call_api_response_bytes: number | string;
    resolve_calls: number;
    ai_credits_spent: number | string;
    writes: number;
    held_caps: PgPrimitive;
    state: AutomationRunState;
    started_at: PgPrimitive;
    pass_started_at: PgPrimitive;
    passes_tab_ms: number | string;
    script_ended_at: PgPrimitive;
    finished_at: PgPrimitive;
  }[];
  if (!run) {
    return { usage: null, limits: null };
  }
  let limits = heldCapsFromColumn(run.held_caps);
  let iso = (value: PgPrimitive) =>
    value == null ? null : new Date(value as string).toISOString();
  let timeLimitUse = automationRunTimeLimitUse({
    state: run.state,
    startedAt: iso(run.started_at),
    passStartedAt: iso(run.pass_started_at),
    passesTabMs: Number(run.passes_tab_ms ?? 0),
    scriptEndedAt: iso(run.script_ended_at),
    finishedAt: iso(run.finished_at),
    heldCaps: limits,
  });
  return {
    usage: {
      callApiCalls: Number(run.call_api_calls),
      responseBytes: Number(run.call_api_response_bytes),
      resolveCalls: Number(run.resolve_calls),
      aiCredits: Number(run.ai_credits_spent),
      writes: Number(run.writes),
      seconds: Math.round(timeLimitUse.ms / 1000),
    },
    limits,
  };
}

// How the automation's last run ended, read from the run itself, which every
// path that ends a run writes.
function lastRunResult(
  run: AutomationLastRun | null,
): AutomationRunResult | null {
  return run &&
    (run.state === 'complete' ||
      run.state === 'error' ||
      run.state === 'canceled')
    ? run.state
    : null;
}

// How long one answer may spend counting runs left, in milliseconds. A
// bounded trigger's count scans each slot up to its `until`, which takes tens
// of milliseconds for a daily trigger decades out, and a card may declare any
// number of triggers. Past the budget, the remaining triggers report no
// `runsLeft`, and the view shows their runs so far and their end alone.
export const RUNS_LEFT_BUDGET_MS = 250;

// Each trigger the card declares, in the card's order, with its run count
// from the row. The next run and whether a trigger is spent are computed at
// `now`, as the tick computes them, so a slot that came due and isn't
// enqueued yet reads as due now. Runs left are counted without `now`, so such
// a slot still counts as left. Without a declaration, each trigger the card
// declared when it last read (`lastDeclaredLabels`), with its run count.
function triggerStatuses(
  row: AutomationRow,
  declaration: AutomationDeclaration | undefined,
  now: number,
): AutomationTriggerStatus[] {
  if (!declaration) {
    return lastDeclaredLabels(row.triggerRuns).map((label) => ({
      label,
      runs: runsOf(row.triggerRuns[label]),
    }));
  }
  let schedule = computeAutomationSchedule({
    triggers: declaration.triggers,
    since: row.scheduledSince,
    runState: row.triggerRuns,
    now,
  });
  let scheduledByLabel = new Map(schedule.triggers.map((t) => [t.label, t]));
  let countingStarted = performance.now();
  return declaration.triggers.map((trigger) => {
    let label = trigger.label;
    let status: AutomationTriggerStatus = {
      label,
      runs: runsOf(row.triggerRuns[label]),
    };
    let scheduled = scheduledByLabel.get(label);
    if (!scheduled) {
      return status;
    }
    if (
      trigger.kind !== 'webhook' &&
      performance.now() - countingStarted < RUNS_LEFT_BUDGET_MS
    ) {
      let [counted] = computeAutomationSchedule({
        triggers: [trigger],
        since: row.scheduledSince,
        runState: { [label]: row.triggerRuns[label] },
        includeRemainingRuns: true,
      }).triggers;
      if (counted?.remainingRuns !== undefined) {
        status.runsLeft = counted.remainingRuns;
        if (counted.remainingRunsAtLeast) {
          status.runsLeftAtLeast = true;
        }
      }
    }
    let until = trigger.kind === 'once' ? trigger.at : scheduled.until;
    if (until !== undefined) {
      status.until = unixSecondsToISO(until);
    }
    if (scheduled.nextRun !== undefined) {
      status.nextRun = unixSecondsToISO(scheduled.nextRun);
    }
    status.spent = scheduled.spent;
    return status;
  });
}

function runsOf(state: TriggerRunState | undefined): number {
  return state?.runs ?? 0;
}

function isoOrNull(seconds: number | null): string | null {
  return seconds === null ? null : unixSecondsToISO(seconds);
}

function unixSecondsToISO(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
