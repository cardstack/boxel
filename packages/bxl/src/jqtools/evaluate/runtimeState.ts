import { deepClone } from './utils/utils.ts';
import { JqEvaluateError } from '../errors.ts';

export interface NativeRuntimeDiagnostics {
  debugMessages: string[];
  stderr: string[];
  haltedExitCode?: number;
}

export interface NativeRuntimeSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

// What `maxMillis` measures. 'wall' (the default) is elapsed time, so a
// result can depend on host load. 'cpu' is process CPU time where the host
// exposes it (Node's process.cpuUsage) and wall time elsewhere. A function
// is an explicit clock in milliseconds, for tests and for hosts with a
// better one. Any runtime limit, this one included, takes the streaming
// evaluator instead of the compiled-scalar fast path.
export type NativeRuntimeClock = 'wall' | 'cpu' | (() => number);

export interface NativeRuntimeLimits {
  maxSteps?: number;
  // How deeply the program's own jq function calls may nest, a `def` calling
  // itself included. Builtin definitions and filter-parameter closures don't
  // count, so a builtin such as `walk` isn't limited by how deep its data is.
  // The evaluator runs each call on the JavaScript stack, so this stops deep
  // recursion with a runtime-limit error, at the same depth on every engine,
  // before the stack overflows. The default sits below the depth at which a
  // cold stack overflows for readable formulas that recurse through IF and
  // IFS, which use more stack per call than a plain jq `def`.
  maxDepth?: number;
  maxOutputs?: number;
  maxOutputBytes?: number;
  maxMillis?: number;
  clock?: NativeRuntimeClock;
  signal?: NativeRuntimeSignal;
}

export function resolveRuntimeClock(
  clock: NativeRuntimeClock | undefined,
): () => number {
  if (typeof clock === 'function') return clock;
  if (clock === 'cpu') {
    const proc = (
      globalThis as {
        process?: { cpuUsage?: () => { user: number; system: number } };
      }
    ).process;
    if (typeof proc?.cpuUsage === 'function') {
      const cpuUsage = proc.cpuUsage.bind(proc);
      return () => {
        const usage = cpuUsage();
        return (usage.user + usage.system) / 1000;
      };
    }
  }
  return Date.now;
}

const DEFAULT_RUNTIME_LIMITS: Required<
  Omit<NativeRuntimeLimits, 'signal' | 'clock'>
> = {
  maxSteps: 250_000,
  maxDepth: 50,
  maxOutputs: 10_000,
  maxOutputBytes: 5_000_000,
  maxMillis: 2_000,
};

interface RuntimeContext extends NativeRuntimeDiagnostics {
  limits: Required<Omit<NativeRuntimeLimits, 'signal' | 'clock'>> & {
    signal?: NativeRuntimeSignal;
    clock?: NativeRuntimeClock;
  };
  clock: () => number;
  startMillis: number;
  steps: number;
  depth: number;
  outputs: number;
  outputBytes: number;
}

const runtimeStack: RuntimeContext[] = [];

function currentRuntimeContext(): RuntimeContext | undefined {
  return runtimeStack[runtimeStack.length - 1];
}

export class HaltSignal extends Error {
  readonly exitCode: number;

  constructor(exitCode: number) {
    super(`jq halted with exit code ${exitCode}`);
    this.exitCode = exitCode;
    this.name = 'HaltSignal';
  }
}

export class RuntimeLimitError extends JqEvaluateError {
  // `stack` is the JavaScript stack itself overflowing, in recursion that
  // `maxDepth` doesn't count, such as walking deeply nested data.
  readonly limit:
    | keyof Required<Omit<NativeRuntimeLimits, 'signal' | 'clock'>>
    | 'signal'
    | 'stack';

  constructor(
    limit:
      | keyof Required<Omit<NativeRuntimeLimits, 'signal' | 'clock'>>
      | 'signal'
      | 'stack',
    message: string,
  ) {
    super(message);
    this.limit = limit;
    this.name = 'RuntimeLimitError';
  }
}

function normalizeRuntimeLimits(
  limits: NativeRuntimeLimits = {},
): RuntimeContext['limits'] {
  return {
    ...DEFAULT_RUNTIME_LIMITS,
    ...limits,
  };
}

function isFiniteLimit(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function estimateOutputBytes(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 4;
  } catch {
    return 0;
  }
}

export function withRuntimeDiagnostics<T>(
  callback: () => T,
  limits?: NativeRuntimeLimits,
): { result?: T; diagnostics: NativeRuntimeDiagnostics; error?: unknown } {
  const context: RuntimeContext = {
    debugMessages: [],
    stderr: [],
    limits: normalizeRuntimeLimits(limits),
    clock: resolveRuntimeClock(limits?.clock),
    startMillis: 0,
    steps: 0,
    depth: 0,
    outputs: 0,
    outputBytes: 0,
  };
  context.startMillis = context.clock();
  runtimeStack.push(context);

  try {
    return {
      result: callback(),
      diagnostics: {
        debugMessages: [...context.debugMessages],
        stderr: [...context.stderr],
        haltedExitCode: context.haltedExitCode,
      },
    };
  } catch (error) {
    return {
      diagnostics: {
        debugMessages: [...context.debugMessages],
        stderr: [...context.stderr],
        haltedExitCode: context.haltedExitCode,
      },
      error: isStackOverflow(error)
        ? new RuntimeLimitError(
            'stack',
            'BXL evaluation recursed too deeply for the JavaScript stack',
          )
        : error,
    };
  } finally {
    runtimeStack.pop();
  }
}

/**
 * Request-scoped values a program reads through the `params`, `actor` and
 * `instance` builtins: what the caller sent, who the caller is, and the
 * stored document the program is editing.
 *
 * These arrive ambiently rather than as jq variables because a native filter
 * is handed `(input, ...args)` and never sees the `Environment` — a builtin
 * has no other way to reach a value the host supplied. They are deliberately
 * not registry entries either: resolved registries are cached by library
 * name, so per-request data placed there would outlive the request and be
 * read by the next one.
 */
export interface NativeRequestContext {
  readonly params?: unknown;
  readonly actor?: unknown;
  readonly instance?: unknown;
  readonly realmConfig?: unknown;
  readonly policy?: unknown;
}

const requestContextStack: NativeRequestContext[] = [];

/**
 * What to add to `'NAME/arity' is not defined` when the name is a
 * request-context builtin written at an arity it does not have.
 *
 * Resolution is per `NAME/arity`, so `actor("id")` is not a wrong argument to
 * a call that exists — it is a call that does not exist, and the bare "not
 * defined" leaves an author to guess whether the builtin is unavailable here
 * or merely spelled differently. The shape of each accessor is this module's
 * subject, so the sentence that resolves that guess lives with it.
 */
const NOT_DEFINED_HINTS: Readonly<Record<string, string>> = {
  'actor/1':
    "`actor()` takes no argument and returns the caller's user id; there is " +
    'no member to read out of it.',
};

/** The guidance {@link NOT_DEFINED_HINTS} holds for `name`, if any. */
export function notDefinedHint(name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(NOT_DEFINED_HINTS, name)
    ? NOT_DEFINED_HINTS[name]
    : undefined;
}

/**
 * Scope `context` to one `callback`, which is the only way a program reaches
 * these values. Nesting is a stack, so the innermost scope wins and an
 * evaluation outside every scope sees no context at all — which the builtins
 * report as an error rather than as `null`.
 *
 * This stack is separate from the diagnostics frames {@link
 * withRuntimeDiagnostics} pushes, because the two have different lifetimes: a
 * host scopes a context around a whole call, and entry points inside that
 * call push diagnostics frames of their own. Carrying the context on those
 * frames would hide it from every evaluation that opens one.
 */
export function withRequestContext<T>(
  context: NativeRequestContext,
  callback: () => T,
): T {
  requestContextStack.push(context);
  let result: T;
  try {
    result = callback();
  } finally {
    requestContextStack.pop();
  }
  // The scope is a synchronous stack, so it is already unwound by the time a
  // deferred callback resumes or a lazy result is pulled: the evaluation would
  // read whatever context is current then, which for concurrent requests is
  // another request's. Each shape is refused rather than left as a silent
  // cross-request read.
  const deferred = deferredResultKind(result);
  if (deferred) {
    if (deferred === 'promise') {
      // The promise is abandoned, so nothing else will ever settle it. Left
      // alone, a rejection becomes an unhandled rejection that terminates the
      // process — after this throw has already been caught, which makes the
      // crash look unrelated to its cause. Claim it before throwing.
      void Promise.resolve(result as PromiseLike<unknown>).then(
        () => {},
        () => {},
      );
    }
    throw new JqEvaluateError(
      'withRequestContext scopes a request context synchronously and was ' +
        `given a callback that returned ${
          deferred === 'promise' ? 'a promise' : 'a lazy iterator'
        }. The context is unwound before that ` +
        `${deferred === 'promise' ? 'settles' : 'is drained'}, so the ` +
        "evaluation inside it would read another request's context.",
    );
  }
  return result;
}

/**
 * Whether a value defers its work past the call that produced it, and how.
 *
 * An iterator is checked for alongside a promise because this evaluator is
 * built on generators, which makes handing one back the likelier mistake of
 * the two. Arrays and strings are iterable without deferring anything, so the
 * test is for the iterator protocol itself — a `next` method — rather than
 * for iterability.
 */
function deferredResultKind(
  value: unknown,
): 'promise' | 'iterator' | undefined {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return undefined;
  }
  const candidate = value as {
    then?: unknown;
    next?: unknown;
    [Symbol.iterator]?: unknown;
    [Symbol.asyncIterator]?: unknown;
  };
  if (typeof candidate.then === 'function') return 'promise';
  if (
    typeof candidate.next === 'function' &&
    (typeof candidate[Symbol.iterator] === 'function' ||
      typeof candidate[Symbol.asyncIterator] === 'function')
  ) {
    return 'iterator';
  }
  return undefined;
}

/** The innermost scoped request context, or `undefined` outside them all. */
export function currentRequestContext(): NativeRequestContext | undefined {
  return requestContextStack[requestContextStack.length - 1];
}

export function checkRuntimeBudget(units = 1) {
  const context = currentRuntimeContext();
  if (!context) {
    return;
  }

  if (context.limits.signal?.aborted) {
    throw new RuntimeLimitError(
      'signal',
      `BXL evaluation aborted${context.limits.signal.reason ? `: ${String(context.limits.signal.reason)}` : ''}`,
    );
  }

  context.steps += units;
  if (
    isFiniteLimit(context.limits.maxSteps) &&
    context.steps > context.limits.maxSteps
  ) {
    throw new RuntimeLimitError(
      'maxSteps',
      `BXL evaluation exceeded the ${context.limits.maxSteps} step runtime limit`,
    );
  }

  if (
    isFiniteLimit(context.limits.maxMillis) &&
    context.steps % 1024 === 0 &&
    context.clock() - context.startMillis > context.limits.maxMillis
  ) {
    throw new RuntimeLimitError(
      'maxMillis',
      `BXL evaluation exceeded the ${context.limits.maxMillis}ms runtime limit`,
    );
  }
}

/**
 * Whether `error` is the JavaScript engine running out of stack: V8 and
 * JavaScriptCore raise a RangeError, SpiderMonkey an InternalError.
 */
export function isStackOverflow(error: unknown): boolean {
  return (
    (error instanceof RangeError ||
      (error instanceof Error && error.name === 'InternalError')) &&
    /call stack|too much recursion/i.test(error.message)
  );
}

/**
 * Whether `error` ends the whole evaluation rather than being an error the
 * program may catch: a runtime limit, or the stack overflowing. jq's `try`
 * rethrows these, or a program could swallow the limit meant to stop it.
 */
export function isRuntimeAbort(error: unknown): boolean {
  return error instanceof RuntimeLimitError || isStackOverflow(error);
}

/**
 * Counts one more level of jq function calls nested on the JavaScript stack,
 * enforcing `maxDepth`. Each call pairs with {@link exitCall} in a `finally`.
 * The pair takes no callback so that counting adds no stack frames of its own.
 */
export function enterCall(): void {
  const context = currentRuntimeContext();
  if (!context) {
    return;
  }
  if (
    isFiniteLimit(context.limits.maxDepth) &&
    context.depth >= context.limits.maxDepth
  ) {
    throw new RuntimeLimitError(
      'maxDepth',
      `BXL evaluation exceeded the ${context.limits.maxDepth} call depth runtime limit`,
    );
  }
  context.depth++;
}

export function exitCall(): void {
  const context = currentRuntimeContext();
  if (context && context.depth > 0) {
    context.depth--;
  }
}

export function recordRuntimeOutput(value: unknown) {
  const context = currentRuntimeContext();
  checkRuntimeBudget();
  if (!context) {
    return;
  }

  context.outputs++;
  if (
    isFiniteLimit(context.limits.maxOutputs) &&
    context.outputs > context.limits.maxOutputs
  ) {
    throw new RuntimeLimitError(
      'maxOutputs',
      `BXL evaluation exceeded the ${context.limits.maxOutputs} output runtime limit`,
    );
  }

  context.outputBytes += estimateOutputBytes(value);
  if (
    isFiniteLimit(context.limits.maxOutputBytes) &&
    context.outputBytes > context.limits.maxOutputBytes
  ) {
    throw new RuntimeLimitError(
      'maxOutputBytes',
      `BXL evaluation exceeded the ${context.limits.maxOutputBytes} byte output runtime limit`,
    );
  }
}

export function emitDebugMessage(message: string) {
  currentRuntimeContext()?.debugMessages.push(message);
}

export function emitStderrChunk(message: string) {
  currentRuntimeContext()?.stderr.push(message);
}

export function markHalted(exitCode: number) {
  const context = currentRuntimeContext();
  if (context) {
    context.haltedExitCode = exitCode;
  }
}

export function halt(exitCode: number): never {
  markHalted(exitCode);
  throw new HaltSignal(exitCode);
}

export function snapshotForDiagnostics<T>(value: T): T {
  return deepClone(value);
}
