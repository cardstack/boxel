// The contract a realm and the realm server share for clearing a call and
// running its procedure (ADR 055 §1.1, §1.5; ADR 056 §1.2). Each server
// extends these types with what only it has: a realm's `Clearance`
// (`clearance.ts`) and the realm server's `ServerClearance`
// (`packages/realm-server/realm-procedures/clearance.ts`), each server's
// descriptor and posture options, and what each server's Clear judges a call
// by. A field goes here only if both servers' types carry it, with one
// meaning. Nothing here reads `realm.ts`.
//
// One function, `executeProcedure`, runs a procedure for every transport:
// it clears the call with the server's Clear, puts it through the limits
// its runner applies, decodes the rest of the input, runs the work over the
// server's host. The HTTP
// route's `serve` and the connector's `RealmAccess` both call it, so a
// transport's whole job is a codec: decode the request into a
// `ProcedureCall`, encode the result or the refusal into its own answer.

// The leaf `refusal-value.ts`, not `refusal.ts`: this module imports nothing
// that loads the realm, so it can be the first module loaded.
import { isRefusal, type Refusal } from './refusal-value.ts';
import type { Requester } from './requester.ts';
import {
  recordProcedureCall,
  type ProcedureCallFacts,
} from './call-telemetry.ts';

// The permission a call asks for.
export type Level = 'read' | 'write' | 'administer';

// How a call came in: over HTTP, or through the connector's `/mcp` resource
// (ADR 057). Clear records it on the clearance.
export type Transport = 'http' | 'mcp';

// Only a server's Clear makes a clearance. The brand keeps a literal from
// standing in for one; `mint`, which sets it, is importable only where a
// Clear is written and in tests, and a cast that names a clearance type is
// refused outside those files too (the `no-restricted-imports` and
// `no-restricted-syntax` rules in each package's eslint config). It is a
// guardrail, not a boundary: a cast through `any` still compiles.
declare const minted: unique symbol;
export interface Minted {
  readonly [minted]: true;
}

// What every clearance carries, on a realm and on the realm server.
export interface BaseClearance<R extends Requester = Requester> extends Minted {
  // Who is calling, as the credential the call presented identifies them.
  requester: R;
  // The user the call acts as. It is the requester's bearer, unless the
  // server that cleared the call let the caller act as another user, which
  // only a realm does (assume-user). Unset when the call authenticated
  // nobody.
  effectiveUser?: string;
  // The level Clear judged the call at.
  level: Level;
  // How the call came in.
  transport: Transport;
}

// Marks a clearance as Clear's. The brand is a type: nothing is written to
// the object. `C` is the clearance being minted.
export function mint<C extends Minted>(clearance: Omit<C, keyof Minted>): C {
  return clearance as C;
}

// What a Clear produces for a call: the clearance it grants, or its refusal.
// Tell them apart with `isRefusal`.
export type ClearOutcome<C extends BaseClearance = BaseClearance> = C | Refusal;

// What every procedure declares beside its code: its name, the level it
// needs, its posture, which is how it wants Clear's answer treated, and the
// limits it is held to beyond its runner's own. `P` is the posture
// vocabulary of the server that runs it.
export interface BaseDescriptor<P = unknown> {
  name: string;
  level: Level;
  posture: P;
  limits?: ProcedureLimits;
}

// A rate bucket a call takes from. Every tool call through `/mcp` takes one
// token from `call`, once, before it runs any procedure (ADR 055 §1.5). The
// others are for work that reaches the prerender pool, which is tighter than
// the rest of the server, and are taken besides: rendering a card or a file
// (`capture`), loading a module to render (`prerender-module`), and loading a
// definition the cache doesn't hold (`definition-miss`), which only the work
// learns, so the work takes it itself (`WorkLimits`). `create-workspace` is
// for making a workspace, which mounts a realm and queues its first full
// index, and which a connection can't undo, so a model stuck in a loop stops
// after a few.
export type RateBucket =
  | 'call'
  | 'capture'
  | 'prerender-module'
  | 'create-workspace'
  | WorkBucket;

// A bucket only the work can tell it needs, as it runs.
export type WorkBucket = 'definition-miss';

// What a procedure declares about the limits its call is held to (the
// Limits step, below). Each runner decides what its step does with it.
export interface ProcedureLimits {
  // Shed under load: the call holds a slot of the server's search admission
  // gate while it runs, and is refused `overloaded` when none frees up in
  // time.
  shed?: 'search';
  // The prerender pool's rate bucket the call takes from, besides the tool
  // call's own `call` token.
  bucket?: Exclude<RateBucket, 'call' | WorkBucket>;
}

// A procedure's work with HTTP taken out (ADR 055 §1.3). It takes typed
// input, the clearance `C` its server's Clear granted, and a host `H` holding
// what it reads of that server, does the work, and returns its result or a
// refusal as a value. It never seeks clearance, reads a credential, builds a
// response or throws a refusal. What fails rather than refuses throws.
// `limits` is how the work takes from a bucket it learns it needs as it
// runs; a work that never does leaves it out.
export type ProcedureRun<I, O, C extends BaseClearance, H> = (
  input: I,
  clearance: C,
  host: H,
  limits: WorkLimits,
) => Promise<O | Refusal>;

// What a procedure's work is handed of its runner's limits. `take` takes one
// token from a bucket on the call's behalf, and answers the refusal the work
// returns as its own when the bucket is empty or can't be read. A runner
// whose step holds no bucket answers nothing.
export interface WorkLimits {
  take(bucket: WorkBucket): Promise<Refusal | undefined>;
}

// The types a procedure was defined with, carried by the type alone: nothing
// is written to the value.
declare const procedureTypes: unique symbol;

// A procedure, for one entry mode: what it declares, and its work, which
// only `executeProcedure` reaches (`defineProcedure`).
//   I  the input; O the result; C the server's clearance
//   D  the server's descriptor type; H what the procedure reads of its server
// A route reached two ways (`/_operations` as a read and as a write) is two
// procedures, one per descriptor, sharing one `run`; so is a route whose
// posture depends on what the call names. The descriptor's posture is a
// value.
export interface Procedure<
  I,
  O,
  C extends BaseClearance,
  D extends BaseDescriptor,
  H,
> {
  readonly descriptor: D;
  readonly [procedureTypes]?: ProcedureRun<I, O, C, H>;
}

// The host a procedure reads: what its server hands it, as a `Pick` of the
// server's one host (ADR 055 §1.3). A caller that serves several procedures
// is handed the intersection of theirs.
export type ProcedureHost<P> =
  P extends Procedure<any, any, any, any, infer H> ? H : never;

// Each procedure's work, by the procedure. Only `executeProcedure` reads it,
// so a procedure's work never runs except under the clearance its server's
// Clear granted the call.
const runs = new WeakMap<object, ProcedureRun<any, any, any, any>>();

// A procedure: its descriptor beside its work. The value has no `run` to
// call; `executeProcedure` runs it.
export function defineProcedure<
  I,
  O,
  C extends BaseClearance,
  D extends BaseDescriptor,
  H,
>(descriptor: D, run: ProcedureRun<I, O, C, H>): Procedure<I, O, C, D, H> {
  let procedure: Procedure<I, O, C, D, H> = Object.freeze({ descriptor });
  runs.set(procedure, run);
  return procedure;
}

// A call as a transport hands it over: who is calling, what the call is
// about (the server's target, which its Clear judges, read before Clear),
// the rest of the input (decoded only after Clear admits the call, so a
// malformed body from a caller the server refuses is refused, not answered
// 400), and how it came in. `R` is the requester the
// transport admits: `/mcp` hands over an OAuth caller.
export interface ProcedureCall<I, T, R extends Requester = Requester> {
  requester: R;
  target: T;
  // The rest of the input, decoded only once Clear admits the call. An input
  // that is malformed is a refusal (`invalid-input`), never a throw: a throw
  // is the work failing, and is answered as the server's 503.
  input(): Promise<I | Refusal>;
  transport: Transport;
}

// A server's Clear, as `executeProcedure` asks it: the requester, the
// descriptor of what the call runs, the target the call names and how it
// came in, answered with the clearance the call runs under or a refusal.
export type ClearCall<C extends BaseClearance, D extends BaseDescriptor, T> = (
  requester: Requester,
  descriptor: D,
  target: T,
  transport: Transport,
) => Promise<C | Refusal>;

// The Limits step: what the runner holds a call to once Clear admits it and
// before the rest of its input is decoded, so a call over a limit costs no
// decode and no work, whichever way it came in. It answers a refusal, or
// nothing to let the call go on. A step that holds something for the call
// while it runs (a search slot) keeps its release in its own closure, and
// the runner that built it releases it, since the work's result can outlive
// `executeProcedure` (a search computes after it answers). What it throws is
// answered as the work's failure would be. A step that counts buckets also
// has `take`, which the work reaches through its `WorkLimits`, under the
// clearance the call ran under; without it, the work's takes answer nothing.
export interface LimitsStep<C extends BaseClearance, D extends BaseDescriptor> {
  (clearance: C, descriptor: D): Promise<Refusal | undefined>;
  take?(bucket: WorkBucket, clearance: C): Promise<Refusal | undefined>;
}

// The step of a runner that holds its calls to no limit.
export const noLimits: LimitsStep<BaseClearance, BaseDescriptor> = async () =>
  undefined;

// What `executeProcedure` answers: the result beside the clearance it ran
// under (an HTTP adapter's encoder reads the clearance; a tool ignores it),
// or the refusal.
export type Executed<O, C extends BaseClearance> =
  | { result: O; clearance: C }
  | Refusal;

// Thrown when Clear itself could not decide (a database that can't be
// read), as distinct from a failure in the work, so an adapter words the two
// apart. `cause` is what Clear threw.
export class ClearFailed extends Error {
  descriptor: string;
  cause: unknown;
  constructor(descriptor: string, cause: unknown) {
    super(`could not clear ${descriptor}`);
    this.descriptor = descriptor;
    this.cause = cause;
  }
}

// The statuses a procedure's work may fail with: any 5xx. Among them an
// error of the server's own (500), a behavior the server doesn't implement
// (501), an upstream that refused or answered badly (502), a service the
// work needs that can't be reached or isn't configured (503), an upstream
// that didn't answer in time (504), and any other 5xx a failure the work
// passes on was recorded with, such as an index row's error.
export type ProcedureFailureStatus = number;

export function isProcedureFailureStatus(
  status: number,
): status is ProcedureFailureStatus {
  return Number.isInteger(status) && status >= 500 && status <= 599;
}

// What a failure says beyond its message, for a transport that words it with
// more: the resource it is about, by URL (`id`) or by the local id the
// caller sent (`lid`); facts such as when to retry (`meta.retryAfterSeconds`);
// and the error underneath it, such as the one an index row recorded.
export interface ProcedureFailureDetail {
  id?: string;
  lid?: string;
  meta?: Record<string, unknown>;
  additionalError?: Error;
}

// Thrown by a procedure's work when the call fails rather than is refused
// (ADR 055 §1.3): the work couldn't do what Clear admitted, for a reason of
// the server's or of an upstream's, not the caller's. `message` is worded
// for the caller, and every transport answers with it: HTTP with `status`
// and the message as the server's usual error body, `/mcp` as
// `unavailable`. The work logs and reports the failure where it decides
// it, so a transport answers it without reporting it again. Anything else
// the work throws is answered as the route's own failure.
export class ProcedureFailure extends Error {
  status: ProcedureFailureStatus;
  detail: ProcedureFailureDetail;
  constructor(
    status: ProcedureFailureStatus,
    message: string,
    detail: ProcedureFailureDetail = {},
  ) {
    super(message);
    if (!isProcedureFailureStatus(status)) {
      throw new Error(
        `a procedure fails only with a 5xx status, not ${status}: ${message}`,
      );
    }
    this.name = 'ProcedureFailure';
    this.status = status;
    this.detail = detail;
  }
}

// Runs a procedure for a call: clears it once with its server's Clear,
// holds it to the runner's limits, decodes the rest of its input, runs the
// work over the server's host (ADR 055 §1.5). The one place a clearance
// meets a procedure, whichever way the call came in, so it is where each
// call is logged (`call-telemetry.ts`), from what `facts` reads of the
// server's target and clearance.
export async function executeProcedure<
  I,
  O,
  C extends BaseClearance,
  D extends BaseDescriptor,
  T,
  H,
>(
  procedure: Procedure<I, O, C, D, H>,
  call: ProcedureCall<I, T>,
  clear: ClearCall<C, D, T>,
  limits: LimitsStep<C, D>,
  host: H,
  facts: ProcedureCallFacts<C, T>,
): Promise<Executed<O, C>> {
  let run = runs.get(procedure) as ProcedureRun<I, O, C, H> | undefined;
  if (!run) {
    throw new Error(
      `${procedure.descriptor.name} was not made by defineProcedure`,
    );
  }
  let work = run;
  return await recordProcedureCall(
    {
      procedure: procedure.descriptor.name,
      realm: facts.realm(call.target),
      transport: call.transport,
    },
    async (recorder) => {
      let cleared: C | Refusal;
      let clearing = performance.now();
      try {
        cleared = await clear(
          call.requester,
          procedure.descriptor,
          call.target,
          call.transport,
        );
      } catch (e) {
        throw new ClearFailed(procedure.descriptor.name, e);
      }
      if (isRefusal(cleared)) {
        recorder.cleared(cleared, clearing);
        recorder.refused(cleared, 'clear');
        return cleared;
      }
      recorder.cleared(facts.admittedAs(cleared), clearing);
      let limited = await limits(cleared, procedure.descriptor);
      if (limited) {
        recorder.refused(limited, 'limits');
        return limited;
      }
      let input = await call.input();
      if (isRefusal(input)) {
        recorder.refused(input, 'input');
        return input;
      }
      let clearance = cleared;
      let result: O | Refusal;
      try {
        result = await work(input, clearance, host, {
          take: async (bucket) => await limits.take?.(bucket, clearance),
        });
      } catch (e) {
        let thrown = facts.refusalOfThrown?.(clearance, e);
        if (thrown) {
          recorder.refused(thrown, 'work');
        }
        throw e;
      }
      if (isRefusal(result)) {
        recorder.refused(result, 'work');
        return result;
      }
      recorder.answered();
      return { result, clearance };
    },
  );
}
