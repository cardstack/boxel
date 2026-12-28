import type { DBAdapter } from './db.ts';
import { readRealmLoaderEpoch } from './loader-epoch.ts';
import { logger } from './log.ts';
import {
  fetchUserPermissions,
  type CreatePrerenderAuth,
  type ModuleRenderResponse,
  type Prerenderer,
} from './index.ts';

const keyLog = logger('definition-cache-key');

export interface DefinitionBuildRequest {
  // The module to build. `CachingDefinitionLookup` sends one candidate URL
  // per call, so it may name an extension variant that does not exist.
  moduleURL: string;
  // The local realm the module is built under.
  realmURL: string;
  // The user the build acts as.
  userId: string;
  // Worker-job priority of the lookup that asked for the build.
  priority?: number;
  // Has the tab drop every module it holds first, so the build evaluates each
  // one from its current source. It runs in a separate tab, so an index pass
  // or HTML render of the realm keeps the modules its own tabs hold. A Node
  // build reads the source each time either way.
  reloadModules?: boolean;
}

// What a build answers: the module's definitions and the deps it read, or the
// error that stopped it, plus the diagnostics persisted beside the cache row.
export type DefinitionBuildResult = Pick<
  ModuleRenderResponse,
  'status' | 'definitions' | 'deps' | 'error' | 'meta'
> & {
  // When the build started, stored as when its entry was created. A Node build
  // gives it, so that an entry's `created_at` says which commits the source it
  // read is no older than (see `DefinitionDropOptions`). Without it, an entry
  // is created when it is stored.
  startedAt?: number;
};

// Builds the definitions of one module. `CachingDefinitionLookup` owns
// everything around a build (caching, cross-process coalescing, invalidation
// through the recorded deps, error-row expiry), so an implementation answers
// only what the module defines and does not know about the cache.
//
// A result's `deps` must name every module the build read. The lookup
// invalidates an entry only when a module its recorded deps name is
// invalidated, so a module left out of `deps` can change without the entry
// noticing, and the lookup goes on serving definitions built from the old
// module. The lookup matches recorded deps by exact string. It canonicalizes
// the result's own `deps` (resolved against the module URL, executable
// extension trimmed), so those may use any spelling of a module's URL. The
// `deps` on an error entry are recorded as the builder wrote them, so those
// must already be canonical: `trimExecutableExtension(rri(url))` for an
// executable module.
//
// The lookup reads two things from an error result. A candidate URL that does
// not exist answers a `module-error` with status 404 whose deps name nothing
// but the module itself; the lookup then tries the next extension instead of
// caching the error. A failure worth retrying soon carries `renderTimeout`,
// `rendererCrashed`, `gatewayFailure` or a 502/503/504 status; the lookup gives
// its error row a shorter lifetime than other error rows, so a later lookup
// builds again sooner.
export interface DefinitionBuilder {
  // What the cache stores with each entry this builder writes, and matches
  // when it reads one: which builder it was, and the version of the code that
  // built it. A tab entry has no version.
  readonly name: 'tab' | 'node';
  readonly version: string;
  build(request: DefinitionBuildRequest): Promise<DefinitionBuildResult>;
}

// Builds a module's definitions by rendering it in a prerender tab.
export class TabDefinitionBuilder implements DefinitionBuilder {
  readonly name = 'tab';
  readonly version = '';
  #dbAdapter: DBAdapter;
  #prerenderer: Prerenderer;
  #createPrerenderAuth: CreatePrerenderAuth;

  constructor(
    dbAdapter: DBAdapter,
    prerenderer: Prerenderer,
    createPrerenderAuth: CreatePrerenderAuth,
  ) {
    this.#dbAdapter = dbAdapter;
    this.#prerenderer = prerenderer;
    this.#createPrerenderAuth = createPrerenderAuth;
  }

  async build({
    moduleURL,
    realmURL,
    userId,
    priority,
    reloadModules,
  }: DefinitionBuildRequest): Promise<DefinitionBuildResult> {
    let permissions = await fetchUserPermissions(this.#dbAdapter, {
      userId,
      includePublicRealms: true,
    });
    // A definition is cached and read by every realm that uses the module, so
    // the render that produces one runs under realm authority.
    let auth = this.#createPrerenderAuth(userId, permissions, {
      realmAuthority: true,
    });
    // A build exists because no usable cache row was found, which on the write
    // path is precisely because the module's bytes just changed — so the tab
    // this render lands on is the one most likely to be holding the module it
    // superseded. Threading the realm's loader epoch lets the module route
    // decide: it resets the tab's loader when the epoch differs from the one
    // that tab last cleared for, so a rewritten module costs one reset per
    // tab and a realm whose modules have not changed costs none. Without it
    // the render imports out of whatever the tab already evaluated and the
    // definition cached under the new bytes' URL describes the old ones.
    //
    // A read per build, not per lookup: cache hits never reach here.
    let loaderEpoch = await readRealmLoaderEpoch(this.#dbAdapter, realmURL);
    // One line per candidate, not per lookup: `CachingDefinitionLookup` probes
    // each executable extension in turn, so one miss on an extensionless URL
    // reaches here several times and names modules that need not exist. The
    // once-per-lookup cache-effectiveness signal is the MISS line in
    // `CachingDefinitionLookup.loadDefinitionCacheEntryUncached`, which
    // deliberately excludes these probes; this says only which candidate was
    // sent, on the key channel that is off unless `LOG_LEVELS` asks for it.
    keyLog.debug(`PRERENDER candidate=${moduleURL} realm=${realmURL}`);
    return await this.#prerenderer.prerenderModule({
      affinityType: 'realm',
      affinityValue: realmURL,
      realm: realmURL,
      url: moduleURL,
      auth,
      priority,
      ...(reloadModules ? { separateTab: true } : {}),
      renderOptions: {
        loaderEpoch,
        ...(reloadModules ? { clearCache: true } : {}),
      },
    });
  }
}
