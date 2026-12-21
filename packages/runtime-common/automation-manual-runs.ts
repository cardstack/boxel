// Preview and Run now: a direct writer starts a run of an automation at once,
// acting as and charged to themselves, whether or not the automation is
// switched on. A Preview runs the script, stages its writes and stops before
// the commit, so the realm is left as it was and the run keeps the batch it
// would have written. Run now does the same and commits.
//
// Both make an ordinary run row, slotted by the click, and enqueue it as the
// automation command's job (`enqueueAutomationRunJob`). So a worker runs it
// exactly as it runs a scheduled run, through `runAutomationAttempt`: every
// check that makes before a run starts applies to it, as do the caps, the
// concurrency group and the priority. They move through pending, running,
// complete or error, and `readAutomationRunReport` answers where a run is:
// its state, log, timings, cost and the files it staged or saved.

import {
  readRunAIBatches,
  type RunAIBatch,
  type UnbatchedAIReason,
} from './ai-batches.ts';
import {
  MANUAL_RUN_TRIGGER,
  type AutomationDeclaration,
} from './automation-declaration.ts';
import {
  readRunLog,
  type RunLog,
  type RunLogKind,
  type RunLogLevel,
  type RunLogLine,
} from './automation-run-log.ts';
import {
  readRunMilestones,
  type RunMilestones,
} from './automation-run-milestones.ts';
import {
  automationRunTimeLimitUse,
  getAutomationRun,
  insertOrFindAutomationRun,
  previewFilesKeptUntil,
  type AutomationRun,
  type PreviewFilesDropReason,
} from './automation-runs.ts';
import {
  isDeclarationOf,
  isDirectWriterOf,
  type AutomationActorOptions,
} from './automations.ts';
import type { DBAdapter } from './db.ts';
import { dbAdapterQuerier, param, query } from './expression.ts';
import { ensureTrailingSlash } from './index.ts';
import { enqueueAutomationRunJob } from './jobs/run-command.ts';
import { emitAutomationRunEvent } from './automation-run-telemetry.ts';
import { RealmPaths } from './paths.ts';
import type { Job, QueuePublisher } from './queue.ts';
import { fromBase64 } from './run-overlay.ts';
import type {
  RealmIdentifier,
  RealmResourceIdentifier,
} from './realm-identifiers.ts';
import type { RunCommandResponse } from './index.ts';

export { MANUAL_RUN_TRIGGER };

export interface ManualRunRequest {
  automationId: RealmResourceIdentifier;
  // The realm the automation is in, which the clicker must directly write.
  realm: RealmIdentifier;
  // The Matrix user id of whoever clicked: the run acts as them and is
  // charged to them.
  user: string;
  // The click's id, unique per click. Sending the same click again answers
  // the run it started rather than starting another.
  click: string;
  // The automation's card, as `readAutomationDeclaration` read it.
  declaration: AutomationDeclaration;
}

// A Preview or Run now was refused:
//
// - `not-a-direct-writer`: the clicker isn't a direct writer of the realm.
// - `outside-realm`: the automation isn't in the realm named.
// - `other-card`: the declaration given is another card's.
// - `click-reused`: the click already started a run for someone else, or a
//   run of the other kind.
export type ManualRunRefusal = {
  ok: false;
  reason:
    | 'not-a-direct-writer'
    | 'outside-realm'
    | 'other-card'
    | 'click-reused';
};

export type ManualRunStart =
  | {
      ok: true;
      run: AutomationRun;
      // The run's job, when this call enqueued it: a run that has already
      // finished isn't enqueued again.
      job?: Job<RunCommandResponse>;
    }
  | ManualRunRefusal;

export interface ManualRunContext {
  dbAdapter: DBAdapter;
  queue: QueuePublisher;
}

// Starts a Preview of the automation for its clicker.
export async function startAutomationPreview(
  ctx: ManualRunContext,
  request: ManualRunRequest,
  options: AutomationActorOptions,
): Promise<ManualRunStart> {
  return await startManualRun(ctx, request, true, options);
}

// Starts a run of the automation that commits, for its clicker.
export async function startAutomationRunNow(
  ctx: ManualRunContext,
  request: ManualRunRequest,
  options: AutomationActorOptions,
): Promise<ManualRunStart> {
  return await startManualRun(ctx, request, false, options);
}

async function startManualRun(
  { dbAdapter, queue }: ManualRunContext,
  { automationId, realm, user, click, declaration }: ManualRunRequest,
  dryRun: boolean,
  options: AutomationActorOptions,
): Promise<ManualRunStart> {
  if (!new RealmPaths(realm, options.virtualNetwork).inRealm(automationId)) {
    return { ok: false, reason: 'outside-realm' };
  }
  if (!isDeclarationOf(declaration, automationId, options)) {
    return { ok: false, reason: 'other-card' };
  }
  // Whether this click created the run, rather than a resent click finding
  // the run the first send created. Only the first send's enqueue is the
  // run's `enqueued` telemetry.
  let created = false;
  let started = await dbAdapter.withTransaction(
    async (txQuery): Promise<ManualRunStart> => {
      created = false;
      if (!(await isDirectWriterOf(txQuery, realm, user, options))) {
        return { ok: false, reason: 'not-a-direct-writer' };
      }
      let inserted = await insertOrFindAutomationRun(txQuery, {
        automationId,
        realm,
        trigger: MANUAL_RUN_TRIGGER,
        slot: click,
        actsAs: user,
        dryRun,
      });
      let { run } = inserted;
      created = inserted.created;
      if (run.actsAs !== user || run.dryRun !== dryRun) {
        return { ok: false, reason: 'click-reused' };
      }
      return { ok: true, run };
    },
  );
  if (!started.ok || started.run.state !== 'pending') {
    return started;
  }
  let { run } = started;
  // A second send of the same click joins the job the first enqueued, since
  // the job's key is the run's.
  let job = await enqueueAutomationRunJob(queue, {
    automationId,
    realmURL: ensureTrailingSlash(options.virtualNetwork.toURLHref(realm)),
    actsAs: user,
    trigger: run.trigger,
    slot: run.slot,
    secondsCap: declaration.caps.seconds,
    input: {
      runId: run.id,
      scheduledAt: run.createdAt,
      dryRun,
      triggerKind: 'manual',
    },
  });
  if (created) {
    let enqueuedAt = new Date().toISOString();
    emitAutomationRunEvent({
      kind: 'enqueued',
      automation: automationId,
      run: run.id,
      job: job.id,
      realm,
      trigger: run.trigger,
      triggerKind: 'manual',
      dryRun,
      scheduledAt: run.createdAt,
      enqueuedAt,
      scheduleLagMs: Math.max(
        0,
        Date.parse(enqueuedAt) - Date.parse(run.createdAt),
      ),
    });
  }
  await options.reportRunChange?.(run.id);
  return { ok: true, run, job };
}

// A file a Preview staged, as its report lists it. Its bytes come from
// `readAutomationPreviewFile`.
export interface StagedRunFile {
  // Local to the file's realm.
  path: string;
  size: number;
  // Set when the Preview staged the file's removal, which has no bytes.
  removed?: true;
  // The URL another realm the run writes is served at, when the file was
  // staged there (ADR 026 §1.6); absent for the automation's own realm.
  realm?: string;
}

// The files a run's commit saved in another realm it writes, as the realm's
// commit line records them.
export interface CommittedRealm {
  realm: string;
  paths: string[];
}

export interface AutomationRunTimings {
  createdAt: string;
  startedAt: string | null;
  commitStartedAt: string | null;
  committedAt: string | null;
  finishedAt: string | null;
  // ms waiting in the queue, from enqueue to the first start.
  queuedMs: number | null;
  // ms from the first start to the finish, which takes in any wait for
  // batched AI between the run's passes.
  runMs: number | null;
  // ms from claiming the commit to the batch landing.
  commitMs: number | null;
  // ms the run's time limit (its `seconds` cap) counted: the earlier passes'
  // tab time, and the time from the start of the pass the run is in, or last
  // ran, until its script ended (`automationRunTimeLimitUse`). A wait for
  // batched AI between passes doesn't count, and neither does the commit.
  // While a pass's script runs, this leaves the pass out, and the pass
  // counts from `countingSince` on.
  countedMs: number;
  // When the pass whose script is running started. Null unless a pass's
  // script is running.
  countingSince: string | null;
}

export interface AutomationRunCost {
  // Credits the ledger holds for the run, by charge kind (`ai`, `run`,
  // `run_indexing`, `batched_ai`), and together.
  credits: number;
  creditsByKind: Record<string, number>;
  // What the realm server metered for the run, against its caps.
  callApiCalls: number;
  callApiResponseBytes: number;
  resolveCalls: number;
  writes: number;
  aiCreditsSpent: number;
  aiCreditsReserved: number;
}

export interface AutomationRunReport {
  run: AutomationRun;
  timings: AutomationRunTimings;
  cost: AutomationRunCost;
  log: RunLog;
  // A Preview that finished complete: the files it would have written, in
  // path order, or none when the script staged nothing or when
  // `stagedFilesReplacedBy` is set. Absent for any other run.
  stagedFiles?: StagedRunFile[];
  // The later Preview, by the same person of the same automation, whose
  // batch replaced this one's: its files are gone.
  stagedFilesReplacedBy?: string;
  // When Boxel dropped this Preview's files, and why (the files expired, or
  // the automation was turned off): its files are gone.
  stagedFilesDropped?: { at: string; reason: PreviewFilesDropReason };
  // While the files are kept: when Boxel drops them, unless the automation
  // is turned off first (`PREVIEW_FILES_KEPT_DAYS` after the Preview
  // finished).
  stagedFilesKeptUntil?: string;
  // A run whose commit landed: the realm-local paths the commit saved, as
  // its commit line records them. Absent when the run's log dropped that
  // line at its cap; the row's `writes` still counts them.
  committedPaths?: string[];
  // A run whose commit landed: the realm-local paths the commit removed, as
  // its commit line records them. Absent when it removed none, or when the
  // log dropped that line at its cap.
  removedPaths?: string[];
  // The other realms the run's commit saved files in, in the order they
  // committed, whether or not the automation's own realm committed after
  // them. Absent when there are none.
  committedRealms?: CommittedRealm[];
  // The realms of a commit decided for every realm together whose batch
  // hasn't landed yet, which Boxel keeps writing (ADR 026 §1.6), each by
  // the URL it is served at. Unlike `committedRealms`, which leaves the
  // automation's own realm to `committedPaths`, this list names the
  // automation's own realm too while that realm is still to land, since a
  // pending realm has no paths to report. Absent when there are none.
  pendingRealms?: string[];
}

export type AutomationRunReportRead =
  | { ok: true; report: AutomationRunReport }
  | { ok: false; reason: 'missing' | 'not-a-direct-writer' };

// What became of a complete Preview's files: replaced by a later Preview,
// dropped (expired, or the automation turned off), or kept until a time. A
// Preview that staged no files has nothing to keep, so it names no time.
function stagedFilesFate(
  run: AutomationRun,
  stagedFiles: StagedRunFile[],
): {
  stagedFilesReplacedBy?: string;
  stagedFilesDropped?: { at: string; reason: PreviewFilesDropReason };
  stagedFilesKeptUntil?: string;
} {
  if (run.previewReplacedBy) {
    return { stagedFilesReplacedBy: run.previewReplacedBy };
  }
  if (run.previewFilesDropped) {
    return { stagedFilesDropped: run.previewFilesDropped };
  }
  return run.finishedAt && stagedFiles.length > 0
    ? { stagedFilesKeptUntil: previewFilesKeptUntil(run.finishedAt) }
    : {};
}

// Where a run is, for a direct writer of its realm: its row, timings, cost,
// log, and the batch it staged (a Preview) or saved (a run that committed).
export async function readAutomationRunReport(
  dbAdapter: DBAdapter,
  { runId, user }: { runId: string; user: string },
  options: Pick<AutomationActorOptions, 'matrixServerName' | 'virtualNetwork'>,
): Promise<AutomationRunReportRead> {
  let run = await getAutomationRun(dbAdapter, runId);
  if (!run) {
    return { ok: false, reason: 'missing' };
  }
  if (
    !(await isDirectWriterOf(
      dbAdapterQuerier(dbAdapter),
      run.realm,
      user,
      options,
    ))
  ) {
    return { ok: false, reason: 'not-a-direct-writer' };
  }
  let [log, creditsByKind] = await Promise.all([
    readRunLog(dbAdapter, run.id),
    runCreditsByKind(dbAdapter, run.id),
  ]);
  let runLog: RunLog = log ?? { lines: [], dropped: 0 };
  let report: AutomationRunReport = {
    run,
    timings: timingsOf(run),
    cost: costOf(run, creditsByKind),
    log: runLog,
  };
  if (run.dryRun && run.state === 'complete') {
    report.stagedFiles = await listAutomationPreviewFiles(dbAdapter, run.id);
    Object.assign(report, stagedFilesFate(run, report.stagedFiles));
  }
  if (run.committedAt) {
    let paths = committedPathsOf(runLog.lines);
    if (paths) {
      report.committedPaths = paths;
    }
    let removed = removedPathsOf(runLog.lines);
    if (removed) {
      report.removedPaths = removed;
    }
  }
  let realms = await committedRealmsOf(dbAdapter, run, runLog.lines, options);
  if (realms.length > 0) {
    report.committedRealms = realms;
  }
  let pending = await pendingRealmsOf(dbAdapter, run);
  if (pending.length > 0) {
    report.pendingRealms = pending;
  }
  return { ok: true, report };
}

// How many lines a run's log holds, by level and by kind, without their text.
// Lines with no level (a milestone, a commit) count under `byKind` alone.
export interface RunLogSummary {
  lines: number;
  // Lines refused past the run's cap.
  dropped: number;
  byLevel: Partial<Record<RunLogLevel, number>>;
  byKind: Partial<Record<RunLogKind, number>>;
}

// A `callApi` call, from its line in the run's log.
export interface RunCallApiCall {
  // The line's place in the log.
  seq: number;
  // ISO time.
  at: string;
  operation: string;
  method?: string;
  // The request's destination, its query values masked.
  destination?: string;
  // The vendor's status, absent when the call was refused or failed.
  status?: number;
  // Why the call was refused (`failed` when it was made and failed).
  code?: string;
  ms?: number;
  bytes?: number;
}

// A `resolve` call, from its line in the run's log.
export interface RunResolveCall {
  seq: number;
  // ISO time.
  at: string;
  model?: string;
  status?: number;
  ms?: number;
  // The tokens the request read and wrote, as the provider reported them.
  inputTokens?: number;
  outputTokens?: number;
}

// A run as the console shows it: its row, timings, cost, milestones, what its
// log holds, its calls, and the files it staged or saved. The log's lines
// themselves are read page by page from the log's own route.
export interface AutomationRunSummary {
  run: AutomationRun;
  timings: AutomationRunTimings;
  cost: AutomationRunCost;
  milestones: RunMilestones;
  log: RunLogSummary;
  callApiCalls: RunCallApiCall[];
  resolveCalls: RunResolveCall[];
  // The batches of AI requests the run's passes sent, oldest first: each a
  // wait inside the run (ADR 030 §1.2).
  batches: RunAIBatch[];
  // Why the worker didn't let a pass of the run batch, though its card turns
  // batched AI on (`UnbatchedAIReason`), from that pass's log line. Absent
  // when the card doesn't turn batched AI on, when every pass was allowed to
  // batch, or when the run's log dropped the line at its cap. A pass allowed
  // to batch can still send requests at the normal price (several models, a
  // refused submit, a late batch, a full journal), which only its log lines
  // say, so an absent reason doesn't mean the run's requests were batched.
  unbatchedAI?: { reason: UnbatchedAIReason; message: string };
  // As in `AutomationRunReport`.
  stagedFiles?: StagedRunFile[];
  stagedFilesReplacedBy?: string;
  stagedFilesDropped?: { at: string; reason: PreviewFilesDropReason };
  stagedFilesKeptUntil?: string;
  committedPaths?: string[];
  removedPaths?: string[];
  committedRealms?: CommittedRealm[];
  pendingRealms?: string[];
}

export type AutomationRunSummaryRead =
  | { ok: true; summary: AutomationRunSummary }
  | { ok: false; reason: 'missing' | 'not-a-direct-writer' };

// `readAutomationRunReport` for the console: the same run, with the log
// counted rather than read whole, so a run whose log reached its cap answers
// in one small document. The calls and the commit's paths come from their own
// lines, read by kind.
export async function readAutomationRunSummary(
  dbAdapter: DBAdapter,
  { runId, user }: { runId: string; user: string },
  options: Pick<AutomationActorOptions, 'matrixServerName' | 'virtualNetwork'>,
): Promise<AutomationRunSummaryRead> {
  let run = await getAutomationRun(dbAdapter, runId);
  if (!run) {
    return { ok: false, reason: 'missing' };
  }
  if (
    !(await isDirectWriterOf(
      dbAdapterQuerier(dbAdapter),
      run.realm,
      user,
      options,
    ))
  ) {
    return { ok: false, reason: 'not-a-direct-writer' };
  }
  let [creditsByKind, milestones, log, callLines, batches] = await Promise.all([
    runCreditsByKind(dbAdapter, run.id),
    readRunMilestones(dbAdapter, run.id),
    summarizeRunLog(dbAdapter, run.id),
    query(dbAdapter, [
      'SELECT seq, at, kind, message, data FROM automation_run_log WHERE run_id =',
      param(run.id),
      "AND source = 'platform' AND (kind IN ('call-api', 'resolve', 'commit') OR (kind = 'trigger' AND data->>'unbatchedReason' IS NOT NULL)) ORDER BY seq",
    ]),
    readRunAIBatches(dbAdapter, run.id),
  ]);
  if (!milestones) {
    // The run's row was deleted between the reads.
    return { ok: false, reason: 'missing' };
  }
  let callApiCalls: RunCallApiCall[] = [];
  let resolveCalls: RunResolveCall[] = [];
  let commitLines: CommitLine[] = [];
  let unbatchedAI: AutomationRunSummary['unbatchedAI'];
  for (let row of callLines) {
    let seq = Number(row.seq);
    let at = new Date(row.at as string).toISOString();
    let data = (
      typeof row.data === 'string' ? JSON.parse(row.data) : (row.data ?? {})
    ) as Record<string, unknown>;
    if (row.kind === 'trigger') {
      // Lines are in order, so the latest reason is the one kept.
      unbatchedAI = {
        reason: String(data.unbatchedReason) as UnbatchedAIReason,
        message: String(row.message ?? ''),
      };
    } else if (row.kind === 'call-api') {
      callApiCalls.push({
        seq,
        at,
        operation: String(data.operation ?? ''),
        ...optionalString(data, 'method'),
        ...optionalString(data, 'destination'),
        ...optionalNumber(data, 'status'),
        ...optionalString(data, 'code'),
        ...optionalNumber(data, 'ms'),
        ...optionalNumber(data, 'bytes'),
      });
    } else if (row.kind === 'resolve') {
      resolveCalls.push({
        seq,
        at,
        ...optionalString(data, 'model'),
        ...optionalNumber(data, 'status'),
        ...optionalNumber(data, 'ms'),
        ...optionalNumber(data, 'inputTokens'),
        ...optionalNumber(data, 'outputTokens'),
      });
    } else {
      commitLines.push({
        source: 'platform',
        kind: 'commit',
        data: data as RunLogLine['data'],
      });
    }
  }
  let summary: AutomationRunSummary = {
    run,
    timings: timingsOf(run),
    cost: costOf(run, creditsByKind),
    milestones,
    log,
    callApiCalls,
    resolveCalls,
    batches,
    ...(unbatchedAI ? { unbatchedAI } : {}),
  };
  if (run.dryRun && run.state === 'complete') {
    summary.stagedFiles = await listAutomationPreviewFiles(dbAdapter, run.id);
    Object.assign(summary, stagedFilesFate(run, summary.stagedFiles));
  }
  if (run.committedAt) {
    let paths = committedPathsOf(commitLines);
    if (paths) {
      summary.committedPaths = paths;
    }
    let removed = removedPathsOf(commitLines);
    if (removed) {
      summary.removedPaths = removed;
    }
  }
  let realms = await committedRealmsOf(dbAdapter, run, commitLines, options);
  if (realms.length > 0) {
    summary.committedRealms = realms;
  }
  let pending = await pendingRealmsOf(dbAdapter, run);
  if (pending.length > 0) {
    summary.pendingRealms = pending;
  }
  return { ok: true, summary };
}

async function summarizeRunLog(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<RunLogSummary> {
  let [counts, [run]] = await Promise.all([
    query(dbAdapter, [
      'SELECT kind, level, COUNT(*) AS lines FROM automation_run_log WHERE run_id =',
      param(runId),
      'GROUP BY kind, level',
    ]),
    query(dbAdapter, [
      'SELECT log_dropped FROM automation_runs WHERE id =',
      param(runId),
    ]),
  ]);
  let summary: RunLogSummary = {
    lines: 0,
    dropped: run ? Number(run.log_dropped) : 0,
    byLevel: {},
    byKind: {},
  };
  for (let row of counts) {
    let lines = Number(row.lines);
    let kind = String(row.kind) as RunLogKind;
    summary.lines += lines;
    summary.byKind[kind] = (summary.byKind[kind] ?? 0) + lines;
    if (row.level) {
      let level = String(row.level) as RunLogLevel;
      summary.byLevel[level] = (summary.byLevel[level] ?? 0) + lines;
    }
  }
  return summary;
}

function optionalString(
  data: Record<string, unknown>,
  key: string,
): Record<string, string> {
  return typeof data[key] === 'string' ? { [key]: data[key] as string } : {};
}

function optionalNumber(
  data: Record<string, unknown>,
  key: string,
): Record<string, number> {
  return typeof data[key] === 'number' ? { [key]: data[key] as number } : {};
}

function costOf(
  run: AutomationRun,
  creditsByKind: Record<string, number>,
): AutomationRunCost {
  return {
    credits: Object.values(creditsByKind).reduce((a, b) => a + b, 0),
    creditsByKind,
    callApiCalls: run.callApiCalls,
    callApiResponseBytes: run.callApiResponseBytes,
    resolveCalls: run.resolveCalls,
    writes: run.writes,
    aiCreditsSpent: run.aiCreditsSpent,
    aiCreditsReserved: run.aiCreditsReserved,
  };
}

// The batch a complete Preview kept, in path order, without the bytes.
async function listAutomationPreviewFiles(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<StagedRunFile[]> {
  let rows = await query(dbAdapter, [
    'SELECT granted_realm, path, size, removed FROM automation_preview_files WHERE run_id =',
    param(runId),
    'ORDER BY granted_realm, path',
  ]);
  return rows.map((row) => ({
    path: String(row.path),
    size: Number(row.size),
    ...(row.removed === true ? { removed: true as const } : {}),
    ...(row.granted_realm ? { realm: String(row.granted_realm) } : {}),
  }));
}

export type AutomationPreviewFileRead =
  | { ok: true; content: Uint8Array }
  | { ok: false; reason: 'missing' | 'not-a-direct-writer' };

// The bytes of one file a complete Preview kept, for a direct writer of the
// run's realm: at `path` in the automation's own realm, or in `stagedRealm`,
// another realm the Preview wrote (the URL it is served at). `missing` when
// there's no such run, or the Preview kept no file there (it staged none
// there, it staged the file's removal, or a later Preview replaced its
// batch).
export async function readAutomationPreviewFile(
  dbAdapter: DBAdapter,
  {
    runId,
    path,
    user,
    stagedRealm,
  }: { runId: string; path: string; user: string; stagedRealm?: string },
  options: Pick<AutomationActorOptions, 'matrixServerName' | 'virtualNetwork'>,
): Promise<AutomationPreviewFileRead> {
  let run = await getAutomationRun(dbAdapter, runId);
  if (!run) {
    return { ok: false, reason: 'missing' };
  }
  if (
    !(await isDirectWriterOf(
      dbAdapterQuerier(dbAdapter),
      run.realm,
      user,
      options,
    ))
  ) {
    return { ok: false, reason: 'not-a-direct-writer' };
  }
  let [row] = await query(dbAdapter, [
    "SELECT encode(content, 'base64') AS content FROM automation_preview_files WHERE run_id =",
    param(runId),
    'AND granted_realm =',
    param(stagedRealm ?? ''),
    'AND path =',
    param(path),
    'AND NOT removed',
  ]);
  return row
    ? { ok: true, content: fromBase64(String(row.content)) }
    : { ok: false, reason: 'missing' };
}

function timingsOf(run: AutomationRun): AutomationRunTimings {
  let between = (from: string | null, to: string | null) =>
    from && to ? Date.parse(to) - Date.parse(from) : null;
  let timeLimitUse = automationRunTimeLimitUse(run);
  return {
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    commitStartedAt: run.commitStartedAt,
    committedAt: run.committedAt,
    finishedAt: run.finishedAt,
    queuedMs: between(run.createdAt, run.startedAt),
    runMs: between(run.startedAt, run.finishedAt),
    commitMs: between(run.commitStartedAt, run.committedAt),
    countedMs: timeLimitUse.ms,
    countingSince: timeLimitUse.countingSince,
  };
}

// The run's charges in the ledger, in credits, by kind. Credits are negative
// on a spend, so a charge's cost is the negated sum.
async function runCreditsByKind(
  dbAdapter: DBAdapter,
  runId: string,
): Promise<Record<string, number>> {
  let rows = await query(dbAdapter, [
    'SELECT charge_kind, -SUM(credit_amount) AS credits FROM credits_ledger WHERE run_id =',
    param(runId),
    'GROUP BY charge_kind',
  ]);
  let byKind: Record<string, number> = {};
  for (let row of rows) {
    byKind[String(row.charge_kind)] = Number(row.credits);
  }
  return byKind;
}

type CommitLine = Pick<RunLogLine, 'source' | 'kind' | 'data'>;

// The successful commit line of the run's own realm, or undefined when the
// log has no such line (dropped past the log's cap).
function ownCommitLine(lines: CommitLine[]): CommitLine | undefined {
  return lines.find(
    (l) =>
      l.source === 'platform' &&
      l.kind === 'commit' &&
      l.data?.realm === undefined &&
      Array.isArray(l.data?.paths),
  );
}

// The paths the run's landed commit saved, from its successful commit line.
function committedPathsOf(lines: CommitLine[]): string[] | undefined {
  return ownCommitLine(lines)?.data?.paths as string[] | undefined;
}

// The paths the run's landed commit removed, from its successful commit
// line, or undefined when it removed none.
function removedPathsOf(lines: CommitLine[]): string[] | undefined {
  let removed = ownCommitLine(lines)?.data?.removedPaths;
  return Array.isArray(removed) && removed.length > 0
    ? (removed as string[])
    : undefined;
}

// The realms of the run's decided commit whose batch hasn't landed.
async function pendingRealmsOf(
  dbAdapter: DBAdapter,
  run: AutomationRun,
): Promise<string[]> {
  let rows = await query(dbAdapter, [
    'SELECT realm_url FROM automation_run_realm_commits WHERE run_id =',
    param(run.id),
    'AND decided_at IS NOT NULL AND committed_at IS NULL ORDER BY realm_url',
  ]);
  return rows.map((row) => String(row.realm_url));
}

// The other realms whose batch the run's commit saved, in the order they
// committed. Each realm's claim row (`automation_run_realm_commits`) says
// that its batch landed, whatever the run's log kept; the paths come from the
// realm's commit line, and are empty when the log dropped that line at its
// cap.
async function committedRealmsOf(
  dbAdapter: DBAdapter,
  run: AutomationRun,
  lines: CommitLine[],
  { virtualNetwork }: Pick<AutomationActorOptions, 'virtualNetwork'>,
): Promise<CommittedRealm[]> {
  let own = ensureTrailingSlash(virtualNetwork.toURLHref(run.realm));
  let rows = await query(dbAdapter, [
    'SELECT realm_url FROM automation_run_realm_commits WHERE run_id =',
    param(run.id),
    'AND committed_at IS NOT NULL AND realm_url <>',
    param(own),
    'ORDER BY committed_at, realm_url',
  ]);
  let paths = new Map<string, string[]>();
  for (let l of lines) {
    if (
      l.source === 'platform' &&
      l.kind === 'commit' &&
      typeof l.data?.realm === 'string' &&
      Array.isArray(l.data?.paths)
    ) {
      paths.set(l.data.realm as string, l.data.paths as string[]);
    }
  }
  return rows.map((row) => {
    let realm = String(row.realm_url);
    return { realm, paths: paths.get(realm) ?? [] };
  });
}
