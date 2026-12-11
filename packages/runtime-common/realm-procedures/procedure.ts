import type { OAuthScope } from '../oauth-route-admission.ts';
import type { RouteDescriptor, RouteOptions } from '../router.ts';
import type { RequestContext } from '../realm.ts';
import type { Clearance } from './clearance.ts';
import type { Procedure, ProcedureRun, ProcedureServer } from './contract.ts';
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
// descriptor: what it reads of the call as values. The procedure's `callOf`
// gives the part that holds whichever way the call came in; `/mcp` adds what
// only the connector knows. What else Clear's steps read of an HTTP call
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

// A realm route's work with HTTP taken out: the shared `ProcedureRun`
// (`contract.ts`) run under a realm's `Clearance`, with a host holding what
// it reads of the realm (`Realm.procedureHost`). A target that isn't there is
// part of the result (`O` includes `undefined`), which each adapter words as
// it words a missing target.
export type RealmProcedureRun<I, O, H> = ProcedureRun<I, O, Clearance, H>;

// A realm procedure, as `executeProcedure` runs it: its descriptor, what
// Clear judges from its input, and its work.
export type RealmProcedure<I extends T, T, O, H> = Procedure<
  I,
  T,
  O,
  Clearance,
  RealmDescriptor,
  RealmCall,
  H
>;

// What a realm's procedures read of it, each procedure's host together
// (`Realm.procedureHost`).
export type RealmProcedureHost = ListDirectoryHost;

// A realm, as its procedures' callers see it (`Realm.proceduresWith`).
export type RealmProcedureServer<H = RealmProcedureHost> = ProcedureServer<
  Clearance,
  RealmDescriptor,
  RealmCall,
  H
>;

// What a realm route served from a procedure (`Realm.serve`) reads of a
// request and writes back: the procedure's input, decoded from the request,
// and the response for its result. A refusal, from the decode or the work, is
// answered by the realm's one mapper, never here.
export interface RealmCodec<I extends T, T, O> {
  // What the call is about, read from the request before Clear.
  target(request: Request): T;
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
