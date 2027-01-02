// `searchEntries` and `searchCards`: the federated search, as procedures.
// The work of `/_federated-search`, which the route's adapter
// (`handlers/handle-search.ts`) and the connector's `RealmAccess` call alike,
// so both give one answer for one caller (ADR 055 §1.1).
//
// The realm server's Clear has judged the realms the call names (a `realms`
// target, `clearRealms`): which the caller reads, which it reaches only
// through their policy, and which serve it nothing. The work does what is
// left, in this order:
//
// 1. A caller who presented no credential and named realms it can't read is
//    admitted only by those realms' policies, which the work asks, since
//    Clear asks no realm's policy (ADR 056 §1.5). A request no realm admits
//    is refused, as `clearRealms` refuses one it does not defer.
// 2. A named query is resolved into the ad-hoc query it stands for, with the
//    link strategy and the unshareable formats its declaration names.
// 3. Each realm the caller reaches only through its policy is asked what its
//    policy contributes to this search.
// 4. The query is parsed and bounded, and everything that decides the body
//    is settled: the page, the link shape, the formats withheld, and the
//    cache key that tells one caller's answer from another's.
//
// It answers with a `PreparedSearch`: the search with every decision made,
// and `compute`, which runs the fan-out and the merge. The route's adapter
// answers from a cache, or a `304`, before computing, which is HTTP's and
// stays in the adapter (ADR 055 §1.1). A caller in process computes it.
//
// A named query's own refusal and a malformed entry query are refusals of
// their own (`operation-refused`, `invalid-query`), which each server words
// with the search's error bodies. Each realm is mounted, asked and searched
// through `FederatedRealms`, never `Realm`.

import {
  applyFederatedRowBudget,
  applyServerSearchPageBound,
  describeSearchShape,
  emptySearchEntryDocument,
  isCodeRef,
  LinkShapePolicy,
  logger,
  markPolicyScoped,
  parseRealmsFromPayload,
  parseSearchEntryQueryFromPayload,
  policyScopedQuery,
  policyScopedRealms,
  registeredRealmURL,
  RequestTimings,
  rowClassForPageSize,
  runWithSearchTimeBudget,
  searchEntryRealms,
  searchEntryWireQueryFromQuery,
  SearchRequestError,
  searchShapeLinkMode,
  type AnonymousCaller,
  type CodeRef,
  type CrossRealmReader,
  type Filter,
  type LinkShapeMode,
  type PrerenderedHtmlFormat,
  type Query,
  type SearchEntryQuery,
  type SearchOpts,
  type SearchShapeDescriptor,
} from '@cardstack/runtime-common';
import {
  admitsNothing,
  effectiveLinkStrategy,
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
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type {
  Refusal,
  RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import { isRefusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Requester } from '@cardstack/runtime-common/realm-procedures/requester';
import { opensToAnonymousSearch } from '../../lib/anonymous-search-admission.ts';
import { searchedTogether } from '../../lib/searched-together.ts';
import { admitAnonymousCallers } from '../authorize-realms.ts';
import type { FederatedRealm } from '../federated-realms.ts';
import type { ServerClearance, Subject } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server:search');

// What a search reads of the request it came in on, beyond its query: each
// value a header carries, as a value. A caller in process sets none of
// them but the query.
export interface SearchRequestFacts {
  // The search runs inside a render (`x-boxel-during-prerender`).
  duringPrerender: boolean;
  // The render job's priority, and its id, which the job-scoped cache keys
  // by.
  jobPriority: number | null;
  prerenderJobId: string | null;
  // The realm whose render asked (`x-boxel-consuming-realm`).
  consumingRealm: string | null;
  // The link shape the caller asked for (`x-boxel-link-shape`).
  requestedLinkShape: LinkShapeMode;
  // The caller's correlation id, which turns on stage timings.
  loggingCorrelationId: string | null;
  // The request, for a caller who presented no credential: a realm's policy
  // admits such a caller by its address, and counts its search against that
  // address's budget (`FederatedRealms.admitAnonymousSearch`).
  anonymousRequest?: Request;
  // Runs database work as the named realms' tenant, so the search's
  // connections are shared out by the realms it searches. A caller with no
  // admission accounting runs the work as it is.
  withTenant<T>(realms: readonly string[], work: () => Promise<T>): Promise<T>;
}

// `searchEntries`' input: the request's payload, an entry query or a named
// query, with the realms it names.
export interface SearchEntriesInput extends SearchRequestFacts {
  payload: unknown;
}

// `searchCards`' input: a card query (`filter`, `sort`, `page`) and the
// realms to search, searched as an entry query for cards only, with each
// card's JSON and no rendering.
export interface SearchCardsInput extends SearchRequestFacts {
  query: Query;
  realms: string[];
}

// The search, with every decision that shapes its body made, ready to run.
export interface PreparedSearch {
  // The realms the search names, in order, and those it reads rows from.
  realms: string[];
  working: string[];
  // What the caches key the body by: the bounded membership query and every
  // other member that changes the body.
  itemQuery: Query;
  cacheKeyOpts: Record<string, unknown>;
  // The types the query anchors to, which the live cache reads generations
  // through.
  typeAnchors: CodeRef[] | undefined;
  // The query-shape line's fields, and the stage timeline, for a request that
  // asked for one.
  shape: SearchShapeDescriptor;
  timings: RequestTimings | undefined;
  startedAt: number;
  // What the request said of itself, which the answer's caches and
  // telemetry read.
  request: Pick<
    SearchRequestFacts,
    | 'loggingCorrelationId'
    | 'prerenderJobId'
    | 'consumingRealm'
    | 'duringPrerender'
  >;
  // Filled in by `compute`, on the path that computes a body.
  counts: {
    results: number | null;
    total: number | null;
    incomplete: boolean | null;
  };
  // Who the body is for, and whether computing it read a card in another
  // realm as them (see `CrossRealmReader`), which the live cache keys such a
  // body by. A realm-authority principal reads as the realm's owner, and is a
  // reader of its own.
  reader: { key: string; readOtherRealm: () => boolean };
  // Runs the search and serializes its document, cut off at the live search
  // time budget unless it runs inside a render (`SearchBoundError`).
  compute(): Promise<string>;
}

// Both procedures' posture: a caller who presented no credential may search
// what anyone may read, and what a realm's policy opens to it; a realm the
// caller can't read is carried, so each realm answers for itself. Both are
// shed under load: each runner's Limits step holds a slot of the search
// admission gate for the call while its search runs.
const posture = {
  callers: 'user-or-anonymous',
  unreadableRealms: 'carry',
} as const satisfies ServerDescriptor<'user-or-anonymous'>['posture'];

export const searchEntriesDescriptor: ServerDescriptor<'user-or-anonymous'> = {
  name: 'searchEntries',
  level: 'read',
  target: 'realms',
  posture,
  limits: { shed: 'search' },
};

export const searchCardsDescriptor: ServerDescriptor<'user-or-anonymous'> = {
  name: 'searchCards',
  level: 'read',
  target: 'realms',
  posture,
  limits: { shed: 'search' },
};

// How a search that fails outright is worded to the caller and named in the
// log line, by the route and by `/mcp` alike.
export const SEARCH_FAILURE = {
  answer: 'The search could not be run. Try again.',
  log: 'run a search',
};

// What the search reads of the realm server: the realms it mounts and asks,
// and the policy that decides how much of each result's link graph it
// carries.
type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'federatedRealms' | 'virtualNetwork' | 'linkShapePolicy'
>;

type Clearance = ServerClearance<AdmittedRequester<'user-or-anonymous'>>;

export const searchEntries: ServerProcedure<
  SearchEntriesInput,
  PreparedSearch,
  'user-or-anonymous',
  Reads
> = defineProcedure(searchEntriesDescriptor, searchEntriesRun);

export const searchCards: ServerProcedure<
  SearchCardsInput,
  PreparedSearch,
  'user-or-anonymous',
  Reads
> = defineProcedure(searchCardsDescriptor, searchCardsRun);

// A card query as the entry query it is searched as: its rows are cards
// only, carrying each card's JSON and no rendering.
export function entryQueryOfCardQuery(
  query: Query,
  realms: string[],
): Record<string, unknown> {
  return {
    ...searchEntryWireQueryFromQuery(query, {
      scope: 'cards',
      fields: ['item'],
    }),
    realms,
  };
}

async function searchCardsRun(
  input: SearchCardsInput,
  clearance: Clearance,
  host: Reads,
): Promise<PreparedSearch | Refusal> {
  let { query, realms, ...facts } = input;
  // A card query the entry grammar has no member for is the caller's
  // malformed query, refused as the entry query's own malformed members are.
  let payload: Record<string, unknown>;
  try {
    payload = entryQueryOfCardQuery(query, realms);
  } catch (e: unknown) {
    return refusalOf(
      clearance,
      { code: 'invalid-input' },
      `Invalid query: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  return await searchEntriesRun({ ...facts, payload }, clearance, host);
}

// Mounts each realm, or finds it already mounted, positional with `urls`; a
// realm that will not mount is `undefined`.
type MountRealms = (
  urls: string[],
  opts?: { consumingRealm?: string | null },
) => Promise<Array<FederatedRealm | undefined>>;

// What the caller may see of each realm a search names. A realm in neither
// `readable` nor `scoped` nor `failed` contributes no rows: nothing grants the
// caller a query there, or nothing is served from it.
interface SearchReach {
  // The realms the caller reads outright.
  readable: Set<string>;
  // The realms the caller reaches through their policy, with the grant
  // filters composed into the query each runs.
  scoped: Map<string, Filter[]>;
  // The realms whose policy could not be judged.
  failed: Set<string>;
  // Of the realms reached through their policy, the ones that admitted a
  // caller who isn't signed in, with the caller each admitted and the ids of
  // its grants that let the caller's address read, load code or search. Each
  // sends that caller only the linked cards they may read (ADR 062 §1.5),
  // which those grants decide.
  visitors?: Map<string, { caller: AnonymousCaller; grants: string[] }>;
}

// What a named query whose refusal is hidden from the caller is cached under:
// the members the request named it by, and the types its generations are read
// through.
interface RefusalCacheIdentity {
  key: Record<string, unknown>;
  typeAnchors: CodeRef[] | undefined;
}

async function searchEntriesRun(
  input: SearchEntriesInput,
  clearance: Clearance,
  host: Reads,
): Promise<PreparedSearch | Refusal> {
  let { federatedRealms, virtualNetwork } = host;
  let linkShapePolicy = host.linkShapePolicy ?? LinkShapePolicy.pinned('full');
  let { subject, requester } = clearance;
  if (subject.kind !== 'realms') {
    throw new Error(`a search was cleared for a ${subject.kind} target`);
  }
  let { withTenant } = input;
  let payload: unknown = input.payload;

  // 1. A caller who presented no credential, admitted only by the policies
  //    of the realms it can't read. Only an ad-hoc search naming a type can
  //    be opened to such a caller: a named query is granted by its own name,
  //    which no grant opens to them.
  let admitted = await admittedRealms(subject, requester, payload, input, host);
  if (isRefusal(admitted)) {
    return admitted;
  }
  let { readable: realmList, scoped: grantCandidates, principal } = admitted;
  let anonymousCallers = admitted.anonymousCallers;

  // Every realm the request names, in the order it names them, which is the
  // order their rows are merged in. Clear has already refused a realm the
  // registry does not know, so each of these is one the caller reads, one
  // reached only through its policy, or one nothing is served from — an
  // archived realm, which contributes no rows to anyone, or one a
  // realm-authority principal cannot read.
  let named = parseRealmsFromPayload(payload, (realm) =>
    registeredRealmURL(virtualNetwork, realm),
  );
  // It reads the index, so it is charged to these realms as the search is.
  let searched = await withTenant(named, () =>
    searchedTogether(host.dbAdapter, named),
  );
  if (searched.length < named.length) {
    let isSearched = (realm: string) => searched.includes(realm);
    named = searched;
    realmList = realmList.filter(isSearched);
    grantCandidates = grantCandidates.filter(isSearched);
    payload = { ...(payload as Record<string, unknown>), realms: named };
  }
  // The realms the request named, before a declaration narrows them. The
  // policy-scoped mark names these, so it never says which of them a
  // declaration searched.
  let requested = named;
  // What a policy fragment is looked up by: a named query runs under the
  // name it was invoked with, on the type that declares it, and an ad-hoc
  // search as `query` on the type its filter targets. A filter with no type
  // anchor names no type whose rules could admit it, so a realm the caller
  // cannot read contributes nothing to it.
  let invocation = searchInvocation(
    payload as Parameters<typeof searchInvocation>[0],
  );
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
          answer = federatedRealms.mayNamePolicy(url);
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
  let mounts = new Map<string, Promise<FederatedRealm | undefined>>();
  let mountRealms: MountRealms = (urls, opts) =>
    Promise.all(
      urls.map((url) => {
        let mount = mounts.get(url);
        if (!mount) {
          mount = federatedRealms.mount([url], opts).then(([realm]) => realm);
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

  // 2. A named query, resolved into the ad-hoc query it stands for.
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
      let resolvingRealm = await withTenant(named, () =>
        realmToResolveThrough(
          federatedRealms,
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
        let resolved = await withTenant(named, () =>
          resolveNamedSearch(request, clearance, {
            resolvingRealm,
            scope: named,
            principal,
            correlationId: input.loggingCorrelationId,
          }),
        );
        if (isRefusal(resolved)) {
          return resolved;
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

  // 3. What each realm the caller cannot read contributes. A realm whose
  //    policy admits this query is searched with the grants composed into
  //    it; every other one answers as a realm holding no matching row does.
  //    Only these realms are asked: a realm the caller reads outright never
  //    loads a policy, and a realm-authority principal has none to ask. A
  //    named query whose declaration could not be read searches no realm at
  //    all, so no policy is asked about it.
  let readable = new Set(admittingNothing ? [] : realmList);
  let candidates = new Set(grantCandidates);
  // A request that authenticated nobody is counted by each realm that
  // admitted it, against the address the request came from.
  // It is counted only for a search the realm can run, so a request whose
  // query won't parse is refused before any realm counts it.
  let anonymousRequest = anonymousCallers ? input.anonymousRequest : undefined;
  if (anonymousCallers && !anonymousRequest) {
    throw new Error('an anonymous search was admitted without its request');
  }
  if (anonymousRequest) {
    try {
      parseSearchEntryQueryFromPayload(payload);
    } catch (e) {
      if (e instanceof SearchRequestError) {
        return invalidSearch(clearance, e);
      }
      throw e;
    }
  }
  let access: SearchReach = unresolved
    ? { readable: new Set(), scoped: new Map(), failed: unresolved }
    : await withTenant(named, () =>
        policyAccess(
          readable,
          consultPolicies
            ? [...new Set(named.filter((realm) => candidates.has(realm)))]
            : [],
          invocation,
          principal,
          realmsThatMayNamePolicy,
          mountRealms,
          clearance.transport,
          anonymousCallers && anonymousRequest
            ? { callers: anonymousCallers, request: anonymousRequest }
            : undefined,
        ),
      );

  // 4. The search, settled.
  return await prepare(named, payload, access, declaredLinks, {
    requested,
    resolvedByServer,
    mountRealms,
    unshareableFormats,
    refusal,
    oauthCaller: requester.kind === 'user' && requester.oauth !== undefined,
    anonymousCaller: !principal || principal.kind === 'anonymous',
    principal,
    input,
    clearance,
    linkShapePolicy,
  });
}

// What the realms Clear judged grant the caller, once the realms a caller
// who presented no credential can't read have said whether their policy
// admits it.
async function admittedRealms(
  subject: Extract<Subject, { kind: 'realms' }>,
  requester: Requester,
  payload: unknown,
  input: SearchRequestFacts,
  { federatedRealms }: Reads,
): Promise<
  | {
      readable: string[];
      scoped: string[];
      principal?: SearchPrincipal;
      anonymousCallers?: Map<string, AnonymousCaller>;
    }
  | Refusal
> {
  if (!('anonymousPending' in subject)) {
    return subject;
  }
  let request = input.anonymousRequest;
  let admitted =
    request && opensToAnonymousSearch(payload)
      ? await federatedRealms.admitAnonymousSearch(subject.askable, request)
      : new Map<string, AnonymousCaller>();
  return admitAnonymousCallers({ ...subject, requester }, admitted);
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
  federatedRealms: Reads['federatedRealms'],
  groups: Array<() => Promise<string[]>>,
  mountRealms: MountRealms,
) {
  for (let group of groups) {
    let urls = await group();
    let held = urls.map((url) => federatedRealms.held(url)).find(Boolean);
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
// results are served under, or the refusal resolving it met, as the
// operation worded it. The declaration is read through `resolvingRealm`.
//
// The realms the query may search are `scope`, the realms the request names,
// so resolving it never reaches a realm the request did not name. What each
// of them then contributes is decided after, realm by realm.
async function resolveNamedSearch(
  payload: Record<string, unknown>,
  clearance: Clearance,
  {
    resolvingRealm,
    scope,
    principal,
    correlationId,
  }: {
    resolvingRealm: FederatedRealm;
    scope: string[];
    principal: SearchPrincipal | undefined;
    correlationId: string | null;
  },
) {
  try {
    return await resolveNamedQuery(resolvingRealm.operationCore, payload, {
      principal,
      realms: scope,
      correlationId,
    });
  } catch (e) {
    if (!isOperationFailure(e)) {
      throw e;
    }
    return refusalOf(
      clearance,
      { code: 'operation-refused', error: e.error },
      e.error.title ?? `refused ${e.error.status}`,
    );
  }
}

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
//
// The policy's decision is recorded under the transport the call came in on:
// the federated route, or `/mcp`.
async function policyAccess(
  readable: Set<string>,
  grantCandidates: string[],
  invocation: SearchInvocation | undefined,
  principal: SearchPrincipal | undefined,
  realmsThatMayNamePolicy: (urls: string[]) => Promise<string[]>,
  mountRealms: MountRealms,
  transport: Clearance['transport'],
  anonymous?: { callers: Map<string, AnonymousCaller>; request: Request },
): Promise<SearchReach> {
  let access: SearchReach = {
    readable,
    scoped: new Map(),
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
          transport: transport === 'mcp' ? 'mcp' : 'federated-search',
        });
        if (scope.kind !== 'scoped') {
          return;
        }
        if (
          anonymous &&
          caller &&
          (await realm.countAnonymousSearch(anonymous.request, caller)).kind !==
            'counted'
        ) {
          access.failed.add(url);
          return;
        }
        access.scoped.set(url, scope.filters);
        if (caller) {
          (access.visitors ??= new Map()).set(url, {
            caller,
            grants: await realm.anonymousVisitorGrants(caller),
          });
        }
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

// Parses and bounds the query, and settles everything that decides the
// body, for the realms the search names and what each contributes.
async function prepare(
  realmList: string[],
  payload: unknown,
  access: SearchReach,
  declaredLinks: LinkStrategy | undefined,
  {
    requested,
    resolvedByServer,
    mountRealms,
    unshareableFormats,
    refusal,
    oauthCaller,
    anonymousCaller,
    principal,
    input,
    clearance,
    linkShapePolicy,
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
    // The caller was judged as an OAuth caller, by an access token or a tab
    // token.
    oauthCaller: boolean;
    // The caller presented no credential.
    anonymousCaller: boolean;
    // Who the request authenticated as, which a card a result reaches in
    // another realm is read as. Absent for a caller who presented none.
    principal: SearchPrincipal | undefined;
    input: SearchRequestFacts;
    clearance: Clearance;
    linkShapePolicy: LinkShapePolicy;
  },
): Promise<PreparedSearch | Refusal> {
  let startedAt = Date.now();
  let {
    loggingCorrelationId,
    duringPrerender: cacheOnlyDefinitions,
    jobPriority,
    prerenderJobId,
    consumingRealm,
  } = input;
  let timings =
    loggingCorrelationId !== null ? new RequestTimings() : undefined;

  let parsed;
  try {
    let parseRequest = async () => parseSearchEntryQueryFromPayload(payload);
    parsed = timings
      ? await timings.time('parse', parseRequest)
      : await parseRequest();
  } catch (e) {
    if (e instanceof SearchRequestError) {
      return invalidSearch(clearance, e);
    }
    throw e;
  }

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
  // Two bounds are enforced server-side: a hard page-size ceiling (applied
  // just below) and the wall-clock time budget (in `compute`). A wall-clock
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
  parsed.itemQuery = applyServerSearchPageBound(parsed.itemQuery);
  // Each realm answers its own page and the merge concatenates them, so the
  // realms that contribute rows share the absolute maximum: naming more
  // realms — and a caller may name every public one — doesn't buy a larger
  // response.
  parsed.itemQuery = applyFederatedRowBudget(
    parsed.itemQuery,
    new Set(
      realmList.filter(
        (realm) => access.readable.has(realm) || access.scoped.has(realm),
      ),
    ).size,
  );

  // The query each policy-scoped realm runs. Composed here, off the bounded
  // query, so the page the engine fills is a page of rows the policy admits:
  // it pages over the composed filter rather than over the caller's and then
  // discarding, which is what keeps a policy-filtered page full rather than
  // sparse. Every other realm runs `parsed` untouched.
  let scopedQueries = new Map<string, SearchEntryQuery>();
  for (let [realm, filters] of access.scoped) {
    scopedQueries.set(realm, policyScopedQuery(parsed, filters));
  }
  // Whether any realm this search names is one the caller does not read.
  // Where none is, the search is the one it would be with no policy
  // anywhere: nothing composed and nothing stood in, and nothing folded into
  // its cache key beyond the mark a declared query carries.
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
  let linkShapeDecision = cacheOnlyDefinitions
    ? null
    : linkShapePolicy.decideAcross({
        realms: realmList,
        rowClass: rowClassForPageSize(
          parsed.itemQuery.page?.size as number | undefined,
        ),
        requested: input.requestedLinkShape,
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
    publiclyReadablePrerender?: true;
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
  if (unshareableFormats.length > 0 && (!cacheOnlyDefinitions || oauthCaller)) {
    searchOpts.unshareableFormats = unshareableFormats;
  }
  if (jobPriority !== null) searchOpts.priority = jobPriority;
  // A caller who presented no credential is served the markup rendered as one,
  // by each realm that has a host URL (see `publicly-readable-prerender.ts`).
  if (anonymousCaller) {
    searchOpts.publiclyReadablePrerender = true;
  }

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
  // does. A caller who isn't signed in is sent only the linked cards and
  // query-field rows the grants their address passes let them have, so those
  // grants key the realm too. Folded only when some realm is one the caller
  // does not read, so a search of realms the caller reads keys the way it
  // would with no policy anywhere.
  if (unread.length > 0) {
    cacheKeyOpts.policyScope = Object.fromEntries(
      [...new Set(unread)].sort().map((realm) => {
        let filters = access.scoped.get(realm);
        let visitor = access.visitors?.get(realm);
        return [
          realm,
          filters && visitor
            ? { filters, visitorGrants: visitor.grants }
            : (filters ?? (access.failed.has(realm) ? 'failed' : 'none')),
        ];
      }),
    );
  }

  // `loggingCorrelationId` / `timings` deliberately stay OUT of the
  // cache-key opts (per-request values would make every key unique) and
  // ride the run-time opts instead.
  // Who the results are served to: a card a result reaches in another realm
  // is read from it as them (see `CrossRealmReader`). A realm-authority
  // principal is a realm rendering its own cards, which reads as the realm's
  // owner.
  let crossRealmReader: CrossRealmReader | undefined =
    principal?.kind === 'user'
      ? { user: principal.user }
      : principal?.kind === 'realm-authority'
        ? undefined
        : { anonymous: true };
  let readOtherRealm = false;
  let runSearchOpts = {
    ...searchOpts,
    ...(loggingCorrelationId !== null ? { loggingCorrelationId } : {}),
    ...(timings ? { timings } : {}),
    ...(crossRealmReader ? { crossRealmReader } : {}),
    onCrossRealmRead: () => {
      readOtherRealm = true;
    },
  };

  // Built from the query the search will actually run — the page ceiling
  // above has already been applied — so the reported page size is
  // the one the index saw, not the one the caller asked for. The link mode
  // travels with it because the same query costs differently in each, and no
  // header on the request is a reliable stand-in: `x-boxel-during-prerender`
  // is raised by the module, file-extract and command-runner routes too,
  // while the job and consuming-realm headers ride only the render route's
  // visit.
  let shape = describeSearchShape({
    query: parsed,
    realms: realmList,
    linkMode: cacheOnlyDefinitions ? 'prerender' : searchShapeLinkMode(links),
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

  // The realms rows are read from: the caller reads them, or their policy
  // scopes the caller into them.
  let working = realmList.filter(
    (realm) => access.readable.has(realm) || access.scoped.has(realm),
  );
  let counts: PreparedSearch['counts'] = {
    results: null,
    total: null,
    incomplete: null,
  };
  let itemQuery = parsed.itemQuery;

  // Mounts lazily, so a cache hit (a 304 or a cached body) skips the
  // mounting entirely.
  let doRun = async (signal?: AbortSignal) => {
    // A realm an earlier step of the request already tried to mount is
    // answered as that step found it, so one that would not mount is not
    // tried again.
    let resolveRealms = () => mountRealms(working, { consumingRealm });
    let workingInstances = timings
      ? await timings.time('resolveRealms', resolveRealms)
      : await resolveRealms();
    let realmInstances =
      unread.length === 0
        ? workingInstances
        : realmInstancesFor(realmList, working, workingInstances, access);
    let merged = await searchEntryRealms(
      realmInstances,
      parsed,
      {
        ...runSearchOpts,
        ...(signal ? { signal } : {}),
      },
      scopedQueries.size === 0
        ? undefined
        : queryForRealmInstance(
            realmInstances,
            realmList,
            scopedQueries,
            parsed,
          ),
    );
    let doc = markPolicyScoped(merged, scopedRealms);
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
    counts.results = doc.data?.length ?? 0;
    counts.incomplete = doc.meta.incomplete === true;
    counts.total = counts.incomplete ? null : (doc.meta.page?.total ?? null);
    // Serialize compact: an entry doc can run to many MB, so indentation
    // whitespace is pure wire overhead the consumer parses straight back off.
    let stringify = async () => JSON.stringify(doc);
    return timings ? await timings.time('stringify', stringify) : stringify();
  };

  return {
    realms: realmList,
    working,
    itemQuery,
    cacheKeyOpts,
    reader: {
      key: JSON.stringify(crossRealmReader ?? { realmAuthority: true }),
      readOtherRealm: () => readOtherRealm,
    },
    typeAnchors: refusal ? refusal.typeAnchors : parsed.typeAnchors,
    shape,
    timings,
    startedAt,
    request: {
      loggingCorrelationId: input.loggingCorrelationId,
      prerenderJobId: input.prerenderJobId,
      consumingRealm: input.consumingRealm,
      duringPrerender: input.duringPrerender,
    },
    counts,
    // Cut an over-budget live search off (408) rather than run it to
    // completion; the signal stops the `loadLinks` fan-out promptly.
    compute: () => (timeBudgeted ? runWithSearchTimeBudget(doRun) : doRun()),
  };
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
  workingInstances: Array<FederatedRealm | null | undefined>,
  access: SearchReach,
) {
  let byURL = new Map<string, FederatedRealm | null | undefined>();
  working.forEach((url, index) => byURL.set(url, workingInstances[index]));
  return realmURLs.map((url) => {
    let realm = byURL.get(url);
    let visitor = access.visitors?.get(url);
    if (realm && (visitor || access.scoped.has(url))) {
      return {
        url: realm.url,
        searchEntries: (query: SearchEntryQuery, opts?: SearchOpts) =>
          realm.searchEntries(query, {
            ...opts,
            withholdOwnRealmConfig: true,
            ...(visitor ? { anonymousVisitor: visitor.caller } : {}),
          }),
      };
    }
    if (access.readable.has(url) || access.scoped.has(url)) {
      return realm;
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

// The refusal of a search whose request is malformed. `invalid-query` and
// `invalid-render` are client request-shape errors, refused `invalid-query`
// and answered with the JSON:API search-error body; anything else (bad method
// / JSON) is a plain bad request, the same split as the other search handlers.
function invalidSearch(clearance: Clearance, e: SearchRequestError): Refusal {
  return refusalOf(
    clearance,
    e.code === 'invalid-query' || e.code === 'invalid-render'
      ? { code: 'invalid-query' }
      : { code: 'invalid-input' },
    e.message,
  );
}

// A refusal of the caller Clear admitted, made by the work.
function refusalOf(
  clearance: Clearance,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason,
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message,
  };
}
