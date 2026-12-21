// What an automation's declaration allows a run's calls (ADR 026 §1.3): the
// `callApi` operations it declares, and the per-run caps on `callApi` calls,
// the response bytes they read, and `resolve` calls. The realm server holds
// a run to them on every run-token call, read from the automation card as
// the index stores it, never by running the card's code.
//
// Each count is kept on the run row (`automation_runs`), next to the work it
// counts: a `callApi` call is counted just before it is sent, its response's
// bytes once they are read, and a `resolve` call just before it is forwarded.
// A call past a cap is refused, and the run ends as an error, reason
// `hit-a-cap`, naming the cap.
//
// The `writes` cap is the run overlay's: it rides the run token and bounds
// the files a run stages, and the commit adds the files it writes to the row.
// `seconds` is the run token's expiry, and `aiCredits` is
// `automation-ai-spending`'s reservation.

import {
  automationRef,
  MANUAL_RUN_TRIGGER,
  readAutomationDeclaration,
  type AutomationCaps,
  type AutomationDeclaration,
  type AutomationOperationDeclaration,
  type AutomationProblem,
} from './automation-declaration.ts';
import type { ReportRunChange } from './automation-run-events.ts';
import type { ReportAutomationChange } from './automation-change-events.ts';
import {
  getAutomation,
  waitForKeyApproval,
  type AutomationCapsSnapshot,
} from './automations.ts';
import {
  addAutomationRunCounts,
  addAutomationRunResponseBytes,
  countAutomationRunCall,
  CREDENTIAL_REJECTED_REASON,
  endAutomationRunAtCap,
  finishAutomationRun,
  getAutomationRun,
  holdWaitedAutomationRunOnRefusal,
  type AutomationRunCallCounter,
  type AutomationRunCredentialRefusal,
} from './automation-runs.ts';
import type {
  CallApiRunMeter,
  CallApiRunAdmission,
  CallApiRunLogEntry,
  CallApiUseSubject,
} from './card-operations/call-api.ts';
import type { OperationError } from './card-operations/types.ts';
import { OperationFailure } from './card-operations/types.ts';
import type { DBAdapter } from './db.ts';
import type { DefinitionLookup } from './definition-lookup.ts';
import { internalKeyFor } from './index.ts';
import { logger } from './log.ts';
import {
  logRunPlatformLine,
  maskedRunLogURL,
  type RunLogLine,
} from './automation-run-log.ts';
import { IndexQueryEngine } from './index-query-engine.ts';
import type { RealmResourceIdentifier } from './realm-identifiers.ts';
import type { VirtualNetwork } from './virtual-network.ts';

const log = logger('automation-run-limits');

// The run a run-token call belongs to, as its admission named it.
export interface LimitedRun {
  runId: string;
  attempt: number;
  automationId: RealmResourceIdentifier;
}

// A card that indexed but doesn't read as a declaration carries the reader's
// `problems` too; a card with nothing indexed to read carries none.
export type RunDeclarationRead =
  | { ok: true; declaration: AutomationDeclaration }
  | { ok: false; message: string; problems?: AutomationProblem[] };

// The automation's declaration, read from its card's live index row. A card
// that isn't indexed, failed to index, or doesn't read as an automation
// declares nothing, so a run of it may make no call its declaration governs.
export async function readRunDeclaration({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
  automationId,
}: {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  automationId: RealmResourceIdentifier;
}): Promise<RunDeclarationRead> {
  let cardURL = virtualNetwork.toURLHref(automationId);
  let engine = new IndexQueryEngine(
    dbAdapter,
    definitionLookup,
    virtualNetwork,
  );
  let card = await engine.getInstanceSource(new URL(cardURL));
  if (!card || !card.instance || card.failureWithheld) {
    return {
      ok: false,
      message: `the automation card ${automationId} has no indexed document to read its declaration from`,
    };
  }
  let read = readAutomationDeclaration(
    {
      url: automationId,
      realmURL: card.realmURL,
      types: card.types,
      instance: card.instance,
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
    return {
      ok: false,
      message: `the automation card ${automationId} doesn't read as an automation: ${read.problems
        .map(({ path, message }) => (path ? `${path}: ${message}` : message))
        .join('; ')}`,
      problems: read.problems,
    };
  }
  return { ok: true, declaration: read.declaration };
}

// What a run is held to: the operations its automation declares, and the
// per-run caps. Each cap is the card's, but never more than the automation's
// caps snapshot, what its payer agreed to when they switched it on or last
// resumed it. A run of an automation with no row (a Preview) is held to the
// card's caps.
//
// An attempt's admission reads them from the card and records them on the
// run (`held_caps`); given the run (`runId`), every call the run makes is
// held to the caps recorded there. So a card edited while a run goes changes
// later runs and not that one, and the automation's view judges a run
// against the caps the run was held to. The same goes for the caps snapshot:
// a run admitted within what the payer had agreed to keeps those caps, and a
// snapshot lowered after it holds the runs admitted after it. Raising a cap
// above the snapshot pauses the automation, which stops new runs.
export interface RunLimits {
  operations: AutomationOperationDeclaration[];
  caps: AutomationCaps;
}

export type RunLimitsRead =
  | ({ ok: true } & RunLimits)
  | { ok: false; message: string };

export async function readRunLimits(args: {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  automationId: RealmResourceIdentifier;
  // The run whose calls are held: its recorded caps, once admission has
  // recorded them, take the place of the card's per-run caps.
  runId?: string;
}): Promise<RunLimitsRead> {
  let read = await readRunDeclaration(args);
  if (!read.ok) {
    return read;
  }
  let { operations, caps } = read.declaration;
  let held = args.runId
    ? (await getAutomationRun(args.dbAdapter, args.runId))?.heldCaps
    : undefined;
  if (held) {
    return { ok: true, operations, caps: { ...caps, ...held } };
  }
  let row = await getAutomation(args.dbAdapter, args.automationId);
  return {
    ok: true,
    operations,
    caps: row ? withinSnapshot(caps, row.capsSnapshot) : caps,
  };
}

function withinSnapshot(
  caps: AutomationCaps,
  snapshot: AutomationCapsSnapshot,
): AutomationCaps {
  let lower = (card: number, agreed: number | undefined) =>
    typeof agreed === 'number' ? Math.min(card, agreed) : card;
  return {
    ...caps,
    callApiCalls: lower(caps.callApiCalls, snapshot.callApiCalls),
    responseBytes: lower(caps.responseBytes, snapshot.responseBytes),
    resolveCalls: lower(caps.resolveCalls, snapshot.resolveCalls),
    aiCredits: lower(caps.aiCredits, snapshot.aiCredits),
    writes: lower(caps.writes, snapshot.writes),
    seconds: lower(caps.seconds, snapshot.seconds),
  };
}

// The daily or monthly credit cap a scheduled run is held to: the lower of
// the card's and the one its payer agreed to (the caps snapshot), where null,
// or a cap the snapshot doesn't name, is no limit. Admission enforces it
// (`buildAdmitSpending`), so anything that tells a run its credit caps uses it
// too.
export function lowerCreditCap(
  card: number | null | undefined,
  agreed: number | null | undefined,
): number | null {
  let caps = [card, agreed].filter(
    (cap): cap is number => typeof cap === 'number',
  );
  return caps.length === 0 ? null : Math.min(...caps);
}

// Whether the declared operations name `operation` on `type`, the type the
// operation was resolved on. Both sides are compared as `internalKeyFor`
// spells them, so a declaration in prefix form matches a type resolved to a
// URL, and the reverse.
export function declaresOperation(
  operations: readonly AutomationOperationDeclaration[],
  type: { module: string; name: string },
  operation: string,
  virtualNetwork: VirtualNetwork,
): boolean {
  let key = internalKeyFor(
    { module: type.module as RealmResourceIdentifier, name: type.name },
    undefined,
    virtualNetwork,
  );
  return operations.some(
    (declared) =>
      declared.operation === operation &&
      internalKeyFor(declared.targetType, undefined, virtualNetwork) === key,
  );
}

// The refusal of a call past one of the run's caps. The run has already
// ended when it is raised.
export function runCapReached(cap: string): OperationError {
  return {
    status: 403,
    code: 'run-cap-reached',
    title: 'Run cap reached',
    detail: `The automation run hit its ${cap} cap, so the run has ended`,
    meta: { cap },
  };
}

// Counts one call of a run against its cap on `counter`, or `calls` calls
// made together, such as a batch's requests. A call past the cap ends the
// run, which `reportRunChange` is told, and is refused with
// `runCapReached`; a run that is no longer running is refused as one.
export async function countRunCall(
  dbAdapter: DBAdapter,
  run: LimitedRun,
  counter: AutomationRunCallCounter,
  cap: number,
  reportRunChange?: ReportRunChange,
  calls = 1,
): Promise<{ ok: true } | { ok: false; error: OperationError }> {
  let count = await countAutomationRunCall(
    dbAdapter,
    run.runId,
    run.attempt,
    counter,
    cap,
    calls,
  );
  switch (count.kind) {
    case 'counted':
      return { ok: true };
    case 'over-cap':
      await endRunAtCap(dbAdapter, run, counter, reportRunChange);
      return { ok: false, error: runCapReached(counter) };
    case 'not-running':
    case 'missing':
      return { ok: false, error: runNotRunning() };
  }
}

// Ends a run at its `cap`, and tells `reportRunChange` when it did.
export async function endRunAtCap(
  dbAdapter: DBAdapter,
  run: LimitedRun,
  cap: string,
  reportRunChange?: ReportRunChange,
): Promise<void> {
  let ended = await endAutomationRunAtCap(
    dbAdapter,
    run.runId,
    run.attempt,
    cap,
  );
  if (ended) {
    await reportRunChange?.(run.runId);
  }
  log.info(
    ended
      ? `run ${run.runId} attempt ${run.attempt} of ${run.automationId} hit its ${cap} cap and ended`
      : `run ${run.runId} attempt ${run.attempt} of ${run.automationId} hit its ${cap} cap after it stopped running`,
  );
}

function runNotRunning(): OperationError {
  return {
    status: 401,
    code: 'run-not-running',
    title: 'Run not running',
    detail: 'The automation run is not running',
  };
}

// The pauses before a run's call fills its slots again after a key's token
// endpoint failed for now (`credential-rejected`, `unavailable`). Each fill
// already retried the token request itself (0.5 s, then 2 s), so these are
// for an outage that outlasts a call: about a minute in all, bounded by the
// run's time limit, since a run that stops running is not retried.
export const DEFAULT_CREDENTIAL_RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

let credentialRetryDelaysMs = DEFAULT_CREDENTIAL_RETRY_DELAYS_MS;

// Sets the pauses, for tests; with none, restores the defaults.
export function configureCredentialRetryDelays(delaysMs?: number[]): void {
  credentialRetryDelaysMs = delaysMs ?? DEFAULT_CREDENTIAL_RETRY_DELAYS_MS;
}

// The credential a refusal that ends a run names: a client or share that
// needs an administrator, or a key or connection the vendor refused.
export function credentialRefusalOf(
  refusal: OperationError,
  subject: CallApiUseSubject,
): AutomationRunCredentialRefusal {
  return {
    reason: refusal.meta?.reason === 'needs-admin' ? 'needs-admin' : 'rejected',
    subject: { kind: subject.kind, id: subject.id },
  };
}

// Holds one run-token request's `callApi` calls to the automation's
// declaration and the run's caps. The declaration is read once per request,
// the first time a call needs it.
export function automationRunCallApiMeter({
  dbAdapter,
  definitionLookup,
  virtualNetwork,
  run,
  reportRunChange,
  reportAutomationChange,
}: {
  dbAdapter: DBAdapter;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  run: LimitedRun;
  // Told when a call ends the run at a cap, or stops it on a key approval it
  // lacks.
  reportRunChange?: ReportRunChange;
  // Told when a call's refusal moves the automation to waiting for key
  // approval.
  reportAutomationChange?: ReportAutomationChange;
}): CallApiRunMeter {
  let limits: Promise<RunLimitsRead> | undefined;
  let declared = async (): Promise<RunLimits> => {
    let read = await (limits ??= readRunLimits({
      dbAdapter,
      definitionLookup,
      virtualNetwork,
      automationId: run.automationId,
      runId: run.runId,
    }));
    if (!read.ok) {
      log.warn(`run ${run.runId}'s callApi refused: ${read.message}`);
      throw new OperationFailure({
        status: 403,
        code: 'operation-not-declared',
        title: 'Operation not declared',
        detail: `The automation's declaration can't be read, so its run may call no outside service`,
      });
    }
    return { operations: read.operations, caps: read.caps };
  };
  return {
    async checkDeclared(type, operation) {
      let { operations } = await declared();
      if (
        !type ||
        !declaresOperation(operations, type, operation, virtualNetwork)
      ) {
        log.warn(
          `run ${run.runId}'s callApi refused: ${run.automationId} doesn't declare operation "${operation}"${type ? ` on ${type.module}/${type.name}` : ''}`,
        );
        throw new OperationFailure({
          status: 403,
          code: 'operation-not-declared',
          title: 'Operation not declared',
          detail: `The automation doesn't declare operation "${operation}"${type ? ` on ${type.name}` : ''}, so its run may not call it`,
          meta: { operation },
        });
      }
    },
    async admitCall(): Promise<CallApiRunAdmission> {
      let { caps } = await declared();
      // A response can't be read once the run has read its cap's worth, so
      // a run with none left is stopped before its call counts.
      let current = await getAutomationRun(dbAdapter, run.runId);
      if (current && current.callApiResponseBytes >= caps.responseBytes) {
        await endRunAtCap(dbAdapter, run, 'responseBytes', reportRunChange);
        throw new OperationFailure(runCapReached('responseBytes'));
      }
      let counted = await countRunCall(
        dbAdapter,
        run,
        'callApiCalls',
        caps.callApiCalls,
        reportRunChange,
      );
      if (!counted.ok) {
        throw new OperationFailure(counted.error);
      }
      return {
        responseByteBudget: Math.max(
          0,
          caps.responseBytes - (current?.callApiResponseBytes ?? 0),
        ),
      };
    },
    async claimResponseBytes(bytes) {
      let { caps } = await declared();
      let total = await addAutomationRunResponseBytes(
        dbAdapter,
        run.runId,
        bytes,
      );
      return total !== undefined && total <= caps.responseBytes;
    },
    async recordResponse(bytes, budgetReached) {
      if (bytes > 0) {
        await addAutomationRunCounts(dbAdapter, run.runId, {
          callApiResponseBytes: bytes,
        });
      }
      if (budgetReached) {
        await endRunAtCap(dbAdapter, run, 'responseBytes', reportRunChange);
        return runCapReached('responseBytes');
      }
      return undefined;
    },
    async logCall(call) {
      await logRunPlatformLine(dbAdapter, run.runId, callApiLogLine(call));
    },
    async credentialRetryDelay(retry) {
      let delay = credentialRetryDelaysMs[retry - 1];
      return delay !== undefined && (await this.isRunning())
        ? delay
        : undefined;
    },
    async isRunning() {
      let current = await getAutomationRun(dbAdapter, run.runId);
      return current?.state === 'running' && current.attempt === run.attempt;
    },
    async stopOnKeyApproval(refusal) {
      // A run that has waited on a batch goes back to waiting rather than
      // ending, so its batch's results are still read once its automation is
      // active again (ADR 030 §1.5), unless its pass has already sent
      // something out of the realm that its next pass would send again.
      let held = await holdWaitedAutomationRunOnRefusal(
        dbAdapter,
        run.runId,
        run.attempt,
        { reason: refusal.code, message: refusal.detail },
      );
      let stopped =
        held ??
        (await finishAutomationRun(dbAdapter, run.runId, run.attempt, {
          state: 'error',
          reason: refusal.code,
          message: refusal.detail,
        }));
      if (!stopped) {
        log.info(
          `run ${run.runId} attempt ${run.attempt} of ${run.automationId} was refused a key approval (${refusal.code}) after it stopped running`,
        );
        return;
      }
      await reportRunChange?.(run.runId);
      log.info(
        `run ${run.runId} attempt ${run.attempt} of ${run.automationId} ${held ? 'went back to waiting' : 'ended'} on a key approval it lacks (${refusal.code})`,
      );
      // Only a run of the automation's triggers that acts as its payer speaks
      // for the automation's approvals, as at admission; a Preview or a Run
      // now leaves it as it is.
      if (stopped.trigger === MANUAL_RUN_TRIGGER) {
        return;
      }
      try {
        await waitForKeyApproval(
          dbAdapter,
          run.automationId,
          { payer: stopped.actsAs },
          { reportRunChange, reportAutomationChange },
        );
      } catch (e: any) {
        log.error(
          `run ${run.runId}: couldn't move automation ${run.automationId} to waiting for key approval: ${e?.message ?? e}`,
        );
      }
    },
    async endOnCredential(refusal, subject) {
      let ended = await finishAutomationRun(dbAdapter, run.runId, run.attempt, {
        state: 'error',
        reason: CREDENTIAL_REJECTED_REASON,
        message: refusal.detail,
        ...(subject
          ? { credential: credentialRefusalOf(refusal, subject) }
          : {}),
      });
      log.info(
        ended
          ? `run ${run.runId} attempt ${run.attempt} of ${run.automationId} ended on a refused credential (${refusal.meta?.reason ?? 'rejected'})`
          : `run ${run.runId} attempt ${run.attempt} of ${run.automationId} was refused a credential after it stopped running`,
      );
    },
  };
}

// A `callApi` call as its line in the run's log: the operation, the request's
// method and destination with its query values masked, and the vendor's
// status, time and size, or why it was refused or failed.
export function callApiLogLine(
  call: CallApiRunLogEntry,
): Omit<RunLogLine, 'source' | 'at'> {
  let destination = call.url
    ? ` ${call.method ? `${call.method} ` : ''}${maskedRunLogURL(call.url)}`
    : '';
  let measured = [
    ...(call.ms !== undefined ? [`${call.ms} ms`] : []),
    ...(call.bytes !== undefined ? [`${call.bytes} bytes`] : []),
  ].join(', ');
  let outcome =
    call.status !== undefined
      ? `${call.status}${measured ? ` in ${measured}` : ''}`
      : `${call.code === 'failed' ? 'failed' : `refused (${call.code})`}${call.detail ? `: ${call.detail}` : ''}${measured ? ` after ${measured}` : ''}`;
  return {
    kind: 'call-api',
    level:
      call.status === undefined
        ? 'error'
        : call.status >= 400
          ? 'warn'
          : 'info',
    message: `callApi ${call.operation}${destination}: ${outcome}`,
    data: {
      operation: call.operation,
      ...(call.method ? { method: call.method } : {}),
      ...(call.url ? { destination: maskedRunLogURL(call.url) } : {}),
      ...(call.status !== undefined ? { status: call.status } : {}),
      ...(call.code ? { code: call.code } : {}),
      ...(call.ms !== undefined ? { ms: call.ms } : {}),
      ...(call.bytes !== undefined ? { bytes: call.bytes } : {}),
    },
  };
}
