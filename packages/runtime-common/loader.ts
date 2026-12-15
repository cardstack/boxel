import { transpileAmd } from './amd-transpile/index.ts';
import { Deferred } from './deferred.ts';
import { cachedFetch, type MaybeCachedResponse } from './cached-fetch.ts';
import { executableExtensions, logger } from './index.ts';
import { isPathLike } from './loader-plugin.ts';

import {
  CardError,
  iconNotFoundMessage,
  stringifyErrorForLog,
} from './error.ts';
import {
  shouldTrackRuntimeModuleGraph,
  trackRuntimeModuleDependency,
  type RuntimeDependencyTrackingContext,
} from './dependency-tracker.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import {
  canEvaluateStrings,
  evaluateModuleWithInlineScript,
  sourceURLComment,
} from './script-evaluation.ts';

type FetchingModule = {
  state: 'fetching';
  deferred: Deferred<void>;
  // CS-10872: retain the full requested module URL (with extension)
  // since `setModule` stores modules under a trimmed identifier for
  // cache purposes. The diagnostic getter returns this string instead
  // of the trimmed map key so timeout diagnostics point at a real,
  // resolvable URL.
  originalURL: string;
};

type RegisteredModule = {
  state: 'registered';
  dependencyList: UnregisteredDep[];
  implementation: Function;
};

type RegisteredCompletingDepsModule = {
  state: 'registered-completing-deps';
  dependencies: EvaluatableDep[];
  implementation: Function;
};

type RegisteredWithDepsModule = {
  state: 'registered-with-deps';
  dependencies: EvaluatableDep[];
  implementation: Function;
};

type PreparingModule = {
  // this state represents the *synchronous* window of time where this
  // module's dependencies are moving from registered to preparing to
  // evaluated. Because this is synchronous, you can rely on the fact that
  // encountering a load for a module that is in "preparing" means you have a
  // cycle.
  state: 'preparing';
  implementation: Function;
  moduleInstance: object;
  consumedModules: Set<string>;
};

type EvaluatedModule = {
  state: 'evaluated';
  moduleInstance: object;
  consumedModules: Set<string>;
  // A shim's consumed modules are declared by its registrar rather than
  // observed while evaluating it, which makes them leaves: the loader never
  // holds them, so it can neither learn their own edges nor be missing
  // anything by not descending into them.
  shimmed?: true;
};

type BrokenModule = {
  state: 'broken';
  exception: any;
  consumedModules: Set<string>;
};

type Module =
  | FetchingModule
  | RegisteredModule
  | RegisteredCompletingDepsModule
  | RegisteredWithDepsModule
  | PreparingModule
  | EvaluatedModule
  | BrokenModule;

type EvaluatableModule =
  | RegisteredCompletingDepsModule
  | RegisteredWithDepsModule
  | PreparingModule
  | EvaluatedModule
  | BrokenModule;

type UnregisteredDep =
  | { type: 'dep'; moduleURL: URL }
  | { type: '__import_meta__' }
  | { type: 'exports' };

type EvaluatableDep =
  | {
      type: 'dep';
      moduleURL: URL;
    }
  | {
      type: 'completing-dep';
      moduleURL: URL;
    }
  | { type: '__import_meta__' }
  | { type: 'exports' };

export type RequestHandler = (req: Request) => Promise<Response | null>;

type Fetch = typeof fetch;

interface ModuleRegistration {
  dependencyList: string[];
  implementation: Function;
}

// Chooses how module text becomes code: `eval` where the page allows it (the
// app, prerender tabs, Node), an inline <script> where it does not (an MCP
// Apps widget). Each evaluator appends the `sourceURL` comment itself.
function evaluateModule(amdSource: string, id: string): ModuleRegistration {
  if (canEvaluateStrings()) {
    return evaluateModuleInCurrentRealm(amdSource + sourceURLComment(id), id);
  }
  return evaluateModuleWithInlineScript(amdSource, id);
}

// Evaluates the AMD registration wrapper `transpileAmd` produces and hands back
// what the module registered.
//
// This is a function rather than inline code in `fetchModule` because `eval`
// runs the module inside the scope it is called from: every local in view is a
// name the module's source can read instead of getting the ReferenceError an
// undeclared identifier is owed. Here the only names in view are the two
// parameters and `define`, and the parameters are deliberately spelled
// unlikely — a module writing `module` or `src` gets its ReferenceError rather
// than one of the loader's internals.
function evaluateModuleInCurrentRealm(
  amdSource: string,
  amdModuleIdentifier: string,
): ModuleRegistration {
  type DefineFunc = ((
    mid: string,
    dependencyList: string[],
    impl: Function,
  ) => void) & {
    registration?: ModuleRegistration;
  };

  // this local is here for the evals to see. We're sticking the registration
  // onto the function itself because that's a convenient way to ensure that
  // build tools like Rollup don't optimize it away. Rollup violates the JS
  // spec by removing a local that's visible to `eval`.
  let define = ((_mid: string, dependencyList: string[], impl: Function) => {
    define.registration = { dependencyList, implementation: impl };
  }) as DefineFunc;
  eval(amdSource);
  // Source that never called `define` leaves nothing to register. Saying so
  // here keeps it from surfacing later as an undefined dependency list being
  // prefetched or advanced.
  if (!define.registration) {
    throw new Error(`Module ${amdModuleIdentifier} did not register itself`);
  }
  return define.registration;
}

// Transient upstream statuses that we briefly retry on module-source fetches
// (e.g. nginx returning 502/503/504 while the single-writer realm server is
// momentarily stalled under reindex load — see CS-10820). Kept private so
// the retry policy can't be mutated at runtime; consumers test membership
// via `isRetryableStatus`.
const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([502, 503, 504]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

// Backoff ladder (ms). The first attempt has no delay; subsequent retry
// attempts wait DEFAULT_TRANSIENT_RETRY_DELAYS_MS[i - 1] before firing. The
// array length determines the total attempt budget (initial + retries).
// Worst-case added latency on persistent 5xx: ~1.3s (100 + 300 + 900 ms).
export const DEFAULT_TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [
  100, 300, 900,
] as const;

// Retry a fetch-like call on transient upstream 5xx responses with a short
// backoff. Non-retryable statuses (including 500) and 2xx responses surface
// immediately; only the status codes in RETRYABLE_STATUS_CODES trigger a
// retry. Note on thrown errors: Loader's own `_fetch` converts network
// failures into a synthetic 500 Response (see _fetch below), so in practice
// network failures arrive here as non-retryable 500 responses rather than
// as thrown exceptions. A thrown error from `doFetch` still propagates
// without retry, but that path is only hit by alternate callers.
//
// The `dispose` option lets the caller release resources (e.g. cancel an
// unread Response body) on each response that's about to be discarded due
// to retry. Without it, `fetch` implementations that require body disposal
// for connection reuse (notably Node's undici) can accumulate unread bodies
// under repeated transient failures and tie up sockets.
export async function fetchWithTransientRetry<R extends { status: number }>(
  doFetch: () => Promise<R>,
  options: {
    delaysMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (info: {
      attempt: number;
      maxAttempts: number;
      status: number;
      delayMs: number;
    }) => void;
    dispose?: (response: R) => void | Promise<void>;
  } = {},
): Promise<R> {
  let delaysMs = options.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  let sleep = options.sleep ?? defaultSleep;
  let maxAttempts = delaysMs.length + 1;
  let response: R | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    response = await doFetch();
    if (!isRetryableStatus(response.status) || attempt === maxAttempts) {
      return response;
    }
    let delayMs = delaysMs[attempt - 1];
    options.onRetry?.({
      attempt,
      maxAttempts,
      status: response.status,
      delayMs,
    });
    if (options.dispose) {
      try {
        await options.dispose(response);
      } catch {
        // Best-effort: never let a disposal failure mask the underlying
        // transient error we were about to retry past.
      }
    }
    await sleep(delayMs);
  }
  // Unreachable: the loop either returns inside on a non-retryable status or
  // on the final attempt. Present to satisfy TS control-flow analysis.
  return response!;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let nonce = 0;

declare global {
  // The Loader that evaluated the module (ADR 010 §1.4.1). A base module
  // compiled into the host bundle reads the host's current Loader here: the
  // host's build compiles the read to the global its loader service keeps it
  // in (bundled-module-loader.ts).
  interface ImportMeta {
    loader: Loader;
  }
}

export class Loader {
  nonce = nonce++; // the nonce is a useful debugging tool that let's us compare loaders
  private log = logger('loader');
  private modules = new Map<string, Module>();

  private moduleShims = new Map<string, Record<string, any>>();
  private moduleCanonicalURLs = new Map<string, string>();
  // Cache the flattened dependency sets for evaluated modules. Once a module is
  // evaluated its consumedModules never change, so the result of
  // collectKnownModuleDependencies is stable and can be reused across repeated
  // loader.import() calls (e.g. when deserializing 22 cards of the same type).
  private knownDepsCache = new Map<string, Set<string>>();
  // Module identifier → the key it is tracked under (see trackingKey).
  private trackingKeyCache = new Map<string, string>();

  private fetchImplementation: Fetch;
  private resolveImport: (moduleIdentifier: string) => string;
  private virtualNetwork: VirtualNetwork | undefined;
  // Unsubscribe for the realm-mapping-change listener registered below. The
  // VirtualNetwork outlives any single loader (LoaderService replaces the
  // loader on every module edit / session boundary), so a loader that isn't
  // unsubscribed when it's discarded stays pinned — along with its whole
  // module cache — by the listener the network still holds. `dispose()`
  // releases it; the owner calls that before dropping the loader.
  private unsubscribeMappingChange: (() => void) | undefined;
  // When the host runs inside a prerender, `setTimeout` is suppressed by
  // the render-timer-stub so the default sleep used by
  // `fetchWithTransientRetry` would never resolve and a transient 5xx on
  // a dep fetch would hang the render until the prerender timeout. The
  // host injects a sleep that goes through the native (unblocked)
  // setTimeout so the retry actually fires.
  private retrySleep: ((ms: number) => Promise<void>) | undefined;

  constructor(
    fetch: Fetch,
    resolveImport?: (moduleIdentifier: string) => string,
    options?: {
      retrySleep?: (ms: number) => Promise<void>;
      virtualNetwork?: VirtualNetwork;
    },
  ) {
    this.fetchImplementation = fetch;
    this.resolveImport =
      resolveImport ?? ((moduleIdentifier) => moduleIdentifier);
    this.retrySleep = options?.retrySleep;
    this.virtualNetwork = options?.virtualNetwork;
    // Module caches are keyed by canonical RRI form (see moduleCacheKey), whose
    // relationship to a real URL is only stable between realm-mapping changes.
    // Discard the RRI-keyed caches whenever a mapping is added or removed so an
    // entry can't outlive the spelling it was keyed under.
    this.unsubscribeMappingChange = this.virtualNetwork?.onMappingChange(() => {
      this.modules.clear();
      this.moduleCanonicalURLs.clear();
      this.knownDepsCache.clear();
      this.trackingKeyCache.clear();
    });
  }

  // Release the realm-mapping-change subscription so this loader can be
  // garbage-collected once discarded. Only detaches the listener — the caches
  // are left intact because a discarded loader may still be draining in-flight
  // imports, and once nothing references it the maps are collected wholesale.
  dispose() {
    this.unsubscribeMappingChange?.();
    this.unsubscribeMappingChange = undefined;
  }

  getVirtualNetwork(): VirtualNetwork | undefined {
    return this.virtualNetwork;
  }

  static cloneLoader(loader: Loader): Loader {
    let clone = new Loader(loader.fetchImplementation, loader.resolveImport, {
      retrySleep: loader.retrySleep,
      virtualNetwork: loader.virtualNetwork,
    });
    for (let [moduleIdentifier, module] of loader.moduleShims) {
      clone.shimModule(moduleIdentifier, module);
    }
    return clone;
  }

  get fetch() {
    return this.fetchImplementation;
  }

  // CS-10872: diagnostic accessor — module URLs currently in the
  // 'fetching' state. Used by the prerender server to populate a
  // Render-timeout error document with "what the loader was waiting
  // on". Returns [] when the loader is quiescent. Intentionally read-
  // only; do not use for control flow.
  //
  // Note: we iterate the modules map but return each FetchingModule's
  // stored `originalURL`, not the trimmed map key. The cache keys have
  // executable extensions stripped (see `trimModuleIdentifier`), so a
  // naive key read would conflate `.gts` / `.ts` / `.js` siblings and
  // surface unresolvable identifiers in the timeout diagnostics.
  get inFlightModuleImports(): string[] {
    let urls: string[] = [];
    for (let mod of this.modules.values()) {
      if (mod.state === 'fetching') {
        urls.push(mod.originalURL);
      }
    }
    return urls;
  }

  // CS-10872: module-evaluation instrumentation. Each `evaluate()`
  // call synchronously runs `module.implementation(...)`, which is
  // where Glimmer template compilation and other sync work lives.
  // When the main thread is blocked inside that call nothing async
  // can run — so we set a breadcrumb *before* the call (so any
  // post-stall diagnostic read names the stuck module) and keep a
  // bounded top-N history of the worst evaluations (so fan-out of
  // many cheap-but-not-free compiles becomes visible as a sum).
  #currentlyEvaluatingModule: string | null = null;
  #moduleEvaluationHistory: Array<{ url: string; ms: number }> = [];
  static #MAX_MODULE_EVAL_HISTORY = 30;
  // Monotonic totals over this loader's whole life. The history above is the
  // slowest N and is therefore SATURABLE: one cold card can fill every slot,
  // after which a later card's modest evaluations are dropped on insert. A
  // caller attributing evaluations to one render by diffing the history
  // across it then sees nothing and cannot tell "evaluated nothing" from
  // "evaluated a dozen modules that all lost to an earlier card's". These
  // counters can't be evicted, so their delta answers that.
  #moduleEvaluationCount = 0;
  #moduleEvaluationTotalMs = 0;
  // The most recent evaluations in the order they ran, whatever they cost.
  // The slowest-N history drops a cheap evaluation, so a reader whose count
  // delta is small reads the identifiers from here instead: with the count
  // before and after, the last `delta` entries are exactly what ran between.
  #lastModuleEvaluations: string[] = [];
  static #MAX_LAST_MODULE_EVALUATIONS = 10;
  // Every module evaluated so far, keyed as `moduleCacheKey` keys them, and
  // how many of this loader's evaluations were of a module already in it. A
  // loader starts with a set of its own; a host shares one set among all the
  // loaders it creates over a page's life, so the set covers the page. An
  // evaluation of a module already in the set is paid again, whether a loader
  // was replaced or a loader dropped the module and loaded it once more; any
  // other evaluation is the module's first on the page, which a newly opened
  // page pays for every module it renders.
  #evaluatedModules: Set<string> = new Set();
  #moduleReEvaluationCount = 0;
  get currentlyEvaluatingModule(): string | null {
    return this.#currentlyEvaluatingModule;
  }
  get recentModuleEvaluations(): Array<{ url: string; ms: number }> {
    return [...this.#moduleEvaluationHistory];
  }
  get moduleEvaluationTotals(): {
    count: number;
    totalMs: number;
    reEvaluationCount: number;
  } {
    return {
      count: this.#moduleEvaluationCount,
      totalMs: this.#moduleEvaluationTotalMs,
      reEvaluationCount: this.#moduleReEvaluationCount,
    };
  }
  // Shares the set of evaluated modules with other loaders, so this loader's
  // evaluations count as repeats of what any of them evaluated. Set before
  // the loader evaluates anything.
  set sharedEvaluatedModules(keys: Set<string>) {
    this.#evaluatedModules = keys;
  }
  // The identifiers of the last `count` evaluations, oldest first, or
  // undefined when more than that have run since a reader's snapshot than are
  // kept.
  lastModuleEvaluations(count: number): string[] | undefined {
    if (count > this.#lastModuleEvaluations.length) {
      return undefined;
    }
    return count === 0 ? [] : this.#lastModuleEvaluations.slice(-count);
  }
  private recordModuleEvaluation(url: string, ms: number): void {
    this.#moduleEvaluationCount++;
    this.#moduleEvaluationTotalMs += ms;
    let key = this.moduleCacheKey(url);
    if (this.#evaluatedModules.has(key)) {
      this.#moduleReEvaluationCount++;
    } else {
      this.#evaluatedModules.add(key);
    }
    this.#lastModuleEvaluations.push(url);
    if (
      this.#lastModuleEvaluations.length > Loader.#MAX_LAST_MODULE_EVALUATIONS
    ) {
      this.#lastModuleEvaluations.shift();
    }
    let hist = this.#moduleEvaluationHistory;
    hist.push({ url, ms });
    // Keep only the slowest N. Sort desc by ms and truncate.
    if (hist.length > Loader.#MAX_MODULE_EVAL_HISTORY) {
      hist.sort((a, b) => b.ms - a.ms);
      hist.length = Loader.#MAX_MODULE_EVAL_HISTORY;
    }
  }

  shimModule(moduleIdentifier: string, module: Record<string, any>) {
    moduleIdentifier = this.resolveImport(moduleIdentifier);
    this.setCanonicalModuleURL(moduleIdentifier, moduleIdentifier);

    this.moduleShims.set(moduleIdentifier, module);

    this.setModule(moduleIdentifier, {
      state: 'evaluated',
      moduleInstance: module,
      consumedModules: new Set(),
    });
  }

  // The modules a cached module imports, in whatever state it is in. The
  // registered states carry their dependency list; the states past them carry
  // it as `consumedModules`. A module still fetching has named nothing yet.
  private directModuleDependencies(module: Module): string[] {
    switch (module.state) {
      case 'evaluated':
      case 'preparing':
      case 'broken':
        return [...module.consumedModules];
      case 'registered':
        return module.dependencyList.flatMap((entry) =>
          entry.type === 'dep' ? [entry.moduleURL.href] : [],
        );
      case 'registered-completing-deps':
      case 'registered-with-deps':
        return module.dependencies.flatMap((entry) =>
          entry.type === 'dep' || entry.type === 'completing-dep'
            ? [entry.moduleURL.href]
            : [],
        );
      case 'fetching':
        return [];
      default:
        throw assertNever(module);
    }
  }

  // Returns the transitive consumed modules of `moduleIdentifier` in
  // canonical identifier form: the registered realm-prefix (RRI) spelling
  // (e.g. `@cardstack/base/card-api`) when the virtual network has a matching
  // prefix mapping, otherwise the module URL. Accepts either spelling as
  // input. Callers that need a fetchable URL resolve via the virtual network
  // at the network boundary.
  async getConsumedModules(moduleIdentifier: string): Promise<string[]> {
    // Normalize to resolved URL href so that prefix-form identifiers
    // (e.g. @cardstack/catalog/...) and their resolved URL equivalents
    // are treated as the same module for cycle detection and self-exclusion.
    // The walk is Set-based and resolves each identifier once: this runs per
    // module across large dependency graphs, so an array-scan accumulator or
    // a per-identifier URL construction multiplies into real render time.
    let resolveHref = (id: string) =>
      this.virtualNetwork
        ? this.virtualNetwork.toURLHref(id)
        : new URL(id).href;
    let visited = new Set<string>();
    // `terminal` marks an identifier reached from a shim's declared
    // dependencies. The loader does not hold it and importing it would fetch
    // what the shim's own bundle already carries, so it is recorded and not
    // descended into.
    let walk = async (
      id: string,
      href: string,
      terminal = false,
    ): Promise<void> => {
      if (visited.has(href)) {
        return;
      }
      visited.add(href);
      if (terminal) {
        return;
      }

      let module = this.getModule(href);
      if (!module || module.state === 'fetching') {
        // we haven't yet tried importing the module or we are still in the
        // process of importing the module
        try {
          await this.import<Record<string, any>>(id);
        } catch (err: any) {
          this.log.warn(
            `encountered an error trying to load the module ${id}. The consumedModule result includes all the known consumed modules including the module that caused the error: ${err.message}`,
          );
        }
        module = this.getModule(href);
      }
      // Every state a module can be holding past `fetching` names the modules
      // it imports — the registered states in their dependency list, the states
      // past them in `consumedModules` — so every one of them has edges to
      // descend. Stopping at the two terminal states instead would truncate the
      // walk at exactly the modules an import failure leaves behind: a module
      // whose own import threw is `broken` and reports its edges, but the
      // siblings that import threw *past* are stranded in a registered state,
      // and dropping their subtrees is what leaves a failed module indexed
      // without the dependency that broke it. Editing that dependency would
      // then never invalidate it. `directModuleDependencies` reads the same
      // per-state shapes `collectKnownModuleDependencies` does, so the two
      // walks describe one loader the same way at any instant.
      if (module) {
        let shimmed = module.state === 'evaluated' && module.shimmed === true;
        for (let consumedModule of this.directModuleDependencies(module)) {
          await walk(consumedModule, resolveHref(consumedModule), shimmed);
        }
      }
    };
    let initialHref = resolveHref(moduleIdentifier);
    await walk(moduleIdentifier, initialHref);
    // you can't consume yourself
    visited.delete(initialHref);
    return this.canonicalizeIdentifiers(
      visited,
      this.canonicalIdentifier(initialHref),
    );
  }

  async import<T extends object>(
    moduleIdentifier: string,
    dependencyTrackingContext?: RuntimeDependencyTrackingContext,
  ): Promise<T> {
    moduleIdentifier = this.resolveImport(moduleIdentifier);
    let resolvedModule = new URL(moduleIdentifier);
    let resolvedModuleIdentifier = resolvedModule.href;
    if (!this.moduleShims.has(resolvedModuleIdentifier)) {
      // Tracked under the form the index names this module's realm by, so a
      // module reached by any of its spellings is one node rather than several.
      trackRuntimeModuleDependency(
        this.trackingKey(resolvedModuleIdentifier),
        dependencyTrackingContext,
      );
    }

    // `advanceToState` re-reads the module map after each of its own awaits,
    // but this read happens after it has resolved. A cache discard landing in
    // between leaves nothing to return, so advance the replacement rather than
    // reporting the state the discard produced as a bug.
    for (;;) {
      await this.advanceToState(resolvedModule, 'evaluated');
      this.trackKnownModuleDependencies(
        resolvedModuleIdentifier,
        dependencyTrackingContext,
      );
      let module = this.getModule(resolvedModuleIdentifier);
      switch (module?.state) {
        case 'evaluated':
        case 'preparing':
          return module.moduleInstance as T;
        case 'broken':
          throw module.exception;
      }
    }
  }

  isModuleLoaded(moduleIdentifier: string): boolean {
    try {
      moduleIdentifier = this.resolveImport(moduleIdentifier);
      let resolvedModuleIdentifier = new URL(moduleIdentifier).href;
      return this.getModule(resolvedModuleIdentifier) !== undefined;
    } catch (e) {
      if (e instanceof TypeError) {
        return false;
      }
      throw e;
    }
  }

  // The key this loader files a module identifier under, resolved the way
  // `isModuleLoaded` resolves it. A caller that has to answer "was this module
  // loaded?" about a loader that no longer exists can compare a snapshot of
  // `loadedModuleKeys` against this. Returns undefined for an identifier that
  // does not resolve to a URL, which is never a key any loader holds.
  moduleKey(moduleIdentifier: string): string | undefined {
    try {
      return this.moduleCacheKey(
        new URL(this.resolveImport(moduleIdentifier)).href,
      );
    } catch (e) {
      if (e instanceof TypeError) {
        return undefined;
      }
      throw e;
    }
  }

  // Every module this loader has loaded, in the key form `moduleKey` returns.
  get loadedModuleKeys(): string[] {
    return [...this.modules.keys()];
  }

  // Where this loader got a module from, in the spelling it recorded: for a
  // fetched module the resolved URL, extension included, which the
  // extensionless and alias forms of the same identifier do not carry. A
  // caller holding something this loader exported can ask where it came from
  // without going back to the network. Undefined for a module this loader has
  // not loaded. Not always a URL — `shimModule` records a shim under the
  // identifier it was registered with, so a bare specifier comes back as
  // itself; callers that need a URL must parse defensively.
  canonicalURLFor(moduleIdentifier: string): string | undefined {
    try {
      return this.getCanonicalModuleURL(this.resolveImport(moduleIdentifier));
    } catch (e) {
      if (e instanceof TypeError) {
        return undefined;
      }
      throw e;
    }
  }

  // Synchronous sibling of `getConsumedModules` limited to modules already
  // known to this loader. Output is in the same canonical identifier form:
  // realm-prefix (RRI) spelling where a prefix mapping is registered,
  // module URL otherwise.
  getKnownConsumedModules(moduleIdentifier: string): string[] {
    let resolvedModuleIdentifier = this.resolveImport(moduleIdentifier);
    let knownDependencies = this.collectKnownModuleDependencies(
      resolvedModuleIdentifier,
    );
    // Copy rather than delete from the cached Set to avoid mutating it
    return this.canonicalizeIdentifiers(
      knownDependencies,
      this.canonicalIdentifier(resolvedModuleIdentifier),
    );
  }

  // Canonical form for module identifiers that flow out of the loader
  // (dependency lists): the registered realm-prefix (RRI)
  // spelling when the virtual network has a matching mapping, otherwise the
  // identifier unchanged. Resolving back to a fetchable URL is the virtual
  // network's job at the network boundary.
  private canonicalIdentifier(moduleIdentifier: string): string {
    return this.virtualNetwork
      ? this.virtualNetwork.unresolveURL(moduleIdentifier)
      : moduleIdentifier;
  }

  // Map a set of module identifiers to canonical form, deduped (distinct
  // spellings of one module — a real URL and its virtual alias — collapse to
  // one canonical identifier) and with the module itself excluded: a module
  // doesn't consume itself, and the canonical comparison catches self
  // references under any spelling.
  private canonicalizeIdentifiers(
    identifiers: Iterable<string>,
    selfCanonical: string,
  ): string[] {
    let seen = new Set<string>();
    let result: string[] = [];
    for (let identifier of identifiers) {
      let canonical = this.canonicalIdentifier(identifier);
      if (canonical === selfCanonical || seen.has(canonical)) {
        continue;
      }
      seen.add(canonical);
      result.push(canonical);
    }
    return result;
  }

  private trackKnownModuleDependencies(
    rootModuleIdentifier: string,
    dependencyTrackingContext?: RuntimeDependencyTrackingContext,
  ): void {
    // This walk repeats on every import() of the same module (e.g. when
    // deserializing many cards of one type) yet records the identical node set
    // each time; the probe collapses repeats to one Set lookup. Scoped apart
    // from the relationship walk because this one excludes shimmed modules, so
    // the two record slightly different node sets.
    if (
      !shouldTrackRuntimeModuleGraph(
        'import',
        rootModuleIdentifier,
        dependencyTrackingContext,
      )
    ) {
      return;
    }
    for (let moduleIdentifier of this.collectKnownModuleDependencies(
      rootModuleIdentifier,
    )) {
      if (!this.moduleShims.has(moduleIdentifier)) {
        trackRuntimeModuleDependency(
          this.trackingKey(moduleIdentifier),
          dependencyTrackingContext,
        );
      }
    }
  }

  private collectKnownModuleDependencies(
    rootModuleIdentifier: string,
  ): Set<string> {
    let cached = this.knownDepsCache.get(rootModuleIdentifier);
    if (cached) {
      return cached;
    }

    let pending = [rootModuleIdentifier];
    let visited = new Set<string>();
    // A walk that reached a module whose dependencies this loader does not know
    // yet — one it does not hold at all, or one still fetching — saw only part
    // of the graph. Memoizing that would outlive the gap: the cache is
    // consulted before the module map and nothing clears it when a module
    // registers, so a set collected during the gap would still be answered
    // afterwards. Every other state names its dependencies, `broken` included:
    // a module that failed before it could name any has none to know, and it
    // cannot gain any without an invalidation, which clears this cache.
    let complete = true;

    while (pending.length > 0) {
      let moduleIdentifier = pending.pop()!;
      if (visited.has(moduleIdentifier)) {
        continue;
      }
      visited.add(moduleIdentifier);

      // If we already computed the full dep set for this subtree, merge it
      // in and skip traversing its children.
      let cachedSubtree = this.knownDepsCache.get(moduleIdentifier);
      if (cachedSubtree) {
        for (let dep of cachedSubtree) {
          visited.add(dep);
        }
        continue;
      }

      let module = this.getModule(moduleIdentifier);
      if (!module) {
        complete = false;
        continue;
      }

      // Which entries of which state count as an edge is `directModuleDependencies`'s
      // to answer, so this walk and `getConsumedModules` cannot come to disagree
      // about what a module imports — they answer the same question and are
      // asserted against each other. Completeness is the one thing this walk
      // needs on top: a module still fetching has named nothing yet, so a set
      // collected over it is partial and must not be memoized.
      if (module.state === 'fetching') {
        complete = false;
      }
      let dependencies = this.directModuleDependencies(module);
      if (module.state === 'evaluated' && module.shimmed) {
        // Declared, not observed: this loader will never hold any of them, so
        // descending would find a gap that is not one and give up memoizing a
        // set that is already whole.
        for (let dependency of dependencies) {
          visited.add(dependency);
        }
        continue;
      }
      for (let dependency of dependencies) {
        pending.push(dependency);
      }
    }

    if (complete) {
      this.knownDepsCache.set(rootModuleIdentifier, visited);
    }
    return visited;
  }

  private async advanceToState(
    resolvedURL: URL,
    targetState:
      | 'registered-completing-deps'
      | 'registered-with-deps'
      | 'evaluated',
    // The modules whose own advance to each state is in flight further up this
    // recursion, so a dep that lands back on one of them is a cycle edge rather
    // than work to do. Held as cache keys, the same form `getModule` looks a
    // module up under, so an ancestor reached by a different spelling of itself
    // — extensionless against `.js`, an alias against the real URL — is still
    // recognized as the ancestor it is.
    stack: {
      'registered-completing-deps': string[];
      'registered-with-deps': string[];
    } = {
      'registered-completing-deps': [],
      'registered-with-deps': [],
    },
  ): Promise<void> {
    for (;;) {
      let module = this.getModule(resolvedURL.href);
      this.log.trace(
        `advance ${resolvedURL.href} to '${targetState}' current state is '${module?.state}'`,
      );

      outer_switch: switch (module?.state) {
        case undefined:
          await this.fetchModule(resolvedURL);
          break;
        case 'fetching':
          await module.deferred.promise;
          break;
        case 'registered': {
          let maybeReadyDeps: EvaluatableDep[] = [];
          for (let entry of module.dependencyList) {
            if (entry.type === '__import_meta__' || entry.type === 'exports') {
              maybeReadyDeps.push(entry);
              continue;
            }
            let depModule = this.getModule(entry.moduleURL.href);
            if (!isEvaluatable(depModule)) {
              // A dep short of evaluatable is either a cycle edge back into a
              // walk already in flight, or work to do. Being on the stack is
              // not enough to make it the former: an ancestor is only safe to
              // record and leave to its own walk once it has registered, because
              // registering is what gives it a dependency list of its own. An
              // ancestor with no entry — or one still fetching, its caches
              // discarded by a realm-mapping change while this walk was
              // suspended — has named nothing yet, so it is work like any other
              // dep, and re-entering the state machine is what re-establishes
              // it.
              //
              // What bounds that recursion is the cache clear itself, not the
              // graph. A clear landing inside the re-fetch trips the generation
              // check in `fetchModule`, which abandons the response without
              // registering, so the level retries and finds the ancestor gone
              // again — one extra level per clear that lands inside a single
              // walk, and one more unit of work for every level, since each
              // copies and rescans the stack. Only adding or removing a realm
              // mapping fires a clear, and the processes that hold a loader map
              // their realms before constructing one, so a walk normally spans
              // zero of them; a walk racing an unbounded stream of them
              // descends without a bound.
              if (
                isRegistered(depModule) &&
                stack['registered-completing-deps'].includes(
                  this.moduleCacheKey(entry.moduleURL.href),
                )
              ) {
                maybeReadyDeps.push({
                  type: 'completing-dep',
                  moduleURL: entry.moduleURL,
                });
              } else {
                // we always only await the first dep that actually needs work and
                // then break back to the top-level state machine, so that we'll
                // be working from the latest state.
                await this.advanceToState(
                  entry.moduleURL,
                  'registered-completing-deps',
                  {
                    ...stack,
                    ...{
                      'registered-completing-deps': [
                        ...stack['registered-completing-deps'],
                        this.moduleCacheKey(resolvedURL.href),
                      ],
                    },
                  },
                );
                break outer_switch;
              }
            } else if (depModule.state === 'registered-completing-deps') {
              maybeReadyDeps.push({
                type: 'completing-dep',
                moduleURL: entry.moduleURL,
              });
            } else {
              maybeReadyDeps.push({
                type: 'dep',
                moduleURL: entry.moduleURL,
              });
            }
          }
          this.assertEveryDepRecorded(
            resolvedURL.href,
            maybeReadyDeps,
            module.dependencyList,
          );
          this.setModule(resolvedURL.href, {
            state: 'registered-completing-deps',
            implementation: module.implementation,
            dependencies: maybeReadyDeps,
          });
          break;
        }

        case 'registered-completing-deps': {
          if (targetState === 'registered-completing-deps') {
            return;
          }
          // at this point everything is ready, we just need to transition the
          // module states
          let readyDeps: EvaluatableDep[] = [];
          for (let entry of module.dependencies) {
            if (entry.type === '__import_meta__' || entry.type === 'exports') {
              readyDeps.push(entry);
              continue;
            }
            let depModule = this.getModule(entry.moduleURL.href);
            if (entry.type === 'dep') {
              readyDeps.push({
                type: 'dep',
                moduleURL: entry.moduleURL,
              });
              continue;
            }
            switch (depModule?.state) {
              case undefined:
              case 'fetching':
              case 'registered': {
                // A `completing-dep` is recorded while the task completing it
                // is still on its own recursion stack. A concurrent import
                // root can reach this transition while that task is suspended
                // at an await, so finding the dep not-yet-completed is a real
                // interleaving, not a broken invariant. State transitions are
                // monotonic and re-entrant, so do the pending work here and
                // re-enter the state machine rather than asserting some other
                // task already did it.
                await this.advanceToState(
                  entry.moduleURL,
                  'registered-completing-deps',
                  {
                    ...stack,
                    ...{
                      'registered-completing-deps': [
                        ...stack['registered-completing-deps'],
                        this.moduleCacheKey(resolvedURL.href),
                      ],
                    },
                  },
                );
                break outer_switch;
              }
              case 'registered-completing-deps': {
                if (
                  !stack['registered-with-deps'].includes(
                    this.moduleCacheKey(entry.moduleURL.href),
                  )
                ) {
                  await this.advanceToState(
                    entry.moduleURL,
                    'registered-with-deps',
                    {
                      ...stack,
                      ...{
                        'registered-with-deps': [
                          ...stack['registered-with-deps'],
                          this.moduleCacheKey(resolvedURL.href),
                        ],
                      },
                    },
                  );
                  break outer_switch;
                } else {
                  // A dep already being advanced to 'registered-with-deps'
                  // further up this recursion is a cycle edge: the walk holding
                  // it cannot finish until this one returns, so recursing into
                  // it would not terminate, and it is recorded rather than
                  // waited for.
                  //
                  // Which of the two types it is recorded as is documentary at
                  // this state and nothing more. Every reader of a
                  // 'registered-with-deps' module's dependency list — `evaluate`,
                  // `directModuleDependencies`, `findIncompleteDependency` —
                  // accepts both alike; the one place that branches on `dep`
                  // reads the previous state's list, not this one. So this
                  // records what is true, that the dep is still completing, but
                  // nothing downstream is stopped by it: what actually keeps a
                  // module from binding a dep that never finished is
                  // `findIncompleteDependency` below. Removing that check does
                  // not become safe by leaving this type in place.
                  readyDeps.push({
                    type: 'completing-dep',
                    moduleURL: entry.moduleURL,
                  });
                }
                break;
              }
              default:
                readyDeps.push({
                  type: 'dep',
                  moduleURL: entry.moduleURL,
                });
            }
          }
          this.assertEveryDepRecorded(
            resolvedURL.href,
            readyDeps,
            module.dependencies,
          );
          this.setModule(resolvedURL.href, {
            state: 'registered-with-deps',
            implementation: module.implementation,
            dependencies: readyDeps,
          });
          break;
        }

        case 'registered-with-deps': {
          if (targetState === 'registered-with-deps') {
            return;
          }
          // `evaluate` descends the whole dependency closure in one synchronous
          // pass, so every module in it has to be past 'registered' before the
          // first factory runs; finding one that is not, it can only throw, and
          // the module it was evaluating is cached `broken` for the life of the
          // loader. Reaching 'registered-with-deps' does not establish that on
          // its own: a cycle completes one participant at a time, and each is
          // committed holding cycle edges whose targets are still completing.
          // A single walk closes that gap before returning, but the module is
          // in the map the whole time, so a concurrent import root that resumes
          // mid-cycle finds it in a state that normally licenses evaluation.
          // Advancing what the closure is still missing is what makes it true.
          //
          // Absent a cache clear that converges: each pass leaves one more
          // module past 'registered' and nothing walks it back. A realm-mapping
          // change discards the module caches, which is what takes a state
          // backwards, and costs another pass round this loop the same way it
          // costs the 'registered' arm above another level of recursion — the
          // bound is the clear rate rather than the graph. A clear landing on
          // every fetch never reaches here at all: the walk stalls in
          // `case undefined` re-fetching a module that is discarded again
          // before it can register.
          let incompleteDependency = this.findIncompleteDependency(
            resolvedURL.href,
          );
          if (incompleteDependency) {
            await this.advanceToState(
              incompleteDependency,
              'registered-completing-deps',
              {
                ...stack,
                ...{
                  'registered-completing-deps': [
                    ...stack['registered-completing-deps'],
                    this.moduleCacheKey(resolvedURL.href),
                  ],
                },
              },
            );
            break;
          }
          this.evaluate(resolvedURL.href, module);
          break;
        }
        case 'broken':
          return;
        case 'evaluated':
        case 'preparing':
          return;
        default:
          throw assertNever(module);
      }
    }
  }

  // Some module in `moduleIdentifier`'s dependency closure that `evaluate`
  // would refuse, or undefined when the closure is ready. Which one is not
  // defined: the traversal is depth-first over a stack, so it reaches siblings
  // in the reverse of the order `evaluate` binds them. Nothing depends on that
  // — the caller advances whatever comes back and re-enters, so any incomplete
  // module in the closure is an equally good answer and the loop is what makes
  // the search exhaustive.
  //
  // Where it stops is load-bearing, and matches `evaluate`: a module already
  // evaluated, preparing, or broken is answered from its own entry without its
  // dependencies being read, so what lies beyond one cannot fail this pass
  // either.
  //
  // Scoped to one module's closure rather than memoized across the loader
  // because completeness is a property of an instant: a module reached through
  // a cycle mid-completion is incomplete now and complete a moment later, and a
  // remembered answer would outlive the state it described. The walk is bounded
  // by the states it descends through, which a module leaves permanently, so
  // the cost falls away as the graph evaluates rather than repeating per
  // import.
  private findIncompleteDependency(moduleIdentifier: string): URL | undefined {
    let seen = new Set<string>();
    let pending: URL[] = [];
    // Only the registered states hold a dependency list to descend. The states
    // past them are where `evaluate` stops reading, and a module short of them
    // is the answer rather than something to descend into.
    let pushDependencies = (module: Module | undefined) => {
      if (
        module?.state === 'registered-completing-deps' ||
        module?.state === 'registered-with-deps'
      ) {
        for (let entry of module.dependencies) {
          if (entry.type === 'dep' || entry.type === 'completing-dep') {
            pending.push(entry.moduleURL);
          }
        }
      }
    };
    pushDependencies(this.getModule(moduleIdentifier));
    while (pending.length > 0) {
      let moduleURL = pending.pop()!;
      // Keyed the way `getModule` files a module, so a module reached by a
      // second spelling of itself is recognized as one already seen.
      let key = this.moduleCacheKey(moduleURL.href);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      let module = this.getModule(moduleURL.href);
      if (!isEvaluatable(module)) {
        return moduleURL;
      }
      pushDependencies(module);
    }
    return undefined;
  }

  // `evaluate` binds a module's factory arguments positionally from the
  // dependency list the registered-state transitions build, so a list that
  // comes out shorter than the one the module declared does not fail where the
  // entry was lost: the arguments after the gap shift down, and the factory is
  // handed either the wrong module or nothing at all. Both transitions rebuild
  // the list entry by entry and reach the commit only by running the loop to
  // completion — every path that has work to do leaves through
  // `break outer_switch` with nothing committed — so a length mismatch is a
  // dropped edge and can be nothing else. Raising here names the module that
  // dropped it instead of leaving a mis-bound factory to fail somewhere else.
  private assertEveryDepRecorded(
    moduleIdentifier: string,
    recorded: EvaluatableDep[],
    declared: (UnregisteredDep | EvaluatableDep)[],
  ) {
    if (recorded.length !== declared.length) {
      throw new Error(
        `bug: dependency list for ${moduleIdentifier} recorded ${recorded.length} of the ${declared.length} dependencies it declares`,
      );
    }
  }

  private asRequest(
    urlOrRequest: string | URL | Request,
    init?: RequestInit,
  ): Request {
    if (urlOrRequest instanceof Request && !init) {
      return urlOrRequest;
    }
    return new Request(urlOrRequest, init);
  }

  private _fetch = async (
    urlOrRequest: string | URL | Request,
    init?: RequestInit,
  ): Promise<MaybeCachedResponse> => {
    try {
      let request = this.asRequest(urlOrRequest, init);
      // A module shimmed on the virtual network is keyed by the URL its
      // identifier resolves to, and the network's fetch pipeline only answers
      // shims on the fake packages origin. This is the one path that knows a
      // request is for a module (not a card instance that may live at the same
      // realm URL), so the lookup belongs here, ahead of any fetch.
      let shimmedModule =
        this.moduleShims.get(request.url) ??
        (await this.virtualNetwork?.getShimmedModule(request.url));
      if (shimmedModule) {
        let response = new Response();
        (response as any)[Symbol.for('shimmed-module')] = shimmedModule;
        (response as any)[Symbol.for('shimmed-module-deps')] =
          this.virtualNetwork?.getShimmedModuleDeps(request.url) ?? [];
        return response;
      }

      return await cachedFetch(this.fetchImplementation, request);
    } catch (err: any) {
      let url =
        urlOrRequest instanceof Request
          ? urlOrRequest.url
          : String(urlOrRequest);
      // `err.code` is present in Node (undici surfaces ECONNREFUSED /
      // ENOTFOUND / etc.) but absent in browsers — Chromium logs the
      // underlying `net::ERR_*` through its own network-layer channel
      // rather than the JS Error. Include whatever's available so the
      // synthetic Response carries the most specific detail we can get
      // wherever the loader runs.
      let detail = err?.code
        ? `${err.message} (${err.code})`
        : (err?.message ?? String(err));
      this.log.error(
        `fetch failed for ${url}: ${detail}`,
        stringifyErrorForLog(err),
      );

      let synthetic = new Response(`fetch failed for ${url}: ${detail}`, {
        status: 500,
        statusText: detail.slice(0, 200) || 'fetch failed',
      });
      return synthetic;
    }
  };

  // Cache key for the per-module maps: the canonical RRI form. Every spelling
  // of a module — its resolved real URL, the virtual-alias URL, and the RRI
  // prefix — folds to one RRI via `unresolveURL`, so a base module reached by
  // any of them shares one cached module and therefore one class object.
  // Without this collapse the spellings evaluate as distinct modules and
  // `instanceof` / polymorphic-field identity checks across them diverge.
  // Modules with no realm-prefix mapping (user realms, bare package specifiers)
  // are returned unchanged by `unresolveURL`.
  //
  // The RRI→URL relationship is only stable between realm-mapping changes, so
  // the caches keyed here are discarded whenever a mapping is added or removed
  // (see the `onMappingChange` subscription in the constructor).
  private moduleCacheKey(moduleIdentifier: string): string {
    let trimmed = trimModuleIdentifier(moduleIdentifier);
    return this.virtualNetwork
      ? this.virtualNetwork.unresolveURL(trimmed)
      : trimmed;
  }

  // The key a module is recorded under with the dependency tracker: the form
  // the index carries for that module's realm, so a dep here matches the rows
  // invalidation searches.
  //
  // A realm reached through a registered prefix is named by its RRI. A realm
  // that has only a URL mapping — the alias a test or deployment serves it
  // under — is named by that alias, not by the host actually serving it.
  // `unresolveURL` covers the first and leaves the second alone (it maps an
  // alias *to* the real URL, never back), so the alias case needs its own fold.
  // Memoized because the dependency walk re-derives the key for every module in
  // a root's transitive set on every import of that root, and the alias branch
  // below allocates a URL. Keyed by the raw identifier so the trim is memoized
  // too. Discarded with the other mapping-derived caches when a realm mapping
  // changes, since the key it produces is only stable between those changes.
  private trackingKey(moduleIdentifier: string): string {
    let cached = this.trackingKeyCache.get(moduleIdentifier);
    if (cached !== undefined) {
      return cached;
    }
    let key = this.computeTrackingKey(moduleIdentifier);
    this.trackingKeyCache.set(moduleIdentifier, key);
    return key;
  }

  private computeTrackingKey(moduleIdentifier: string): string {
    let trimmed = trimModuleIdentifier(moduleIdentifier);
    if (!this.virtualNetwork) {
      return trimmed;
    }
    let unresolved = this.virtualNetwork.unresolveURL(trimmed);
    if (unresolved !== trimmed) {
      return unresolved;
    }
    try {
      let virtual = this.virtualNetwork.mapURL(trimmed, 'real-to-virtual');
      if (virtual) {
        return virtual.href;
      }
    } catch {
      // Not a parseable URL — a prefix-form identifier, already canonical.
    }
    return trimmed;
  }

  private getModule(moduleIdentifier: string): Module | undefined {
    return this.modules.get(this.moduleCacheKey(moduleIdentifier));
  }

  private setModule(moduleIdentifier: string, module: Module) {
    this.modules.set(this.moduleCacheKey(moduleIdentifier), module);
  }

  private setCanonicalModuleURL(
    moduleIdentifier: string,
    canonicalURL: string,
  ) {
    this.moduleCanonicalURLs.set(
      this.moduleCacheKey(moduleIdentifier),
      canonicalURL,
    );
  }

  private getCanonicalModuleURL(moduleIdentifier: string): string | undefined {
    return this.moduleCanonicalURLs.get(this.moduleCacheKey(moduleIdentifier));
  }

  // The namespace object a module's importers receive (ADR 010 §1.1). Its
  // target is the private instance the module body installs its exports on,
  // so reads go to the live bindings. The traps refuse writes as a native
  // namespace does: `[[Set]]` fails, `[[Delete]]` fails for a property the
  // namespace has, and the prototype is null and cannot be changed.
  // `[[OwnPropertyKeys]]` lists the export names sorted, then the symbols, as
  // native does. `[[DefineOwnProperty]]` always fails. That is stricter than
  // native, which accepts a descriptor matching the current one; doing the
  // same takes the non-configurable data properties a native namespace has,
  // where the transpiler installs configurable getters.
  //
  // A proxy may only report what its target can back, so the
  // `Symbol.toStringTag` of 'Module' is a real property of the target, and
  // `[[IsExtensible]]` reports the target's own extensibility: `evaluate`
  // makes it non-extensible once the module body has installed its exports.
  // An importer in a cycle with the module reads the namespace before that,
  // while it is still extensible.
  private moduleNamespace(privateModuleInstance: object): object {
    return new Proxy(privateModuleInstance, {
      set(_target, prop) {
        throw new TypeError(
          `Failed to set the '${String(
            prop,
          )}' property on 'Module': Cannot assign to read only property '${String(
            prop,
          )}'`,
        );
      },
      defineProperty() {
        return false;
      },
      deleteProperty(target, prop) {
        return !Object.prototype.hasOwnProperty.call(target, prop);
      },
      preventExtensions(target) {
        return !Object.isExtensible(target);
      },
      getPrototypeOf() {
        return null;
      },
      setPrototypeOf(_target, proto) {
        return proto === null;
      },
      // The default sort compares UTF-16 code units, the order the spec gives
      // a namespace's export names.
      ownKeys(target) {
        let keys = Reflect.ownKeys(target);
        return [
          ...keys.filter((key) => typeof key === 'string').sort(),
          ...keys.filter((key) => typeof key === 'symbol'),
        ];
      },
    });
  }

  private async fetchModule(moduleURL: URL): Promise<void> {
    let moduleIdentifier =
      typeof moduleURL === 'string' ? moduleURL : moduleURL.href;

    this.log.debug(
      `loader cache miss for ${moduleURL.href}, fetching this module...`,
    );
    let module = {
      state: 'fetching' as const,
      deferred: new Deferred<void>(),
      originalURL: moduleIdentifier,
    };
    this.setModule(moduleIdentifier, module);

    let loaded:
      | { type: 'source'; source: string; url: string }
      | {
          type: 'shimmed';
          module: Record<string, unknown>;
          url: string;
          deps: string[];
        };

    try {
      loaded = await this.load(moduleURL);
    } catch (exception) {
      // A realm-mapping change may have discarded this fetch while transport
      // was in flight, and a later import may already have installed a
      // replacement. The fetching record is the generation token: a stale
      // failure must not delete or reject the newer generation.
      if (this.getModule(moduleIdentifier) !== module) {
        module.deferred.fulfill();
        return;
      }
      // A failure to OBTAIN the module — a network failure or an error
      // HTTP response — is never cached as `broken`. The modules map keys
      // entries by the extension-trimmed identifier (see
      // `trimModuleIdentifier`): one slot shared by the `.gts` / `.ts` /
      // extensionless spellings of a module. A fetch failure is a property
      // of the requested SPELLING, not of that shared identity — a 404 for
      // `foo.gts` says nothing about `foo`, which may resolve via
      // `foo.ts` — so caching it would poison every sibling import for the
      // lifetime of this loader (definition-cache population probes
      // extension candidates with real fetches, making this a routine
      // occurrence, not an edge case). Likewise a transport-level failure
      // isn't a property of the module at all. Drop the entry so the next
      // `import` re-enters `fetchModule` and refetches; failures of
      // *obtained* source (transpile / evaluate below) are deterministic
      // properties of the module and are the ones cached as `broken`.
      this.modules.delete(this.moduleCacheKey(moduleIdentifier));
      module.deferred.fulfill();
      throw exception;
    }

    // Same generation check for a response that arrives after its fetch was
    // discarded: without it an old response restores its source and
    // dependency edges over the entry that replaced it.
    if (this.getModule(moduleIdentifier) !== module) {
      module.deferred.fulfill();
      return;
    }

    let canonicalURL =
      loaded.url ||
      this.getCanonicalModuleURL(moduleIdentifier) ||
      moduleIdentifier;
    this.setCanonicalModuleURL(moduleIdentifier, canonicalURL);

    if (loaded.type === 'shimmed') {
      this.setModule(moduleIdentifier, {
        state: 'evaluated',
        moduleInstance: loaded.module,
        // A shim has no dependency chain the loader can observe, so what it
        // consumed is whatever its registrar declared. Declared deps are
        // written as the module itself spells them — relative — and are
        // resolved here against the module's own URL, so they read the same as
        // the deps of a module this loader fetched.
        consumedModules: new Set(
          loaded.deps.map((dep) => {
            try {
              return new URL(dep, canonicalURL).href;
            } catch {
              return dep;
            }
          }),
        ),
        shimmed: true,
      });
      module.deferred.fulfill();
      return;
    }

    let src: string;

    try {
      src = transpileAmd(loaded.source, { moduleId: moduleIdentifier });
    } catch (exception) {
      this.setModule(moduleIdentifier, {
        state: 'broken',
        exception,
        consumedModules: new Set(), // we blew up before we could understand what was inside ourselves
      });
      module.deferred.fulfill();
      throw exception;
    }

    let registration: ModuleRegistration;
    let dependencyList: UnregisteredDep[];

    try {
      // Append `sourceURL` so stack traces from inside the eval-ed AMD
      // module name the original module URL instead of `<anonymous>`.
      // Strip any CR/LF from the identifier so a maliciously-crafted
      // module URL can't terminate the comment and inject extra source
      // text into the eval-ed program.
      registration = evaluateModule(src, moduleIdentifier);
      dependencyList = registration.dependencyList.map(
        (depId): UnregisteredDep => {
          if (depId === 'exports') {
            return { type: 'exports' };
          } else if (depId === '__import_meta__') {
            return { type: '__import_meta__' };
          }
          return {
            type: 'dep',
            moduleURL: new URL(
              this.resolveImport(depId),
              new URL(moduleIdentifier),
            ),
          };
        },
      );
    } catch (exception) {
      this.setModule(moduleIdentifier, {
        state: 'broken',
        exception,
        consumedModules: new Set(), // we blew up before we could understand what was inside ourselves
      });
      module.deferred.fulfill();
      throw exception;
    }

    let registeredModule: RegisteredModule = {
      state: 'registered',
      dependencyList,
      implementation: registration.implementation,
    };

    this.setModule(moduleIdentifier, registeredModule);
    module.deferred.fulfill();
    this.prefetchDependencies(registeredModule.dependencyList);
  }

  private evaluate<T>(moduleIdentifier: string, module: EvaluatableModule): T {
    if (module.state === 'broken') {
      throw module.exception;
    }
    if (module.state === 'evaluated' || module.state === 'preparing') {
      return module.moduleInstance as T;
    }

    let privateModuleInstance = Object.create(null);
    // Non-writable, non-enumerable and non-configurable, as on a native
    // module namespace. It lives on the private instance rather than in a
    // proxy trap so that every reflection path (`in`, `Reflect.ownKeys`,
    // `getOwnPropertyDescriptor`) reports it consistently.
    Object.defineProperty(privateModuleInstance, Symbol.toStringTag, {
      value: 'Module',
    });
    let moduleProxy = this.moduleNamespace(privateModuleInstance);
    // Both edge types are imports. A `completing-dep` only records that the
    // dep had not finished completing when this module's dependency list was
    // frozen — a module reached while a concurrent import root is suspended
    // can hold its whole import list that way, cycle edges and ordinary ones
    // alike. This is the last place those edges are written down, because the
    // distinction is dropped as the module leaves the registered states, and
    // both readers of `consumedModules` need every import: the dependency walk
    // so a tracked module records what it imports, and the index so an edit to
    // an imported module invalidates what imported it. This set
    // is also what indexing invalidation fans out over, which is the cost of
    // anything added to it: it holds imports, and nothing that is not one.
    let consumedModules = new Set(
      module.dependencies.flatMap((dep) =>
        dep.type === 'dep' || dep.type === 'completing-dep'
          ? [dep.moduleURL.href]
          : [],
      ),
    );

    this.setModule(moduleIdentifier, {
      state: 'preparing',
      implementation: module.implementation,
      moduleInstance: moduleProxy,
      consumedModules,
    });

    try {
      let dependencies = module.dependencies.map((entry) => {
        switch (entry.type) {
          case 'exports':
            return privateModuleInstance;
          case '__import_meta__': {
            let url =
              this.getCanonicalModuleURL(moduleIdentifier) ?? moduleIdentifier;
            return {
              url,
              loader: this,
              // The URL `import(specifier)` from this module loads (ADR 010
              // §1.2): `loaderPlugin` rewrites `import()` to parse a path-like
              // specifier against `import.meta.url`, and `Loader.import` maps
              // what it is given through `resolveImport`.
              resolve: (specifier: string) =>
                new URL(
                  this.resolveImport(
                    isPathLike(specifier)
                      ? new URL(specifier, url).href
                      : specifier,
                  ),
                ).href,
            };
          }
          case 'completing-dep':
          case 'dep': {
            let depModule = this.getModule(entry.moduleURL.href);
            if (!isEvaluatable(depModule)) {
              throw new Error(
                `Cannot evaluate the module ${entry.moduleURL.href}, it is not evaluatable--it is in state '${depModule?.state}'`,
              );
            }
            return this.evaluate(entry.moduleURL.href, depModule!);
          }
          default:
            throw assertNever(entry);
        }
      });
      // CS-10872: timed + breadcrumbed so a Glimmer-compile-heavy
      // module that blocks the event loop is identifiable after
      // the fact (or mid-stall, if a diagnostic read happens to
      // squeeze in between two evaluate() calls in a fan-out).
      // `performance.now()` isn't universally available in every
      // runtime this code runs in (e.g. older Node test harness);
      // fall back to Date.now() which is always present and still
      // gives ms-accuracy — good enough for "this eval took 40s".
      let previouslyEvaluating = this.#currentlyEvaluatingModule;
      this.#currentlyEvaluatingModule = moduleIdentifier;
      let evalStart =
        typeof performance !== 'undefined' && performance.now
          ? performance.now()
          : Date.now();
      try {
        module.implementation(...dependencies);
      } finally {
        let evalEnd =
          typeof performance !== 'undefined' && performance.now
            ? performance.now()
            : Date.now();
        this.recordModuleEvaluation(
          moduleIdentifier,
          Math.round(evalEnd - evalStart),
        );
        this.#currentlyEvaluatingModule = previouslyEvaluating;
      }
      // The module body has installed every export it has, so the namespace
      // is complete and, like a native one, gains no properties after this.
      Object.preventExtensions(privateModuleInstance);
      this.setModule(moduleIdentifier, {
        state: 'evaluated',
        moduleInstance: moduleProxy,
        consumedModules,
      });
      return moduleProxy as T;
    } catch (exception) {
      this.setModule(moduleIdentifier, {
        state: 'broken',
        exception,
        consumedModules,
      });
      throw exception;
    }
  }

  private async load(moduleURL: URL): Promise<
    | { type: 'source'; source: string; url: string }
    | {
        type: 'shimmed';
        module: Record<string, unknown>;
        url: string;
        deps: string[];
      }
  > {
    let response: MaybeCachedResponse;
    try {
      // Retry transient upstream 5xx responses (502/503/504) with short
      // backoff before surfacing as an error — see CS-10820. Note that
      // _fetch converts network failures into synthetic 500 Responses
      // (see _fetch above), so those failures are non-retryable at this
      // layer and surface below as a CardError rather than reaching this
      // catch as thrown exceptions. The catch here is defensive for any
      // other unexpected throw from the fetch helper itself.
      response = await fetchWithTransientRetry(() => this._fetch(moduleURL), {
        sleep: this.retrySleep,
        onRetry: ({ attempt, maxAttempts, status, delayMs }) => {
          this.log.debug(
            `retrying module fetch for ${moduleURL.href} after status ${status} (attempt ${attempt} of ${maxAttempts}, waiting ${delayMs}ms)`,
          );
        },
        dispose: (discarded) => {
          // Release the unread body so Node's undici (and any fetch impl
          // that gates socket reuse on body consumption) can free the
          // connection before we sleep + retry.
          discarded.body?.cancel?.().catch(() => {
            // best-effort; don't let disposal failures mask the retry path
          });
        },
      });
    } catch (err) {
      this.log.error(
        `fetch failed for ${moduleURL}: ${stringifyErrorForLog(err)}`,
      ); // to aid in debugging, since this exception doesn't include the URL that failed
      // this particular exception might not be worth caching the module in a
      // "broken" state, since the server hosting the module is likely down. it
      // might be a good idea to be able to try again in this case...
      throw err;
    }
    if (!response.ok) {
      let error = await CardError.fromFetchResponse(moduleURL.href, response);
      // Replace the raw S3 AccessDenied XML for a missing boxel icon with a
      // user-actionable message, while preserving everything else the base
      // error carries (status, deps, responseText). The host's browser loader
      // rewrites these failures to a fallback icon module, but the indexing
      // worker's loader has no such middleware, so without this the XML lands
      // in error_doc.message.
      let iconMessage = iconNotFoundMessage(moduleURL.href, response.status);
      if (iconMessage) {
        error.message = iconMessage;
        if (!error.deps?.length) {
          error.deps = [response.url || moduleURL.href];
        }
      }
      throw error;
    }

    let canonicalPath = response.headers.get('X-Boxel-Canonical-Path');
    let canonicalURL = canonicalPath
      ? new URL(canonicalPath, moduleURL).href
      : response.url || moduleURL.href;

    if (Symbol.for('shimmed-module') in response) {
      return {
        type: 'shimmed',
        module: (response as any)[Symbol.for('shimmed-module')],
        url: canonicalURL,
        deps: (response as any)[Symbol.for('shimmed-module-deps')] ?? [],
      };
    }
    let source = await response.text();
    response.cacheResponse?.(source);
    return { type: 'source', source, url: canonicalURL };
  }

  private prefetchDependencies(dependencyList: UnregisteredDep[]) {
    for (let entry of dependencyList) {
      if (entry.type !== 'dep') {
        continue;
      }
      this.prefetchModule(entry.moduleURL);
    }
  }

  private prefetchModule(moduleURL: URL) {
    let module = this.getModule(moduleURL.href);
    if (module) {
      return;
    }

    let maybeFetch = this.fetchModule(moduleURL);
    maybeFetch.catch((error) => {
      this.log.debug(
        `prefetch failed for ${moduleURL.href} (will surface on demand)`,
        error,
      );
    });
  }
}

function assertNever(value: never) {
  throw new Error(`should never happen ${value}`);
}

// Cache and use string operations to avoid expensive URL construction on every
// getModule/setModule call. Module identifiers are always full URL strings so
// we only need to strip executable extensions from the end.
const trimCache = new Map<string, string>();
function trimModuleIdentifier(moduleIdentifier: string): string {
  let cached = trimCache.get(moduleIdentifier);
  if (cached !== undefined) {
    return cached;
  }
  let result = moduleIdentifier;
  for (let ext of executableExtensions) {
    if (moduleIdentifier.endsWith(ext)) {
      result = moduleIdentifier.slice(0, -ext.length);
      break;
    }
  }
  trimCache.set(moduleIdentifier, result);
  return result;
}

type ModuleState = Module['state'];
const stateOrder: {
  [key in ModuleState]: number;
} = {
  fetching: 0,
  registered: 1,
  'registered-completing-deps': 2,
  'registered-with-deps': 3,
  preparing: 4,
  evaluated: 5,
  broken: 6,
};

function isRegistered(
  module: Module | undefined,
): module is
  | EvaluatableModule
  | RegisteredCompletingDepsModule
  | RegisteredModule {
  if (!module) {
    return false;
  }
  return stateOrder[module.state] >= stateOrder['registered'];
}

function isEvaluatable(
  module: Module | undefined,
): module is EvaluatableModule {
  if (!module) {
    return false;
  }
  return stateOrder[module.state] >= stateOrder['registered-completing-deps'];
}
