// What a procedure call records, and how its lines are joined.
//
// `executeProcedure` writes one JSON line per call on the `boxel:procedures`
// channel (`ProcedureCallEvent`), for both transports: the procedure, the
// realm, what Clear decided and how long it took, what the policy gate
// decided and how long it took, and how the call ended. Like every JSON
// channel, the whole line is one object with an explicit `channel` field, and
// its counts and durations are flat top-level fields so LogQL can `unwrap`
// them.
//
// A call through `/mcp` runs under a call id (`withCallId`), an id the realm
// server makes for the tool call; a write's tool-call line also names the
// writeId it sent. The id is
// held in the ambient call context, so the gate's `boxel:operations` records
// and this line read it where they are written, however deep in the work,
// and one tool call's lines on `boxel:mcp`, `boxel:procedures` and
// `boxel:operations` share it. A call with no id, which is every call that
// didn't come through `/mcp`, records none. Work a call starts and leaves
// running, such as a timer, keeps the call's id, and the gate decisions it
// makes after the call's line is written are on no line.
//
// The context needs storage that follows a call across `await`. Node's
// `AsyncLocalStorage` does, and the realm server installs it
// (`useCallContextStorage`). Without storage, as in the browser, a call has
// no id and its line reports no gate decision.
//
// A line holds no content, no card or file URL and no user: the realm and
// the call id say where to look (ADR 054 §1.2).

import { logger } from '../log.ts';
import type { Refusal } from './refusal-value.ts';
import type { Transport } from './contract.ts';

// What the ambient call context holds while a call runs.
export interface CallContext {
  // The id the call's lines share, where the transport gave the call one.
  callId?: string;
  // The gate's decisions while one procedure runs, which its line reports.
  gate?: GateTally;
}

// Storage that keeps a value across the `await`s of the function it runs,
// as `AsyncLocalStorage` does.
export interface CallContextStorage {
  run<T>(context: CallContext, fn: () => T): T;
  getStore(): CallContext | undefined;
}

let storage: CallContextStorage | undefined;

export function useCallContextStorage(
  installed: CallContextStorage | undefined,
): void {
  storage = installed;
}

// Runs `fn` with `callId` as the id its lines share.
export function withCallId<T>(callId: string, fn: () => T): T {
  if (!storage) {
    return fn();
  }
  return storage.run({ ...storage.getStore(), callId }, fn);
}

// The id of the call running now, where it has one.
export function currentCallId(): string | undefined {
  return storage?.getStore()?.callId;
}

// The call id, as a field a record spreads in, or no field at all.
export function callIdField(): { callId?: string } {
  let callId = currentCallId();
  return callId === undefined ? {} : { callId };
}

// What the gate decided, as one procedure's line reports it.
export type GateOutcome = 'allow' | 'deny' | 'error' | 'pending';

class GateTally {
  decisions = 0;
  ms = 0;
  outcome: GateOutcome | undefined;

  note(outcome: GateOutcome, ms: number): void {
    this.decisions++;
    this.ms += ms;
    if (
      this.outcome === undefined ||
      GATE_PRECEDENCE[outcome] > GATE_PRECEDENCE[this.outcome]
    ) {
      this.outcome = outcome;
    }
  }
}

// Which decision a call's line names when the gate decided more than once,
// as a batch or a write the gate left to the lock does: a fault over a
// refusal over an admission, and any of them over the gate's `pending`,
// which the lock then decides.
const GATE_PRECEDENCE: Record<GateOutcome, number> = {
  pending: 0,
  allow: 1,
  deny: 2,
  error: 3,
};

// Called by the gate for each decision it records, so the procedure running
// it reports it.
export function noteGateDecision(outcome: GateOutcome, ms: number): void {
  storage?.getStore()?.gate?.note(outcome, ms);
}

// How Clear admitted a call: the access list allowed it, the realm's policy
// is what may admit it (the access list declined it), or the policy admitted
// a caller who isn't signed in.
export type AdmittedAs = 'allowed' | 'policy' | 'anonymous';

// What a server tells `executeProcedure` about a call for its line: the
// realm the call is about, read from its target, how its clearance admitted
// it, and, where the server answers a refusal class the work throws as the
// refusal it is, that refusal, so the line reports the work's refusal rather
// than a failure.
export interface ProcedureCallFacts<C, T> {
  realm(target: T): string | null;
  admittedAs(clearance: C): AdmittedAs;
  refusalOfThrown?(clearance: C, error: unknown): Refusal | undefined;
}

export const PROCEDURES_CHANNEL = 'boxel:procedures';

export interface ProcedureCallEvent {
  procedure: string;
  // The realm the call is about, or the realms, comma-separated in the order
  // the call named them. Null for a call about its caller or the server.
  realm: string | null;
  transport: Transport;
  callId?: string;
  // `answered`: the work returned a result, which includes a card a caller
  // who may not read the realm is told isn't there; `gate: deny` beside it
  // says the policy denied them. `refused`: a step returned a refusal.
  // `failed`: Clear or the work threw.
  outcome: 'answered' | 'refused' | 'failed';
  // The refusal's code, and the step that returned it.
  refusal?: string;
  refusedBy?: 'clear' | 'limits' | 'input' | 'work';
  // Clear's decision: how it admitted the call, its refusal's code, or
  // `failed` where it threw.
  clearance: string;
  clearanceMs: number;
  // The gate's decision while the work ran (`none` where the gate decided
  // nothing: a caller the access list allowed, or a call refused before the
  // work), how many decisions it made and how long they took between them.
  gate: GateOutcome | 'none';
  gateDecisions: number;
  gateMs: number;
  // From Clear's start to the work's answer. Work a result defers past it,
  // such as a search's computation, is not in it.
  totalMs: number;
}

// What a call came to: what it answered, `executeProcedure`'s `Executed`
// value, or what it threw.
export type ProcedureCallOutcome = { answered: unknown } | { threw: unknown };

// Test seam: when set, lines go to the sink instead of the logger. The sink
// is also handed the call's outcome, so a test can compare what two
// transports got for one call before either encodes it.
let procedureCallSink:
  | ((event: ProcedureCallEvent, outcome: ProcedureCallOutcome) => void)
  | undefined;

export function setProcedureCallSink(
  sink:
    | ((event: ProcedureCallEvent, outcome: ProcedureCallOutcome) => void)
    | undefined,
): void {
  procedureCallSink = sink;
}

// Created lazily, as the other JSON channels' loggers are.
let procedureCallLog: ReturnType<typeof logger> | undefined;

function emitProcedureCall(
  event: ProcedureCallEvent,
  outcome: ProcedureCallOutcome,
): void {
  try {
    if (procedureCallSink) {
      procedureCallSink(event, outcome);
      return;
    }
    (procedureCallLog ??= logger(PROCEDURES_CHANNEL)).info(
      JSON.stringify({ channel: PROCEDURES_CHANNEL, ...event }),
    );
  } catch {
    // A line describes a call and never changes its answer.
  }
}

// Records one procedure call as `executeProcedure` runs it. `run` is the
// call's steps, run with a gate tally of their own; the recorder is told
// what each step decided as it goes.
export async function recordProcedureCall<R>(
  base: Pick<ProcedureCallEvent, 'procedure' | 'realm' | 'transport'>,
  run: (recorder: ProcedureCallRecorder) => Promise<R>,
): Promise<R> {
  let recorder = new ProcedureCallRecorder();
  let gate = new GateTally();
  let started = performance.now();
  let step = () => run(recorder);
  let outcome: ProcedureCallOutcome = { threw: undefined };
  try {
    let answered = storage
      ? await storage.run({ ...storage.getStore(), gate }, step)
      : await step();
    outcome = { answered };
    return answered;
  } catch (error) {
    outcome = { threw: error };
    throw error;
  } finally {
    let callId = currentCallId();
    emitProcedureCall(
      {
        ...base,
        ...(callId === undefined ? {} : { callId }),
        ...recorder.outcome(),
        clearance: recorder.clearance ?? 'failed',
        clearanceMs: recorder.clearanceMs ?? elapsedMs(started),
        gate: gate.outcome ?? 'none',
        gateDecisions: gate.decisions,
        gateMs: round(gate.ms),
        totalMs: elapsedMs(started),
      },
      outcome,
    );
  }
}

export class ProcedureCallRecorder {
  clearance: string | undefined;
  clearanceMs: number | undefined;
  #refused:
    | { refusal: string; refusedBy: ProcedureCallEvent['refusedBy'] }
    | undefined;
  #answered = false;

  cleared(decision: AdmittedAs | Refusal, started: number): void {
    this.clearanceMs = elapsedMs(started);
    this.clearance =
      typeof decision === 'string' ? decision : decision.reason.code;
  }

  refused(
    refusal: Refusal,
    by: NonNullable<ProcedureCallEvent['refusedBy']>,
  ): void {
    this.#refused = { refusal: refusal.reason.code, refusedBy: by };
  }

  answered(): void {
    this.#answered = true;
  }

  outcome(): Pick<ProcedureCallEvent, 'outcome' | 'refusal' | 'refusedBy'> {
    if (this.#refused) {
      return { outcome: 'refused', ...this.#refused };
    }
    return { outcome: this.#answered ? 'answered' : 'failed' };
  }
}

function elapsedMs(started: number): number {
  return round(performance.now() - started);
}

// To the hundredth: a step is commonly well under a millisecond.
function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}
