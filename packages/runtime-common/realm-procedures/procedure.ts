import type { OAuthScope } from '../oauth-route-admission.ts';
import type { RouteDescriptor, RouteOptions } from '../router.ts';
import type { RequestContext } from '../realm.ts';
import type { Clearance } from './clearance.ts';
import type { Procedure } from './contract.ts';
import type { ListDirectoryHost } from './procedures/list-directory.ts';
import type { Refusal } from './refusal.ts';

// What a realm procedure declares about itself, beside its code: its name,
// the level it needs, and its posture, which is how it wants clearance's
// answer treated, as the route options a route registers with. A route's
// registration reads the level and the posture from here, so the two cannot
// drift apart (ADR 055 §1.2). It is the route's own descriptor shape: a
// procedure registered as a route declares the one value for both.
export type RealmDescriptor = RouteDescriptor;

// What a realm's Clear judges a call by, beyond the requester and the
// descriptor: what it reads of the call as values. The call's target gives
// the URL, the descriptor the posture; `/mcp` adds what only the connector
// knows. What else Clear's steps read of an HTTP call
// (its method, the route the router chose for the OAuth route map, the
// caller's address, whether the route stages a run's writes) reaches them
// through the host the HTTP side binds for the call (`RealmClearHost`) and
// the dispatch it binds, not through this value.
export interface RealmCall {
  // The URL the call names, in the realm that clears it.
  url: string;
  // The posture Clear treats its answer by, resolved for this call where
  // the descriptor's depends on what the call names.
  posture: RouteOptions;
  // The scopes of the OAuth resource the caller's token was issued for,
  // which set the ceiling and name the scopes a refusal at it asks for: the
  // realm's own for an HTTP call, `/mcp`'s for a call through it.
  resourceScopes?: readonly OAuthScope[];
}

// What a realm's Clear judges a call by, as the call names it: the URL, in
// the realm that clears it.
export interface RealmTarget {
  url: string;
}

// A realm procedure, as `executeProcedure` runs it: its descriptor and its
// work, run under a realm's `Clearance` with a host holding what it reads of
// the realm (`Realm.procedureHost`). A target that isn't there is part of
// the result (`O` includes `undefined`), which each adapter words as it
// words a missing target.
export type RealmProcedure<I, O, H> = Procedure<
  I,
  O,
  Clearance,
  RealmDescriptor,
  H
>;

// What a realm's procedures read of it, each procedure's host together
// (`Realm.procedureHost`).
export type RealmProcedureHost = ListDirectoryHost;

// What a realm route served from a procedure (`Realm.serve`) reads of a
// request and writes back: the procedure's input, decoded from the request,
// and the response for its result. A refusal, from the decode or the work, is
// answered by the realm's one mapper, never here.
export interface RealmCodec<I, O> {
  // What the call is about, read from the request before Clear.
  target(request: Request): RealmTarget;
  // The rest of the input, decoded only once Clear admits the call. An input
  // that is malformed is a refusal (`invalid-input`), never a throw.
  input(request: Request): Promise<I | Refusal>;
  // The response for a result.
  encode(
    result: O,
    answering: {
      request: Request;
      requestContext: RequestContext;
      clearance: Clearance;
    },
  ): Response | Promise<Response>;
}
