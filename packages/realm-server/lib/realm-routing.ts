import { join } from 'path';
import fsExtra from 'fs-extra';
const { existsSync } = fsExtra;
import type {
  DBAdapter,
  HostRoute,
  HostRouteLoad,
  HostRouteResolution,
  HostRouteSearch,
  HostRoutesValidation,
  HostRoutingRule,
  Realm,
  ServedRealm,
} from '@cardstack/runtime-common';
import {
  effectiveHasError,
  executableExtensions,
  resolveHostRoute,
  fetchRealmPermissions,
  hasExtension,
  logger,
  param,
  prerenderedJoin,
  query,
  RealmPaths,
  separatedByCommas,
  unavailableRouteMayAnswer,
  type Expression,
} from '@cardstack/runtime-common';
import {
  indexCandidateExpressions,
  indexURLCandidates,
} from './index-url-utils.ts';
import type { RealmRegistryReconciler } from './realm-registry-reconciler.ts';
import { startHostRouteResolution } from './host-route-telemetry.ts';

const federatedLog = logger('realm-server:federated');

export type RealmRoutingDeps = {
  realms: Realm[];
  reconciler: RealmRegistryReconciler;
  dbAdapter: DBAdapter;
};

// Resolves a request URL to a mounted Realm, lazy-mounting via the
// reconciler if the request is the first hit on a non-pinned realm
// (Phase 3 lazy-mount semantics). Returns undefined when no realm in the
// registry matches the request — caller should respond 404.
export async function findOrMountRealm(
  requestURL: URL,
  deps: RealmRoutingDeps,
): Promise<Realm | undefined> {
  return await (await findRealm(requestURL, deps))?.mount();
}

// The realm the request URL is in, found without mounting it, so a caller can
// decide whether the realm is worth mounting before paying for the mount.
// Returns undefined when no realm in the registry matches the request.
//
// Lookup order:
//   1. realms[] — covers (a) realms whose mountFromRow has already
//      published them to this array but whose start() is still awaiting
//      fullIndex; the worker processing that fullIndex re-enters this
//      resolver to fetch <realm>/_mtimes and must hit the published
//      realm rather than reconciler.ensureMounted(), which would
//      return the same in-flight promise and deadlock the boot path;
//      and (b) handler-created realms in Phase 3 PR 1 (publish/copy
//      push directly to realms[]; the reconciler may not have
//      observed them via NOTIFY/reconcile yet). Phase 3 PR 2 collapses
//      (b) onto the reconciler.
//   2. reconciler.knownByUrl — the Phase 3 source of truth for never-
//      mounted realms. Iterates registry rows and finds the one whose URL
//      prefix contains the request. Mounting it delegates to
//      lookupOrMount(), which constructs+mounts via mountFromRow on the
//      cold first request.
export async function findRealm(
  requestURL: URL,
  { realms, reconciler, dbAdapter }: RealmRoutingDeps,
): Promise<ServedRealm | undefined> {
  let legacy = realms.find((candidate) => {
    let realmURL = new URL(candidate.url);
    realmURL.protocol = requestURL.protocol;
    return new RealmPaths(realmURL).inRealm(requestURL);
  });
  if (legacy) {
    return { url: legacy.url, mount: async () => legacy };
  }
  let registered = (url: string): ServedRealm => ({
    url,
    mount: () => reconciler.lookupOrMount(url),
  });
  for (const url of reconciler.knownByUrl.keys()) {
    let realmURL = new URL(url);
    realmURL.protocol = requestURL.protocol;
    if (new RealmPaths(realmURL).inRealm(requestURL)) {
      return registered(url);
    }
  }
  // Phase 3: knownByUrl is populated by reconciler.reconcile() on
  // boot + LISTEN/poll. A request that arrives between a sibling
  // instance's POST /_create-realm (or /_publish-realm) and this
  // instance's reconciler picking up NOTIFY would otherwise 404.
  // Fall through to a direct registry probe — match on every path
  // prefix and let Postgres pick the longest URL so a request to
  // `/foo/bar/baz/file.json` resolves to `/foo/bar/baz/` if that's
  // registered, not `/foo/` (both prefixes are valid candidates).
  let candidatePaths = candidateRealmURLs(requestURL);
  if (candidatePaths.length === 0) {
    return undefined;
  }
  let inClause: (string | ReturnType<typeof param>)[] = ['('];
  candidatePaths.forEach((u, idx) => {
    if (idx > 0) inClause.push(',');
    inClause.push(param(u));
  });
  inClause.push(')');
  let rows = (await query(dbAdapter, [
    `SELECT url FROM realm_registry WHERE url IN`,
    ...inClause,
    `ORDER BY LENGTH(url) DESC LIMIT 1`,
  ])) as { url: string }[];
  if (rows.length === 0) {
    return undefined;
  }
  return registered(rows[0].url);
}

// The URL of the realm this process already knows that contains the request
// URL, the most specific when realms nest. Unlike `findOrMountRealm` it reads
// only what is in memory: it never queries the registry and never mounts. It
// looks up each realm root the request could belong to, longest first, so its
// cost follows the depth of the request's path rather than the number of
// realms, which matters because it runs ahead of every request. A realm this
// process has not heard of yet resolves to undefined.
export function knownRealmURL(
  requestURL: URL,
  { reconciler }: Pick<RealmRoutingDeps, 'reconciler'>,
): string | undefined {
  // Registry URLs keep the protocol they were registered under, which is not
  // always the one the request arrived with.
  let otherProtocol =
    requestURL.protocol === 'https:'
      ? 'http:'
      : requestURL.protocol === 'http:'
        ? 'https:'
        : undefined;
  for (let candidate of candidateRealmURLs(requestURL)) {
    let forms = [candidate];
    if (otherProtocol) {
      forms.push(otherProtocol + candidate.slice(requestURL.protocol.length));
    }
    for (let form of forms) {
      if (reconciler.knownByUrl.has(form) || reconciler.mounted.has(form)) {
        return form;
      }
    }
  }
  return undefined;
}

// A host routing rule matched against a concrete request URL, together
// with the realm it belongs to and that realm's canonical form of the
// path. `canonicalPathname` is the single URL the rule should be served
// under: the realm mount pathname joined with the rule's declared path
// (so the realm-root rule '/' keeps its trailing slash, while a sub-path
// rule like '/pricing' has none). Callers redirect to it when the request
// arrived under a different form. The rule is the serve/redirect union
// from the realm's routing map — a redirect rule is never served, so its
// canonicalPathname is only meaningful for serve rules.
export type MatchedHostRoutingRule = {
  realm: Realm;
  rule: HostRoutingRule;
  canonicalPathname: string;
  // The request's own path within the realm, before `local` decodes it and
  // drops a trailing slash.
  requestPath: string;
};

// Resolve a request URL against the routed realm's host routing rules.
// Trailing-slash-insensitive: `RealmPaths.local` strips trailing slashes,
// so '/pricing' and '/pricing/' both match a rule declared as '/pricing'.
// Returns undefined when the realm has no routing rules or the path
// matches none. Used both to decide whether a bare routed path is
// servable (rather than falling through to the module resolver) and to
// canonicalize the request URL.
export async function matchHostRoutingRule(
  requestURL: URL,
  deps: RealmRoutingDeps,
): Promise<MatchedHostRoutingRule | undefined> {
  let realm = await findOrMountRealm(requestURL, deps);
  if (!realm) {
    return undefined;
  }
  let routingMap = await realm.getHostRoutingMap();
  if (routingMap.length === 0) {
    return undefined;
  }
  let realmURL = new URL(realm.url);
  realmURL.protocol = requestURL.protocol;
  let realmPaths = new RealmPaths(realmURL);
  let localPath: string;
  try {
    localPath = '/' + realmPaths.local(requestURL);
  } catch {
    // local() throws when the request is not within the realm; treat as
    // no match rather than surfacing the error on the hot HTML path.
    return undefined;
  }
  let rule = hostRoutingRuleFor(routingMap, localPath);
  if (!rule) {
    return undefined;
  }
  return {
    realm,
    rule,
    canonicalPathname: realmURL.pathname + rule.path.replace(/^\//, ''),
    requestPath: pathInRealm(requestURL, realm) ?? localPath,
  };
}

// The rule a realm's routing map applies to `pathInRealm`, a path within the
// realm that starts with `/` (the realm root is `/`).
export function hostRoutingRuleFor(
  routingMap: HostRoutingRule[],
  pathInRealm: string,
): HostRoutingRule | undefined {
  return routingMap.find((rule) => rule.path === pathInRealm);
}

// Whether a route dropped because its type's definition couldn't be read
// when the realm was indexed, or a route under it, matches the request path.
// The realm's next index may route that path, so it isn't known to be not
// found.
export function unavailableRouteMayAnswerRequest(
  requestURL: URL,
  realm: Realm,
  validation: HostRoutesValidation,
): boolean {
  let realmURL = new URL(realm.url);
  realmURL.protocol = requestURL.protocol;
  let pathInRealm: string;
  try {
    pathInRealm = '/' + new RealmPaths(realmURL).local(requestURL);
  } catch {
    return false;
  }
  return unavailableRouteMayAnswer(validation, pathInRealm);
}

// Whether a realm's validated host routes hold any route the fixed routing
// map leaves out: a card id template, a field match, a route or redirect
// with `:name` segments, or a child route. Only such a realm needs the
// resolver when no fixed route matches.
export function hasDynamicHostRoutes(routes: readonly HostRoute[]): boolean {
  return routes.some(
    (route) =>
      route.kind === 'card-id' ||
      route.kind === 'field-match' ||
      route.paramNames.length > 0 ||
      route.routes.length > 0,
  );
}

// A request path resolved through a realm's validated host routes, with the
// canonical pathname a served card answers at: the realm's mount pathname
// joined with the path, without a trailing slash. Callers redirect to it
// with a 308 when the request arrived under another form, as for a fixed
// route.
export type ResolvedHostRoute = {
  resolution: HostRouteResolution;
  canonicalPathname: string;
};

// Runs the host route resolver for a request URL in `realm`, with lookups
// that run as the visitor. The path handed to the resolver is relative to
// the realm's root and still percent-encoded. Returns undefined when the
// request is not within the realm.
export async function resolveDynamicHostRoute(
  requestURL: URL,
  realm: Realm,
  routes: readonly HostRoute[],
  lookups: { load: HostRouteLoad; search: HostRouteSearch },
): Promise<ResolvedHostRoute | undefined> {
  let path = pathInRealm(requestURL, realm);
  if (path === undefined) {
    return undefined;
  }
  let mountPathname = new URL(realm.url).pathname;
  let timing = startHostRouteResolution(realm.url, path, routes);
  let { load, search } = timing?.time(lookups) ?? lookups;
  let resolution = await resolveHostRoute({
    path,
    routes,
    realmURL: new URL(realm.url),
    load,
    search,
  });
  timing?.finish(resolution);
  let stripped =
    path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return {
    resolution,
    canonicalPathname: mountPathname + stripped.slice(1),
  };
}

// The request's path relative to the realm's root, still percent-encoded, or
// undefined when the request is not within the realm. Only the pathname is
// compared, so a request under another protocol than the realm's still
// matches. Card ids are filled under the realm's own URL, the form the realm
// and its index key cards by.
function pathInRealm(requestURL: URL, realm: Realm): string | undefined {
  let mountPathname = new URL(realm.url).pathname;
  let pathname = requestURL.pathname;
  let realmRoot = mountPathname.replace(/\/$/, '');
  if (pathname !== realmRoot && !pathname.startsWith(mountPathname)) {
    return undefined;
  }
  return '/' + pathname.slice(mountPathname.length);
}

export async function getPublishedRealmInfo(
  requestURL: URL,
  deps: RealmRoutingDeps,
): Promise<{ lastPublishedAt: string | null } | null> {
  let realm = await findOrMountRealm(requestURL, deps);
  if (!realm) {
    return null;
  }

  let rows = await query(deps.dbAdapter, [
    `SELECT last_published_at FROM realm_registry WHERE kind = 'published' AND url =`,
    param(realm.url),
  ]);

  if (rows.length === 0) {
    return null;
  }

  return {
    lastPublishedAt: (rows[0].last_published_at as string) ?? null,
  };
}

// Check if the URL corresponds to an indexed card instance.
// This is used to distinguish card URLs from module URLs when deciding
// whether to serve HTML for published realms.
//
// IMPORTANT: Card instances have their file_alias set to the URL without
// the .json extension. This means an instance at /foo/bar.json has
// file_alias /foo/bar. When a module request comes in for /foo/bar (no
// extension), we must check if it's actually a module before assuming it's
// an instance. Modules take precedence over instance aliases.
export async function isIndexedCardInstance(
  cardURL: URL,
  deps: RealmRoutingDeps,
): Promise<boolean> {
  let candidates = indexURLCandidates(cardURL);
  if (candidates.length === 0) {
    return false;
  }

  // First check if there's a module at this URL - modules take precedence
  // over instance aliases. This handles the case where:
  // - Module: /foo/bar.gts (file_alias: /foo/bar)
  // - Instance: /foo/bar.json (file_alias: /foo/bar)
  // A request for /foo/bar should serve the module, not HTML for the instance.
  // Prefer the modules table here because copied/published realms do not
  // carry module rows in boxel_index.
  let moduleRows = await query(deps.dbAdapter, [
    `
      SELECT 1
      FROM modules
      WHERE builder = 'tab' AND
    `,
    ...indexCandidateExpressions(candidates, undefined, { hashedURL: true }),
    `
      LIMIT 1
    `,
  ]);

  if (moduleRows.length > 0) {
    return false;
  }

  let rows = await query(deps.dbAdapter, [
    `
      SELECT 1
      FROM boxel_index
      WHERE type = 'instance'
        AND is_deleted IS NOT TRUE
        AND
      `,
    ...indexCandidateExpressions(candidates),
    `
      LIMIT 1
    `,
  ]);

  if (rows.length === 0) {
    return false;
  }

  // During publish/copy index races, module rows can lag behind source files.
  // Only do filesystem probing after we've identified an instance candidate
  // to avoid extra IO on the hot request path.
  if (await hasExtensionlessSourceModule(cardURL, deps)) {
    return false;
  }

  return true;
}

// Whether the card at `cardURL` is in an error state in the index, so no
// page can be built from it: its index visit failed, or its current render
// did. A render error is on `prerendered_html`, beside the last good markup
// it keeps, so the index row alone does not show it.
export async function isCardInstanceInError(
  cardURL: URL,
  deps: RealmRoutingDeps,
): Promise<boolean> {
  let candidates = indexURLCandidates(cardURL);
  if (candidates.length === 0) {
    return false;
  }
  let rows = await query(deps.dbAdapter, [
    `
      SELECT 1
      FROM boxel_index AS i ${prerenderedJoin()}
      WHERE i.type = 'instance'
        AND i.is_deleted IS NOT TRUE
        AND ${effectiveHasError()}
        AND
      `,
    ...indexCandidateExpressions(candidates, 'i'),
    `
      LIMIT 1
    `,
  ]);
  return rows.length > 0;
}

export async function hasExtensionlessSourceModule(
  cardURL: URL,
  deps: RealmRoutingDeps,
): Promise<boolean> {
  let realm = await findOrMountRealm(cardURL, deps);
  return realm ? realmHoldsExtensionlessSourceModule(realm, cardURL) : false;
}

// Whether `url`, which names no extension, is the import name of a module
// file in `realm`'s directory: `<path>.gts` and the like, or the `index`
// module of a directory at `<path>`.
export function realmHoldsExtensionlessSourceModule(
  realm: Realm,
  url: URL,
): boolean {
  if (!realm.dir) {
    return false;
  }

  let localPath: string;
  try {
    localPath = realm.paths.local(url);
  } catch {
    return false;
  }

  if (!localPath || hasExtension(localPath)) {
    return false;
  }

  for (let extension of executableExtensions) {
    if (existsSync(join(realm.dir, `${localPath}${extension}`))) {
      return true;
    }
    if (existsSync(join(realm.dir, localPath, `index${extension}`))) {
      return true;
    }
  }

  return false;
}

// Whether `url` names a file or directory of its realm on disk, or a module
// by its path without the extension. A page request for such a path is not
// one a host route answers with not found: the path is the file's own.
export async function isRealmFilePath(
  url: URL,
  deps: RealmRoutingDeps,
): Promise<boolean> {
  let realm = await findOrMountRealm(url, deps);
  if (!realm?.dir) {
    return false;
  }
  let localPath: string;
  try {
    localPath = realm.paths.local(url);
  } catch {
    return false;
  }
  if (localPath && existsSync(join(realm.dir, localPath))) {
    return true;
  }
  return await hasExtensionlessSourceModule(url, deps);
}

export async function hasPublicPermissions(
  realm: Realm | undefined,
  deps: RealmRoutingDeps,
): Promise<boolean> {
  if (!realm) {
    return false;
  }

  let permissions = await fetchRealmPermissions(
    deps.dbAdapter,
    new URL(realm.url),
  );

  return permissions['*']?.includes('read') ?? false;
}

// Resolve realms for a federated request (CS-11238). The federated
// route's target (`federatedRealmsTarget`), or `/mcp`'s search, has
// already confirmed every URL is a registry row, but Phase 3 may not
// have mounted them yet — the
// handler is responsible for lazy-mounting on demand. Each lookup is
// independent (Promise.allSettled): a per-realm mount failure logs
// + drops to undefined, matching searchRealms / handle-realm-info's
// existing "skip missing realm, return partial results" semantics so
// one broken realm does not 5xx the whole federated request.
//
// CS-11259 self-mount fast-path. A `_federated-search` fired from
// inside a prerender that is itself rendering for `url` would re-
// enter `lookupOrMount(url)`, find the URL in `pendingMounts`, and
// await the very `start()` it is nested inside — deadlocking until
// the 90s prerender timeout breaks the cycle. When the request
// carries `x-boxel-consuming-realm === url` (it originated from a
// prerender for this exact realm) AND the URL is already published
// into `reconciler.mounted` (`ensureMounted` publishes it
// synchronously before awaiting `start()`), resolve to that
// published Realm without awaiting startup. Searches against the
// mid-index `boxel_index` return the correct empty result for a
// brand-new realm and the rest of the chain unwinds.
//
// Scope is intentionally narrow: any caller without a
// `consumingRealm` (live SPA / API requests, cross-replica federated
// requests) keeps the default `lookupOrMount` behavior and still
// waits on `start()` for read-after-mount consistency. A cross-realm
// federated search fired from inside a prerender only fast-paths the
// self-realm slot; other URLs in `realmList` still go through
// `lookupOrMount`.
export async function resolveRealmsForFederatedRequest(
  reconciler: RealmRegistryReconciler,
  realmList: string[],
  opts?: { consumingRealm?: string | null },
): Promise<Array<Realm | undefined>> {
  let consumingRealm = opts?.consumingRealm ?? null;
  let results = await Promise.allSettled(
    realmList.map((url) => {
      if (consumingRealm === url && reconciler.mounted.has(url)) {
        return Promise.resolve(reconciler.mounted.get(url)!);
      }
      return reconciler.lookupOrMount(url);
    }),
  );
  return results.map((result, idx) => {
    if (result.status === 'fulfilled') {
      if (result.value === undefined) {
        federatedLog.warn(
          `lookupOrMount fulfilled without a realm for ${realmList[idx]} during federated request; registry presence was already confirmed by middleware`,
        );
      }
      return result.value;
    }
    federatedLog.warn(
      `failed to lazy-mount realm ${realmList[idx]} for federated request: ${String(
        result.reason,
      )}`,
    );
    return undefined;
  });
}

// Build candidate realm URLs from a request URL by trimming the
// pathname segment-by-segment. Used by findOrMountRealm's registry
// fallback when knownByUrl is stale. Includes the origin-only form
// (root realm) and every prefix that ends with a slash.
export function candidateRealmURLs(requestURL: URL): string[] {
  let segments = requestURL.pathname.split('/').filter(Boolean);
  let candidates: string[] = [];
  // Try longest-prefix first.
  for (let i = segments.length; i >= 0; i--) {
    let path = i === 0 ? '/' : '/' + segments.slice(0, i).join('/') + '/';
    candidates.push(`${requestURL.origin}${path}`);
  }
  return [...new Set(candidates)];
}

// The realms among `realmList`, each named in the URL it is registered
// under, that no realm on this server is registered as: a federated call
// naming one is answered `realmsNotFound`, by the route and by `/mcp` alike.
export async function unregisteredRealms(
  realmList: string[],
  {
    realms,
    reconciler,
    dbAdapter,
  }: {
    realms: Realm[];
    reconciler: RealmRegistryReconciler;
    dbAdapter: DBAdapter;
  },
): Promise<string[]> {
  // Registry-presence check. Source realms are mounted lazily, on
  // their first per-realm request via findOrMountRealm; a federated
  // call naming a realm that hasn't been touched yet in this process's
  // lifetime must not 404 just because realms[] hasn't observed it.
  // This confirms the URL is a known registry row but does NOT force a
  // mount — the search mounts lazily per-realm via
  // reconciler.lookupOrMount() as it needs a Realm reference, avoiding
  // N simultaneous realm.start() calls on a cold first federated
  // search.
  //
  // Mirrors findOrMountRealm's lookup order for the exact-URL case:
  //   1. realms[] — covers mounted realms including the mid-start
  //      window. Federated payloads carry exact realm URLs so we
  //      don't need findOrMountRealm's prefix walk.
  //   2. reconciler.knownByUrl — the reconciler's in-memory
  //      reflection of realm_registry, refreshed on boot,
  //      NOTIFY, and the safety-net poll.
  //   3. direct realm_registry probe — covers the gap between a
  //      peer instance's INSERT + NOTIFY and this instance's next
  //      reconcile pass.
  let mountedUrls = new Set(realms.map((r) => r.url));
  let urlsToProbe: string[] = [];
  for (let realmURL of realmList) {
    if (mountedUrls.has(realmURL)) continue;
    if (reconciler.knownByUrl.has(realmURL)) continue;
    urlsToProbe.push(realmURL);
  }
  let unknownRealms: string[] = [];
  if (urlsToProbe.length > 0) {
    let rows = (await query(dbAdapter, [
      'SELECT url FROM realm_registry WHERE url IN (',
      ...separatedByCommas(urlsToProbe.map((url) => [param(url)])),
      ')',
    ] as Expression)) as { url: string }[];
    let foundInDb = new Set(rows.map((r) => r.url));
    for (let realmURL of urlsToProbe) {
      if (!foundInDb.has(realmURL)) {
        unknownRealms.push(realmURL);
      }
    }
  }
  return unknownRealms;
}

// The wording of a federated call that names realms this server doesn't
// hold.
export function realmsNotFound(unknownRealms: string[]): string {
  return `Realms not found: ${unknownRealms.join(', ')}. Each entry in realms must be the URL of a realm on this server, or an identifier registered for one such as @cardstack/catalog/`;
}
