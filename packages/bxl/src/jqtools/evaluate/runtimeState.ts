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
  // The largest value the program may create, in the estimated bytes
  // `sizeOfValue` reports for it written out in full, a part that appears
  // twice counted twice. Checked as each value is created, so no value can be
  // small in memory but enormous once walked, as nesting an array in itself
  // makes one, and every builtin that walks a value is bounded too. A builtin
  // whose output can be much larger than its inputs checks before it
  // allocates. The limit depends only on the program and its input, so going
  // over it is an error in the formula.
  maxAllocation?: number;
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

type CountedLimits = Required<Omit<NativeRuntimeLimits, 'signal' | 'clock'>>;

const DEFAULT_RUNTIME_LIMITS: CountedLimits = {
  maxSteps: 250_000,
  maxDepth: 50,
  maxOutputs: 10_000,
  maxOutputBytes: 5_000_000,
  maxAllocation: 64_000_000,
  // BXL runs on the thread that serves requests and runs the index pass
  // (ADR 064 §1.4), so a formula may hold that thread only briefly.
  maxMillis: 250,
};

interface RuntimeContext extends NativeRuntimeDiagnostics {
  limits: CountedLimits & {
    signal?: NativeRuntimeSignal;
    clock?: NativeRuntimeClock;
  };
  clock: () => number;
  startMillis: number;
  // Each object's size written out in full, for the objects this evaluation
  // has measured. Kept per evaluation, since an input may change between
  // evaluations.
  sizes: WeakMap<object, number>;
  steps: number;
  depth: number;
  outputs: number;
  outputBytes: number;
  work: number;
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
  readonly limit: keyof CountedLimits | 'signal' | 'stack';

  constructor(
    limit: keyof CountedLimits | 'signal' | 'stack',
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
    work: 0,
    sizes: new WeakMap(),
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

  if (context.steps % 1024 < units) {
    checkClock(context);
  }
}

/**
 * Checks `maxMillis` now, for a builtin whose steps can each take longer than
 * their charge says, such as a regex search that scans past where it matches.
 */
export function checkRuntimeClock(): void {
  const context = currentRuntimeContext();
  if (context) checkClock(context);
}

function checkClock(context: RuntimeContext): void {
  if (
    isFiniteLimit(context.limits.maxMillis) &&
    context.clock() - context.startMillis > context.limits.maxMillis
  ) {
    throw new RuntimeLimitError(
      'maxMillis',
      `BXL evaluation exceeded the ${context.limits.maxMillis}ms runtime limit`,
    );
  }
}

// Units of work one evaluator step stands for, when a builtin reports work it
// does inside a single step: elements compared, characters searched. A step
// takes about 0.4µs and a unit about 50ns, measured on Node 24.
const WORK_PER_STEP = 8;

/**
 * Charges a native sort of `length` items before it runs, as about
 * n·log2(n) comparisons, `comparisonsPerUnit` of them to a work unit.
 */
export function chargeSort(length: number, comparisonsPerUnit = 1): void {
  if (length < 2) return;
  chargeWork(Math.ceil((length * Math.log2(length)) / comparisonsPerUnit));
}

// The shortest string a builtin is charged for reading. Below it, a scan
// costs less than a step.
const SCANNED_STRING = 4096;

/**
 * Charges a builtin for reading a string it's given, before it runs, at the
 * rate `compare` charges a string: a unit for each 64 characters. A builtin
 * that scans a long string within one step, such as `contains` or
 * `utf8bytelength`, then spends steps in proportion, and the clock is read
 * before the next scan instead of 1,024 scans later.
 */
export function chargeStringScan(value: unknown): void {
  if (typeof value === 'string' && value.length >= SCANNED_STRING) {
    chargeWork(value.length >> 6);
  }
}

/**
 * Charges `units` of work a builtin does within one evaluator step, such as
 * the elements a deep comparison visits or the positions a search tries, so
 * a builtin over large values spends the step budget in proportion to its
 * work instead of costing one step however long it runs.
 */
export function chargeWork(units: number): void {
  const context = currentRuntimeContext();
  if (!context) return;
  context.work += units;
  if (context.work >= WORK_PER_STEP) {
    const steps = Math.floor(context.work / WORK_PER_STEP);
    context.work -= steps * WORK_PER_STEP;
    checkRuntimeBudget(steps);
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

// Estimated bytes per part of a value, close to what V8 allocates for it. A
// string's characters count two bytes each, the width V8 uses for any string
// that isn't Latin-1, so an estimate never falls short of the real size.
const STRING_HEADER = 16;
const STRING_CHAR = 2;
const ARRAY_HEADER = 16;
const ARRAY_SLOT = 8;
const OBJECT_HEADER = 32;
const OBJECT_PROPERTY = 24;
// A number that isn't a small integer lives in its own heap cell. Counting
// every number at that size keeps text built from many numbers, such as
// `tojson` of a long array, within a small multiple of their estimate.
const NUMBER = 16;

/** The estimated size of `length` characters of string. */
export function sizeOfString(length: number): number {
  return STRING_HEADER + STRING_CHAR * length;
}

/** The estimated size of an array of `count` strings holding `chars` in all. */
export function sizeOfStringArray(count: number, chars: number): number {
  return (
    ARRAY_HEADER + count * (ARRAY_SLOT + STRING_HEADER) + STRING_CHAR * chars
  );
}

/** The estimated size of an array of `count` numbers. */
export function sizeOfNumberArray(count: number): number {
  return ARRAY_HEADER + count * (ARRAY_SLOT + NUMBER);
}

/** The estimated size of `count` slots in an array. */
export function sizeOfArraySlots(count: number): number {
  return count * ARRAY_SLOT;
}

/**
 * The estimated bytes `value` occupies written out in full, counting every
 * part as many times as it appears: what a builtin that walks it, such as
 * `tojson`, has to handle.
 */
export function sizeOfValue(value: unknown): number {
  return measure(value, currentRuntimeContext()?.sizes ?? new WeakMap());
}

// `measure` for a part of a value, with the common leaves inline.
function measurePart(value: unknown, sizes: WeakMap<object, number>): number {
  if (typeof value === 'number') return NUMBER;
  if (typeof value === 'string') return sizeOfString(value.length);
  if (value === null || typeof value !== 'object') return 0;
  return measure(value, sizes);
}

/**
 * Read on a lazy view over a card graph (`materializeCardInput`), it gives the
 * view's raw target; on anything else it's `undefined`.
 */
export const LAZY_VIEW_TARGET = Symbol('bxl.materializedCardInputTarget');

// A lazy view counts as one object. Its fields are read on demand, some of
// them computed, so walking it would evaluate every field of every card it
// reaches and fail on a field the formula never reads. The card graph behind
// it is the host's, which the run didn't allocate.
const LAZY_VIEW = OBJECT_HEADER;

// Objects measured since the clock was last checked. Measuring a value made
// of a million objects takes seconds, so it checks `maxMillis` as it goes.
let measuredSinceClock = 0;

function measure(value: unknown, sizes: WeakMap<object, number>): number {
  if (typeof value === 'string') return sizeOfString(value.length);
  if (typeof value === 'number') return NUMBER;
  if (value === null || typeof value !== 'object') return 0;
  const known = sizes.get(value);
  if (known !== undefined) return known;
  if ((value as Record<symbol, unknown>)[LAZY_VIEW_TARGET] !== undefined) {
    return LAZY_VIEW;
  }
  if (++measuredSinceClock >= 4096) {
    measuredSinceClock = 0;
    const context = currentRuntimeContext();
    if (context) checkClock(context);
  }
  // A cyclic input reaches this object again before its size is known; the
  // edge back counts as nothing rather than recursing forever.
  sizes.set(value, 0);
  let size: number;
  if (Array.isArray(value)) {
    size = ARRAY_HEADER + value.length * ARRAY_SLOT;
    for (const item of value) size += measurePart(item, sizes);
  } else {
    const keys = Object.keys(value);
    size = OBJECT_HEADER + keys.length * (OBJECT_PROPERTY + STRING_HEADER);
    for (const key of keys) {
      size +=
        STRING_CHAR * key.length +
        measurePart((value as Record<string, unknown>)[key], sizes);
    }
  }
  sizes.set(value, size);
  return size;
}

const NON_ASCII = /[\u0080-\uffff]/;
// The most characters `toUpperCase` or `toLowerCase` gives for one it reads.
const CASE_GROWTH = 3;

/**
 * Charges `text.toUpperCase()` or `text.toLowerCase()` before it runs. ASCII
 * maps one to one and fast, so the scan charge for a long string covers it.
 * Once a string holds anything else the mapping takes up to about 45ns a
 * character, which is a unit of work, and can make the string longer.
 */
export function chargeCaseMapping(text: string): void {
  if (!NON_ASCII.test(text)) return;
  chargeAllocation(sizeOfString(text.length * CASE_GROWTH));
  chargeWork(text.length);
}

// Values at least this large check the clock when they're charged.
const LARGE_VALUE = 256 * 1024;

/**
 * Checks a value of `size` estimated bytes against `maxAllocation`. A builtin
 * whose output can be much larger than its inputs calls this with the
 * output's size before it allocates, so the heap never has to hold a value
 * over the limit.
 */
export function chargeAllocation(size: number): void {
  const context = currentRuntimeContext();
  if (!context) return;
  if (
    isFiniteLimit(context.limits.maxAllocation) &&
    size > context.limits.maxAllocation
  ) {
    throw new RuntimeLimitError(
      'maxAllocation',
      `BXL evaluation tried to create a value over the ${context.limits.maxAllocation} byte allocation runtime limit`,
    );
  }
  // A large value can take milliseconds to build, so a run that builds them
  // in few steps checks the clock here too. That also bounds how much a run
  // can hold at once, to the large values it can build within `maxMillis`:
  // the heap can't be the bound, since it can't tell what a run holds from
  // garbage it has yet to collect.
  if (size >= LARGE_VALUE) checkClock(context);
}

/**
 * Charges `{ ...left, ...right }` or `[...left, ...right]`, which `+` built,
 * at its exact size, worked out from its operands' sizes. The left operand is
 * usually the value the previous step built and already measured, so building
 * an object or array one `+` at a time costs each step only what it adds,
 * where measuring the result afresh would cost the whole value every step.
 */
export function chargeConcatenated<T extends object>(
  result: T,
  left: object,
  right: object,
): T {
  const context = currentRuntimeContext();
  if (!context) return result;
  const sizes = context.sizes;
  let size: number;
  if (Array.isArray(result)) {
    size = measure(left, sizes) + measure(right, sizes) - ARRAY_HEADER;
  } else {
    size = measure(left, sizes);
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    for (const key of Object.keys(rightRecord)) {
      const property = OBJECT_PROPERTY + sizeOfString(key.length);
      if (Object.hasOwn(leftRecord, key)) {
        size -= property + measurePart(leftRecord[key], sizes);
      }
      size += property + measurePart(rightRecord[key], sizes);
    }
  }
  sizes.set(result, size);
  chargeAllocation(size);
  return result;
}

/**
 * Checks a value the evaluation just produced against `maxAllocation`, at
 * its size written out in full. Returns the value, so a call site can wrap
 * the expression that produced it.
 */
export function chargeCreated<T>(value: T): T {
  if (typeof value === 'string') {
    const size = sizeOfString(value.length);
    if (size >= LARGE_VALUE) {
      chargeAllocation(size);
    } else {
      // A small string matters only under a limit set below LARGE_VALUE.
      const context = currentRuntimeContext();
      if (
        context &&
        isFiniteLimit(context.limits.maxAllocation) &&
        size > context.limits.maxAllocation
      ) {
        chargeAllocation(size);
      }
    }
  } else if (value !== null && typeof value === 'object') {
    const context = currentRuntimeContext();
    if (context) chargeAllocation(measure(value, context.sizes));
  }
  return value;
}

// The most characters JSON writes for one character it reads: a control
// character becomes `\u00XX`.
const JSON_GROWTH = 6;
// The most characters JSON writes for a number, `true`, `false` or `null`.
const JSON_SCALAR = 24;

/**
 * Charges the string `JSON.stringify(value)` will build before it's built.
 * Escaping writes at most six characters for each one it reads, so only a
 * value whose output could pass the allocation limit is measured exactly
 * first. Anything smaller is charged once it's built, as any created value is.
 */
export function chargeJsonEncoding(value: unknown): void {
  const context = currentRuntimeContext();
  if (!context || !isFiniteLimit(context.limits.maxAllocation)) return;
  const characters =
    (context.limits.maxAllocation - STRING_HEADER) / STRING_CHAR;
  if (jsonBoundLeft(value, characters) >= 0) return;
  chargeAllocation(sizeOfString(jsonLength(value, new WeakMap())));
}

// What's left of `left` characters after the most JSON could write for
// `value`, stopping once it's negative. Every part it visits takes at least
// one character, so it visits at most `left` parts, however many times a
// shared part appears.
function jsonBoundLeft(value: unknown, left: number): number {
  if (typeof value === 'string') return left - value.length * JSON_GROWTH - 2;
  if (value === null || typeof value !== 'object') return left - JSON_SCALAR;
  if ((value as Record<symbol, unknown>)[LAZY_VIEW_TARGET] !== undefined) {
    return left - JSON_SCALAR;
  }
  left -= 2;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (left < 0) return left;
      left = jsonBoundLeft(item, left - 1);
    }
  } else {
    for (const key of Object.keys(value)) {
      if (left < 0) return left;
      left = jsonBoundLeft(
        (value as Record<string, unknown>)[key],
        left - key.length * JSON_GROWTH - 4,
      );
    }
  }
  return left;
}

// The characters `JSON.stringify` writes for `value`, counting a part as
// many times as it appears, as the output does.
function jsonLength(value: unknown, lengths: WeakMap<object, number>): number {
  if (typeof value === 'string') return jsonStringLength(value);
  if (value === null || typeof value !== 'object') return JSON_SCALAR;
  if ((value as Record<symbol, unknown>)[LAZY_VIEW_TARGET] !== undefined) {
    return JSON_SCALAR;
  }
  const known = lengths.get(value);
  if (known !== undefined) return known;
  if (++measuredSinceClock >= 4096) {
    measuredSinceClock = 0;
    checkRuntimeClock();
  }
  // A cyclic input reaches this object again; JSON.stringify throws on it.
  lengths.set(value, 0);
  let length = 2;
  if (Array.isArray(value)) {
    for (const item of value) length += jsonLength(item, lengths) + 1;
  } else {
    for (const [key, item] of Object.entries(value)) {
      length += jsonStringLength(key) + jsonLength(item, lengths) + 2;
    }
  }
  lengths.set(value, length);
  return length;
}

// The characters JSON writes for a string, its quotes included: a quote or
// backslash gains a backslash, and a control character or a lone surrogate
// is written as six characters.
function jsonStringLength(text: string): number {
  let length = text.length + 2;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20) {
      length += JSON_GROWTH - 1;
    } else if (code === 0x22 || code === 0x5c) {
      length += 1;
    } else if (code >= 0xd800 && code <= 0xdfff) {
      const next = text.charCodeAt(i + 1);
      if (code < 0xdc00 && next >= 0xdc00 && next <= 0xdfff) i++;
      else length += JSON_GROWTH - 1;
    }
  }
  return length;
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
