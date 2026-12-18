// The realm's identity, as procedures (ADR 055 §1.1, §1.3): the work of the
// `HEAD` routes that answer with the realm-identity headers alone, served
// through `Realm.serve`. Each reads nothing, so its work is only to answer;
// what the caller gets is the realm's URL and whether it is public, which the
// HTTP adapter puts on the response (`realmIdentityResponse`).
//
// The three differ only in their descriptors, which is why each is a value of
// its own (ADR 055 §1.2):
//
// - Realm discovery: a `HEAD` on any path, in any `Accept` bucket without a
//   `HEAD` route of its own. It says nothing about whether the path names
//   anything and asks nothing of the caller, which is what lets a client work
//   out which realm serves a URL, and whether that realm is public, before it
//   has credentials for it.
// - The health probe's `HEAD`, the same answer as an operational endpoint, so
//   that it stays reachable while the realm is archived.
// - `HEAD _search` for card+json: `_search` answers a query rather than a
//   card, so its `HEAD` keeps the discovery answer instead of reporting that
//   the realm has no card there.

import { defineProcedure } from '../contract.ts';
import { PERMISSIONS_PATH_HEAD } from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

// Nothing beyond the URL the request names, which is the call's target.
export type RealmIdentityInput = Record<string, never>;

// The answer carries nothing: the realm-identity headers are the adapter's.
export type RealmIdentity = true;

export const DISCOVERY_HEAD: RealmDescriptor = {
  name: 'discovery.head',
  level: 'read',
  posture: {},
};

export const READINESS_HEAD: RealmDescriptor = {
  name: 'readiness.head',
  level: 'read',
  posture: { operationalEndpoint: true },
};

export const SEARCH_HEAD: RealmDescriptor = {
  name: 'search.head',
  level: 'read',
  posture: {},
};

// It reads nothing of the realm.
type Reads = Pick<RealmProcedureHost, never>;

async function identify(): Promise<RealmIdentity> {
  return true;
}

export const discoveryHead: RealmProcedure<
  RealmIdentityInput,
  RealmIdentity,
  Reads
> = defineProcedure(DISCOVERY_HEAD, identify);

// Discovery at the level an HTTP `HEAD` of the realm's permissions path asks
// for (ADR 055 §1.2: a level that depends on what the call names is a second
// procedure value), which route choice serves for that path.
export const discoveryHeadPermissionsPath: RealmProcedure<
  RealmIdentityInput,
  RealmIdentity,
  Reads
> = defineProcedure(PERMISSIONS_PATH_HEAD, identify);

export const readinessHead: RealmProcedure<
  RealmIdentityInput,
  RealmIdentity,
  Reads
> = defineProcedure(READINESS_HEAD, identify);

export const searchHead: RealmProcedure<
  RealmIdentityInput,
  RealmIdentity,
  Reads
> = defineProcedure(SEARCH_HEAD, identify);
