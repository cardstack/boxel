import { PACKAGES_FAKE_ORIGIN } from './host-package-names.ts';
import { rri } from './realm-identifiers.ts';
import { logger, trimExecutableExtension } from './index.ts';

export type ModuleLike = Record<string, any>;
export type ModuleDescriptor =
  | { prefix: `${string}/`; resolve: (rest: string) => Promise<ModuleLike> }
  | {
      id: string;
      resolve: () => Promise<ModuleLike>;
      // What this module would have reported as consumed had the loader
      // fetched and evaluated it. A shim carries no dependency chain of its
      // own, so anything that reads a module's dependencies — the indexer
      // interning scoped CSS, most of all — sees nothing unless the registrar
      // says otherwise.
      //
      // Read when the module is served, not when it is registered: a
      // registrar may only learn what the module consumed once the module has
      // been evaluated.
      deps?: () => string[];
    };

function trimModuleIdentifier(moduleIdentifier: string): string {
  return trimExecutableExtension(rri(moduleIdentifier));
}

export { PACKAGES_FAKE_ORIGIN };

// Marker key the strict-namespace Proxy honors — modules tagged with
// this opt out of the missing-export check. Useful for modules whose
// exports are intentionally dynamic (e.g. test-only scaffolding) or
// for explicit interop with code that probes for optional keys.
//
// Specifically: when the namespace has the property
// `ALLOW_MISSING_NAMED_EXPORTS` set to the literal value `true`, the
// strict wrapper is skipped and the namespace is returned verbatim.
// Missing-key access then returns `undefined`, matching pre-Proxy
// behavior. The `=== true` check (rather than truthy/`Reflect.has`)
// avoids stray inherited properties or sentinel-shaped values from
// accidentally opting a module out.
export const ALLOW_MISSING_NAMED_EXPORTS = Symbol.for(
  'shim-handler.allowMissingNamedExports',
);

// Helper for shims that are intentional fallbacks — empty-or-stub
// namespaces that exist only to keep import resolution from
// crashing when the real module isn't present in the build (e.g.
// the live-test scaffolding shims in `host/app/lib/externals.ts`).
// Marks the returned object with `ALLOW_MISSING_NAMED_EXPORTS` so
// the strict-namespace Proxy won't throw on names that the
// fallback doesn't actually expose.
export function fallbackShim(extras?: ModuleLike): ModuleLike {
  let stub: ModuleLike = { ...(extras ?? {}) };
  (stub as any)[ALLOW_MISSING_NAMED_EXPORTS] = true;
  return stub;
}

// Names the JS runtime and common library code probe on arbitrary
// objects, NOT real named imports. Critical inclusions:
//
//   • `then` — `await ns` and `Promise.resolve(ns).then(...)` both
//     call `Reflect.get(value, 'then')` to detect thenables. If the
//     strict Proxy throws on this lookup, every awaited shimmed
//     module breaks (we observed exactly this in CI: cascading
//     `ReferenceError: Module '...' has no exported member 'then'`
//     across host / matrix / realm-server suites).
//   • `__esModule` — bundler CJS/ESM interop probes this to decide
//     how to bridge default exports.
//   • `toJSON` — `JSON.stringify(ns)` probes for it.
//   • Object.prototype method names (`toString`, `valueOf`, etc.) —
//     runtime + library code commonly probes these. They aren't
//     real exports either.
//
// All of these pass through unchanged; missing ones return whatever
// the underlying namespace would have returned (typically `undefined`
// for `then`/`__esModule`, the inherited Object.prototype method for
// the others).
const RUNTIME_PROBE_NAMES = new Set<string>([
  'then',
  '__esModule',
  'toJSON',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  'constructor',
]);

// Wraps a shimmed module with a Proxy that throws a clear,
// actionable error when an importer reads a name that doesn't
// exist on the namespace. Plain JavaScript silently produces
// `undefined` for missing named imports, which then surfaces as a
// confusing "Cannot convert undefined or null to object" deep in
// Glimmer's helper-encoder (or wherever the importer eventually
// uses the binding) — the deterministic whitepaper render bug is
// exactly this footgun.
//
// Scope: every property *get* with a string key that isn't on the
// namespace AND isn't a runtime-probe name throws. Symbol gets,
// `has`, `ownKeys`, and `getOwnPropertyDescriptor` traps pass
// through unchanged so runtime introspection (`'foo' in ns`,
// `Object.keys(ns)`, `Reflect.has(...)`) keeps working.
//
// Escape hatch: if the namespace exposes
// `ALLOW_MISSING_NAMED_EXPORTS`, the Proxy returns `undefined` for
// missing string keys (pre-Proxy behavior). Modules that
// intentionally expose a dynamic shape can opt out this way.
//
// `findExportSources` is an optional hook supplied by the caller
// (`PackageShimHandler`). Given a missing export name, it returns the
// human-friendly module IDs of every currently-known shimmed module
// that owns an own-property with that name, so the throw path can name
// the correct subpath. It stays optional so tests that construct the
// wrapper directly (without a handler/virtual-network) keep working.
export type FindExportSources = (symbol: string) => string[];

export function wrapWithStrictNamespace(
  moduleIdentifier: string,
  namespace: ModuleLike,
  findExportSources?: FindExportSources,
): ModuleLike {
  if (
    namespace == null ||
    typeof namespace !== 'object' ||
    (namespace as any)[ALLOW_MISSING_NAMED_EXPORTS] === true
  ) {
    return namespace;
  }
  return new Proxy(namespace, {
    get(target, prop, receiver) {
      // Symbol properties (Symbol.toPrimitive, Symbol.iterator,
      // etc.) pass through — they're never the "I imported a name
      // that doesn't exist" pattern.
      if (typeof prop !== 'string') {
        return Reflect.get(target, prop, receiver);
      }
      // Own-property check, NOT `prop in target`. An "exported
      // member" of a namespace is an own property; inherited names
      // like `toString`, `hasOwnProperty`, `constructor` from
      // `Object.prototype` aren't exports. Treating them as exports
      // (via `prop in target`) would silently let a card read those
      // values and bypass the missing-import check.
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return Reflect.get(target, prop, receiver);
      }
      // Runtime probe — let it through to whatever the underlying
      // object would return. NOT a missing-import case.
      if (RUNTIME_PROBE_NAMES.has(prop)) {
        return Reflect.get(target, prop, receiver);
      }
      let sources = findExportSources?.(prop) ?? [];
      throw new ReferenceError(
        buildMissingExportMessage(moduleIdentifier, prop, sources),
      );
    },
  });
}

// JS-undefined explanation appended only to the fallback message —
// when no shimmed module owns the name, the author gets no concrete
// fix, so we justify why this surfaces as an error instead of a
// silent `undefined`. When we DO have a corrected-import suggestion
// the fix speaks for itself and this rationale is just noise.
const MISSING_EXPORT_TAIL =
  `(JavaScript silently produces \`undefined\` for missing named imports, ` +
  `which then surfaces as confusing downstream errors. This Proxy ` +
  `surfaces the missing import directly.)`;

// The Proxy above is the only place this message is minted, so this is the
// only other place that has to agree with its wording. Exported because the
// failure it names is not always the card's: a prerender page still running
// the previous host bundle resolves current realm source against the wrong
// module and fails exactly this way. A caller that can see the host shell
// moved under the render needs to recognize the message to treat it as
// retryable rather than persist it as the card's content.
const MISSING_EXPORT_MESSAGE = /Module '[^']+' has no exported member '[^']+'/;

export function isMissingExportMessage(message: string): boolean {
  return MISSING_EXPORT_MESSAGE.test(message);
}

function buildMissingExportMessage(
  moduleIdentifier: string,
  prop: string,
  sources: string[],
): string {
  let head = `Module '${moduleIdentifier}' has no exported member '${prop}'. `;
  if (sources.length === 0) {
    // No shimmed module owns this name (typo, genuinely-missing
    // export, …) — keep the original generic guidance verbatim.
    return (
      head +
      `If this is a card, check the import statement that names '${prop}' — ` +
      `you may be importing from the wrong module ID. ` +
      MISSING_EXPORT_TAIL
    );
  }
  // One or more shimmed modules export this name — point the author at
  // the correct subpath(s) and give a copy-pasteable corrected import
  // using the first match. The fix is self-explanatory, so we omit the
  // generic JS-undefined rationale.
  return (
    head +
    `It is exported from ${formatModuleList(sources)} — try ` +
    `\`import { ${prop} } from '${sources[0]}'\`.`
  );
}

// Renders module IDs as a backtick-quoted, comma-separated list with
// an Oxford "and" before the last entry: `a`; `a` and `b`; `a`, `b`,
// and `c`.
function formatModuleList(modules: string[]): string {
  let quoted = modules.map((m) => `\`${m}\``);
  if (quoted.length === 1) {
    return quoted[0];
  }
  if (quoted.length === 2) {
    return `${quoted[0]} and ${quoted[1]}`;
  }
  return `${quoted.slice(0, -1).join(', ')}, and ${quoted[quoted.length - 1]}`;
}

// Backoff schedule applied between retries for a failed
// `shimAsyncModule` resolver. Aligned with `loader.ts`'s
// `DEFAULT_TRANSIENT_RETRY_DELAYS_MS = [100, 300, 900]` so the two
// retry layers use the same shape — operators investigating a flaky
// fetch see consistent backoff across realm-source fetches and
// shim-resolver chunk fetches. Worst-case added latency on a
// persistent failure: ~1.3s, well under cardRenderTimeout (90s).
//
// Each entry is a wallclock delay in ms BEFORE the corresponding
// retry attempt. The first attempt has no preceding delay, so the
// schedule starts at `RETRY_DELAYS_MS[0]` for the second attempt.
// Total maximum elapsed wait = sum of entries.
const RETRY_DELAYS_MS: readonly number[] = [100, 300, 900];

// Patterns we consider transient for dynamic-import / chunk-fetch
// failures. Match against `err.name` AND `err.message` because
// browsers / loaders disagree on which carries the discriminator
// (Webpack uses `err.name === 'ChunkLoadError'`; native Node
// `import()` uses message-based identifiers; some bundlers wrap
// network errors with their own classes that only surface in the
// message).
//
// HTTP statuses: only 502/503/504 match. `loader.ts` explicitly
// excludes 500 because the loader's own `_fetch` converts network
// failures into synthetic 500 Response objects, and we don't want
// to double-retry those. The same policy applies here so the two
// retry layers can't disagree on what counts as transient.
//
// NOTE: anything NOT matched here is surfaced on the first attempt
// without retry. This is deliberate — retrying a `SyntaxError` from
// a malformed module just wastes the budget and delays the actual
// error reaching the operator.
const RETRYABLE_ERROR_NAMES = new Set([
  'ChunkLoadError',
  'NetworkError',
  'TimeoutError',
  'AbortError',
]);
// Node `err.code` values for transient socket / DNS failures. Distinct
// from `RETRYABLE_ERROR_NAMES` because Node attaches these on
// `err.code` (kept in this set) while browsers expose the same class
// of failure via `err.name` (kept in the names set above).
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
]);
const RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /Loading (?:CSS )?chunk \S+ failed/i,
  // Specifically the dynamic-import failure message — a bare
  // `/Failed to fetch/i` was tempting here but matches too much: any
  // resolver that throws "Failed to fetch <whatever>" for a non-
  // chunk reason (deliberate `fetch()` calls inside the resolver,
  // for instance) would get retried as if it were a chunk-load
  // transient. The dynamic-import variant is what `import()`
  // actually throws on a chunk-fetch failure, and that's the case
  // we want to retry.
  /Failed to fetch dynamically imported module/i,
  /NetworkError when attempting to fetch resource/i,
  /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/,
  /ERR_(?:CONNECTION_RESET|CONNECTION_REFUSED|NETWORK_CHANGED|INTERNET_DISCONNECTED|EMPTY_RESPONSE|TIMED_OUT)/,
  /status of 50[234]/i,
  /returned HTTP 50[234]/i,
];

export function isRetryableShimResolveError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error !== 'object') return false;
  let err = error as { name?: unknown; message?: unknown; code?: unknown };
  if (typeof err.name === 'string' && RETRYABLE_ERROR_NAMES.has(err.name)) {
    return true;
  }
  if (typeof err.code === 'string' && RETRYABLE_ERROR_CODES.has(err.code)) {
    return true;
  }
  if (typeof err.message === 'string') {
    for (let pattern of RETRYABLE_MESSAGE_PATTERNS) {
      if (pattern.test(err.message)) return true;
    }
  }
  return false;
}

export interface ShimRetryDeps {
  // The sleep between attempts. When omitted, the retry path uses
  // `defaultDelay` (a thin sleep on the global `setTimeout`) below. An
  // owner whose global `setTimeout` can be disabled — the host during a
  // prerender, where render-timer-stub swallows it — passes a sleep on
  // a timer that still fires. Otherwise the first transient failure
  // waits forever for its retry, and the render hangs until its timeout
  // instead of failing with the resolver's error.
  // Tests pass one that records each delay instead of sleeping.
  delay?: (ms: number) => Promise<void>;
  // Override the default backoff schedule. Tests can pass `[]` to
  // collapse retries into a single attempt.
  retryDelaysMs?: readonly number[];
  // Override the retryable-error classifier. Defaults to
  // `isRetryableShimResolveError`. Tests can force-retry every error
  // or force-skip every retry to exercise both branches.
  isRetryable?: (error: unknown) => boolean;
  // Override the deadline `withResolveDeadline` holds a resolver to.
  // Defaults to `SHIM_RESOLVE_DEADLINE_MS`.
  resolveDeadlineMs?: number;
  // Pluggable timer for the same, so a test can trip the deadline
  // without waiting it out. Returns the cancel for the timer it armed.
  scheduleTimeout?: (callback: () => void, ms: number) => () => void;
}

const defaultDelay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// How long a shim resolver may take to answer before the handler gives up on
// it. A resolver is caller-supplied and usually compiles to a lazy chunk
// `import()`, so nothing here can promise it ever settles — and while it
// hasn't, every import of the specifier it answers for is parked behind it,
// static and dynamic alike. The loader awaits that promise with no clock of
// its own, so without this deadline a resolver that hangs makes an import
// that neither resolves nor rejects: inside a capture or prerender render the
// whole readiness budget disappears and the failure surfaces as an
// unrelated-looking timeout naming nothing.
//
// Generous against any real chunk fetch and the retry schedule above — a load
// that legitimately takes this long has already lost the render it was for.
// It has to fire before the tightest budget an import can sit under, so the
// error names the specifier rather than being overtaken by that budget's own
// timeout. The tightest is the prerender's `CAPTURE_PENDING_WAIT_MS`
// (15s), which a capture-only component's `await import(...)` waits under
// while it holds `data-capture-pending`; `cardRenderTimeout` is longer.
export const SHIM_RESOLVE_DEADLINE_MS = 10_000;

const defaultScheduleTimeout = (callback: () => void, ms: number) => {
  let id = setTimeout(callback, ms);
  return () => clearTimeout(id);
};

// The message a stalled resolver produces. It names the specifier (the one
// thing a silent hang never tells you) and where the registration that owns
// it lives, because the fix is always in the resolver rather than at the
// import site.
function shimResolveDeadlineError(
  specifier: string,
  deadlineMs: number,
): Error {
  let error = new Error(
    `shimmed module \`${specifier}\` did not load within ${deadlineMs}ms: its resolver on the virtual network neither resolved nor rejected. ` +
      `Every import of \`${specifier}\` waits on that one resolver, so \`import '${specifier}'\` and \`await import('${specifier}')\` are both stuck behind it. ` +
      `Check the \`shimAsyncModule\` registration for \`${specifier}\` (the host's are in \`app/lib/externals.ts\`) — a resolver whose lazy chunk load never settles hangs exactly this way.`,
  );
  error.name = 'ShimResolveTimeout';
  return error;
}

// Holds a shim resolver to `SHIM_RESOLVE_DEADLINE_MS`, turning one that never
// settles into a rejection that names the specifier. Applied outside
// `withResolveRetry` so the deadline bounds the whole retry sequence rather
// than each attempt, and so `ShimResolveTimeout` is never itself retried.
//
// `specifier` may be derived from the call's arguments, so a prefix shim's
// error names the module that was actually asked for rather than the prefix
// that happens to answer for it.
export function withResolveDeadline<TArgs extends unknown[], TResult>(
  specifier: string | ((...args: TArgs) => string),
  fn: (...args: TArgs) => Promise<TResult>,
  deps: ShimRetryDeps = {},
): (...args: TArgs) => Promise<TResult> {
  let deadlineMs = deps.resolveDeadlineMs ?? SHIM_RESOLVE_DEADLINE_MS;
  let scheduleTimeout = deps.scheduleTimeout ?? defaultScheduleTimeout;
  return async (...args: TArgs): Promise<TResult> => {
    let cancelTimer: (() => void) | undefined;
    try {
      return await Promise.race([
        fn(...args),
        new Promise<never>((_resolve, reject) => {
          cancelTimer = scheduleTimeout(
            () =>
              reject(
                shimResolveDeadlineError(
                  typeof specifier === 'string'
                    ? specifier
                    : specifier(...args),
                  deadlineMs,
                ),
              ),
            deadlineMs,
          );
        }),
      ]);
    } finally {
      // Whether the resolver resolved or rejected, the timer it was racing
      // has nothing left to say — and an armed one would keep a Node process
      // awake for the rest of the deadline.
      cancelTimer?.();
    }
  };
}

// Render an unknown thrown value as one readable line for logs. Shim
// resolvers compile to runtime `import()` calls whose chunk-fetch
// failures carry the diagnostic signature ("Failed to fetch dynamically
// imported module", a Chrome `ERR_*` string, an HTTP 50x) in the Error
// `message`. Captured browser logs render a raw Error passed as a
// trailing console argument as "[object Object]" and drop that signature,
// so the message is interpolated into the log string here instead.
export function describeShimError(err: unknown): string {
  if (err instanceof Error) {
    let code = (err as { code?: unknown }).code;
    let codeSuffix =
      typeof code === 'string' || typeof code === 'number'
        ? ` (code ${code})`
        : '';
    return `${err.name}: ${err.message}${codeSuffix}`;
  }
  if (typeof err === 'string') {
    return err;
  }
  // `JSON.stringify` returns `undefined` (not a string) for `undefined`,
  // functions, and symbols, and throws on a bigint or a circular object.
  // Fall back to `String(err)` in both cases so this always returns a
  // string, honoring the declared return type for any thrown value.
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

// Minimal logging surface used by `withResolveRetry`. Narrower than
// `ReturnType<typeof logger>` so tests can pass a no-op stub without
// having to construct a full `loglevel` instance — the production
// code only ever calls `warn` and `debug`.
export interface ShimRetryLogger {
  warn: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

// Wraps a shim resolver with retry-on-transient-failure + bounded
// exponential backoff. Returns a function with the same signature as
// the input, so `shimAsyncModule` can swap it in transparently.
//
// On non-retryable errors (SyntaxError, ReferenceError, etc. — see
// `isRetryableShimResolveError`), the function fails fast on the
// first attempt with the original error preserved verbatim. This
// keeps the operator-facing error message intact instead of
// burying it under "tried 3 times".
export function withResolveRetry<TArgs extends unknown[], TResult>(
  label: string,
  log: ShimRetryLogger,
  fn: (...args: TArgs) => Promise<TResult>,
  deps: ShimRetryDeps = {},
): (...args: TArgs) => Promise<TResult> {
  let delay = deps.delay ?? defaultDelay;
  let delaysMs = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  let isRetryable = deps.isRetryable ?? isRetryableShimResolveError;
  return async (...args: TArgs): Promise<TResult> => {
    let lastError: unknown;
    let totalAttempts = delaysMs.length + 1;
    // What the backoff actually slept, next to what it asked for. A sleep
    // far longer than its schedule is a timer being throttled or held back,
    // which is the failure the injectable `delay` exists to avoid.
    let scheduledMs = 0;
    let sleptMs = 0;
    // Every retry warning below is followed by a recovery line, by the next
    // attempt's retry warning, or by a give-up line. A retry warning with none
    // of them after it is a backoff sleep that never returned.
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        let result = await fn(...args);
        if (attempt > 0) {
          log.warn(
            `shim resolver for ${label} recovered on attempt ${attempt + 1}/${totalAttempts} after ${sleptMs}ms of backoff (${scheduledMs}ms scheduled)`,
          );
        }
        return result;
      } catch (err) {
        lastError = err;
        let finalAttempt = attempt === totalAttempts - 1;
        if (attempt > 0 && (finalAttempt || !isRetryable(err))) {
          log.warn(
            `shim resolver for ${label} failed on ${finalAttempt ? 'final ' : ''}attempt ${attempt + 1}/${totalAttempts} after ${sleptMs}ms of backoff (${scheduledMs}ms scheduled); giving up: ${describeShimError(err)}`,
          );
          break;
        }
        if (finalAttempt) break;
        if (!isRetryable(err)) {
          // Fail fast for non-transient errors — retrying a syntax
          // error or a missing module wastes the budget and delays
          // the error surfacing to the operator.
          log.debug(
            `shim resolver for ${label} failed with non-retryable error; not retrying: ${describeShimError(err)}`,
          );
          break;
        }
        let waitMs = delaysMs[attempt];
        log.warn(
          `shim resolver for ${label} failed on attempt ${attempt + 1}/${totalAttempts}; retrying in ${waitMs}ms: ${describeShimError(err)}`,
        );
        let sleepStartedAt = Date.now();
        await delay(waitMs);
        scheduledMs += waitMs;
        sleptMs += Date.now() - sleepStartedAt;
      }
    }
    throw lastError;
  };
}

export class PackageShimHandler {
  private resolveImport: (moduleIdentifier: string) => string;
  private moduleIds = new Map<string, () => Promise<ModuleLike>>();
  private modulePrefixes = new Map<
    string,
    (rest: string) => Promise<ModuleLike>
  >();
  // Resolved exports of every shimmed module we currently know about,
  // keyed by trimmed module identifier. Synchronously-shimmed modules
  // land here at registration; async-shimmed ones are cached the first
  // time they resolve through `handle`. Used by `findExportSources` to
  // suggest the correct subpath when an importer names an export that
  // lives on a *different* shim. Best-effort: an async shim that hasn't
  // been served yet won't be searchable until it has.
  private resolvedExports = new Map<string, ModuleLike>();
  // Declared dependencies per shimmed module, keyed the same way as
  // `moduleIds`.
  private moduleDeps = new Map<string, () => string[]>();
  private log = logger('shim-handler');
  // The retry dependencies every async shim registered here gets, beneath
  // any a single registration passes.
  private retryDeps: ShimRetryDeps;

  constructor(
    resolveImport: (moduleIdentifier: string) => string,
    retryDeps: ShimRetryDeps = {},
  ) {
    this.resolveImport = resolveImport;
    this.retryDeps = retryDeps;
  }

  handle = async (request: Request): Promise<Response | null> => {
    if (request.url.startsWith(PACKAGES_FAKE_ORIGIN)) {
      try {
        let shimmedModule =
          (await this.getModule(request.url)) ||
          (await this.getModuleByPrefix(request.url));
        if (shimmedModule) {
          let response = new Response();
          // Wrap with the strict-namespace Proxy so importers that
          // name a non-existent export get a clear ReferenceError at
          // the access site instead of silently consuming `undefined`
          // and surfacing a confusing downstream error. The wrapped
          // namespace preserves the underlying module's shape for all
          // existing keys; only missing-key string reads change
          // behavior.
          (response as any)[Symbol.for('shimmed-module')] =
            wrapWithStrictNamespace(
              request.url,
              shimmedModule,
              this.findExportSources,
            );
          return response;
        }
        return null;
      } catch (err: any) {
        this.log.error(
          `PackageShimHandler#handle threw an error handling ${request.url}: ${describeShimError(err)}`,
          err,
        );
        return null;
      }
    }
    return null;
  };

  // Both spellings a shim can later be asked for: the URL its identifier
  // resolves to under the mapping in force now, and the identifier as written.
  // A realm prefix can be re-pointed after a shim is installed and a lookup
  // resolves through whatever mapping is current, so the resolved key goes
  // stale on a remap while the identifier does not. Registering under both is
  // what lets `lookupModule` find the shim either way.
  //
  // One key when the identifier is not realm-mapped, which is every shim on
  // main: `resolveImport` returns a fake-packages URL that `trimModuleIdentifier`
  // folds back to the identifier, so the Set collapses to a single entry.
  private registrationKeys(identifier: string): Set<string> {
    return new Set([
      trimModuleIdentifier(this.resolveImport(identifier)),
      trimModuleIdentifier(identifier),
    ]);
  }

  shimModule(moduleIdentifier: string, module: ModuleLike) {
    for (let key of this.registrationKeys(moduleIdentifier)) {
      this.moduleIds.set(key, async () => module);
      this.rememberExports(key, module);
    }
  }

  // Records a resolved module's exports for `findExportSources`.
  // Resolvers can return anything; we keep whatever can carry own
  // properties (objects and functions) and skip the rest — there's
  // nothing to search on a primitive.
  private rememberExports(key: string, module: ModuleLike) {
    if (canOwnExports(module)) {
      this.resolvedExports.set(key, module);
    }
  }

  // Lookup hook handed to `wrapWithStrictNamespace`. Given a missing
  // export name, returns the import-friendly IDs of every known shim
  // that owns an own-property with that name. Uses `hasOwnProperty`
  // (not `in`) for the same reason the Proxy does: only own properties
  // are real exports — inherited Object.prototype names aren't. Sorted
  // so the message (and the copy-paste import, which uses the first
  // entry) is stable regardless of shim registration/resolve order.
  private findExportSources = (symbol: string): string[] => {
    // By module rather than by key: a shim is registered under every spelling
    // it can be asked for, so one module owns several entries here and would
    // otherwise be named once per spelling in a message about which module to
    // import from.
    let matches = new Set<string>();
    for (let [moduleId, exports] of this.resolvedExports) {
      if (
        canOwnExports(exports) &&
        Object.prototype.hasOwnProperty.call(exports, symbol)
      ) {
        matches.add(toImportSpecifier(moduleId));
      }
    }
    return [...matches].sort();
  };

  shimAsyncModule(descriptor: ModuleDescriptor, retryDeps?: ShimRetryDeps) {
    // Wrap each user-supplied resolver with bounded retry against the
    // transient-failure error class. The original resolver typically
    // calls `import('<some-package>')`, which compiles to a runtime
    // chunk fetch — and chunk fetches can blip on network errors,
    // mid-deploy chunk-hash swaps, or transient 5xx responses. Without
    // retry, a single dropped fetch translates into the consumer
    // seeing `undefined` exports, which is what the whitepaper render
    // bug looks like to Glimmer's helper-encoder.
    //
    // Non-transient errors (SyntaxError from a bad module, missing
    // module, etc.) fail fast on the first attempt — see
    // `isRetryableShimResolveError`.
    //
    // Wrapped again, outside the retry, in a deadline: the retry bounds a
    // resolver that FAILS, and this bounds one that never answers at all.
    // Without it the loader has nothing to time the resolver out against and
    // an import of the specifier neither resolves nor rejects.
    let deps = { ...this.retryDeps, ...retryDeps };
    if ('prefix' in descriptor) {
      let label = `prefix:${descriptor.prefix}`;
      let resolver = withResolveDeadline(
        (rest: string) => `${descriptor.prefix}${rest}`,
        withResolveRetry(label, this.log, descriptor.resolve, deps),
        deps,
      );
      // A prefix is a URL prefix rather than a module identifier, so it keeps
      // its trailing slash: `trimModuleIdentifier` would only strip an
      // executable extension, which a prefix does not carry.
      for (let prefix of new Set([
        this.resolveImport(descriptor.prefix),
        descriptor.prefix,
      ])) {
        this.modulePrefixes.set(prefix, resolver);
      }
    } else {
      let label = `id:${descriptor.id}`;
      let resolver = withResolveDeadline(
        descriptor.id,
        withResolveRetry(label, this.log, descriptor.resolve, deps),
        deps,
      );
      for (let key of this.registrationKeys(descriptor.id)) {
        this.moduleIds.set(key, resolver);
        // Re-registering an id replaces the module, so its declared
        // dependencies go with it: leaving the previous registration's thunk
        // in place would answer for a module this handler no longer serves.
        if (descriptor.deps) {
          this.moduleDeps.set(key, descriptor.deps);
        } else {
          this.moduleDeps.delete(key);
        }
      }
    }
  }

  // Module lookup for the Loader's module-fetch path. That path sees the URL
  // an identifier resolves to — for a realm-mapped prefix such as
  // `@cardstack/base/`, the realm URL — which is also the key a shim for such
  // an identifier is registered under. `handle` only answers on the fake
  // packages origin because, in the general fetch pipeline, a realm URL may
  // name a card instance as well as a module; the Loader knows it is asking
  // for a module, so it may be served a shim registered under any URL.
  //
  // `identifier` is the same request written the way the shim was registered,
  // which the caller derives from the mapping in force now. It is what finds a
  // shim whose realm prefix has been re-pointed since it was installed.
  async lookupModule(
    url: string,
    identifier?: string,
  ): Promise<ModuleLike | undefined> {
    let module =
      (await this.getModule(url)) ??
      (identifier ? await this.getModule(identifier) : undefined) ??
      (await this.getModuleByPrefix(url)) ??
      (identifier ? await this.getModuleByPrefix(identifier) : undefined);
    return module
      ? wrapWithStrictNamespace(url, module, this.findExportSources)
      : undefined;
  }

  // The dependencies declared for a shimmed module, in the same lookup terms
  // as `lookupModule`. Empty for a shim registered without them.
  lookupModuleDeps(url: string, identifier?: string): string[] {
    let deps =
      this.moduleDeps.get(trimModuleIdentifier(url)) ??
      (identifier
        ? this.moduleDeps.get(trimModuleIdentifier(identifier))
        : undefined);
    return deps?.() ?? [];
  }

  private async getModule(url: string): Promise<ModuleLike | undefined> {
    let key = trimModuleIdentifier(url);
    let resolver = this.moduleIds.get(key);
    if (resolver) {
      let module = await resolver();
      // Cache so an async-shimmed module becomes searchable by
      // `findExportSources` once it has been served at least once.
      this.rememberExports(key, module);
      return module;
    }
    return undefined;
  }

  private async getModuleByPrefix(
    url: string,
  ): Promise<ModuleLike | undefined> {
    for (const [modulePrefix, resolveModule] of this.modulePrefixes) {
      if (url.startsWith(modulePrefix)) {
        let rest = url.slice(modulePrefix.length);
        let module = await resolveModule(rest);
        this.rememberExports(trimModuleIdentifier(url), module);
        return module;
      }
    }
    return undefined;
  }
}

// Turns the internal module key (a `https://packages/...` fake-origin
// URL for shimmed packages) back into the bare import specifier an
// author would actually write — `@cardstack/runtime-common/marked-sync`
// rather than `https://packages/@cardstack/runtime-common/marked-sync`.
// Real-URL modules (no fake origin) are returned as-is.
function toImportSpecifier(moduleId: string): string {
  return moduleId.startsWith(PACKAGES_FAKE_ORIGIN)
    ? moduleId.slice(PACKAGES_FAKE_ORIGIN.length)
    : moduleId;
}

// Whether a resolved namespace can carry own-property exports worth
// searching. Both objects and functions can hold own properties (a
// shim resolver may return a callable namespace), so both qualify;
// primitives and null/undefined don't.
function canOwnExports(value: unknown): boolean {
  return (
    value != null && (typeof value === 'object' || typeof value === 'function')
  );
}
