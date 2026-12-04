import type Koa from 'koa';
import {
  isLogQuery,
  type LogAccess,
} from '@cardstack/runtime-common/log-query';
import { isLogBinding } from '@cardstack/runtime-common/query-v2/query-values';
import {
  applyServerSearchPageBound,
  pageSizeClampWarning,
  realmDeadlineWithin,
  takesDefaultPage,
  withDefaultPageTruncation,
  withPageSizeClampWarning,
} from '@cardstack/runtime-common/search-bounds';
import {
  emptySearchEntryDocument,
  markPolicyScoped,
  parseSearchEntryQueryFromPayload as parseV2SearchEntryQuery,
  policyScopedQuery as v2PolicyScopedQuery,
  searchEntryRealms as v2SearchEntryRealms,
  type SearchColumnsDocument,
  type SearchEntryQuery,
} from '@cardstack/runtime-common/search-entry';
import { InvalidQueryError } from '@cardstack/runtime-common/invalid-query-error';
import { mergeAbortSignals } from '@cardstack/runtime-common/virtual-network';
import {
  searchEntryUnion,
  unionPathRefusal,
  type UnionRealm,
} from '@cardstack/runtime-common/query-v2/search-entry-union';
import { respondToLogSearch } from './log-search.ts';
import {
  applyFederatedRowBudget,
  buildSearchErrorResponse,
  DURING_PRERENDER_HEADER,
  ifNoneMatchMatches,
  isCodeRef,
  logger,
  parseRealmsFromPayload,
  registeredRealmURL,
  parseSearchRequestPayload,
  policyScopedRealms,
  runWithSearchTimeBudget,
  sanitizeConsumingRealmHeader,
  SearchBoundError,
  isDefinitionsUnavailableError,
  SearchRequestError,
  resolveTypeReferences,
  searchTypeReferenceContext,
  sanitizeLoggingCorrelationId,
  SupportedMimeType,
  X_BOXEL_CONSUMING_REALM_HEADER,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
  RequestTimings,
  emitSearchTiming,
  describeSearchShape,
  emitSearchShape,
  LinkShapePolicy,
  requestedLinkShape,
  rowClassForPageSize,
  searchShapeLinkMode,
  X_BOXEL_LINK_SHAPE_HEADER,
  type Filter,
  type LinkShapeDecision,
  type PrerenderedHtmlFormat,
  type Query,
  type SearchEntryQuery as LegacySearchEntryQuery,
  type SearchShapeCacheOutcome,
  type SearchShapeDescriptor,
  type SearchShapeLinkMode,
} from '@cardstack/runtime-common';
import {
  attributeSearchRequest,
  fetchRequestFromContext,
  releaseSearchAdmission,
  searchRequestSignal,
  sendResponseForBadRequest,
  setContextResponse,
  withSearchConnectionTenant,
} from '../middleware/index.ts';
import {
  getMultiRealmAuthorization,
  getSearchRequestPayload,
} from '../middleware/multi-realm-authorization.ts';
import { resolveRealmsForFederatedRequest } from '../lib/realm-routing.ts';
import { mayNameRealmPolicy } from '../lib/realm-policy-pointer.ts';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import type { JobScopedSearchCache } from '../job-scoped-search-cache.ts';
import { LiveSearchCache } from '../live-search-cache.ts';
import {
  resolveSearchGenerations,
  warmSearchTypeWatermarkKeys,
} from '../search-type-watermarks.ts';
import type {
  CodeRef,
  AnonymousCaller,
  DBAdapter,
  Realm,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  admitsNothing,
  effectiveLinkStrategy,
  errorsDocument,
  isNamedQueryPayload,
  isOperationFailure,
  namedQueryRendering,
  policyQueryScope,
  RealmAuthorityPolicyScopeError,
  resolveNamedQuery,
  searchInvocation,
  type SearchInvocation,
  type SearchPrincipal,
} from '@cardstack/runtime-common/card-operations';
import type { LinkStrategy } from '@cardstack/base/operations';
import {
  PRERENDER_JOB_ID_HEADER,
  PRERENDER_JOB_PRIORITY_HEADER,
  sanitizeJobPriorityHeader,
  sanitizePrerenderJobId,
} from '../prerender/prerender-constants.ts';

// Response header naming how the live-search cache satisfied a request:
// `miss` (fresh compute), `join` (awaited an identical in-flight compute), or
// `hit` (served from the TTL window). Diagnostic only — the body is
// byte-identical across the three. Added to the CORS `exposeHeaders` list
// (server.ts) so a cross-origin browser caller can read it, not just
// server-side supertest/curl.
export const LIVE_SEARCH_CACHE_HEADER = 'x-boxel-live-search-cache';

const log = logger('realm-server:search');

// How the federated route reads a request and fans it out: with Query V2's
// entry grammar, which reads the newer wire grammar (`let` bindings, a log's
// lines among them, facets, collapse, a merged federation) and reports each
// realm's answer in `meta.realms`. A search of several realms merges each
// realm's own search. Its refusals are `SearchRequestError`, carrying the
// grammar's code.
interface FederatedEntryGrammar {
  parse(payload: unknown): SearchEntryQuery;
  boundPage(
    query: SearchEntryQuery['itemQuery'],
  ): SearchEntryQuery['itemQuery'];
  // `linkedGrants` (Query V2 only): the grants each card a `linkedFrom`
  // names would face on a direct read (`Realm.linkedFromGrants`).
  policyScopedQuery(
    query: SearchEntryQuery,
    grantFilters: Filter[],
    linkedGrants?: Map<string, Filter[] | null>,
  ): SearchEntryQuery;
  searchEntryRealms: typeof v2SearchEntryRealms;
}

const V2_ENTRY_GRAMMAR: FederatedEntryGrammar = {
  parse: (payload) => parseV2SearchEntryQuery(payload),
  boundPage: applyServerSearchPageBound,
  policyScopedQuery: v2PolicyScopedQuery,
  searchEntryRealms: v2SearchEntryRealms,
};

function federatedEntryGrammar(): FederatedEntryGrammar {
  return V2_ENTRY_GRAMMAR;
}

// A request's entry query, read with `grammar`. A card query's `select` is
// answered for a search naming one realm (`respondWithTable`).
function parseFederatedEntryQuery(
  grammar: FederatedEntryGrammar,
  payload: unknown,
): SearchEntryQuery {
  return grammar.parse(payload);
}

// The federated search: the entry wire model over every requested
// realm. Parses the entry-rooted query (the `item.` membership query,
// the `htmlQuery` binding, the sparse fieldset), fans out to each realm's
// `searchEntries`, and merges the per-realm documents (`included` deduped by
// `(type, id)`). Cache + ETag ride the job-scoped search-cache protocol; the
// inner key folds every request member that changes the body — the membership
// query plus the applied htmlQuery, the fieldset, and any `cardUrls` subset —
// so two requests differing on any of them get distinct entries + ETags.
export default function handleSearch(opts: {
  reconciler: RealmRegistryReconciler;
  // Where the registry's `disk_id`s resolve, so a realm the caller cannot read
  // can be told apart as one with no policy to ask without mounting it.
  realmsRootPath: string;
  searchCache?: JobScopedSearchCache;
  // Reads each searched realm's generation fingerprints (the freshness signal
  // the live-search cache keys on). Required — every route wiring passes it.
  dbAdapter: DBAdapter;
  // Resolves a query's type anchors to the `realm_type_generations` keys the
  // live-search cache key is scoped by. The process-wide network every realm
  // is mounted on, so a module named by prefix, real URL or virtual alias
  // normalizes to the one spelling the indexer stamps.
  virtualNetwork: VirtualNetwork;
  // Injectable per test; when unset the handler builds one with production
  // defaults. A test supplies a `ttlMs: 0` cache (coalescing on, retention
  // off) to make two sequential callers each compute.
  liveSearchCache?: LiveSearchCache;
  // Decides how much of each result's link graph the response carries. The
  // same policy instance the realms are constructed with, since the fan-out
  // builds its own opts rather than reading them off a realm — and since the
  // level is held per realm, sharing the instance is what keeps a federated
  // search and that realm's own routes on one answer rather than two
  // independently drifting ladders.
  linkShapePolicy?: LinkShapePolicy;
}): (ctxt: Koa.Context) => Promise<void> {
  let { reconciler, realmsRootPath, searchCache, dbAdapter, virtualNetwork } =
    opts;
  let linkShapePolicy = opts.linkShapePolicy ?? LinkShapePolicy.pinned('full');
  let liveSearchCache = opts.liveSearchCache ?? new LiveSearchCache();
  return async function (ctxt: Koa.Context) {
    let { realmList, grantCandidates, principal, anonymousCallers } =
      getMultiRealmAuthorization(ctxt);
    let payload = getSearchRequestPayload(ctxt);
    // Every realm the request names, in the order it names them, which is the
    // order their rows are merged in. The middleware has already refused a
    // realm the registry does not know, so each of these is one the caller
    // reads, one reached only through its policy, or one nothing is served
    // from — an archived realm, which contributes no rows to anyone, or one a
    // realm-authority principal cannot read.
    let named = parseRealmsFromPayload(payload, (realm) =>
      registeredRealmURL(virtualNetwork, realm),
    );
    // The request's type references, as the absolute code refs they name: a
    // shorthand parsed, and a `$REALM/` module resolved against the one realm
    // the request names, or refused when it names several. Resolved here,
    // where the request arrives, so the policy lookup, the checks, the cache
    // and the engine read one spelling (ADR 044 §1.3).
    let typeReferences = {
      ...searchTypeReferenceContext(named, (url) =>
        virtualNetwork.unresolveURL(url),
      ),
      resolveCardId: (id: string) => virtualNetwork.toURLHref(id),
    };
    try {
      payload = resolveTypeReferences(payload, typeReferences);
    } catch (e) {
      if (e instanceof InvalidQueryError) {
        await respondToInvalidSearch(
          ctxt,
          new SearchRequestError(
            'invalid-query',
            `Invalid query: ${e.message}`,
            e.code,
          ),
        );
        return;
      }
      throw e;
    }
    // The realms the request named, before a declaration narrows them. The
    // policy-scoped mark names these, so it never says which of them a
    // declaration searched.
    let requested = named;
    // A search over one of the realm's logs (`from: { log }`) is answered
    // from its line rows, not the card index (`log-search.ts`).
    if (isLogQuery(payload)) {
      await respondToLogSearch(ctxt, payload, named, realmList, dbAdapter, {
        realmFor: (url) => reconciler.mounted.get(url),
        grantCandidates,
        user: principal?.kind === 'user' ? principal.user : undefined,
      });
      return;
    }
    // What a policy fragment is looked up by: a named query runs under the
    // name it was invoked with, on the type that declares it, and an ad-hoc
    // search as `query` on the type its filter targets. A filter with no type
    // anchor names no type whose rules could admit it, so a realm the caller
    // cannot read contributes nothing to it.
    let invocation = searchInvocation(payload);
    // A declared query is answered with the server's resolution of it, so
    // what its result holds of every realm it searches is the server's to
    // decide, not the caller's filter.
    let resolvedByServer = isNamedQueryPayload(payload);
    // Which of the realms the caller cannot read may name a policy, which is
    // the only way such a realm contributes rows. Each realm is asked once
    // for the request, though both reading a named query's declaration and
    // looking up the policies ask it.
    let policyPointers = new Map<string, Promise<boolean>>();
    let realmsThatMayNamePolicy = async (urls: string[]) => {
      let answers = await Promise.all(
        urls.map((url) => {
          let answer = policyPointers.get(url);
          if (!answer) {
            answer = mayNameRealmPolicy(url, {
              reconciler,
              realmsRootPath,
              virtualNetwork,
            });
            policyPointers.set(url, answer);
          }
          return answer;
        }),
      );
      return urls.filter((_url, index) => answers[index]);
    };
    // Each realm this request mounts, mounted once however many steps ask for
    // it — reading a named query's declaration, asking a policy, and the
    // search itself: a realm that will not mount is tried once, and each step
    // after counts it as the one that tried did.
    let mounts = new Map<string, Promise<Realm | undefined>>();
    let mountRealms: MountRealms = (urls, opts) =>
      Promise.all(
        urls.map((url) => {
          let mount = mounts.get(url);
          if (!mount) {
            mount = resolveRealmsForFederatedRequest(
              reconciler,
              [url],
              opts,
            ).then(([realm]) => realm);
            mounts.set(url, mount);
          }
          return mount;
        }),
      );
    // The realms counted as failed because the declaration that would have
    // shaped their search could not be read. Set only for a named query no
    // realm offered to read its declaration through will mount.
    let unresolved: Set<string> | undefined;
    // Whether the policies of the realms the caller cannot read are asked
    // what they contribute. They are not when the search is one no realm can
    // answer rows to, which is then run with no filter of its own.
    let consultPolicies = true;
    // Whether no realm is searched, the ones the caller reads included: a
    // named query whose resolution refused a caller who may not read its
    // type's module admits nothing, wherever it would have searched.
    let admittingNothing = false;
    // What a hidden refusal is cached under, set alongside it.
    let refusal: RefusalCacheIdentity | undefined;
    // How much of each result's link graph a named query's declaration lets
    // its results carry, and which formats it serves them data-only for. An
    // ad-hoc search declares neither.
    let declaredLinks: LinkStrategy | undefined;
    let unshareableFormats: PrerenderedHtmlFormat[] = [];
    if (isNamedQueryPayload(payload)) {
      // The realms the declaration may be read through: the ones the caller
      // reads, and the ones whose policy could admit them, which are offered
      // only once no realm the caller reads will mount. One the caller
      // reaches only through its policy reads the declaration on that realm's
      // own authority, the way the policy gate reads it. No policy admits a
      // named query to a request that authenticated nobody, nor to a
      // realm-authority principal, so for either there are none of the
      // latter.
      let policyRealms = async () =>
        principal?.kind === 'user'
          ? await realmsThatMayNamePolicy(grantCandidates)
          : [];
      if (realmList.length === 0 && (await policyRealms()).length === 0) {
        // No realm the request names can contribute a row to this caller:
        // each is archived, which nothing is served from, or one the caller
        // cannot read whose policy could not admit them, since it names none
        // or the request has no one a policy could admit. Whatever the declaration
        // says, every realm answers with no rows, so it is not read, and no
        // realm is mounted to read it. The request is answered as a search of
        // those realms asking for the same rendering. So is a request that
        // resolving would refuse, such as one naming an operation the type
        // does not declare: no realm it names could answer it a row either
        // way.
        //
        // The rendering carries no filter, so no policy is asked about it:
        // a grant composed onto it would be narrowed by nothing but itself.
        payload = { ...namedQueryRendering(payload), realms: named };
        consultPolicies = false;
      } else {
        // Mounting a realm to read the declaration through, and resolving
        // it, draw on the database as a search of the realms the request
        // names, the same as the search it resolves to.
        let resolvingRealm = await withSearchConnectionTenant(ctxt, named, () =>
          realmToResolveThrough(
            [async () => realmList, policyRealms],
            mountRealms,
          ),
        );
        if (!resolvingRealm) {
          // None of the realms the declaration may be read through will
          // mount, so it is never read, and no realm can be searched for a
          // query it never shaped. The request is answered as an ad-hoc search
          // is when a realm will not mount: rather than refused, it is
          // answered with no rows and marked incomplete. The realms counted as
          // failed are the ones the declaration would have searched: each the
          // caller reads, and each reached only through a policy it may name.
          // Every other realm answers with no rows, as it would whatever the
          // declaration said.
          unresolved = new Set([...realmList, ...(await policyRealms())]);
          payload = { ...namedQueryRendering(payload), realms: named };
        } else {
          let request = payload;
          let resolved = await withSearchConnectionTenant(ctxt, named, () =>
            resolveNamedSearch(ctxt, request, {
              resolvingRealm,
              scope: named,
              principal,
            }),
          );
          if (!resolved) {
            return;
          } else if (admitsNothing(resolved)) {
            // Resolving refused a caller who may not read the type's module,
            // who is answered as a declared query that admits nothing answers
            // them: every realm the request names answers with no rows, the
            // ones the caller reads included, so the request is searched as
            // one no realm can answer a row to.
            refusal = refusalCacheIdentity(request);
            payload = { ...namedQueryRendering(payload), realms: named };
            consultPolicies = false;
            admittingNothing = true;
          } else {
            payload = resolved.query;
            declaredLinks = resolved.links;
            unshareableFormats = resolved.unshareableFormats;
            // The declaration's own scope narrows what the request named, and
            // its order is the order it is searched in.
            named = resolved.query.realms!;
          }
        }
      }
    }
    // What each realm the caller cannot read contributes. A realm whose policy
    // admits this query is searched with the grants composed into it; every
    // other one answers as a realm holding no matching row does. Only these
    // realms are asked: a realm the caller reads outright never loads a
    // policy, and a realm-authority principal has none to ask. A named query
    // whose declaration could not be read searches no realm at all, so no
    // policy is asked about it.
    let readable = new Set(admittingNothing ? [] : realmList);
    let candidates = new Set(grantCandidates);
    // A request that authenticated nobody is counted by each realm that
    // admitted it, against the address the request came from.
    // It is counted only for a search the realm can run, so a request whose
    // query won't parse is refused before any realm counts it.
    let anonymousRequest = anonymousCallers
      ? await fetchRequestFromContext(ctxt)
      : undefined;
    if (anonymousRequest) {
      try {
        parseFederatedEntryQuery(federatedEntryGrammar(), payload);
      } catch (e) {
        if (e instanceof SearchRequestError) {
          await respondToInvalidSearch(ctxt, e);
          return;
        }
        throw e;
      }
    }
    let access: RealmAccess = unresolved
      ? {
          readable: new Set(),
          scoped: new Map(),
          logAccess: new Map(),
          grantsForType: new Map(),
          realms: new Map(),
          judgedFor: new Map(),
          failed: unresolved,
        }
      : await withSearchConnectionTenant(ctxt, named, () =>
          policyAccess(
            readable,
            consultPolicies
              ? [...new Set(named.filter((realm) => candidates.has(realm)))]
              : [],
            invocation,
            principal,
            realmsThatMayNamePolicy,
            mountRealms,
            anonymousCallers && anonymousRequest
              ? { callers: anonymousCallers, request: anonymousRequest }
              : undefined,
          ),
        );
    // The realms this search does work for: those it reads rows from. Each
    // one's link-shape level follows the requests that name it, and the
    // database connections the search draws on are shared out by them.
    let working = named.filter(
      (realm) => access.readable.has(realm) || access.scoped.has(realm),
    );
    attributeSearchRequest(ctxt, working);
    await withSearchConnectionTenant(ctxt, working, () =>
      respond(ctxt, named, payload, access, declaredLinks, {
        requested,
        resolvedByServer,
        mountRealms,
        unshareableFormats,
        refusal,
      }),
    );
  };

  // The live-search cache key a hidden refusal is answered under. Every hidden
  // refusal searches the same rendering, which names no operation and no type,
  // so keyed by that alone they would all share one entry, and a refused probe
  // would hit where a declared query misses, telling the two apart by the
  // cache rather than by the body. So it is keyed by what the request asked
  // for, as a declared query is keyed by what that resolves to, and it reads
  // generations through the type the request names, as a declared query reads
  // them through the type its filter anchors to.
  function refusalCacheIdentity(
    request: Record<string, unknown>,
  ): RefusalCacheIdentity {
    let { operation, on, params } = request;
    return {
      key: { operation, on, ...(params === undefined ? {} : { params }) },
      typeAnchors: isCodeRef(on) ? [on] : undefined,
    };
  }

  // What each realm reached only through its policy contributes to this
  // search: the grant filters for one whose policy admits the query, and
  // nothing at all for one whose policy does not.
  //
  // A realm whose policy cannot be judged — it will not mount, or its policy
  // will not load — is failed rather than denied. The fan-out counts it as a
  // realm that did not answer, exactly as it counts a realm whose search
  // fails, so the result says it is incomplete rather than passing the
  // missing rows off as rows that do not exist. Either way its rows are
  // withheld, never served unscoped.
  //
  // Mounting a realm to ask is work a search of realms the caller reads never
  // does, and neither does a search on no type, which no rule could admit. Nor
  // is a realm mounted when its `realm.json` names no policy: with no policy
  // there is nothing to ask, and it contributes nothing, as a realm whose
  // policy grants nothing does.
  //
  // A request that authenticated nobody is searched in each realm that
  // admitted it (`anonymous`), and each counts the search against the
  // caller's budget there once its grants have scoped it. A realm that turns
  // the caller away, its budget spent or its count unreadable, is failed: its
  // rows are withheld and the result is marked incomplete, while the other
  // realms still answer.
  async function policyAccess(
    readable: Set<string>,
    grantCandidates: string[],
    invocation: SearchInvocation | undefined,
    principal: SearchPrincipal | undefined,
    realmsThatMayNamePolicy: (urls: string[]) => Promise<string[]>,
    mountRealms: MountRealms,
    anonymous?: { callers: Map<string, AnonymousCaller>; request: Request },
  ): Promise<RealmAccess> {
    let access: RealmAccess = {
      readable,
      scoped: new Map(),
      logAccess: new Map(),
      grantsForType: new Map(),
      realms: new Map(),
      judgedFor: new Map(),
      failed: new Set(),
    };
    if (
      grantCandidates.length === 0 ||
      !invocation?.types.length ||
      (!principal && !anonymous)
    ) {
      return access;
    }
    let asked = await realmsThatMayNamePolicy(grantCandidates);
    let realms = await mountRealms(asked);
    await Promise.all(
      realms.map(async (realm, index) => {
        let url = asked[index];
        if (!realm) {
          access.failed.add(url);
          return;
        }
        let caller = anonymous?.callers.get(url);
        if (anonymous && !caller) {
          return;
        }
        if (caller?.turnedAway) {
          access.failed.add(url);
          return;
        }
        try {
          // A caller who isn't signed in is judged only by the grants this
          // realm's admission let their address in through, and the one that
          // scopes the search is the one it is counted against.
          let scope = await policyQueryScope(realm.operationCore, {
            ...invocation,
            principal: caller
              ? { kind: 'anonymous', request: caller.request }
              : principal!,
            transport: 'federated-search',
          });
          if (scope.kind !== 'scoped') {
            return;
          }
          if (
            anonymous &&
            caller &&
            (await realm.countAnonymousSearch(anonymous.request, caller))
              .kind !== 'counted'
          ) {
            access.failed.add(url);
            return;
          }
          access.scoped.set(url, scope.filters);
          // What a card query's log binding reads of this realm's logs: what
          // the caller's log-line grants here admit, as on the realm's own
          // `_search`. A caller not signed in reads none.
          access.logAccess.set(
            url,
            await realm.logAccessUnderPolicy(
              principal?.kind === 'user' && !caller
                ? principal.user
                : undefined,
            ),
          );
          // What a linked card read for this search (a link facet's label, a
          // `linkedFrom` card) faces: its own type's grants, judged for the
          // same caller, as on the realm's own `_search`.
          let judged = new Map<string, Promise<Filter[] | null>>();
          let grantsFor = (type: CodeRef) => {
            let key = `${type && 'module' in type ? type.module : ''}#${type && 'name' in type ? type.name : ''}`;
            let known = judged.get(key);
            if (!known) {
              known = (async () => {
                try {
                  let own = await policyQueryScope(realm.operationCore, {
                    ...invocation,
                    types: [type],
                    principal: caller
                      ? { kind: 'anonymous', request: caller.request }
                      : principal!,
                    transport: 'federated-search',
                  });
                  return own.kind === 'scoped' ? own.filters : null;
                } catch (err: unknown) {
                  if (isOperationFailure(err)) return null;
                  throw err;
                }
              })();
              judged.set(key, known);
            }
            return known;
          };
          access.grantsForType.set(url, grantsFor);
          access.realms.set(url, realm);
          access.judgedFor.set(
            url,
            caller
              ? `anonymous:${caller.clientIP ?? ''}`
              : principal?.kind === 'user'
                ? `user:${principal.user}`
                : 'none',
          );
        } catch (e) {
          // Not a policy that could not be judged but a principal no policy
          // may be asked about, which only broken wiring gets here with. It
          // fails the whole search rather than passing for a realm that did
          // not answer.
          if (e instanceof RealmAuthorityPolicyScopeError) {
            throw e;
          }
          log.warn(
            `the policy of ${url} could not be judged for a search, so the search is answered without that realm's rows and marked incomplete`,
            e,
          );
          access.failed.add(url);
        }
      }),
    );
    return access;
  }

  // The realm a named query's declaration is read through. The realms are
  // offered in groups, and a group is looked at only once no realm in the
  // groups before it will mount. Within a group, one this process already
  // holds is taken where there is one, and otherwise the first that mounts.
  // They are mounted one at a time, in the order offered, so no realm is
  // mounted past the one read through. A realm that will not mount is passed
  // over, as the fan-out passes over a realm it cannot reach, so it decides
  // nothing for the realms after it. `undefined` when none will mount.
  //
  // For a type whose module this server serves, the definition entry belongs
  // to the module's own realm whichever realm reads it; for one served
  // elsewhere, it is read with the reading realm owner's credentials — so the
  // realms the caller reads are offered first, and a realm reached only
  // through its policy reads a declaration only when none of those will. Such
  // a realm reads the declaration a request naming only that realm would
  // read, so reading through it tells the caller nothing that request would
  // not.
  async function realmToResolveThrough(
    groups: Array<() => Promise<string[]>>,
    mountRealms: MountRealms,
  ) {
    for (let group of groups) {
      let urls = await group();
      let held = urls.map((url) => reconciler.mounted.get(url)).find(Boolean);
      if (held) {
        return held;
      }
      for (let url of urls) {
        let [realm] = await mountRealms([url]);
        if (realm) {
          return realm;
        }
      }
    }
    return undefined;
  }

  // The ad-hoc query a named one resolves to, with the link strategy its
  // results are served under, or nothing once the refusal has been answered.
  // The declaration is read through `resolvingRealm`.
  //
  // The realms the query may search are `scope`, the realms the request names,
  // so resolving it never reaches a realm the request did not name. What each
  // of them then contributes is decided after, realm by realm.
  async function resolveNamedSearch(
    ctxt: Koa.Context,
    payload: Record<string, unknown>,
    {
      resolvingRealm,
      scope,
      principal,
    }: {
      resolvingRealm: Realm;
      scope: string[];
      principal: SearchPrincipal | undefined;
    },
  ) {
    try {
      return await resolveNamedQuery(resolvingRealm.operationCore, payload, {
        principal,
        realms: scope,
        correlationId: sanitizeLoggingCorrelationId(
          ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
        ),
      });
    } catch (e) {
      if (!isOperationFailure(e)) {
        throw e;
      }
      await setContextResponse(
        ctxt,
        new Response(JSON.stringify(errorsDocument(e.error)), {
          status: e.error.status,
          headers: { 'content-type': SupportedMimeType.CardJson },
        }),
      );
      return undefined;
    }
  }

  async function respond(
    ctxt: Koa.Context,
    realmList: string[],
    payload: unknown,
    access: RealmAccess,
    declaredLinks: LinkStrategy | undefined,
    {
      requested,
      resolvedByServer,
      mountRealms,
      unshareableFormats,
      refusal,
    }: {
      requested: string[];
      resolvedByServer: boolean;
      mountRealms: MountRealms;
      // The formats a named query's declaration serves its rows data-only
      // for, none for an ad-hoc search.
      unshareableFormats: PrerenderedHtmlFormat[];
      // Set for a named query whose refusal is hidden from the caller, which
      // is answered with no rows (see `refusalCacheIdentity`).
      refusal?: RefusalCacheIdentity;
    },
  ) {
    let handlerStart = Date.now();
    // Slots the query-shape line is assembled from. `shape` is filled in as
    // soon as the query parses — a request that never gets that far has no
    // shape to report — and the rest are stamped by whichever path answers.
    let shape: SearchShapeDescriptor | undefined;
    let cacheOutcome: SearchShapeCacheOutcome = 'none';
    let resultCount: number | null = null;
    let resultTotal: number | null = null;
    let resultIncomplete: boolean | null = null;
    let loggingCorrelationId = sanitizeLoggingCorrelationId(
      ctxt.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
    );
    let timings =
      loggingCorrelationId !== null ? new RequestTimings() : undefined;

    let grammar = federatedEntryGrammar();
    let parsed;
    let request = await fetchRequestFromContext(ctxt);
    try {
      let parseRequest = async () =>
        parseFederatedEntryQuery(
          grammar,
          payload === undefined
            ? await parseSearchRequestPayload(request)
            : payload,
        );
      parsed = timings
        ? await timings.time('parse', parseRequest)
        : await parseRequest();
    } catch (e) {
      if (e instanceof SearchRequestError) {
        await respondToInvalidSearch(ctxt, e);
        return;
      }
      throw e;
    }

    let cacheOnlyDefinitions = ctxt.get(DURING_PRERENDER_HEADER).length > 0;
    // Inside a prerender the search skips the `loadLinks` relationship-
    // assembly pass entirely: the host re-resolves every result from its raw
    // card+source file, so the transitive `included[]` expansion is
    // throwaway work in this path. Same gating as `cacheOnlyDefinitions`.
    //
    // This is also what keeps the assembled-resource budget off a render's
    // search: the pass the budget bounds does not run at all here, so there is
    // nothing to exempt. The budget's exemption is carried by the routes that
    // do run the pass during a render — the card+html entry leg.
    let omitIncluded = cacheOnlyDefinitions;
    let jobPriority = sanitizeJobPriorityHeader(
      ctxt.get(PRERENDER_JOB_PRIORITY_HEADER),
    );
    let prerenderJobId = sanitizePrerenderJobId(
      ctxt.get(PRERENDER_JOB_ID_HEADER),
    );
    // Two bounds are enforced server-side: a hard page-size ceiling (applied
    // just below) and the wall-clock time budget (further down). A wall-clock
    // cutoff can't live client-side, and a page ceiling must bound the result
    // set even when the client card cap was skipped. The realms fan-out and
    // concurrency caps stay client-side on the card `@context` surface, since
    // the trusted host must be free to exceed them.
    //
    // The time budget holds on every live search, on either leg. A render's
    // search is exempt: cutting it off would fail the render, whose own
    // timeout already bounds it.
    let timeBudgeted = !cacheOnlyDefinitions;

    // The server page bounds hold on every search, whichever leg it asks for
    // and whoever sends it. An absent page is clamped to the default so the
    // query carries a LIMIT; an explicit one is honored to the absolute maximum
    // and clamped to it above, which is logged. Either way the server never
    // assembles/serializes an unbounded result set, and the true match count
    // rides `meta.page.total` so a short page is visible to the caller.
    //
    // The prerendered-HTML leg is bounded too: a row's markup can run to tens
    // of KB, so an unpaged HTML search of a large public realm is a response
    // of tens of MB that needs no authentication to request. A render's own
    // searches are bounded as well, because the headers that mark a render are
    // set by the caller, so an exemption keyed on them is one anyone can
    // claim. Clamping never rejects, so a render still draws the first page.
    // A clamped page says so in `meta.warnings` (`page-size-clamped`), and
    // the page the default gave a query that named none says so when it cut
    // the answer short (`default-page-truncated`), on either leg.
    let asked = parsed.itemQuery;
    parsed.itemQuery = grammar.boundPage(asked);
    let pageClamp = pageSizeClampWarning(asked, parsed.itemQuery);
    // The bound is rows per response. Results by realm (the default) are each
    // realm's own page, concatenated, so the realms that contribute rows share
    // the absolute maximum: naming more realms — and a caller may name every
    // public one — doesn't buy a larger response. Merged results (the union
    // statement, or the merge of each realm's top rows) are one page across
    // every realm, already held to the absolute maximum by the page bound
    // above, so no share is taken: the page keeps the size and number asked.
    if (parsed.federation?.results !== 'merged') {
      parsed.itemQuery = applyFederatedRowBudget(
        parsed.itemQuery,
        new Set(
          realmList.filter(
            (realm) => access.readable.has(realm) || access.scoped.has(realm),
          ),
        ).size,
      );
    }
    let defaultPage: { size?: unknown; number?: unknown } | undefined =
      takesDefaultPage(asked) ? parsed.itemQuery.page : undefined;

    // The query each policy-scoped realm runs. Composed here, off the bounded
    // query, so the page the engine fills is a page of rows the policy admits:
    // it pages over the composed filter rather than over the caller's and then
    // discarding, which is what keeps a policy-filtered page full rather than
    // sparse. Every other realm runs `parsed` untouched.
    // A card query's `select` (a table of values) is answered for a search
    // naming one realm, as that realm's own `_search` answers it: the grants
    // decide, not the endpoint. Rows from several realms would need one order
    // across them, which entries only approximate, so a table across realms
    // is refused.
    if (parsed.columns && realmList.length !== 1) {
      await respondToInvalidSearch(
        ctxt,
        new SearchRequestError(
          'invalid-query',
          'Invalid query: select reads one realm: name one realm, or ask for entries',
          'conflicting-members',
        ),
      );
      return;
    }
    let scopedQueries = new Map<string, SearchEntryQuery>();
    for (let [realm, filters] of access.scoped) {
      // Query V2's grammar reads linked cards (`linkedFrom`, a link facet's
      // labels): each under its own type's grants, as on the realm's own
      // `_search`. Main's grammar reads none.
      let grantsFor = access.grantsForType.get(realm);
      let mounted = access.realms.get(realm);
      let scoped: SearchEntryQuery;
      if (grammar === V2_ENTRY_GRAMMAR && grantsFor && mounted) {
        let own = linkedFromInRealm(parsed, mounted.url);
        scoped = {
          ...grammar.policyScopedQuery(
            own,
            filters,
            await mounted.linkedFromGrants(own.itemQuery, grantsFor),
          ),
          grantsForType: grantsFor,
        };
      } else {
        scoped = grammar.policyScopedQuery(parsed, filters);
      }
      // Query V2's grammar binds logs: the realm's line grants decide what
      // the binding reads, as on that realm's own `_search`.
      let logAccess = access.logAccess.get(realm);
      scopedQueries.set(
        realm,
        grammar === V2_ENTRY_GRAMMAR && logAccess
          ? { ...scoped, logAccess }
          : scoped,
      );
    }
    // Whether any realm this search names is one the caller does not read.
    // Where none is, the search is the one it would be with no policy
    // anywhere: nothing composed and nothing stood in, and nothing folded into
    // its cache key beyond the mark a declared query carries.
    if (parsed.columns) {
      await respondWithTable(ctxt, {
        realm: realmList[0],
        query: scopedQueries.get(realmList[0]) ?? parsed,
        access,
        mountRealms,
        cacheOnlyDefinitions,
        signal: request.signal,
      });
      return;
    }
    let unread = realmList.filter((realm) => !access.readable.has(realm));
    // The realms the result marks policy-scoped, so a client reconciling it
    // against cards it holds adds none of theirs the server did not return.
    let scopedRealms = policyScopedRealms({
      realms: requested,
      readable: (realm) => access.readable.has(realm),
      resolvedByServer,
    });

    // How much of each result's link graph this response carries. Decided
    // after the page clamp above, since the clamped page is the only bound on
    // this search's result count and the cost of a closure scales with it —
    // and decided before the cache key below, which folds the served mode
    // because the two modes are two different response bodies.
    //
    // A prerender is already asking for less than either shape and never
    // reaches the policy; its `linkMode` stays `prerender` and it reports no
    // decision inputs, because none were consulted.
    let linkShapeDecision: LinkShapeDecision | null = cacheOnlyDefinitions
      ? null
      : linkShapePolicy.decideAcross({
          realms: realmList,
          rowClass: rowClassForPageSize(
            parsed.itemQuery.page?.size as number | undefined,
          ),
          requested: requestedLinkShape(ctxt.get(X_BOXEL_LINK_SHAPE_HEADER)),
        });
    // A named query's declaration is the other half: it may narrow what the
    // policy decided, and the policy may narrow what it declares, but neither
    // widens the other. It is the same for every realm the search fans out to,
    // since the declaration was resolved once, for the whole search.
    let links = effectiveLinkStrategy(
      declaredLinks,
      linkShapeDecision?.mode === 'links-only',
    );
    let searchOpts: {
      cacheOnlyDefinitions?: true;
      omitIncluded?: true;
      links?: LinkStrategy;
      unshareableFormats?: PrerenderedHtmlFormat[];
      priority?: number;
    } = {};
    if (cacheOnlyDefinitions) searchOpts.cacheOnlyDefinitions = true;
    if (omitIncluded) searchOpts.omitIncluded = true;
    // Carried only when it narrows, so a search served whole keys without it.
    if (links !== 'full') searchOpts.links = links;
    // Likewise carried only when the declaration withholds a format, and never
    // on a render's search: that keeps every format's markup, since what it
    // draws becomes part of the embedding card's own prerendered HTML, which
    // that card's own declarations govern. It folds into the cache key below
    // with the rest of these, because the two are different response bodies.
    // An OAuth caller's search is never a render's, whatever it says: a tab
    // token's tab answers its caller with what it draws, and an access
    // token's caller sets their own headers.
    if (
      unshareableFormats.length > 0 &&
      (!cacheOnlyDefinitions || getMultiRealmAuthorization(ctxt).oauthCaller)
    ) {
      searchOpts.unshareableFormats = unshareableFormats;
    }
    if (jobPriority !== null) searchOpts.priority = jobPriority;

    // The inner cache key: the membership query is the key's `query` member
    // (canonicalized by the cache), and every other body-changing request
    // member folds into `opts` — the parsed fieldset, the applied (bound or
    // defaulted) htmlQuery, and any non-empty `cardUrls` subset (an empty
    // array is a no-op filter, so folding `[]` would fragment the cache
    // against an equivalent request that omits it). The htmlQuery folds only
    // when the fieldset puts the html branch in play: a fieldset without
    // `html` makes it inert — the body is identical regardless — so keying
    // on it would fragment the cache and split ETags across equivalent
    // responses.
    let cacheKeyOpts: Record<string, unknown> = {
      ...searchOpts,
      fieldset: parsed.fieldset,
    };
    // A clamped page's notice is part of the body, and it names the size
    // asked for, so that size keys the cache too (folded only when it was
    // clamped, so other keys stay as they were).
    if (pageClamp) {
      cacheKeyOpts.pageSizeAsked = pageClamp.message;
    }
    // Whether the default page applied decides whether a short page carries
    // the default-page notice, and the federated share can give a default page
    // and a named one the same size, so it keys the cache too (folded only
    // when the default applied).
    if (defaultPage) {
      cacheKeyOpts.defaultPage = true;
    }
    if (parsed.fieldset.html) {
      cacheKeyOpts.htmlQuery = parsed.htmlQuery;
    }
    if (parsed.cardUrls?.length) {
      cacheKeyOpts.cardUrls = parsed.cardUrls;
    }
    // `scope` changes which row kinds the response contains, so it must key the
    // cache — otherwise a `scope: 'cards'` and a `scope: 'all'` request for the
    // same query would collide on one ETag/body. An explicit `'all'` folds the
    // same as an absent scope (both mean the default), so the two spellings
    // share one cache entry/ETag — which also keeps the key identical to
    // pre-scope requests.
    if (parsed.scope && parsed.scope !== 'all') {
      cacheKeyOpts.scope = parsed.scope;
    }
    // A merged federation orders, pages and sections the body differently
    // from a per-realm one, so it keys the body. Folded only when set, so
    // other keys stay as they were.
    if (parsed.federation?.results === 'merged') {
      cacheKeyOpts.federation = 'merged';
    }
    // The mark is part of the body, and it is the one part a declared query
    // and the ad-hoc query it resolves to do not share, so it keys the cache
    // too. Folded only when some realm carries it, like the policy scope.
    if (scopedRealms.length > 0) {
      cacheKeyOpts.policyScopedRealms = scopedRealms;
    }
    if (refusal) {
      cacheKeyOpts.refusedNamedQuery = refusal.key;
    }
    // What each realm the caller does not read contributed: the grant filters
    // composed into its query, or that it contributed no rows, or that its
    // policy could not be judged. The realms a caller reads and the ones their
    // policy reaches decide the body, so two callers asking the same question
    // of the same realms share one entry only where each realm answered both
    // of them the same way — which, for a grant reading `actor()`, it never
    // does. Folded only when some realm is one the caller does not read, so
    // a search of realms the caller reads keys the way it would with no
    // policy anywhere.
    if (unread.length > 0) {
      cacheKeyOpts.policyScope = Object.fromEntries(
        [...new Set(unread)]
          .sort()
          .map((realm) => [
            realm,
            access.scoped.get(realm) ??
              (access.failed.has(realm) ? 'failed' : 'none'),
          ]),
      );
      // A query that reads linked cards (a facet's labels, a `linkedFrom`
      // card) reads each under its own type's grants, judged for this caller,
      // so its answer is this caller's even where the query's grant filters
      // name no one.
      if (grammar === V2_ENTRY_GRAMMAR && readsLinkedCards(parsed)) {
        cacheKeyOpts.linkedCardsJudgedFor = Object.fromEntries(
          [...access.judgedFor].sort(([a], [b]) => a.localeCompare(b)),
        );
      }
    }

    // `loggingCorrelationId` / `timings` deliberately stay OUT of the
    // cache-key opts (per-request values would make every key unique) and
    // ride the run-time opts instead.
    let runSearchOpts = {
      ...searchOpts,
      ...(loggingCorrelationId !== null ? { loggingCorrelationId } : {}),
      ...(timings ? { timings } : {}),
    };

    let consumingRealm = sanitizeConsumingRealmHeader(
      ctxt.get(X_BOXEL_CONSUMING_REALM_HEADER),
    );

    // Built from the query the search will actually run — the page ceiling
    // above has already been applied — so the reported page size is
    // the one the index saw, not the one the caller asked for. The link mode
    // travels with it because the same query costs differently in each, and no
    // header on the request is a reliable stand-in: `x-boxel-during-prerender`
    // is raised by the module, file-extract and command-runner routes too,
    // while the job and consuming-realm headers ride only the render route's
    // visit.
    let linkMode: SearchShapeLinkMode = cacheOnlyDefinitions
      ? 'prerender'
      : searchShapeLinkMode(links);
    shape = describeSearchShape({
      // The shape line reads the members both grammars share.
      query: parsed as LegacySearchEntryQuery,
      realms: realmList,
      linkMode,
      ...(linkShapeDecision
        ? {
            // What was asked for includes what the invoked query declares, so
            // a declaration's narrowing is never reported as the policy
            // downgrading the request.
            requestedLinkMode: searchShapeLinkMode(
              effectiveLinkStrategy(
                declaredLinks,
                linkShapeDecision.requested === 'links-only',
              ),
            ),
            linkShapeLoad: linkShapeDecision.load,
            linkShapeLevel: linkShapeDecision.level,
            linkShapeRowClass: linkShapeDecision.rowClass,
          }
        : {}),
      correlationId: loggingCorrelationId,
      jobId: prerenderJobId,
      consumingRealm,
      jobPriority,
    });

    // Lazy-mount inside runSearch so cache hits (304 / cached body) skip the
    // lazy-mount work entirely.
    // `abandoned` aborts once nobody is waiting for this computation any more:
    // the client went away (or, for a computation coalesced across requests,
    // every client did). It stops the search like the time budget does, its
    // SQL included.
    let runSearch = async (abandoned?: AbortSignal) => {
      let doRun = async (budgetSignal?: AbortSignal) => {
        let signal = mergeAbortSignals(budgetSignal, abandoned);
        // Each realm gets its own deadline inside the request's budget, so
        // one slow realm is reported as a timeout and the rest still answer.
        let realmDeadline = timeBudgeted ? realmDeadlineWithin() : undefined;
        // Only the realms rows are read from are mounted: the caller reads
        // them, or their policy scopes the caller into them. A realm an
        // earlier step of the request already tried to mount is answered as
        // that step found it, so one that would not mount is not tried again.
        let working = realmList.filter(
          (realm) => access.readable.has(realm) || access.scoped.has(realm),
        );
        let resolveRealms = () => mountRealms(working, { consumingRealm });
        let workingInstances = timings
          ? await timings.time('resolveRealms', resolveRealms)
          : await resolveRealms();
        let realmInstances =
          unread.length === 0
            ? workingInstances
            : realmInstancesFor(realmList, working, workingInstances, access);
        let fanOutOpts = {
          ...runSearchOpts,
          ...(signal ? { signal } : {}),
          ...(realmDeadline !== undefined ? { realmDeadline } : {}),
        };
        // A merged search over realms the caller reads outright that all
        // share this server's index database runs as one statement over all
        // of them (the union path, Query V2's grammar only); any other runs
        // in each realm and is merged.
        let unionRealms =
          grammar === V2_ENTRY_GRAMMAR
            ? unionRealmsFor(realmList, working, workingInstances, access)
            : undefined;
        let merged =
          unionRealms && !unionPathRefusal(parsed, unionRealms)
            ? await searchEntryUnion(
                unionRealms as UnionRealm[],
                parsed,
                fanOutOpts,
              )
            : await grammar.searchEntryRealms(
                realmInstances,
                parsed,
                fanOutOpts,
                scopedQueries.size === 0
                  ? undefined
                  : queryForRealmInstance(
                      realmInstances,
                      realmList,
                      scopedQueries,
                      parsed,
                    ),
              );
        let doc = withDefaultPageTruncation(
          withPageSizeClampWarning(
            markPolicyScoped(merged, scopedRealms),
            pageClamp,
          ),
          defaultPage,
        );
        // If the budget already fired, skip stringifying a document we're about
        // to discard (the time-budget race has already resolved with the 408).
        signal?.throwIfAborted();
        // Counted here rather than off the response because only this path
        // holds a document: a cache hit, a join and a 304 all answer from a
        // body another request computed, and they report no counts at all
        // rather than re-parsing one to invent them. An incomplete merge
        // reports no total either — it sums only the realms that answered, so
        // publishing it would claim a number over the rows whose absence made
        // it unknowable.
        resultCount = doc.data?.length ?? 0;
        resultIncomplete = doc.meta.incomplete === true;
        resultTotal = resultIncomplete ? null : (doc.meta.page?.total ?? null);
        // Serialize compact: an entry doc can run to many MB, so indentation
        // whitespace is pure wire overhead the consumer parses straight back off.
        let stringify = async () => JSON.stringify(doc);
        let body = timings
          ? await timings.time('stringify', stringify)
          : await stringify();
        // A merge some realm failed to answer (a timeout, a definition that
        // could not be read) is served to this caller as it is, but never
        // retained: a cached copy would keep answering with the failed
        // realm's rows missing after it recovers.
        if (resultIncomplete) {
          throw new UncacheableSearchBody(body);
        }
        return body;
      };
      // Cut an over-budget live search off (408) rather than run it to
      // completion; the signal stops the `loadLinks` fan-out promptly.
      return timeBudgeted ? runWithSearchTimeBudget(doRun) : doRun();
    };

    // Called once by whichever path answers the request — a fresh compute, any
    // of the cache outcomes, a 304, the time-budget cutoff, or a throw. The
    // stage timeline rides the caller's correlation id and so is emitted only
    // for an instrumented request; the query-shape line is emitted for every
    // request that got far enough to have a shape, which is what makes a load
    // event replayable from logs alone.
    let emitTelemetry = (override?: { status?: number }) => {
      if (timings && loggingCorrelationId !== null) {
        emitSearchTiming(
          `corr=${loggingCorrelationId}` +
            (prerenderJobId ? ` job=${prerenderJobId}` : '') +
            ` handler=${Date.now() - handlerStart}ms ` +
            timings.toLogFragment(),
        );
      }
      if (shape) {
        emitSearchShape({
          ...shape,
          results: resultCount,
          total: resultTotal,
          incomplete: resultIncomplete,
          cache: cacheOutcome,
          status: override?.status ?? ctxt.status,
          totalMs: Date.now() - handlerStart,
        });
      }
    };

    let jobId = searchCache ? prerenderJobId : null;
    // A query that binds a log's lines (`isLogBinding`) is never served from
    // a cache: the caches are keyed by the realms' index generations, which
    // an append the realm indexes as it lands does not move, so a cached
    // answer would miss the appended lines.
    let bindsLog = Object.values(parsed.itemQuery.let ?? {}).some((binding) =>
      isLogBinding(binding),
    );
    try {
      await respondWithJobScopedSearchCache(ctxt, {
        searchCache: bindsLog ? undefined : searchCache,
        jobId,
        consumingRealm,
        realms: realmList,
        // Keyed by its canonical JSON, whichever grammar read it.
        query: parsed.itemQuery as Query,
        opts: cacheKeyOpts,
        runSearch,
        emitTelemetry,
        recordCacheOutcome: (outcome) => {
          cacheOutcome = outcome;
        },
        liveSearch: bindsLog
          ? undefined
          : {
              cache: liveSearchCache,
              dbAdapter,
              virtualNetwork,
              typeAnchors: refusal ? refusal.typeAnchors : parsed.typeAnchors,
              // Only realms this process already holds. Resolving an anchor's
              // canonical spelling must never be the thing that forces a mount —
              // this request may well be a cache hit, which skips mounting
              // entirely.
              mountedRealm: () => {
                for (let url of realmList) {
                  let realm = reconciler.mounted.get(url);
                  if (realm) {
                    return realm;
                  }
                }
                return undefined;
              },
            },
      });
    } catch (e) {
      // The per-request time budget fired inside `runSearch`. A time-budgeted
      // search is never cacheable (cacheable ⟹ during-prerender ⟹ no budget), so
      // this only surfaces on the fresh-compute path and leaves no cache entry.
      if (e instanceof SearchBoundError) {
        await setContextResponse(
          ctxt,
          buildSearchErrorResponse(
            e.message,
            e.status,
            e.code,
            isDefinitionsUnavailableError(e) ? e.retryAfterSeconds : undefined,
          ),
        );
        emitTelemetry();
        return;
      }
      // The client went away and the search was stopped for it: there is no
      // one to answer. Reported as 499 (client closed request).
      if (searchRequestSignal(ctxt)?.aborted) {
        emitTelemetry({ status: 499 });
        return;
      }
      // Koa answers an escaping throw with a 500 once the handler unwinds, so
      // report that rather than the status the context is still carrying.
      emitTelemetry({ status: 500 });
      throw e;
    }
  }
}

// The body of a search that must be answered but not cached: thrown out of the
// populate so neither cache stores it (a rejected populate is never retained,
// `TtlResponseCache.getOrPopulate`), and answered by whoever catches it.
export class UncacheableSearchBody extends Error {
  readonly body: string;
  constructor(body: string) {
    super('this search body is not cacheable');
    this.name = 'UncacheableSearchBody';
    this.body = body;
  }
}

async function respondWithUncacheableBody(
  ctxt: Koa.Context,
  e: UncacheableSearchBody,
  recordCacheOutcome: (outcome: SearchShapeCacheOutcome) => void,
  emitTelemetry: () => void,
): Promise<void> {
  recordCacheOutcome('miss');
  await setContextResponse(
    ctxt,
    new Response(e.body, {
      headers: { 'content-type': SupportedMimeType.CardJson },
    }),
  );
  emitTelemetry();
}

// What a named query whose refusal is hidden from the caller is cached under:
// the members the request named it by, and the types its generations are read
// through.
interface RefusalCacheIdentity {
  key: Record<string, unknown>;
  typeAnchors: CodeRef[] | undefined;
}

// Mounts each realm, or finds it already mounted, positional with `urls`; a
// realm that will not mount is `undefined`.
type MountRealms = (
  urls: string[],
  opts?: { consumingRealm?: string | null },
) => Promise<Array<Realm | undefined>>;

// What the caller may see of each realm a search names. A realm in neither
// `readable` nor `scoped` nor `failed` contributes no rows: nothing grants the
// caller a query there, or nothing is served from it.
interface RealmAccess {
  // The realms the caller reads outright.
  readable: Set<string>;
  // The realms the caller reaches through their policy, with the grant
  // filters composed into the query each runs.
  scoped: Map<string, Filter[]>;
  // For each of those, what a card query's log binding reads of its logs.
  logAccess: Map<string, (url: string) => Promise<LogAccess>>;
  // For each of those, the grants a linked card of a given type faces (null
  // where none admits the caller), and the mounted realm.
  grantsForType: Map<string, (type: CodeRef) => Promise<Filter[] | null>>;
  realms: Map<string, Realm>;
  // For each of those, who its grants were judged for: a linked card's own
  // grants depend on the caller, as the query's grant filters may not.
  judgedFor: Map<string, string>;
  // The realms whose policy could not be judged.
  failed: Set<string>;
}

// `query` with each `linkedFrom` card named `$REALM/<path>` spelled as the
// card in `realmURL`, as that realm reads `$REALM`. A policy composes a
// `linkedFrom` into a binding on the card's id, which the engine compares as
// written.
function linkedFromInRealm(
  query: SearchEntryQuery,
  realmURL: string,
): SearchEntryQuery {
  let resolve = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(resolve);
    if (!v || typeof v !== 'object') return v;
    let out: Record<string, unknown> = {};
    for (let [key, value] of Object.entries(v)) {
      if (
        key === 'linkedFrom' &&
        value &&
        typeof value === 'object' &&
        typeof (value as { card?: unknown }).card === 'string' &&
        (value as { card: string }).card.startsWith('$REALM/')
      ) {
        let card = (value as { card: string }).card;
        out[key] = {
          ...value,
          card: new URL(card.slice('$REALM/'.length), realmURL).href,
        };
      } else {
        out[key] = resolve(value);
      }
    }
    return out;
  };
  let { filter, sort } = query.itemQuery;
  if (!JSON.stringify({ filter, sort }).includes('"$REALM/')) {
    return query;
  }
  return {
    ...query,
    itemQuery: {
      ...query.itemQuery,
      ...(filter ? { filter: resolve(filter) as typeof filter } : {}),
      ...(sort ? { sort: resolve(sort) as typeof sort } : {}),
    },
  };
}

// Whether a Query V2 search reads linked cards a policy judges apart from the
// query's own type: a facet (whose labels come from linked cards) or a
// `linkedFrom`.
function readsLinkedCards(query: SearchEntryQuery): boolean {
  return (
    Boolean((query.itemQuery as { facets?: unknown[] }).facets?.length) ||
    JSON.stringify(query.itemQuery).includes('"linkedFrom":')
  );
}

// The realm instances a fan-out searches, positional with `realmURLs`. A realm
// rows are read from is the mounted realm itself. A realm whose policy could
// not be judged is left out, so the merge counts it among the realms that did
// not answer. Every other realm answers as a search matching nothing does,
// counted in the per-realm totals like any realm that answered, so a realm
// that grants the caller nothing reads exactly as one that holds nothing for
// them.
function realmInstancesFor(
  realmURLs: string[],
  working: string[],
  workingInstances: Array<Realm | null | undefined>,
  access: RealmAccess,
) {
  let byURL = new Map<string, Realm | null | undefined>();
  working.forEach((url, index) => byURL.set(url, workingInstances[index]));
  return realmURLs.map((url) => {
    if (access.readable.has(url) || access.scoped.has(url)) {
      return byURL.get(url);
    }
    if (access.failed.has(url)) {
      return undefined;
    }
    return {
      url,
      searchEntries: async (query: SearchEntryQuery) =>
        emptySearchEntryDocument(query),
    };
  });
}

// The realms a search names as the union path reads them (see
// `searchEntryUnion`), positional with `realmURLs`: each with the access the
// caller has, and the mounted realm where rows are read from it (missing when
// it would not mount, which sends the search to the merge).
function unionRealmsFor(
  realmURLs: string[],
  working: string[],
  workingInstances: Array<Realm | null | undefined>,
  access: RealmAccess,
) {
  let byURL = new Map<string, Realm | null | undefined>();
  working.forEach((url, index) => byURL.set(url, workingInstances[index]));
  return realmURLs.map((url) => {
    let realm = byURL.get(url);
    if (access.readable.has(url)) {
      return { url: realm?.url ?? url, realm, access: 'readable' as const };
    }
    let grants = access.scoped.get(url);
    if (grants) {
      return {
        url: realm?.url ?? url,
        realm,
        access: 'scoped' as const,
        grants,
      };
    }
    return {
      url,
      access: access.failed.has(url) ? ('failed' as const) : ('none' as const),
    };
  });
}

// The query each resolved realm instance runs. The instances are positional
// with the realms the search names, so each one is matched to its query by
// where it stands rather than by the URL it reports: a realm reached through
// its policy is always handed its scoped query, and never falls through to the
// unscoped one because its URL is spelled differently from the request's.
function queryForRealmInstance(
  instances: Array<object | null | undefined>,
  realmURLs: string[],
  scopedQueries: Map<string, SearchEntryQuery>,
  unscoped: SearchEntryQuery,
): (realm: object) => SearchEntryQuery {
  let byInstance = new Map<object, SearchEntryQuery | undefined>();
  instances.forEach((instance, index) => {
    if (instance) {
      byInstance.set(instance, scopedQueries.get(realmURLs[index]));
    }
  });
  return (realm) => {
    if (!byInstance.has(realm)) {
      throw new Error('a search reached a realm it did not name');
    }
    return byInstance.get(realm) ?? unscoped;
  };
}

// The job-scoped cache + ETag/304 protocol for the federated search
// handler. Caching is gated on:
//   (a) `x-boxel-job-id` present and well-formed — only the indexer worker
//       stamps it; live user / API callers never carry it and so always see
//       fresh data,
//   (b) `x-boxel-consuming-realm` present and well-formed — the host's render
//       route only sets it during prerender.
// The caller reads both headers and passes `jobId` (already gated on a
// configured cache) and `consumingRealm`; `cacheable` is their AND.
//
// Cross-realm reads participate: within a single jobId, results are pinned to
// the first observation even if a peer realm swaps its `boxel_index`
// mid-batch — "one consolidated view of the realm-server's state per indexing
// batch". Same-process writes (the batch's own swap) still trip
// `Realm.update`'s onInvalidation, so the cache only freezes peer-realm swaps
// within the job's lifetime. The key carries what separates one caller's
// answer from another's — the realms named, and for each one the caller does
// not read, what its policy contributed — so the cache can't surface results
// across an authorization boundary.
//
// The inner key is `(realms, query, opts)`; `opts` is whatever the caller
// folds in — every request member that changes the body — so two requests
// differing on any of them get distinct entries + ETags. The ETag is
// opaque-but-deterministic over `(jobId, innerKey)`: identical inputs yield
// the same value for an entry's lifetime, and a different jobId yields a
// different value so a stale If-None-Match from a previous batch never matches
// a fresh entry. Both the ETag and the 304 path are reached only by cacheable
// callers; non-indexer traffic falls through to a plain fresh response.
async function respondWithJobScopedSearchCache(
  ctxt: Koa.Context,
  args: {
    searchCache: JobScopedSearchCache | undefined;
    jobId: string | null;
    consumingRealm: string | null;
    realms: string[];
    query: Query;
    opts: unknown;
    runSearch: (abandoned?: AbortSignal) => Promise<string>;
    emitTelemetry?: () => void;
    // Which cache, if any, answered — reported before the response is sent so
    // the telemetry emitted alongside it carries the outcome.
    recordCacheOutcome?: (outcome: SearchShapeCacheOutcome) => void;
    liveSearch?: {
      cache: LiveSearchCache;
      dbAdapter: DBAdapter;
      virtualNetwork: VirtualNetwork;
      typeAnchors: CodeRef[] | undefined;
      mountedRealm: () => Realm | undefined;
    };
  },
): Promise<void> {
  let emitTelemetry = args.emitTelemetry ?? (() => {});
  let recordCacheOutcome = args.recordCacheOutcome ?? (() => {});
  let cacheable = args.searchCache && args.jobId && args.consumingRealm;
  try {
    await respondThroughSearchCaches(ctxt, args, {
      cacheable: Boolean(cacheable),
      emitTelemetry,
      recordCacheOutcome,
    });
  } catch (e) {
    if (e instanceof UncacheableSearchBody) {
      await respondWithUncacheableBody(
        ctxt,
        e,
        recordCacheOutcome,
        emitTelemetry,
      );
      return;
    }
    throw e;
  }
}

async function respondThroughSearchCaches(
  ctxt: Koa.Context,
  args: Parameters<typeof respondWithJobScopedSearchCache>[1],
  {
    cacheable,
    emitTelemetry,
    recordCacheOutcome,
  }: {
    cacheable: boolean;
    emitTelemetry: () => void;
    recordCacheOutcome: (outcome: SearchShapeCacheOutcome) => void;
  },
): Promise<void> {
  let { searchCache, jobId, consumingRealm, realms, query, runSearch } = args;
  // Aborts when this request's client goes away before its response is
  // written.
  let abandoned = searchRequestSignal(ctxt);

  if (cacheable) {
    // Fold each realm's generation fingerprint (index + prerendered-HTML) into
    // the cache key so the ETag advances when either channel does — a cached
    // `304` can't pin an HTML-less or older-rendering result after newer HTML
    // lands. The consuming realm's rides along even when the query does not
    // search it: another writer's pass can commit to that realm while this
    // job runs, and the linked resources a result carries can live there.
    // Purely a key change: it only fragments the cache, and the body a miss
    // produces reflects the current DB state.
    let generations = await searchCache!.realmGenerations([
      ...new Set([...realms, consumingRealm!]),
    ]);
    let keyOpts = { ...(args.opts as Record<string, unknown>), generations };
    let expectedEtag = searchCache!.computeETag({
      jobId: jobId!,
      realms,
      query,
      opts: keyOpts,
    });
    let ifNoneMatch = ctxt.get('If-None-Match');
    if (ifNoneMatch && ifNoneMatchMatches(ifNoneMatch, expectedEtag)) {
      // Only honor 304 when the cache still has the body — a TTL-evicted slot
      // whose ETag the caller happens to remember must fall through and
      // re-populate, otherwise a follow-up request would find nothing to
      // revalidate against.
      let cached = await searchCache!.getCached({
        jobId: jobId!,
        realms,
        query,
        opts: keyOpts,
      });
      if (cached !== undefined) {
        ctxt.status = 304;
        ctxt.set('ETag', expectedEtag);
        recordCacheOutcome('not-modified');
        emitTelemetry();
        return;
      }
    }
    let body = await searchCache!.getOrPopulate({
      jobId: jobId!,
      realms,
      query,
      opts: keyOpts,
      populate: () => runSearch(abandoned),
      onOutcome: (decided) =>
        recordCacheOutcome(decided === 'hit' ? 'job-hit' : 'job-miss'),
    });
    await setContextResponse(
      ctxt,
      new Response(body, {
        headers: {
          'content-type': SupportedMimeType.CardJson,
          ETag: expectedEtag,
        },
      }),
    );
    emitTelemetry();
    return;
  }

  // The live (non-indexer) path: coalesce identical concurrent requests and
  // serve a short-TTL cache. The key folds in each realm's generation
  // fingerprints, scoped to the types this query's filter is anchored on — so
  // a swap on one of those types changes the key and the next request
  // recomputes, while a swap on a type the query cannot match leaves the entry
  // reachable. A query with no readable anchors, and one whose anchors have
  // not been resolved to their index keys yet, take the realm-wide
  // generation, which every index batch advances. See
  // `resolveSearchGenerations` for what the scoped key does and does not
  // cover; for a change outside the anchors the TTL is the staleness bound
  // rather than merely a retention bound.
  // A body computed for one caller is served to another only under the same
  // key, and the key carries every input that tells their answers apart: the
  // realms named, and for each one the caller does not read, what its policy
  // contributed (`policyScope`).
  if (args.liveSearch) {
    // Off the critical path: resolves the anchors whose keys are cold or aged
    // out so a later request is scoped, and never blocks this one.
    warmSearchTypeWatermarkKeys({
      anchors: args.liveSearch.typeAnchors,
      virtualNetwork: args.liveSearch.virtualNetwork,
      mountedRealm: args.liveSearch.mountedRealm,
    });
    let generations = await resolveSearchGenerations(
      args.liveSearch.dbAdapter,
      realms,
      args.liveSearch.typeAnchors,
      args.liveSearch.virtualNetwork,
    );
    let { body, outcome } = await args.liveSearch.cache.getOrPopulate({
      realms,
      query,
      opts: { ...(args.opts as Record<string, unknown>), generations },
      populate: runSearch,
      // A computation shared by several requests stops only when every one of
      // them has gone (see `TtlResponseCache.getOrPopulate`).
      ...(abandoned ? { signal: abandoned } : {}),
      // A joiner or a hit holds no result document of its own, so it stops
      // counting toward the search admission ceiling here rather than when
      // its response ends; the ceiling is then a bound on concurrent
      // computations, which is what holds the heap. The request itself stays
      // counted toward the link-shape policy's reading until its response
      // ends, because it goes on waiting for the computation it joined.
      onOutcome: (decided) => {
        recordCacheOutcome(decided);
        if (decided !== 'miss') {
          releaseSearchAdmission(ctxt);
        }
      },
    });
    // The body is a string the cache may be handing to many requests at once,
    // so it goes to Koa as-is. Wrapping it in a `Response` would encode it into
    // a stream that `setContextResponse` decodes back into a per-request copy;
    // this way a joiner's or a hit's cost on the way out is Koa's own write of
    // the shared string and nothing more.
    ctxt.status = 200;
    ctxt.set('content-type', SupportedMimeType.CardJson);
    ctxt.set(LIVE_SEARCH_CACHE_HEADER, outcome);
    ctxt.body = body;
    emitTelemetry();
    return;
  }

  let body = await runSearch(abandoned);
  await setContextResponse(
    ctxt,
    new Response(body, {
      headers: { 'content-type': SupportedMimeType.CardJson },
    }),
  );
  emitTelemetry();
}

// The answer to a search whose request is malformed. `invalid-query` and
// `invalid-render` are client request-shape errors, answered with the JSON:API
// search-error body; anything else (bad method / JSON) is a plain bad request,
// the same split as the other search handlers.
// The table a federated search naming one realm answers a `select` with:
// what that realm's own `_search` answers the same caller. A realm the caller
// reads answers the query as asked, one their policy reaches answers it
// scoped (its rows, and a linked column only where the linked card's own
// grants admit them), and one that grants them nothing answers no rows. A
// realm whose policy could not be judged answers no rows, marked incomplete,
// as the federated route reports a realm that did not answer. The page bound
// and time budget are the realm route's. Never cached: the table is
// answered fresh, as the realm's own `_search` answers it.
async function respondWithTable(
  ctxt: Koa.Context,
  {
    realm,
    query,
    access,
    mountRealms,
    cacheOnlyDefinitions,
    signal,
  }: {
    realm: string;
    query: SearchEntryQuery;
    access: RealmAccess;
    mountRealms: MountRealms;
    cacheOnlyDefinitions: boolean;
    signal: AbortSignal;
  },
): Promise<void> {
  let columns = ['id', ...query.columns!.map((c) => c.name)];
  let answer = async (doc: SearchColumnsDocument) =>
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(doc), {
        headers: { 'content-type': SupportedMimeType.CardJson },
      }),
    );
  let reads = access.readable.has(realm) || access.scoped.has(realm);
  let mounted = reads
    ? (access.realms.get(realm) ?? (await mountRealms([realm]))[0])
    : undefined;
  if (!mounted) {
    await answer({
      columns,
      rows: [],
      meta: {
        page: { total: 0 },
        ...(access.failed.has(realm) || reads ? { incomplete: true } : {}),
      },
    });
    return;
  }
  let bounded: SearchEntryQuery = {
    ...query,
    itemQuery: applyServerSearchPageBound(query.itemQuery),
  };
  let run = (budgetSignal?: AbortSignal) => {
    let merged = mergeAbortSignals(budgetSignal, signal);
    return mounted.searchColumns(bounded, {
      cacheOnlyDefinitions,
      ...(merged ? { signal: merged } : {}),
    });
  };
  try {
    await answer(
      cacheOnlyDefinitions ? await run() : await runWithSearchTimeBudget(run),
    );
  } catch (e) {
    if (e instanceof InvalidQueryError) {
      await respondToInvalidSearch(
        ctxt,
        new SearchRequestError(
          'invalid-query',
          `Invalid query: ${e.message}`,
          e.code,
        ),
      );
      return;
    }
    throw e;
  }
}

async function respondToInvalidSearch(
  ctxt: Koa.Context,
  e: SearchRequestError,
): Promise<void> {
  if (e.code === 'invalid-query' || e.code === 'invalid-render') {
    await setContextResponse(
      ctxt,
      buildSearchErrorResponse(e.message, 400, e.queryCode),
    );
  } else {
    await sendResponseForBadRequest(ctxt, e.message);
  }
}
