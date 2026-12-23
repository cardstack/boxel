import { Sha256 } from '@aws-crypto/sha256-js';

import {
  admitRunIdentity,
  admitRunOperations,
  scriptRefusal,
  type AdmissionRefusal,
  type AdmittedRunKind,
  type AutomationAdmissionChecks,
} from '../automation-admission.ts';
import {
  listAIBatchesForRun,
  recordAIBatchUnreadable,
  runBatchingOf,
  unbatchedAILogLine,
} from '../ai-batches.ts';
import { MAX_RUN_BATCHES, getRunJournal } from '../automation-run-journal.ts';
import { MAX_RUN_SECONDS } from '../automation-declaration.ts';
import { automationVersion, versionKeyOf } from '../automation-key-approval.ts';
import {
  type AutomationJobInput,
  type AutomationRunTriggerKind,
  type AutomationScriptInput,
  type AutomationScriptOutcome,
  AUTOMATION_COMMAND,
  AUTOMATION_TAB_GRACE_MS,
  automationRunDedupeKey,
  isWebhookDeliverySlot,
  isAutomationScriptOutcome,
  MAX_WEBHOOK_PAYLOAD_CHARS,
  scriptErrorText,
  WEBHOOK_PAYLOAD_TOO_LARGE_REASON,
} from '../automation-run-command.ts';
import type { ReportAutomationChange } from '../automation-change-events.ts';
import type { ReportRunChange } from '../automation-run-events.ts';
import {
  lowerCreditCap,
  readRunLimits,
  readRunDeclaration,
} from '../automation-run-limits.ts';
import {
  getAutomation,
  pauseAfterRepeatedFailures,
  pauseForTooManyFiles,
} from '../automations.ts';
import { JOB_LOST_REASON } from '../automation-reconcile.ts';
import { logRunPlatformLine } from '../automation-run-log.ts';
import {
  automationRunLogTag,
  emitAutomationRunEvent,
  type AutomationRunIds,
  type AutomationRunScriptEvent,
} from '../automation-run-telemetry.ts';
import { chargeAutomationRun } from '../automation-run-charge.ts';
import {
  addAutomationRunTabTime,
  finishAutomationRun,
  automationRunHoldsOnRefusal,
  cancelRunPauseSparedForSubmit,
  getAutomationRun,
  returnAutomationRunToWaiting,
  recordAutomationRunAdmitted,
  recordAutomationRunScript,
  recordAutomationRunScriptEnded,
  recordAutomationRunVersion,
  startAutomationRunAttempt,
  waitAutomationRun,
  type AutomationRun,
  type AutomationRunScriptCreditCaps,
  type AutomationRunOutcome,
} from '../automation-runs.ts';
import type { AutomationFileLimits } from '../automation-files.ts';
import type { DBAdapter } from '../db.ts';
import { isSessionRevoked } from '../db-queries/user-queries.ts';
import type { MeteredCharges } from '../metered-charges.ts';
import type { DefinitionLookup } from '../definition-lookup.ts';
import { dbAdapterQuerier, param, query } from '../expression.ts';
import {
  ensureTrailingSlash,
  uint8ArrayToHex,
  type Prerenderer,
  type PrerenderResponseMeta,
  type RunCommandResponse,
} from '../index.ts';
import { renderTabMs } from '../run-indexing.ts';
import {
  RUN_COMMIT_CHECK_PATH,
  RUN_COMMIT_PATH,
  decideRunCommit,
  forgetDeletedRealmCommits,
  pendingDecidedRunCommits,
  recordRunRealmTried,
  runRealmCommitted,
  stagedRunOverlayRealms,
} from '../run-overlay.ts';
import { SupportedMimeType } from '../supported-mime-type.ts';
import type { VirtualNetwork } from '../virtual-network.ts';
import type { JobInfo } from '../worker.ts';

// Mints the token one attempt of a run carries (ADR 026 §1.2). The realm
// server's `mintRunToken` with the process's secret seed; injected because
// signing needs that seed, which only the worker process holds.
export type MintRunToken = (args: {
  run: AutomationRun;
  // The URL the automation's realm is served at.
  realmURL: string;
  readRealms: string[];
  // The other realms the automation's card names for its runs to reach.
  grantedRealms?: string[];
  // Those of them the card gives `write`.
  writeRealms?: string[];
  writesCap: number;
  timeLimitSeconds: number;
  // Mints the token that finishes a commit decided for every realm together
  // instead (`mintRunCommitApplyToken`): the attempt whose overlay holds the
  // commit's files. Such a token admits only `/_run-commit`, and outlasts
  // the run's time limit.
  applyOnly?: { attempt: number };
  // Mints the token the worker commits the run's writes with instead: it
  // admits only `/_run-commit` and `/_run-commit-check`, and the run's tab
  // never holds it (ADR 025 §1.4).
  commit?: boolean;
  // When the token is minted, in milliseconds since the epoch; now when
  // absent. The run token and its commit token share one, so a revocation of
  // the identity's sessions after the run token was minted refuses the
  // commit too.
  now?: number;
}) => string;

// The base and catalog realms, which every run's token lets it read.
// Each realm resolves the prefix form through its own mappings.
export const RUN_READ_REALMS = ['@cardstack/base/', '@cardstack/catalog/'];

// Why a run went back to waiting after a later pass's tab answered without
// replaying the run's journal.
export const REPLAY_TAB_TOO_OLD_REASON = 'replay-tab-too-old';
// Why a run went back to waiting after its pass found its batch completed but
// couldn't read its results.
export const BATCH_UNREADABLE_REASON = 'batch-unreadable';
// Why a run went back to waiting after its pass found its batch still being
// answered and not yet due.
export const BATCH_NOT_DUE_REASON = 'batch-not-due';
// Why a run went back to waiting after its pass's read of the run's journal
// never got the realm server's answer.
export const JOURNAL_UNREACHABLE_REASON = 'journal-unreachable';
// Why a run that waited on a batch ended when its script changed meanwhile.
export const SCRIPT_CHANGED_REASON = 'script-changed';
// Why a run ended when its tab answered that its script finished, or that it
// sent a batch to wait on, and the host's report through the tab's run
// channel didn't confirm it.
export const SCRIPT_END_UNCONFIRMED_REASON = 'script-end-unconfirmed';

// How many times a commit is sent again when a write was staged while it
// started (`overlay-changed`).
const MAX_COMMIT_ATTEMPTS = 3;

type Log = {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
};

export interface AutomationAttemptContext {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  prerenderer: Prerenderer;
  mintRunToken: MintRunToken | undefined;
  // The paired Matrix server, whose bot accounts are never direct writers.
  matrixServerName: string | undefined;
  // What admission asks the realm server's side of the worker (see
  // `automation-admission.ts`). A worker without them admits no run.
  admissionChecks: AutomationAdmissionChecks | undefined;
  // Writes the run's compute and network charge once the run has ended.
  // Without it, as in a harness, the run is measured and nothing is charged.
  meteredCharges?: MeteredCharges;
  // How many of an automation's own runs fail in a row before it pauses
  // itself; `AUTOMATION_FAILURES_BEFORE_PAUSE` when absent.
  failuresBeforePause?: number;
  // How many files the automation's runs may have created before it pauses
  // itself; the limits in `automation-files.ts` when absent.
  fileLimits?: AutomationFileLimits;
  // Told each time the attempt moves the run: it starts it, admits it, or
  // ends it, and when a pause the admission makes cancels other runs.
  reportRunChange?: ReportRunChange;
  // Told when the attempt changes the automation: the admission pauses it or
  // moves it into or out of waiting for credits, or its runs' repeated
  // failures pause it.
  reportAutomationChange?: ReportAutomationChange;
  log: Log;
}

export interface AutomationAttemptResult {
  // What became of the run: the state this attempt left it in, or `left`
  // when this attempt didn't own the run and left it alone, or put it back
  // to waiting.
  state: 'complete' | 'error' | 'waiting' | 'left';
  reason?: string;
  message?: string;
}

// Runs one attempt of an automation run (ADR 025, ADR 027 §1.4): takes the
// run through its row, admits it (`automation-admission.ts`), which refuses a
// run that can't go ahead before it costs anything, runs its script in a warm
// prerender tab on the run's own affinity with the run's token, then commits
// the overlay as one batch or, for a script that threw or ran out of time,
// discards it and records the error. The run row is the source of truth:
// every step is refused once a newer attempt owns the run, a person cancels
// it, or it ends at a cap.
//
// The tab time the script takes is added to the run's row (see
// `addTabTime`), and once the attempt is done, a run that has ended (however
// it ended, including one a person canceled while its script ran) is charged
// its compute and network (`chargeAutomationRun`). The charge is written even
// when the attempt throws, since the run may have ended before it did, and
// the queue doesn't run a job again after its handler throws.
export async function runAutomationAttempt(
  ctx: AutomationAttemptContext,
  input: AutomationJobInput,
  dedupeKey: string | null,
  jobInfo: JobInfo | undefined,
): Promise<AutomationAttemptResult> {
  let result: AutomationAttemptResult | undefined;
  try {
    result = await attemptRun(ctx, input, dedupeKey, jobInfo);
    return result;
  } finally {
    if (result?.reason !== NOT_THE_RUNS_JOB) {
      await chargeAutomationRun({
        dbAdapter: ctx.dbAdapter,
        meteredCharges: ctx.meteredCharges,
        runId: input.runId,
        log: ctx.log,
      });
      await pauseIfRunShows(ctx, input.runId);
    }
  }
}

// Once the run has ended, however it ended (this attempt's finish, a cap or a
// refused credential that the realm server ended it at, or an earlier
// attempt), pauses its automation when the run shows it should stop: when the
// files its runs created have passed a limit, or else, after an error, when
// its own runs have now failed `failuresBeforePause` times in a row. A run
// that failed can have created files too, since a commit that fails partway
// keeps the ones it wrote. Both are read from what the runs recorded, so an
// attempt that finds the run already over asks again harmlessly. A failure to
// pause is logged: the run's outcome is recorded already, and the next run
// asks again.
async function pauseIfRunShows(
  ctx: AutomationAttemptContext,
  runId: string,
): Promise<void> {
  let reporters = {
    reportRunChange: ctx.reportRunChange,
    reportAutomationChange: ctx.reportAutomationChange,
  };
  try {
    let run = await getAutomationRun(ctx.dbAdapter, runId);
    if (!run?.finishedAt) {
      return;
    }
    if (
      await pauseForTooManyFiles(
        ctx.dbAdapter,
        run.automationId,
        ctx.fileLimits,
        reporters,
      )
    ) {
      ctx.log.warn(
        `automation ${run.automationId} paused: its runs created too many files; the last was run ${runId}`,
      );
      return;
    }
    if (run.state !== 'error') {
      return;
    }
    let result = await pauseAfterRepeatedFailures(
      ctx.dbAdapter,
      run.automationId,
      {
        ...(ctx.failuresBeforePause !== undefined
          ? { failuresBeforePause: ctx.failuresBeforePause }
          : {}),
      },
      reporters,
    );
    if (result?.paused) {
      ctx.log.warn(
        `automation ${run.automationId} paused after repeated failed runs; the last was run ${runId} (${run.errorReason ?? 'error'})`,
      );
    }
  } catch (e: any) {
    ctx.log.error(
      `could not check whether automation run ${runId} pauses its automation: ${e?.message ?? e}`,
    );
  }
}

const NOT_THE_RUNS_JOB = 'not-the-runs-job';

async function attemptRun(
  ctx: AutomationAttemptContext,
  input: AutomationJobInput,
  dedupeKey: string | null,
  jobInfo: JobInfo | undefined,
): Promise<AutomationAttemptResult> {
  let { dbAdapter, log } = ctx;
  let { runId } = input;
  if (!jobInfo) {
    throw new Error(`run ${runId} needs a queue attempt to own it`);
  }
  let attempt = jobInfo.reservationId;
  // Only the run's own job runs it: one whose key names the run's
  // automation, trigger and slot. Any other job naming the run touches
  // nothing.
  let named = await getAutomationRun(dbAdapter, runId);
  // Every line this attempt logs, and every telemetry event it writes,
  // carries the run's automation, the run, its queue job and the attempt.
  let ids: AutomationRunIds = {
    automation: named?.automationId ?? 'unknown',
    run: runId,
    job: jobInfo.jobId,
    attempt,
  };
  let tag = automationRunLogTag(ids);
  if (!named || dedupeKey !== automationRunDedupeKey(named)) {
    log.warn(
      `${tag} refused: the job's key ${JSON.stringify(dedupeKey)} isn't the run's`,
    );
    return { state: 'left', reason: NOT_THE_RUNS_JOB };
  }

  let start = await startAutomationRunAttempt(dbAdapter, runId, attempt);
  let claimedAt = Date.now();
  // An attempt that takes the run claims it, whether it runs the script or
  // finishes a run an earlier attempt committed; one that leaves the run
  // alone claims nothing.
  if (
    start.kind === 'run' ||
    start.kind === 'committed' ||
    start.kind === 'commit-interrupted'
  ) {
    emitAutomationRunEvent({
      kind: 'claimed',
      ...ids,
      claimedAt: new Date(claimedAt).toISOString(),
      ...(jobInfo.queueWaitMs != null
        ? { queueWaitMs: jobInfo.queueWaitMs }
        : {}),
      ...(jobInfo.concurrencyGroup ? { lane: jobInfo.concurrencyGroup } : {}),
      priority: jobInfo.priority,
    });
    await ctx.reportRunChange?.(runId);
  }
  switch (start.kind) {
    case 'committed':
      return await finish(ctx, tag, runId, attempt, { state: 'complete' });
    case 'commit-interrupted':
      // A commit decided for every realm together is finished, never
      // abandoned: the attempt that takes the run over writes the realms
      // still to land.
      if (
        (await pendingDecidedRunCommits(dbAdapter, { runId, limit: 1 }))
          .length > 0
      ) {
        if (ctx.mintRunToken) {
          await finishDecidedRunCommits({
            dbAdapter,
            virtualNetwork: ctx.virtualNetwork,
            mintRunToken: ctx.mintRunToken,
            log,
            scope: { runId },
          });
        }
        let after = await getAutomationRun(dbAdapter, runId);
        return after?.committedAt
          ? await finish(ctx, tag, runId, attempt, { state: 'complete' })
          : await finish(ctx, tag, runId, attempt, {
              state: 'error',
              reason: COMMIT_PENDING_REASON,
              message:
                "Boxel decided to save the run's writes in every realm, and hasn't saved them in every realm yet; Boxel keeps trying",
            });
      }
      return await finish(ctx, tag, runId, attempt, {
        state: 'error',
        reason: 'commit-interrupted',
        message:
          'An earlier attempt claimed the commit and stopped before recording whether it landed',
      });
    case 'superseded':
    case 'over':
    case 'missing':
      log.info(`${tag} left alone: the run is ${start.kind}`);
      return { state: 'left', reason: start.kind };
  }
  let run = start.run;
  let fail = (reason: string, message: string) =>
    finish(ctx, tag, runId, attempt, { state: 'error', reason, message });
  // A delivery whose body was too large to send to the tab ends its run
  // before anything else, so its run always says the body was too large
  // (ADR 028 §1.5), and a redelivery of the same body ends the same way.
  if (input.webhookPayloadChars !== undefined) {
    return await fail(
      WEBHOOK_PAYLOAD_TOO_LARGE_REASON,
      `The webhook delivery's body is ${input.webhookPayloadChars} characters, more than the ${MAX_WEBHOOK_PAYLOAD_CHARS} a run takes, so the script didn't run`,
    );
  }
  // The page answered how the script ended, and the host's own report
  // through the tab's run channel didn't confirm it. Page code in the run's
  // tab can write the page's answer while the script runs, so nothing the
  // run staged lands, or becomes the base of a later pass (ADR 025 §1.4). A
  // channel that couldn't be read, or a prerender server that sends no
  // report, ends a run here too, so the message says only what is known.
  let failUnconfirmedEnd = (claimed: string) =>
    fail(
      SCRIPT_END_UNCONFIRMED_REASON,
      `The run's tab answered that its script ${claimed}, and Boxel couldn't confirm it, so nothing the run wrote was saved`,
    );
  // An earlier run's commit decided for every realm together lands before
  // this run reads anything, so this run never works from realms missing
  // those writes, and its own writes never land under the older ones.
  let earlier = async () =>
    (
      await pendingDecidedRunCommits(dbAdapter, {
        automationId: run.automationId,
        limit: 20,
      })
    ).filter((pending) => pending.runId !== runId);
  if ((await earlier()).length > 0) {
    if (ctx.mintRunToken) {
      await finishDecidedRunCommits({
        dbAdapter,
        virtualNetwork: ctx.virtualNetwork,
        mintRunToken: ctx.mintRunToken,
        log,
        scope: { automationId: run.automationId },
      });
    }
    let still = await earlier();
    if (still.length > 0) {
      return await fail(
        EARLIER_COMMIT_PENDING_REASON,
        `An earlier run of the automation is still saving its writes in ${[
          ...new Set(still.flatMap(({ realmURLs }) => realmURLs)),
        ].join(
          ', ',
        )}, so Boxel didn't start this run; the next run starts once every realm has the earlier run's writes`,
      );
    }
  }
  let admitted = (reason?: string) =>
    emitAutomationRunEvent({
      kind: 'admitted',
      ...ids,
      admitted: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      at: new Date().toISOString(),
      admissionMs: Date.now() - claimedAt,
    });
  // A refusal at admission: the run ends with the refusal's code, and its
  // log says admission refused it, naming the declared operation, its type
  // and the share that refused it, when the refusal names them.
  let refuse = async (
    reason: string,
    message: string,
    refused: Pick<
      AdmissionRefusal,
      'operation' | 'targetType' | 'shareId'
    > = {},
  ) => {
    admitted(reason);
    await logRunPlatformLine(dbAdapter, runId, {
      kind: 'admission',
      level: 'error',
      message: `Admission refused the run (${reason}): ${message}`,
      data: {
        admitted: false,
        reason,
        actsAs: run.actsAs,
        ...(refused.operation ? { operation: refused.operation } : {}),
        ...(refused.targetType
          ? {
              targetModule: refused.targetType.module,
              targetName: refused.targetType.name,
            }
          : {}),
        ...(refused.shareId ? { shareId: refused.shareId } : {}),
      },
    });
    return await fail(reason, message);
  };
  // The row decides whether the run is a Preview, since everything after
  // the run (its kept batch, its report, `lastSuccessAt`) reads the row. A
  // job that says otherwise runs nothing, so a run its job calls a Preview
  // never commits.
  let dryRun = run.dryRun;
  if (input.dryRun !== dryRun) {
    return await fail(
      'dry-run-mismatch',
      `The run's job ${input.dryRun ? 'is' : "isn't"} a Preview and its row ${dryRun ? 'is' : "isn't"}, so the run didn't start`,
    );
  }

  // A webhook delivery's run needs the delivery's payload, which only its
  // job carries. A job without one (made again by something other than the
  // delivery) would run the script on nothing, so the run ends as lost, as
  // reconcile ends a webhook run whose job is gone.
  if (
    input.triggerKind === undefined &&
    isWebhookDeliverySlot(run.slot) &&
    input.webhookPayload === undefined
  ) {
    return await fail(
      JOB_LOST_REASON,
      "The webhook delivery's run has no payload in its job, so it didn't start",
    );
  }

  let realmURL = ensureTrailingSlash(ctx.virtualNetwork.toURLHref(run.realm));
  // A later pass of a run that waited on a batch (ADR 030 §1.2).
  let waited = run.overlayBaseAttempt !== null;
  // What the job of the run's next pass carries, should this attempt wait
  // the run or put it back to waiting: what this job carries.
  let nextPassJobInput: AutomationJobInput = {
    runId,
    scheduledAt: input.scheduledAt,
    dryRun: input.dryRun,
    ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
    ...(input.webhookPayload !== undefined
      ? { webhookPayload: input.webhookPayload }
      : {}),
  };
  let [limits, declaration] = await Promise.all([
    // A later pass is held to the caps its first pass was admitted with, as
    // every call the run makes is: a card edited while the run waits changes
    // later runs and not this one, and the replay's script gets the caps the
    // first pass's did, so it takes the same path (ADR 030 §1.6).
    readRunLimits({
      ...ctx,
      automationId: run.automationId,
      ...(waited ? { runId } : {}),
    }),
    readRunDeclaration({ ...ctx, automationId: run.automationId }),
  ]);
  if (!limits.ok || !declaration.ok) {
    return await refuse(
      'not-an-automation',
      !limits.ok
        ? limits.message
        : (declaration as { message: string }).message,
    );
  }
  // The job says how the run was started; a run without a `triggerKind` is
  // a trigger's, even when the card no longer names its trigger.
  let kind: AdmittedRunKind =
    input.triggerKind === 'manual' ? 'manual' : 'trigger';
  let admission = {
    dbAdapter,
    virtualNetwork: ctx.virtualNetwork,
    matrixServerName: ctx.matrixServerName,
    checks: ctx.admissionChecks,
    reportRunChange: ctx.reportRunChange,
    reportAutomationChange: ctx.reportAutomationChange,
  };
  // Puts a run that has waited on a batch back to waiting rather than ending
  // it, once its automation is paused or waiting for a key approval (ADR 030
  // §1.5), or once its pass couldn't go on: the run starts its next pass
  // once its automation is active and the tick finds it due.
  let hold = async (
    reason: string,
    message: string,
    { atAdmission = true }: { atAdmission?: boolean } = {},
  ): Promise<AutomationAttemptResult> => {
    if (atAdmission) {
      admitted(reason);
    }
    let held = await returnAutomationRunToWaiting(dbAdapter, runId, attempt, {
      jobInput: nextPassJobInput,
    });
    if (!held) {
      // A pause this attempt's own refusal made may already have put the
      // run back to waiting, keeping this attempt as its last.
      let current = await getAutomationRun(dbAdapter, runId);
      if (current?.state === 'waiting' && current.attempt === attempt) {
        held = current;
      }
    }
    if (!held) {
      log.info(`${tag} left alone: another attempt owns the run, or it ended`);
      return { state: 'left', reason: 'superseded' };
    }
    await logRunPlatformLine(dbAdapter, runId, {
      kind: 'admission',
      level: 'info',
      message: atAdmission
        ? `Admission held the run (${reason}): ${message}`
        : `The run was held (${reason}): ${message}`,
      data: { admitted: false, held: true, reason },
    });
    await ctx.reportRunChange?.(runId);
    log.info(`${tag} held: ${message}`);
    return { state: 'waiting', reason };
  };
  // Whether the run's automation is now paused or waiting for a key
  // approval, as a refusal of a run that has waited can leave it.
  let automationStopped = async () => {
    let now = await getAutomation(dbAdapter, run.automationId);
    return now?.state === 'paused' || now?.state === 'waiting-for-key-approval';
  };

  let identity = await admitRunIdentity(admission, run, {
    kind,
    waited,
    declaration: declaration.declaration,
  });
  if (!identity.ok && identity.hold) {
    return await hold(identity.reason, identity.message);
  }
  if (!identity.ok && waited && identity.pause) {
    // The payer lost access, so the automation pauses, and a pause holds a
    // run that has waited: this one too, rather than ending with the
    // refusal's code.
    try {
      await identity.pause();
    } catch (e: any) {
      log.error(
        `${tag} couldn't pause the automation after its payer lost access: ${e?.message ?? e}`,
      );
    }
    if (await automationStopped()) {
      return await hold(identity.reason, identity.message);
    }
    return await refuse(identity.reason, identity.message);
  }
  if (!identity.ok) {
    let refused = await refuse(identity.reason, identity.message);
    // The payer lost access: the automation pauses, which cancels its other
    // unfinished runs, once this one has ended with its refusal's code. The
    // run's outcome is already recorded, so a pause that fails is logged and
    // the next run's admission pauses it.
    try {
      await identity.pause?.();
    } catch (e: any) {
      log.error(
        `${tag} couldn't pause the automation after its payer lost access: ${e?.message ?? e}`,
      );
    }
    return refused;
  }
  // A run that waited through a pause acts as whoever resumed its
  // automation from here on (ADR 030 §1.5).
  run = identity.run;

  let { caps } = limits;
  let runLimitSeconds = Math.min(caps.seconds, MAX_RUN_SECONDS);
  // The passes of a run that waits on batches share its time limit: this
  // pass gets what the earlier passes' tab time left of it (ADR 030 §1.2),
  // so the run costs no more than one run's ceiling. A retry keeps its
  // pass's start, so it gets what is left of the pass's time, never a fresh
  // limit.
  let timeLimitSeconds = runLimitSeconds - run.passesTabMs / 1000;
  let deadline =
    Date.parse(run.passStartedAt ?? run.startedAt!) + timeLimitSeconds * 1000;
  let remainingMs = deadline - Date.now();
  if (timeLimitSeconds <= 0 || remainingMs <= 0) {
    return await fail(
      'timed-out',
      run.passesTabMs > 0
        ? `The automation run used its time limit of ${runLimitSeconds} s (its seconds cap) across its passes before this attempt started`
        : `The automation run reached its time limit of ${runLimitSeconds} s (its seconds cap) before this attempt started`,
    );
  }
  if (!ctx.mintRunToken) {
    return await fail(
      'run-failed',
      'This worker has no way to mint a run token, so it runs no automation',
    );
  }
  // The realms the token lets the run reach besides its own: the card's, held
  // to the ones the payer agreed to for a run that acts as the payer, so a
  // card edit the index hook hasn't paused the automation for yet reaches no
  // realm the payer didn't agree to. The same holds for writing: the token
  // lets the run write a realm only where both the card and the snapshot
  // give `write`. A run someone started by hand acts as them, and admission
  // checked that they administer each realm the card names. The list keeps
  // the card's order, which is the order the realms commit in.
  let agreed =
    kind !== 'manual' && identity.ok && identity.automation
      ? identity.automation.capsSnapshot
      : undefined;
  let agreedRealms = agreed ? new Set(agreed.readRealms) : undefined;
  let agreedWrites = agreed ? new Set(agreed.writeRealms) : undefined;
  let granted = declaration.declaration.realms.filter(
    ({ realm }) => !agreedRealms || agreedRealms.has(realm),
  );
  let grantedRealms = granted.map(({ realm }) => realm as string);
  let writeRealms = granted
    .filter(
      ({ realm, access }) =>
        access === 'write' && (!agreedWrites || agreedWrites.has(realm)),
    )
    .map(({ realm }) => realm as string);
  let mintedAt = Date.now();
  let token = ctx.mintRunToken({
    run,
    realmURL,
    readRealms: RUN_READ_REALMS,
    grantedRealms,
    writeRealms,
    writesCap: caps.writes,
    timeLimitSeconds,
    now: mintedAt,
  });
  // The token the worker commits with: the run token's claims and issue
  // time, admitted only at the realms' commit routes, which admit no token
  // the tab holds. The worker keeps it and never hands it to the tab, so
  // page code in the run's tab holds no token that commits the run's writes
  // (ADR 025 §1.4).
  let commitToken = ctx.mintRunToken({
    run,
    realmURL,
    readRealms: [],
    grantedRealms,
    writeRealms,
    writesCap: caps.writes,
    timeLimitSeconds,
    commit: true,
    now: mintedAt,
  });
  // No earlier than the token's own issue time, which is in whole seconds:
  // a revocation after it refuses the token's calls.
  let tokenIssuedBy = Math.floor(Date.now() / 1000);
  let redact = (text: string) => text.split(token).join('[REDACTED]');

  // The script: read with the run's token, so the read is the run's own and
  // takes the realm's check as the run's identity.
  let scriptURL = ctx.virtualNetwork.toURLHref(declaration.declaration.script);
  let code: string;
  try {
    let response = await ctx.virtualNetwork.fetch(scriptURL, {
      headers: {
        Accept: SupportedMimeType.CardSource,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!response.ok) {
      return await refuse(
        'missing-script',
        `The script ${scriptURL} could not be read: ${response.status}`,
      );
    }
    code = await response.text();
  } catch (e: any) {
    return await refuse(
      'missing-script',
      redact(`The script ${scriptURL} could not be read: ${e?.message ?? e}`),
    );
  }
  let unrunnable = scriptRefusal(code, scriptURL);
  if (unrunnable) {
    return await refuse(unrunnable.reason, unrunnable.message);
  }
  // The automation's version as this attempt read its card and script, with
  // the run's identity as payer, and the operations the card declared: the
  // realm admits those operations and compares each binding's automation
  // approval with that version, at admission and at every call the run
  // makes, so an edit landing after these reads never decides what the run
  // is served by.
  let version = await versionKeyOf(
    await automationVersion(declaration.declaration, {
      payer: run.actsAs,
      script: code,
    }),
  );
  if (
    !(await recordAutomationRunVersion(
      dbAdapter,
      runId,
      attempt,
      version,
      declaration.declaration.operations,
    ))
  ) {
    log.info(`${tag} left alone: another attempt owns the run, or it ended`);
    return { state: 'left', reason: 'superseded' };
  }
  let operationsAdmitted = await admitRunOperations(admission, run, {
    automation: identity.automation,
    caps,
    kind,
    realmURL,
    token,
  });
  if (!operationsAdmitted.ok) {
    // A refusal that moved the automation to waiting for a key approval
    // holds a run that has waited, as the wait holds its pending ones.
    if (waited && (await automationStopped())) {
      return await hold(operationsAdmitted.reason, operationsAdmitted.message);
    }
    return await refuse(
      operationsAdmitted.reason,
      operationsAdmitted.message,
      operationsAdmitted,
    );
  }
  // The credit caps the script is told: the ones admission holds the run
  // to, each the lower of the card's and the payer's agreed one
  // (`lowerCreditCap`), and none for a run by hand. A later pass of a run
  // that waited on a batch tells its script the ones its first pass did, so
  // the replay takes the same path (ADR 030 §1.6), while admission holds the
  // pass to the card's as they are now.
  let scriptCreditCaps: AutomationRunScriptCreditCaps =
    waited && run.scriptCreditCaps
      ? run.scriptCreditCaps
      : agreed
        ? {
            dailyCredits: lowerCreditCap(
              caps.dailyCredits,
              agreed.dailyCredits,
            ),
            monthlyCredits: lowerCreditCap(
              caps.monthlyCredits,
              agreed.monthlyCredits,
            ),
          }
        : { dailyCredits: null, monthlyCredits: null };
  if (
    !(await recordAutomationRunAdmitted(
      dbAdapter,
      runId,
      attempt,
      { ...caps, seconds: runLimitSeconds },
      scriptCreditCaps,
    ))
  ) {
    log.info(`${tag} left alone: another attempt owns the run, or it ended`);
    return { state: 'left', reason: 'superseded' };
  }
  admitted();
  await ctx.reportRunChange?.(runId);
  await logRunPlatformLine(dbAdapter, runId, {
    kind: 'admission',
    level: 'info',
    message: `Admitted the run, with ${operationsAdmitted.operations} declared ${operationsAdmitted.operations === 1 ? 'operation' : 'operations'} checked${
      grantedRealms.length > 0
        ? `, reading ${grantedRealms.join(', ')} besides its own realm`
        : ''
    }${writeRealms.length > 0 ? `, and writing ${writeRealms.join(', ')}` : ''}`,
    data: {
      admitted: true,
      actsAs: run.actsAs,
      operations: operationsAdmitted.operations,
      ...(grantedRealms.length > 0 ? { readRealms: grantedRealms } : {}),
      ...(writeRealms.length > 0 ? { writeRealms } : {}),
    },
  });
  let codeHash = await scriptHash(code);
  if (waited) {
    // A later pass replays the journal its earlier passes made, which only
    // the same script would make again (ADR 030 §1.6).
    let journal = await getRunJournal(dbAdapter, runId);
    if (journal?.scriptHash && journal.scriptHash !== codeHash) {
      return await fail(
        SCRIPT_CHANGED_REASON,
        "The automation's script changed while the run waited on its batch, so the run can't pick up where it stopped. The next run starts from the realm with the new script",
      );
    }
  }
  let recorded = await recordAutomationRunScript(dbAdapter, runId, attempt, {
    scriptId: declaration.declaration.script,
    scriptHash: codeHash,
  });
  if (!recorded) {
    log.info(`${tag} left alone: another attempt owns the run, or it ended`);
    return { state: 'left', reason: 'superseded' };
  }

  let batching = runBatchingOf({
    cardBatchedAI: declaration.declaration.batchedAI,
    dryRun,
    automation: identity.automation,
    batchesSent: (await listAIBatchesForRun(dbAdapter, runId)).length,
    maxBatches: MAX_RUN_BATCHES,
  });
  if (!batching.batching && batching.unbatched) {
    // A card that turns batched AI on and a pass that can't batch: the log
    // says why its AI requests go at the normal price, and the run's report
    // reads the reason from this line.
    await logRunPlatformLine(
      dbAdapter,
      runId,
      unbatchedAILogLine(batching.unbatched),
    );
  }

  let scriptInput: AutomationScriptInput = {
    code,
    realmURL,
    automation: {
      url: ctx.virtualNetwork.toURLHref(run.automationId),
      trigger: {
        label: run.trigger,
        kind: triggerKind(input, run, declaration.declaration.triggers),
      },
      scheduledAt: input.scheduledAt,
      ...(await lastSuccessAt(dbAdapter, run)),
      params: declaration.declaration.params,
      ...(input.webhookPayload !== undefined
        ? { webhookPayload: input.webhookPayload }
        : {}),
      dryRun,
      caps: {
        ...caps,
        seconds: runLimitSeconds,
        ...scriptCreditCaps,
      },
    },
    secondsCap: remainingMs / 1000,
    endsAt: new Date(deadline).toISOString(),
    batchDeadlineMinutes: declaration.declaration.batchDeadlineMinutes,
    batching: batching.batching,
    replayFrom: waited ? run.startedAt : null,
  };

  let outcome: AutomationScriptOutcome;
  let tabStartedAt = Date.now();
  let tabMs = 0;
  let result: RunCommandResponse | undefined;
  try {
    result = await ctx.prerenderer.runCommand({
      userId: run.actsAs,
      runRealm: realmURL,
      auth: JSON.stringify({ [realmURL]: token }),
      command: AUTOMATION_COMMAND,
      commandInput: { json: scriptInput },
      priority: jobInfo.priority,
      timeoutMs: remainingMs + AUTOMATION_TAB_GRACE_MS,
      tabWaitMs: remainingMs,
    });
    // A call answered with `tabWait` got no tab, so it held none: the wait
    // for a tab is not tab time, whatever measure the answer carries.
    tabMs = result?.tabWait
      ? 0
      : Math.max(
          0,
          Math.min(renderTabMs(result?.meta, tabStartedAt), remainingMs),
        );
    await addTabTime(ctx, runId, tabMs);
    outcome = outcomeOf(result, redact, run.actsAs);
  } catch (e: any) {
    // A call that throws carries no measure from a prerender server, and
    // may never have reached a tab (the request found no server, or every
    // try was refused), so it adds no tab time.
    outcome = {
      state: 'error',
      reason: 'run-failed',
      message: redact(`The run's tab failed: ${e?.message ?? e}`),
    };
  }
  let answered = outcome;
  let answer = result;
  emitAutomationRunEvent(() =>
    scriptEvent(ids, tabStartedAt, tabMs, answered, answer),
  );
  if (waited) {
    // A call the pass made was refused for a key approval, or for the person
    // the run acts as losing direct write or their sessions, and the realm server put the run back to waiting rather than ending it
    // (`holdWaitedAutomationRunOnRefusal`), which stopped the script. Nothing
    // the pass staged lands, whatever the tab answered.
    let current = await getAutomationRun(dbAdapter, runId);
    if (current?.state === 'waiting' && current.attempt === attempt) {
      log.info(`${tag} held: a call its pass made was refused`);
      return { state: 'waiting' };
    }
  }
  if (
    waited &&
    (await isSessionRevoked(dbAdapter, run.actsAs, tokenIssuedBy)) &&
    (await automationRunHoldsOnRefusal(dbAdapter, runId))
  ) {
    // The sessions of the person the run acts as were revoked while the pass
    // ran, so the realm server refused the pass's calls, and would refuse
    // its commit: its tab stopped the script, or the script caught the
    // refusal. The run waits with its batch's results rather than ending
    // (ADR 030 §1.5); its next pass's admission refuses the revocation, and
    // pauses its automation or ends it. A pass that has sent a `callApi`
    // call or an AI request isn't held, since its next pass would send it
    // again (ADR 030 §1.6): it ends as a first pass does.
    return await hold(
      'session-revoked',
      'Boxel revoked the sessions of the person the run acts as while its pass ran',
      { atAdmission: false },
    );
  }
  if (
    waited &&
    result?.status === 'ready' &&
    outcome.replayedFrom !== scriptInput.replayFrom
  ) {
    // The tab answered without replaying the run's journal: it runs a host
    // that predates replays, as a tab warmed before a deploy does. Nothing
    // its script staged lands; the run waits again, and the tick starts its
    // pass again on another tab.
    return await hold(
      REPLAY_TAB_TOO_OLD_REASON,
      "the run's tab didn't replay the run's journal, so its script ran from the start",
      { atAdmission: false },
    );
  }
  // Puts the run back to waiting on its latest batch, once that batch's
  // backoff has passed, which grows with each try. The tick starts only a
  // waiting run that has a batch, so a run with none ends instead of
  // waiting with nothing to start it again.
  let holdOnBatchBackoff = async (reason: string, message: string) => {
    let [latest] = (await listAIBatchesForRun(dbAdapter, runId)).slice(-1);
    if (!latest) {
      return await fail(
        reason,
        `The run's pass ended because ${message}, and the run has no batch to wait on, so nothing the run wrote was saved`,
      );
    }
    await recordAIBatchUnreadable(dbAdapter, latest.batchId);
    return await hold(reason, message, { atAdmission: false });
  };
  if (outcome.state === 'waiting' && outcome.batchNotDue) {
    // A pass that started before its batch was due, as an attempt that took
    // the pass over right after its submit does: nothing it staged lands,
    // and the run waits on the batch again.
    return await hold(
      BATCH_NOT_DUE_REASON,
      "the run's batch is still being answered, and its deadline hasn't come",
      { atAdmission: false },
    );
  }
  if (outcome.state === 'waiting' && outcome.batchUnreadable) {
    // The run's batch completed, and OpenRouter couldn't be read for its
    // results, which the run must use. Nothing the pass staged lands; the
    // tick starts the pass again once the batch's backoff has passed, which
    // grows with each try.
    return await holdOnBatchBackoff(
      BATCH_UNREADABLE_REASON,
      "the run's batch completed, and its results couldn't be read from OpenRouter",
    );
  }
  if (outcome.state === 'waiting' && outcome.journalUnreachable) {
    // The pass's tab couldn't reach the realm server for the run's journal,
    // as a connection reset leaves it, so its script never ran. A pass that
    // has sent a `callApi` call or an AI request did run its script, and
    // isn't held, since its next pass would send it again (ADR 030 §1.6).
    if (!(await automationRunHoldsOnRefusal(dbAdapter, runId))) {
      return await fail(
        JOURNAL_UNREACHABLE_REASON,
        "The run's tab answered that it couldn't read the run's journal after its pass had sent requests, so nothing the run wrote was saved",
      );
    }
    // Nothing the pass staged lands; the tick starts the pass again on the
    // same backoff as an unreadable batch, so a failure that persists
    // doesn't take a tab every minute.
    return await holdOnBatchBackoff(
      JOURNAL_UNREACHABLE_REASON,
      "the run's tab couldn't reach the realm server to read the run's journal",
    );
  }
  if (outcome.state === 'waiting') {
    if (result?.scriptEnded !== 'waiting') {
      return await failUnconfirmedEnd('sent its AI requests as a batch');
    }
    // The pass sent the AI requests its script waits on as one batch: the
    // run waits on it, keeping what the pass staged as the base of its next
    // pass (ADR 030 §1.2).
    let waiting = await waitAutomationRun(
      dbAdapter,
      runId,
      attempt,
      nextPassJobInput,
    );
    if (!waiting) {
      log.info(`${tag} left alone: another attempt owns the run, or it ended`);
      return { state: 'left', reason: 'superseded' };
    }
    await logRunPlatformLine(dbAdapter, runId, {
      kind: 'trigger',
      level: 'info',
      message: `The run sent its AI requests as batch ${outcome.batchId}, and waits for it`,
      data: { batch: outcome.batchId ?? null, waiting: true },
    });
    await ctx.reportRunChange?.(runId);
    return { state: 'waiting' };
  }
  if (outcome.state === 'error') {
    // The finish discards the overlay, so nothing the script staged lands.
    return await fail(
      outcome.reason,
      scriptErrorText(outcome.message, outcome.line),
    );
  }
  if (result?.scriptEnded !== 'complete') {
    return await failUnconfirmedEnd('finished');
  }
  if (dryRun) {
    // A Preview stops before the commit. Its finish keeps a copy of what it
    // staged as the batch it shows, discards the overlay, and nothing
    // reaches the realm.
    return await finish(ctx, tag, runId, attempt, { state: 'complete' });
  }
  // The script is over, and what follows is the commit, whichever way it
  // ends: a realm can refuse it before the run claims it, or release the
  // claim, and the run's last milestone still ends here. An attempt that no
  // longer owns the running run records no end; the commit refuses it too.
  if (await recordAutomationRunScriptEnded(dbAdapter, runId, attempt)) {
    await ctx.reportRunChange?.(runId);
  } else {
    log.info(
      `${tag} recorded no script end: another attempt owns the run, or it ended`,
    );
  }
  // A first pass a pause left running for its batch submit, whose submit
  // didn't become a batch, is canceled as the pause would have canceled it.
  if (!waited) {
    let canceled = await cancelRunPauseSparedForSubmit(
      dbAdapter,
      runId,
      attempt,
    );
    if (canceled) {
      await ctx.reportRunChange?.(runId);
      log.info(
        `${tag} canceled: its automation was paused while its batch submit was in flight, and the submit didn't become a batch`,
      );
      return { state: 'left', reason: 'canceled' };
    }
  }
  // A commit refused because the sessions of the person the run acts as
  // were revoked after the check above holds a run that has waited, as a
  // refused call does (ADR 030 §1.5): the realms refuse that before the
  // commit is claimed, so nothing has landed.
  let holdIfRevoked = async () =>
    waited &&
    (await isSessionRevoked(dbAdapter, run.actsAs, tokenIssuedBy)) &&
    (await automationRunHoldsOnRefusal(dbAdapter, runId))
      ? await hold(
          'session-revoked',
          'Boxel revoked the sessions of the person the run acts as before its commit',
          { atAdmission: false },
        )
      : undefined;
  return await commit(
    ctx,
    tag,
    ids,
    run,
    attempt,
    realmURL,
    commitToken,
    writeRealms,
    holdIfRevoked,
  );
}

// Records the tab time the script took on the run's row, where the run's
// charge reads it. The caller holds the time to what was left of the run's
// time limit when the script started: the tab call's grace past the limit
// (`AUTOMATION_TAB_GRACE_MS`) lets the tab answer, and isn't charged, so a
// run's compute never costs more than its seconds cap prices it at in the
// minimum balance and the switch-on estimate. A failure to record it is
// logged rather than failing the run, whose script has already run.
async function addTabTime(
  ctx: AutomationAttemptContext,
  runId: string,
  ms: number,
): Promise<void> {
  try {
    await addAutomationRunTabTime(ctx.dbAdapter, runId, ms);
  } catch (e) {
    ctx.log.error(`could not record ${ms} ms of tab time on run ${runId}`, e);
  }
}

// Commits what the run staged. A run that writes only its own realm commits
// that realm's batch, which lands whole or not at all.
//
// A run that writes other realms commits every realm together, all or
// nothing (ADR 026 §1.6). It asks each realm it will commit in whether the
// realm would commit the run's files (`/_run-commit-check`); one that would
// refuse ends the run with nothing saved anywhere. Otherwise the commit is
// decided for every realm in one transaction (`decideRunCommit`), and from
// then on never undone: each realm writes its batch from the run's overlay,
// in the card's order and then the automation's own realm, and a realm whose
// batch doesn't land is written again, here and by later passes
// (`finishDecidedRunCommits`), until every realm's batch has landed.
async function commit(
  ctx: AutomationAttemptContext,
  tag: string,
  ids: AutomationRunIds,
  run: AutomationRun,
  attempt: number,
  realmURL: string,
  // The worker's commit token, which only the commit routes admit.
  commitToken: string,
  writeRealms: string[],
  // Holds the run when a refusal before the commit's claim came from the
  // revoked sessions of the person it acts as. Answers how the attempt ends
  // when it held the run; anything else, the commit's refusal ends it.
  holdIfRevoked: () => Promise<
    AutomationAttemptResult | undefined
  > = async () => undefined,
): Promise<AutomationAttemptResult> {
  let staged = new Set(
    await stagedRunOverlayRealms(ctx.dbAdapter, { runId: run.id, attempt }),
  );
  let others = writeRealms
    .map((realm) => ensureTrailingSlash(ctx.virtualNetwork.toURLHref(realm)))
    .filter((url) => staged.has(url));
  if (others.length === 0) {
    let answer = await commitRealm(ctx, ids, realmURL, commitToken, true);
    if (answer.ok) {
      return await finish(ctx, tag, run.id, attempt, { state: 'complete' });
    }
    if (answer.status === 401) {
      let held = await holdIfRevoked();
      if (held?.state === 'waiting') {
        return held;
      }
    }
    return await finishAfterCommit(ctx, tag, run.id, attempt, answer.outcome);
  }
  let order = [...others, realmURL];
  for (let realm of order) {
    let checked = await checkRealmCommit(
      ctx,
      realm,
      commitToken,
      realm === realmURL,
    );
    if (!checked.ok) {
      let held = await holdIfRevoked();
      if (held?.state === 'waiting') {
        return held;
      }
      await logRunPlatformLine(ctx.dbAdapter, run.id, {
        kind: 'commit',
        level: 'error',
        message: `Boxel saved nothing in any realm: ${realm} would refuse the run's writes`,
        data: {
          refusedBy: realm,
          committedRealms: [],
          notCommittedRealms: order,
        },
      });
      return await finish(ctx, tag, run.id, attempt, checked.outcome);
    }
  }
  let decision = await decideRunCommit(
    ctx.dbAdapter,
    { runId: run.id, attempt },
    order,
  );
  if (decision !== 'decided') {
    return await finishAfterCommit(ctx, tag, run.id, attempt, {
      state: 'error',
      reason: decision === 'not-running' ? 'not-running' : 'commit-failed',
      message:
        decision === 'not-running'
          ? 'The run stopped running before its commit was decided, so Boxel saved nothing'
          : 'The run staged writes in another realm while its commit was being decided, so Boxel saved nothing',
    });
  }
  await logRunPlatformLine(ctx.dbAdapter, run.id, {
    kind: 'commit',
    level: 'info',
    message: `Boxel decided to save the run's writes in ${order.join(', ')}, and saves every one`,
    data: { decidedRealms: order },
  });
  // The run's own token expires at its time limit; the commit, once
  // decided, is written whatever the time.
  let applyToken = ctx.mintRunToken!({
    run,
    realmURL,
    readRealms: [],
    grantedRealms: others,
    writeRealms: others,
    writesCap: 0,
    timeLimitSeconds: 1,
    applyOnly: { attempt },
  });
  let { pending } = await applyDecidedRealms(
    ctx,
    ids,
    run.id,
    order,
    realmURL,
    applyToken,
  );
  if (pending.length === 0) {
    return await finish(ctx, tag, run.id, attempt, { state: 'complete' });
  }
  await logRunPlatformLine(ctx.dbAdapter, run.id, {
    kind: 'commit',
    level: 'warn',
    message: `Boxel hasn't saved the run's writes in ${pending.join(', ')} yet, and keeps trying until every realm has them`,
    data: { pendingRealms: pending },
  });
  return await finishAfterCommit(ctx, tag, run.id, attempt, {
    state: 'error',
    reason: COMMIT_PENDING_REASON,
    message: `Boxel decided to save the run's writes in every realm, and hasn't saved them in ${pending.join(', ')} yet; Boxel keeps trying`,
  });
}

// Why a run ended whose commit was decided and whose realms haven't all
// landed yet. A later pass writes the rest, and the run becomes complete
// once every realm has landed.
export const COMMIT_PENDING_REASON = 'commit-pending';

// Why a run ended without running its script: an earlier run of the
// automation has a decided commit that hasn't landed in every realm yet.
export const EARLIER_COMMIT_PENDING_REASON = 'earlier-commit-pending';

// Writes each realm of a decided commit that hasn't landed, in `order`,
// each tried a few times, the automation's own realm only once every other
// realm has landed. Answers the realms still to write, and the realms that
// dropped out because Boxel no longer serves them.
async function applyDecidedRealms(
  ctx: {
    dbAdapter: DBAdapter;
    virtualNetwork: Pick<VirtualNetwork, 'fetch'>;
  },
  ids: AutomationRunIds | undefined,
  runId: string,
  order: string[],
  ownRealmURL: string,
  applyToken: string,
): Promise<{ pending: string[]; dropped: string[] }> {
  let pending: string[] = [];
  let dropped: string[] = [];
  for (let realm of order) {
    if (await runRealmCommitted(ctx.dbAdapter, runId, realm)) {
      continue;
    }
    // The automation's own realm lands last, so what the run keeps there
    // (a cursor, a "synced at" card) never gets ahead of the other realms.
    if (realm === ownRealmURL && pending.length > 0) {
      pending.push(realm);
      continue;
    }
    let landed = false;
    let gone = false;
    for (let round = 0; round < MAX_APPLY_ROUNDS && !landed; round++) {
      if (round > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, APPLY_RETRY_MS * round),
        );
      }
      let answer = await commitRealm(
        ctx,
        ids,
        realm,
        applyToken,
        realm === ownRealmURL,
      );
      landed =
        answer.ok || (await runRealmCommitted(ctx.dbAdapter, runId, realm));
      // A realm deleted after the commit was decided, before its delete could
      // take it out of the commit, serves nothing and never will: it drops
      // out as a delete drops it, so the commit's other realms can land.
      if (
        !landed &&
        !answer.ok &&
        answer.status === 404 &&
        realm !== ownRealmURL &&
        !(await servesUnarchived(ctx, realm))
      ) {
        await forgetDeletedRealmCommits(dbAdapterQuerier(ctx.dbAdapter), realm);
        await logRunPlatformLine(ctx.dbAdapter, runId, {
          kind: 'commit',
          level: 'warn',
          message: `Boxel no longer serves a workspace at ${realm}, so the run's writes there are dropped`,
          data: { droppedRealm: realm },
        });
        gone = true;
        break;
      }
    }
    if (gone) {
      dropped.push(realm);
      continue;
    }
    if (!landed) {
      await recordRunRealmTried(ctx.dbAdapter, runId, realm);
      pending.push(realm);
    }
  }
  return { pending, dropped };
}

// How many rounds of tries an attempt gives each realm of a decided commit,
// and the pause that grows between them. A realm still not landed after
// them is left to a later pass.
const MAX_APPLY_ROUNDS = 3;
const APPLY_RETRY_MS = 1000;

// How long a reconcile pass leaves a decided realm that failed to land
// before writing it again.
const COMMIT_RETRY_BACKOFF_SECONDS = 5 * 60;

// Finishes decided commits whose realms haven't all landed: a run whose
// attempt ran out of tries, or whose attempt stopped while it wrote. Each
// realm still to write is written again with an apply token, and a run whose
// realms have all landed becomes complete (`recordAutomationRunCommitted`).
// Answers how many realms landed.
export async function finishDecidedRunCommits(ctx: {
  dbAdapter: DBAdapter;
  virtualNetwork: Pick<VirtualNetwork, 'fetch' | 'toURLHref'>;
  mintRunToken: MintRunToken;
  log: Log;
  // Seconds after its decision a commit of a run that hasn't ended is left
  // to its own attempt; a reconcile pass's.
  graceSeconds?: number;
  // Only the commits of one automation's runs, or of one run, whatever their
  // age; an attempt's, before it runs its script or when it takes over a
  // decided run.
  scope?: { automationId: string } | { runId: string };
}): Promise<number> {
  let landed = 0;
  let commits = await pendingDecidedRunCommits(ctx.dbAdapter, {
    olderThanSeconds: ctx.graceSeconds ?? 0,
    // A realm that failed to land is left alone for a while by reconcile
    // passes, so a realm that keeps refusing doesn't hold every pass.
    backoffSeconds: COMMIT_RETRY_BACKOFF_SECONDS,
    limit: ctx.scope ? 20 : 25,
    ...(ctx.scope ?? {}),
  });
  for (let { runId, attempt, realmURLs } of commits) {
    let run = await getAutomationRun(ctx.dbAdapter, runId);
    if (!run) {
      continue;
    }
    let realmURL = ensureTrailingSlash(ctx.virtualNetwork.toURLHref(run.realm));
    // The automation's own realm last, as the attempt writes it.
    let order = [
      ...realmURLs.filter((realm) => realm !== realmURL),
      ...realmURLs.filter((realm) => realm === realmURL),
    ];
    let applyToken = ctx.mintRunToken({
      run,
      realmURL,
      readRealms: [],
      grantedRealms: order.filter((realm) => realm !== realmURL),
      writeRealms: order.filter((realm) => realm !== realmURL),
      writesCap: 0,
      timeLimitSeconds: 1,
      applyOnly: { attempt },
    });
    let { pending, dropped } = await applyDecidedRealms(
      ctx,
      undefined,
      runId,
      order,
      realmURL,
      applyToken,
    );
    let saved = order.filter(
      (realm) => !pending.includes(realm) && !dropped.includes(realm),
    );
    landed += saved.length;
    if (saved.length > 0) {
      await logRunPlatformLine(ctx.dbAdapter, runId, {
        kind: 'commit',
        level: pending.length > 0 ? 'warn' : 'info',
        message:
          pending.length > 0
            ? `Boxel saved the run's writes in ${saved.join(', ')}, and keeps trying ${pending.join(', ')}`
            : `Boxel finished saving the run's writes in ${saved.join(', ')}`,
        data: { committedRealms: saved, pendingRealms: pending },
      });
    } else {
      ctx.log.warn(
        `run ${runId}'s decided commit still waits on ${pending.join(', ')}`,
      );
    }
  }
  return landed;
}

type RealmCommitAnswer =
  | { ok: true }
  | { ok: false; outcome: AutomationRunOutcome; status?: number };

// Asks one realm whether it would commit the run's files now, again while
// the request can't be sent.
async function checkRealmCommit(
  ctx: Pick<AutomationAttemptContext, 'dbAdapter' | 'virtualNetwork'>,
  realmURL: string,
  token: string,
  own: boolean,
): Promise<RealmCommitAnswer> {
  let checkURL = new URL(RUN_COMMIT_CHECK_PATH.replace(/^\//, ''), realmURL)
    .href;
  let where = own ? '' : ` in ${realmURL}`;
  for (let tries = 1; ; tries++) {
    let response: Response;
    try {
      response = await ctx.virtualNetwork.fetch(checkURL, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${token}`,
        },
      });
    } catch (e: any) {
      if (tries < MAX_COMMIT_ATTEMPTS) {
        continue;
      }
      return {
        ok: false,
        outcome: {
          state: 'error',
          reason: 'commit-failed',
          message: `The commit check${where} could not be sent, so Boxel saved nothing: ${e?.message ?? e}`,
        },
      };
    }
    // Every realm confirms before any realm writes (ADR 026 §1.6), so only
    // an answer that it would commit counts as willing.
    if (response.ok) {
      await response.body?.cancel();
      return { ok: true };
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return {
        ok: false,
        outcome: {
          state: 'error',
          reason: 'commit-failed',
          message: (await servesUnarchived(ctx, realmURL))
            ? `The workspace at ${realmURL} didn't answer whether it would take the run's writes (404), so Boxel saved nothing in any realm`
            : `Boxel serves no workspace at ${realmURL}, so Boxel saved nothing in any realm`,
        },
      };
    }
    let { code, detail } = await refusalOf(response);
    return {
      ok: false,
      outcome: {
        state: 'error',
        reason:
          code ?? (response.status === 401 ? 'not-running' : 'commit-failed'),
        message: `The commit${where} would be refused (${response.status}), so Boxel saved nothing in any realm: ${detail}`,
      },
    };
  }
}

// Whether this realm server serves the realm at `realmURL` and the realm
// isn't archived.
async function servesUnarchived(
  ctx: Pick<AutomationAttemptContext, 'dbAdapter'>,
  realmURL: string,
): Promise<boolean> {
  let [row] = await query(ctx.dbAdapter, [
    'SELECT 1 FROM realm_registry r WHERE r.url =',
    param(realmURL),
    'AND NOT EXISTS (SELECT 1 FROM realm_metadata m WHERE m.url = r.url AND m.archived_at IS NOT NULL)',
  ]);
  return Boolean(row);
}

// Sends one realm's commit, again while whether it landed is unknown or the
// run's overlay changed under it, and answers whether it landed.
async function commitRealm(
  ctx: { virtualNetwork: Pick<VirtualNetwork, 'fetch'> },
  // The run's telemetry ids, for an attempt's commit; a later pass that
  // finishes a decided commit emits no commit event.
  ids: AutomationRunIds | undefined,
  realmURL: string,
  token: string,
  own: boolean,
): Promise<RealmCommitAnswer> {
  let commitURL = new URL(RUN_COMMIT_PATH.replace(/^\//, ''), realmURL).href;
  let where = own ? '' : ` in ${realmURL}`;
  let sentAt = Date.now();
  let answered = (
    tries: number,
    outcome: 'committed' | 'refused' | 'failed',
    details: { code?: string; status?: number } = {},
  ) => {
    let answeredAt = Date.now();
    if (!ids) {
      return;
    }
    emitAutomationRunEvent({
      kind: 'commit',
      ...ids,
      ...(own ? {} : { realm: realmURL }),
      outcome,
      ...(details.code ? { code: details.code } : {}),
      ...(details.status !== undefined ? { status: details.status } : {}),
      commitSentAt: new Date(sentAt).toISOString(),
      answeredAt: new Date(answeredAt).toISOString(),
      ms: answeredAt - sentAt,
      tries,
    });
  };
  for (let tries = 1; ; tries++) {
    let response: Response;
    try {
      response = await ctx.virtualNetwork.fetch(commitURL, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          Authorization: `Bearer ${token}`,
        },
      });
    } catch (e: any) {
      // Whether the batch landed is unknown. The realm answers this
      // attempt's commit again with the same success once it has landed, so
      // it is sent again; when every try fails, the run's row says whether
      // its own realm's batch landed.
      if (tries < MAX_COMMIT_ATTEMPTS) {
        continue;
      }
      answered(tries, 'failed');
      return {
        ok: false,
        outcome: {
          state: 'error',
          reason: 'commit-failed',
          message: `The commit${where} could not be sent: ${e?.message ?? e}`,
        },
      };
    }
    if (response.ok) {
      answered(tries, 'committed', { status: response.status });
      return { ok: true };
    }
    let { code, detail } = await refusalOf(response);
    if (code === 'overlay-changed' && tries < MAX_COMMIT_ATTEMPTS) {
      continue;
    }
    answered(tries, 'refused', { code, status: response.status });
    // A 401 means the run stopped running (a cancel, a cap, a newer
    // attempt) or its time ran out; the finish is refused unless this
    // attempt still owns a running run.
    return {
      ok: false,
      status: response.status,
      outcome: {
        state: 'error',
        reason:
          code ?? (response.status === 401 ? 'not-running' : 'commit-failed'),
        message: `The commit${where} was refused (${response.status}): ${detail}`,
      },
    };
  }
}

// Finishes a run whose commit was sent as an error, unless its batch landed
// after all: a run whose commit landed can't finish as an error, so it
// finishes as complete instead of staying running.
async function finishAfterCommit(
  ctx: AutomationAttemptContext,
  tag: string,
  runId: string,
  attempt: number,
  outcome: AutomationRunOutcome,
): Promise<AutomationAttemptResult> {
  let run = await getAutomationRun(ctx.dbAdapter, runId);
  if (run?.committedAt) {
    return await finish(ctx, tag, runId, attempt, { state: 'complete' });
  }
  return await finish(ctx, tag, runId, attempt, outcome);
}

async function finish(
  ctx: AutomationAttemptContext,
  tag: string,
  runId: string,
  attempt: number,
  outcome: AutomationRunOutcome,
): Promise<AutomationAttemptResult> {
  let finished = await finishAutomationRun(
    ctx.dbAdapter,
    runId,
    attempt,
    outcome,
  );
  if (!finished) {
    // Another attempt owns the run, it was canceled, or it already ended
    // (at a cap, say). The row says how; this attempt changes nothing.
    ctx.log.info(
      `${tag} could not finish the run as ${outcome.state}: it no longer owns a running run`,
    );
    return { state: 'left' };
  }
  await ctx.reportRunChange?.(runId);
  if (outcome.state === 'error') {
    ctx.log.warn(
      `${tag} ended as an error (${outcome.reason}): ${outcome.message ?? ''}`,
    );
    return {
      state: 'error',
      reason: outcome.reason,
      message: outcome.message,
    };
  }
  ctx.log.info(`${tag} complete`);
  return { state: 'complete' };
}

// The run's `script` telemetry event: when the tab was asked for and
// answered, by the worker's clock; when the script started and ended, by the
// tab's (`AutomationScriptOutcome.timing`); and how long the prerender server
// took to give the call a tab, by its own measure.
function scriptEvent(
  ids: AutomationRunIds,
  requestedAt: number,
  tabMs: number,
  outcome: AutomationScriptOutcome,
  result?: RunCommandResponse,
): AutomationRunScriptEvent {
  let answeredAt = Date.now();
  let diagnostics = (result?.meta as PrerenderResponseMeta | undefined)
    ?.diagnostics;
  let launchMs =
    typeof diagnostics?.launchMs === 'number'
      ? diagnostics.launchMs
      : undefined;
  let timing = scriptTimingOf(outcome);
  let tab = diagnostics?.tabMemory;
  let iso = (ms: number) => new Date(ms).toISOString();
  return {
    kind: 'script',
    ...ids,
    outcome: outcome.state,
    ...(outcome.state === 'error' ? { reason: outcome.reason } : {}),
    tabRequestedAt: iso(requestedAt),
    ...(launchMs !== undefined ? { tabLaunchMs: launchMs } : {}),
    tabAnsweredAt: iso(answeredAt),
    ...(timing
      ? {
          scriptStartedAt: iso(timing.startedAt),
          scriptEndedAt: iso(timing.endedAt),
          scriptMs: Math.max(0, timing.endedAt - timing.startedAt),
        }
      : {}),
    ...(diagnostics?.waits?.tabQueueMs !== undefined
      ? { tabQueueMs: diagnostics.waits.tabQueueMs }
      : {}),
    ...(diagnostics?.waits?.tabStartupMs !== undefined
      ? { tabStartupMs: diagnostics.waits.tabStartupMs }
      : {}),
    ...(diagnostics?.tabReused !== undefined
      ? { tabReused: diagnostics.tabReused }
      : {}),
    ...(result?.tabWait
      ? { tabWaitHeldByAnotherRun: result.tabWait.heldByAnotherRun }
      : {}),
    tabMs,
    ...(result?.meta?.requestId
      ? { prerenderRequestId: result.meta.requestId }
      : diagnostics?.requestId
        ? { prerenderRequestId: diagnostics.requestId }
        : {}),
    ...(tab
      ? {
          tabJsHeapUsedMB: tab.jsUsedMB,
          tabJsHeapTotalMB: tab.jsTotalMB,
          tabDomMB: tab.domMB,
          tabBuffersMB: tab.buffersMB,
        }
      : {}),
  };
}

// When the script started and ended in its tab, as the automation command
// answered them on its outcome. Absent from a tab that never answered.
function scriptTimingOf(
  outcome: AutomationScriptOutcome,
): { startedAt: number; endedAt: number } | undefined {
  let timing = outcome.timing;
  return typeof timing?.startedAt === 'number' &&
    typeof timing?.endedAt === 'number' &&
    Number.isFinite(timing.startedAt) &&
    Number.isFinite(timing.endedAt)
    ? { startedAt: timing.startedAt, endedAt: timing.endedAt }
    : undefined;
}

// What the tab answered. The command answers a script's own failure as an
// `error` outcome; a command that failed outright, or a tab that never
// answered, is the run failing around the script.
function outcomeOf(
  result: RunCommandResponse,
  redact: (text: string) => string,
  actsAs: string,
): AutomationScriptOutcome {
  if (result.tabWait) {
    // The run never got a tab, so its script never ran. It fails as
    // `run-failed`, a failure of the platform's that doesn't count toward the
    // streak that pauses the automation, and the message says what held the
    // run up, so the person can tell that a run started later gets a tab.
    let seconds = Math.round(result.tabWait.waitedMs / 1000);
    let heldUpBy = result.tabWait.heldByAnotherRun
      ? `another run in this workspace, acting as ${actsAs}, held the tab`
      : 'Boxel had no tab free for the run';
    let retry = result.tabWait.heldByAnotherRun
      ? 'A run started after the other run ends gets a tab.'
      : 'A run started once a tab is free gets a tab.';
    return {
      state: 'error',
      reason: 'run-failed',
      message: `The run waited ${seconds} s for a tab while ${heldUpBy}. The run's time limit passed before the run's script could start. ${retry}`,
    };
  }
  if (result.status === 'unusable') {
    return {
      state: 'error',
      reason: 'timed-out',
      message: redact(
        `The run's tab didn't answer within the run's time limit${result.error ? `: ${result.error}` : ''}`,
      ),
    };
  }
  if (result.status !== 'ready') {
    return {
      state: 'error',
      reason: 'run-failed',
      message: redact(`The automation command failed: ${result.error ?? ''}`),
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(result.cardResultString ?? '')?.data?.attributes?.json;
  } catch {
    json = undefined;
  }
  if (!isAutomationScriptOutcome(json)) {
    return {
      state: 'error',
      reason: 'run-failed',
      message: 'The automation command answered without an outcome',
    };
  }
  return json.state === 'error'
    ? { ...json, message: redact(json.message) }
    : json;
}

async function refusalOf(
  response: Response,
): Promise<{ code: string | undefined; detail: string }> {
  let text = await response.text().catch(() => '');
  try {
    let error = JSON.parse(text)?.errors?.[0];
    if (error && typeof error === 'object') {
      return {
        code: typeof error.code === 'string' ? error.code : undefined,
        detail: String(error.detail ?? error.title ?? text),
      };
    }
  } catch {
    // not JSON:API
  }
  return { code: undefined, detail: text };
}

function triggerKind(
  input: AutomationJobInput,
  run: AutomationRun,
  triggers: { label: string; kind: 'cron' | 'once' | 'webhook' }[],
): AutomationRunTriggerKind {
  if (input.triggerKind) {
    return input.triggerKind;
  }
  return triggers.find((t) => t.label === run.trigger)?.kind ?? 'manual';
}

// When the automation's last complete run started, other than this one,
// counting only runs that had finished when this run first started, so every
// pass of a run that waits on a batch sees the same answer (ADR 030 §1.6). A
// Preview wrote nothing, so it never counts.
async function lastSuccessAt(
  dbAdapter: DBAdapter,
  run: AutomationRun,
): Promise<{ lastSuccessAt?: string }> {
  let [row] = await query(dbAdapter, [
    'SELECT started_at FROM automation_runs WHERE automation_id =',
    param(run.automationId),
    "AND state = 'complete' AND NOT dry_run AND started_at IS NOT NULL AND id <>",
    param(run.id),
    ...(run.startedAt
      ? ['AND finished_at <=', param(run.startedAt), '::timestamptz']
      : []),
    'ORDER BY started_at DESC LIMIT 1',
  ]);
  let startedAt = row?.started_at;
  if (startedAt == null) {
    return {};
  }
  let date =
    startedAt instanceof Date
      ? startedAt
      : new Date(typeof startedAt === 'number' ? startedAt : String(startedAt));
  return Number.isNaN(date.getTime())
    ? {}
    : { lastSuccessAt: date.toISOString() };
}

async function scriptHash(code: string): Promise<string> {
  let hash = new Sha256();
  hash.update(new TextEncoder().encode(code));
  return uint8ArrayToHex(await hash.digest());
}
