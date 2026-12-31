// `searchRealm`: one page of a realm's search, as a procedure (ADR 055 §1.1,
// §1.3). The work of the realm's `_search` (`QUERY`, and `GET`, which is
// refused its method), which the route serves through `Realm.serve`, under the
// clearance the realm's Clear granted the call.
//
// The search takes an ad-hoc query or a query a card type declares by name.
// For a caller the realm ACL declined outright, what the realm's policy
// contributes decides the rows: the grants that admit the query scope it, and
// a realm holding nothing for them and a realm granting them nothing give the
// same answer, as they do for a card they may not read. A realm that names no
// policy grants nothing, so a verified user it admits here without letting
// them read it gets the same answer (`RouteOptions.admitsVerifiedNonReaders`).
// A caller the ACL lets read the realm is never handed to the policy: a policy
// widens what the ACL refused and has nothing to add to what it allowed.
//
// Two bounds hold server-side: a page-size ceiling, on every search, and a
// wall-clock budget, on every live search (a render's own timeout bounds its
// searches). Over the budget, a search is cut off rather than run to
// completion.
//
// What is a refusal here: an archived realm's seal, for a caller its policy
// would answer with a row, and a run's search for html once it has staged
// anything (`run-staged`, ADR 027 §1.3): a result's html is made only by
// indexing, so it may describe a card the run changed or removed. Everything
// else the route answers in its own words, so it is part of the result.

import { ANONYMOUS_SEARCH } from '../../anonymous-admission.ts';
import {
  effectiveLinkStrategy,
  isOperationFailure,
  refusalForNonReader,
  type OperationError,
} from '../../card-operations/types.ts';
import type { LinkStrategy } from '@cardstack/base/operations';
import {
  admitsNothing,
  isNamedQueryPayload,
  namedQueryRendering,
  resolveNamedQuery,
  searchInvocation,
} from '../../card-operations/named-query.ts';
import {
  principalQueryScope,
  searchPrincipal,
  type PolicyQueryScope,
  type SearchPrincipal,
} from '../../card-operations/policy-query.ts';
import type { EntryCollectionDocument } from '../../document-types.ts';
import {
  rowClassForPageSize,
  type LinkShapeRowClass,
} from '../../link-shape-policy.ts';
import type { PrerenderedHtmlFormat } from '../../prerendered-html-format.ts';
import {
  applyServerSearchPageBound,
  runWithSearchTimeBudget,
  SearchBoundError,
} from '../../search-bounds.ts';
import {
  emptySearchEntryDocument,
  markPolicyScoped,
  parseSearchEntryQueryFromPayload,
  policyScopedQuery,
  policyScopedRealms,
} from '../../search-entry.ts';
import { SearchRequestError } from '../../search-utils.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure, ProcedureFailure } from '../contract.ts';
import type { Refusal } from '../refusal-value.ts';
import { workRefusal } from '../work-refusal.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface SearchInput {
  // The URL the call named, which a refusal names.
  url: string;
  // The search's payload, or why there is none: the request wasn't a
  // `QUERY`, or its body isn't a search.
  body: { payload: unknown } | { malformed: string };
  // The caller's logging correlation id, which a named query's resolution
  // logs under.
  correlationId: string | null;
  // The search is a render's (see `InProcessRequestOptions` and the
  // prerender headers), which skips the time budget and the link assembly.
  duringPrerender: boolean;
  // Whether the realm's link-shape policy serves a live search with this
  // many rows its links' ids alone, decided when the page is known.
  linksOnly(rowClass: LinkShapeRowClass): boolean;
}

// What the search answers. `served` says the caller was served what they
// asked for, which a caller admitted without a session is counted for: a
// search the policy's grants scoped, whatever rows it finds.
export type SearchRead =
  | { kind: 'entries'; doc: EntryCollectionDocument; served: boolean }
  // The request isn't a search the realm can run.
  | { kind: 'invalid'; message: string; served: boolean }
  // The search ran past a server-side bound.
  | { kind: 'bound'; error: SearchBoundError; served: boolean }
  // A named query asked by a caller who isn't signed in: it is granted by its
  // own name, which no grant opens to such a caller, so they are told to
  // authenticate before the declaration is read.
  | { kind: 'sign-in' }
  // Resolving the named query, or the policy's contribution, refused what the
  // caller sent, at a 4xx. One the server couldn't serve is a
  // `SearchFailure`.
  | { kind: 'failed'; error: OperationError };

// A search the server couldn't serve (ADR 055 §1.3): resolving the named
// query, or the policy's contribution, failed at a 5xx, such as a definition
// that can't be read just now or a policy that did not compile. The route's
// codec answers the error itself (`error`), in the search's error document.
export class SearchFailure extends ProcedureFailure {
  error: OperationError;
  constructor(error: OperationError) {
    super(error.status, error.detail, {
      ...(error.meta ? { meta: error.meta } : {}),
    });
    this.error = error;
  }
}

// `error` as the search answers it: thrown when the server couldn't serve the
// call, and returned when the caller sent what can't be served.
function failedWith(error: OperationError): SearchRead {
  if (error.status >= 500) {
    throw new SearchFailure(error);
  }
  return { kind: 'failed', error };
}

// A verified user the ACL refuses is admitted to the search whether or not
// the realm names a policy, and a realm with none has no grant to admit them
// to a row, so it answers them with the no-rows document a policy realm whose
// grants admit nothing gives. The search applies an archived realm's seal
// itself, where a grant would answer the caller with a row.
export const SEARCH: RealmDescriptor = {
  name: 'search.read',
  level: 'read',
  posture: {
    consumesCoarseOutcome: true,
    appliesArchivedSeal: true,
    admitsVerifiedNonReaders: true,
    anonymous: ANONYMOUS_SEARCH,
  },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'realmURL'
  | 'operationCore'
  | 'hasPolicy'
  | 'runHasStagedAnywhere'
  | 'withStagedCards'
  | 'answersWithARow'
  | 'searchIndex'
>;

export const searchRealm: RealmProcedure<SearchInput, SearchRead, Reads> =
  defineProcedure(SEARCH, search);

async function search(
  input: SearchInput,
  clearance: Clearance,
  host: Reads,
): Promise<SearchRead | Refusal> {
  if ('malformed' in input.body) {
    return { kind: 'invalid', message: input.body.malformed, served: false };
  }
  let { payload } = input.body;
  let readDeclined =
    typeof clearance.coarse === 'object' && clearance.coarse.declined === 'all';
  let principal = searchPrincipalOf(clearance);

  // What a policy fragment is looked up by: a named query runs under the name
  // it was invoked with, on the type that declares it, and an ad-hoc search
  // as `query` on the type its filter targets. Read before a declaration is
  // resolved, since what it resolves to is a filter and carries neither.
  let invocation = searchInvocation(payload);
  // A declared query is answered with this realm's resolution of it, so what
  // its result holds is the realm's to decide, not the caller's filter.
  let resolvedByServer = isNamedQueryPayload(payload);
  // How much of each result's link graph a named query's declaration lets its
  // results carry, and which formats it serves them data-only for. An ad-hoc
  // search declares neither.
  let declaredLinks: LinkStrategy | undefined;
  let unshareableFormats: PrerenderedHtmlFormat[] = [];
  // A named query whose resolution refused a caller who may not read its
  // type's module is answered as a declared query that admits nothing
  // answers them: with no rows, without being searched.
  let admittingNothing = false;
  if (isNamedQueryPayload(payload)) {
    if (clearance.anonymousCaller) {
      return { kind: 'sign-in' };
    }
    if (readDeclined && !(await host.hasPolicy())) {
      // A realm with no policy answers a user it doesn't let read it with no
      // rows whatever the declaration says, so the declaration is not read:
      // the request is answered as a search asking for the same rendering,
      // as a federated search answers it from such a realm. An operation the
      // type doesn't declare, or a type the realm doesn't hold, is answered
      // the same way, so the answer says nothing about what the realm holds.
      payload = namedQueryRendering(payload);
    } else {
      // A named query searches this realm and no other, so this realm is the
      // whole of the scope it may resolve to.
      try {
        let resolved = await resolveNamedQuery(host.operationCore(), payload, {
          principal,
          realms: [host.realmURL],
          correlationId: input.correlationId,
        });
        if (admitsNothing(resolved)) {
          // The rendering alone carries no filter, and is never searched: it
          // only shapes the empty document answered below.
          payload = namedQueryRendering(payload);
          admittingNothing = true;
        } else {
          payload = resolved.query;
          declaredLinks = resolved.links;
          unshareableFormats = resolved.unshareableFormats;
        }
      } catch (err: unknown) {
        if (!isOperationFailure(err)) {
          throw err;
        }
        return failedWith(err.error);
      }
    }
  }

  // Once a policy has scoped the search, the caller has been served it,
  // whatever it then answers.
  let served = false;
  try {
    let query = parseSearchEntryQueryFromPayload(payload);
    // A run's search asks for `item` alone, which is answered with what the
    // run staged.
    let { run } = clearance;
    if (run && query.fieldset.html && (await host.runHasStagedAnywhere(run))) {
      return workRefusal(
        clearance,
        { code: 'run-staged', id: input.url },
        `html unavailable: this run has staged files, and a search's html is made only when the run's commit indexes them; ask for fields[entry]=item`,
      );
    }

    let policyScope: PolicyQueryScope | undefined;
    if (!admittingNothing && readDeclined) {
      try {
        policyScope = await policyQueryScope(host, invocation, principal);
      } catch (err: unknown) {
        if (!isOperationFailure(err)) {
          throw err;
        }
        // A definition the policy names that can't be read just now is told
        // to this caller, who may not read the realm, without naming it. A
        // policy that did not compile fails with the 500 the gate gives every
        // operation it would judge.
        return failedWith(
          err.error.code === 'definition-not-ready'
            ? refusalForNonReader(err.error)
            : err.error,
        );
      }
    }
    // Marked policy-scoped, so a client holding this realm's cards adds none
    // the realm did not return: the caller's policy decided the rows, or the
    // realm resolved the declared query they named. The mark is the same
    // whether the policy admitted some rows or none.
    let scopedRealms = policyScopedRealms({
      realms: [host.realmURL],
      // A policy is consulted exactly when the caller does not read this
      // realm outright.
      readable: () => policyScope === undefined,
      resolvedByServer,
    });
    let noRows = (): SearchRead => ({
      kind: 'entries',
      doc: markPolicyScoped(emptySearchEntryDocument(query), scopedRealms),
      served,
    });
    if (admittingNothing || policyScope?.kind === 'denied') {
      return noRows();
    }
    if (policyScope) {
      served = true;
      // Composed before the page is applied below, so the page the engine
      // fills is a page of rows the policy admits rather than a page of the
      // caller's rows with some removed.
      query = policyScopedQuery(query, policyScope.filters);
      // An archived realm answers a caller it reaches only through its policy
      // with its seal where this search would answer them with a row, and
      // with no rows where it would answer none, as it does while active. A
      // grant whose predicate compiles to a filter scopes the search for
      // every caller, whether or not the filter admits any row of theirs, so
      // the scope alone does not say which of the two answers this caller
      // gets.
      let { seal } = clearance;
      if (seal) {
        if (await host.answersWithARow(query)) {
          return workRefusal(clearance, { code: 'archived' }, seal.message);
        }
        return noRows();
      }
    }
    // The page ceiling holds on every search, whoever sends it — a render's
    // own searches included, since the header that marks a render is set by
    // the caller. An absent page is clamped to the default so the query
    // carries a LIMIT, and an over-maximum explicit one to the maximum.
    query.itemQuery = applyServerSearchPageBound(query.itemQuery);
    // Classified from the page the query will run with, the only bound on
    // this read's result count available before it runs: a prerender skips
    // the link assembly, while a live search the link-shape policy has
    // degraded keeps it and drops only the closure. A named query's
    // declaration may narrow either further, and neither widens it.
    let rowClass = rowClassForPageSize(
      query.itemQuery.page?.size as number | undefined,
    );
    let links = effectiveLinkStrategy(declaredLinks, input.linksOnly(rowClass));
    let runSearch = (signal?: AbortSignal) =>
      host.searchIndex(clearance, query, {
        duringPrerender: input.duringPrerender,
        links,
        unshareableFormats,
        // One whom only the realm's policy admits is sent only the linked
        // cards they may read (ADR 062 §1.5).
        ...(policyScope ? { withholdOwnRealmConfig: true as const } : {}),
        ...(policyScope && clearance.anonymousCaller
          ? { anonymousVisitor: clearance.anonymousCaller }
          : {}),
        ...(signal ? { signal } : {}),
      });
    let doc = markPolicyScoped(
      input.duringPrerender
        ? await runSearch()
        : await runWithSearchTimeBudget(runSearch),
      scopedRealms,
    );
    // A run's search runs on the index and answers each card it staged as
    // staged.
    if (run) {
      doc = await host.withStagedCards(run, doc);
    }
    return { kind: 'entries', doc, served };
  } catch (e) {
    if (e instanceof SearchBoundError) {
      return { kind: 'bound', error: e, served };
    }
    if (e instanceof SearchRequestError) {
      return { kind: 'invalid', message: e.message, served };
    }
    throw e;
  }
}

// Who the search runs for. A realm-authority principal is a session a realm
// renders its own cards under, which its claim says. A render tab marks every
// request it sends, but the marker says nothing about whose render it is: a
// capture a user asks for, or a command, renders on that user's ordinary
// session and is scoped as them.
function searchPrincipalOf(clearance: Clearance): SearchPrincipal | undefined {
  let { anonymousCaller } = clearance;
  if (anonymousCaller) {
    return { kind: 'anonymous', request: anonymousCaller.request };
  }
  return searchPrincipal(clearance.effectiveUser, clearance.realmAuthority);
}

// What the realm's policy contributes to one search, for a caller its ACL
// declined outright. Nothing, unless the request authenticated someone: a
// policy grants by who is asking. A named query is granted by its own name,
// and an ad-hoc search by the base name `query` on the type its filter
// targets, so a grant on a saved search never admits the filter a caller
// writes by hand. A realm that names no policy contributes nothing, and is not
// asked, so no policy decision is recorded for it.
async function policyQueryScope(
  host: Reads,
  invocation: ReturnType<typeof searchInvocation>,
  principal: SearchPrincipal | undefined,
): Promise<PolicyQueryScope> {
  if (!invocation || !(await host.hasPolicy())) {
    return { kind: 'denied' };
  }
  return await principalQueryScope(host.operationCore(), invocation, principal);
}
