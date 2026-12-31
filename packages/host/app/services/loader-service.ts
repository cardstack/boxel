import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';

import { isTesting } from '@embroider/macros';
import { tracked } from '@glimmer/tracking';

import type { FetcherMiddlewareHandler } from '@cardstack/runtime-common';
import {
  fetcher,
  maybeHandleScopedCSSRequest,
  authorizationMiddleware,
  clearFetchCache,
  clearInjectedScopedCSS,
  logger,
} from '@cardstack/runtime-common';

import { bundledModuleLoaderGlobal } from '@cardstack/runtime-common/bundled-module-loader';
import { Loader } from '@cardstack/runtime-common/loader';

import config from '@cardstack/host/config/environment';
import { clearKnownFileMetaUrls } from '@cardstack/host/lib/known-file-meta-urls';

import { authErrorEventMiddleware } from '../utils/auth-error-guard';
import { scheduleNativeTimeout } from '../utils/render-timer-stub';

import type NetworkService from './network';
import type RealmService from './realm';
import type RealmInfoService from './realm-info-service';
import type SessionService from './session';

const log = logger('loader-service');

export default class LoaderService extends Service {
  @service declare private realmInfoService: RealmInfoService;
  @service declare private realm: RealmService;
  @service declare private network: NetworkService;
  @service declare private session: SessionService;

  // Every module any of this page's loaders has evaluated. Each loader the
  // service creates shares it, so a loader's evaluations can say which of
  // them are a module evaluated again, as opposed to a module evaluated for
  // the first time on this page. Declared ahead of `loader`, whose
  // initializer reads it.
  #evaluatedOnPage = new Set<string>();

  @tracked public loader = this.makeInstance();
  private resetTime: number | undefined;

  // Modules flushed from the loader because their own source changed. A flush
  // replaces the loader with one that carries no loaded modules, so anything
  // deciding "was this module loaded?" after the flush reads a code change to a
  // live module as a net-new module. The realm index event for that same change
  // always lands after the flush that a local write or an open editor already
  // performed, so the store's rebuild decision has to survive it. The records
  // ride the loader's own lifecycle: a code-change flush adds what the
  // discarded loader held, and any other replacement drops them all — the
  // rebuild that answers the invalidation performs exactly such a replacement
  // on entry, so a record lives from the flush that wrote it to the rebuild
  // that supersedes it. A session boundary drops them too, so a write whose
  // index event never arrived (a logout, a failed indexing pass) cannot leave
  // a record for the next session, which has its own idea of what it loaded.
  private flushedForCodeChange = new Set<string>();

  // How many times `loader` has been replaced, and what asked for the most
  // recent replacement. A replacement discards every evaluated module, so a
  // reader that remembers the count it last saw can tell that the next build
  // starts from an empty graph, and why, even when the replacement came from
  // somewhere that reader never hears from.
  #replacementCount = 0;
  #lastReplacementReason: string | undefined;

  public get replacementCount(): number {
    return this.#replacementCount;
  }

  public get lastReplacementReason(): string | undefined {
    return this.#lastReplacementReason;
  }

  constructor(owner: Owner) {
    super(owner);
    this.session.register(this);
    if (isTesting()) {
      // clears the fetch cache and SSR-injected scoped styles in between tests
      this.resetState();
    }
    registerDestructor(this, () => {
      this.resetState();
      if (this.loader) {
        // Withdrawn as it is disposed, so a bundled module is told no loader
        // is available rather than handed a disposed one and the module graph
        // it holds. A loader already superseded withdraws nothing.
        let published = globalThis as Record<string, unknown>;
        if (published[bundledModuleLoaderGlobal] === this.loader) {
          delete published[bundledModuleLoaderGlobal];
        }
        this.loader.dispose();
      }
    });
  }

  public resetState() {
    this.clearSessionCaches();
  }

  public resetSessionBoundary(reason?: string) {
    this.resetTime = undefined;
    log.debug(`resetting loader for session boundary (${reason ?? ''})`);
    this.clearSessionCaches();
    let previous = this.loader;
    this.replaceLoader(
      previous,
      this.publish(
        previous ? Loader.cloneLoader(previous) : this.makeInstance(),
      ),
      `session boundary (${reason ?? ''})`,
    );
  }

  private replaceLoader(
    previous: Loader | undefined,
    next: Loader,
    reason: string | undefined,
  ) {
    this.loader = next;
    previous?.dispose();
    this.#replacementCount++;
    this.#lastReplacementReason = reason;
  }

  // Whether this module was among those a code change flushed out of the
  // loader. Callers pair this with `loader.isModuleLoaded` — the module counts
  // as loaded if it is loaded now, or was loaded in a loader a code change
  // discarded. Read-only: the records are dropped wholesale when the loader is
  // next replaced for any other reason, not consumed one by one.
  public wasModuleFlushedForCodeChange(moduleIdentifier: string): boolean {
    let key = this.loader?.moduleKey(moduleIdentifier);
    return key ? this.flushedForCodeChange.has(key) : false;
  }

  // Every module that counts as loaded in the sense above — loaded by the
  // current loader, or by one a code change discarded — keyed the way the
  // loader keys module identity. For a caller that has to ask the question of
  // a whole realm rather than of one module it can name.
  public get loadedOrFlushedModuleKeys(): string[] {
    return [
      ...new Set([
        ...(this.loader?.loadedModuleKeys ?? []),
        ...this.flushedForCodeChange,
      ]),
    ];
  }

  // Called whenever the loader is actually replaced. A code-change flush makes
  // every module the outgoing loader held invisible — not just the one being
  // written — so record the whole set, keyed the way the loader keys module
  // identity, and accumulate across back-to-back flushes so an earlier write's
  // record survives until its invalidation arrives. Any other replacement
  // supersedes the records: the new loader (a rebuild's reset, a clean-loader
  // request) is the fresh baseline the next flush snapshots from.
  private recordLoaderReplacement(
    previous: Loader | undefined,
    codeChange: boolean | undefined,
  ) {
    if (codeChange) {
      for (let key of previous?.loadedModuleKeys ?? []) {
        this.flushedForCodeChange.add(key);
      }
    } else {
      this.flushedForCodeChange.clear();
    }
  }

  public resetLoader(options?: {
    clearFetchCache?: boolean;
    reason?: string;
    // Set when this flush is for a module whose own source changed. The realm
    // index event for that write lands afterwards, by which point the replaced
    // loader reports nothing as loaded.
    codeChange?: boolean;
  }) {
    // clearFetchCache requests must never be debounced--the caller is
    // signalling that cached responses are stale (e.g. a module was
    // rewritten). Skipping this would cause re-indexing to use the old
    // (broken) module from the fetch cache.
    if (options?.clearFetchCache) {
      this.resetTime = Date.now();
      log.debug(`resetting loader (clearFetchCache, ${options.reason ?? ''})`);
      clearFetchCache();
      let previous = this.loader;
      this.recordLoaderReplacement(previous, options.codeChange);
      this.replaceLoader(previous, this.makeInstance(), options.reason);
      return;
    }

    // This method is called in both the FileResource and in RealmSubscription,
    // oftentimes for the same update. It is very difficult to coordinate
    // between these two, as a CardResource is not always present (e.g. schema
    // editor). In order to prevent this from doubling up (and causing
    // unnecessary screen flashes) we add a simple leading edge debounce.
    if (this.resetTime == null || Date.now() - this.resetTime > 250) {
      this.resetTime = Date.now();
      log.debug(`resetting loader (${options?.reason ?? ''})`);
      // by default we keep the fetch cache so we can take advantage of HTTP
      // caching when rebuilding the loader state
      let previous = this.loader;
      this.recordLoaderReplacement(previous, options?.codeChange);
      this.replaceLoader(
        previous,
        previous
          ? this.publish(Loader.cloneLoader(previous))
          : this.makeInstance(),
        options?.reason,
      );
    }
    // A debounced call returns without replacing the loader, so nothing was
    // flushed: no records are written, and none are dropped — the live loader
    // still answers for itself.
  }

  private makeInstance() {
    let middlewareStack: FetcherMiddlewareHandler[] = [];
    middlewareStack.push(async (req, next) => {
      return (await maybeHandleScopedCSSRequest(req)) || next(req);
    });
    middlewareStack.push(authorizationMiddleware(this.realm));
    middlewareStack.push(authErrorEventMiddleware());
    // Innermost, because the icon server answers 403 for an icon that doesn't
    // exist, which is no auth error.
    middlewareStack.push(async (req, next) => {
      let response = await next(req);
      if (
        !response.ok &&
        req.url.startsWith(
          `${config.iconsURL}/@cardstack/boxel-icons/v1/icons/`,
        )
      ) {
        req = new Request(
          `${config.iconsURL}/@cardstack/boxel-icons/v1/icons/error-404.js`,
          req,
        );
        response = await next(req);
      }
      return response;
    });
    let fetch = fetcher(
      this.network.countedFetch,
      middlewareStack,
      this.network.virtualNetwork,
    );
    let loader = new Loader(fetch, this.network.resolveImport, {
      // Route the loader's transient-5xx retry backoff sleep through
      // scheduleNativeTimeout so it bypasses the render-timer-stub during
      // prerender. Outside prerender this falls back to the native
      // setTimeout, so behavior is unchanged in the host runtime.
      retrySleep: (ms) =>
        new Promise<void>((resolve) =>
          scheduleNativeTimeout(() => resolve(), ms),
        ),
      virtualNetwork: this.network.virtualNetwork,
    });
    return this.publish(loader);
  }

  // Base modules compiled into the host bundle are evaluated by the platform,
  // not a Loader, so their `import.meta.loader` is compiled to a global
  // (bundled-module-loader.ts), and every loader that becomes this service's
  // active one is put there.
  //
  // One module instance can read one loader, so the application's loader is
  // the one it reads: a loader built for a narrower purpose — the one a test
  // filesystem runs its cards through, say — does not publish itself, because
  // taking the global over would redirect every bundled module in the
  // application for as long as it lived.
  private publish(loader: Loader): Loader {
    loader.sharedEvaluatedModules = this.#evaluatedOnPage;
    (globalThis as Record<string, unknown>)[bundledModuleLoaderGlobal] = loader;
    return loader;
  }

  private clearSessionCaches() {
    // This clears cached module fetches and scoped styles at session/test
    // boundaries so private realm assets do not leak across owners.
    this.flushedForCodeChange.clear();
    clearFetchCache();
    clearInjectedScopedCSS();
    clearKnownFileMetaUrls();
  }
}

declare module '@ember/service' {
  interface Registry {
    'loader-service': LoaderService;
  }
}
