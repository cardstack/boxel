// The route-map check for OAuth access tokens (ADR 021 §1.3): whether a scope
// a verified caller holds admits the route its router selected. It is the one
// function every OAuth resource's controller calls right after the token
// lookup, on the realm server and in a realm alike, so it lives here, where
// both can import it. It reads only the scopes' route maps, the caller's
// scopes and the selected route, never the request, so how a token reached the
// server can't change what it admits.
//
// A leaf module: it imports only the MIME type list, so the realm server can
// use it without the runtime-common barrel.

import type { SupportedMimeType } from './supported-mime-type.ts';

export type OAuthRouteMethod =
  | 'GET'
  | 'HEAD'
  | 'QUERY'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE';

// A route a scope admits, named as its router registers it: the path is the
// registered pattern, never a pattern over URLs, and a controller matches the
// route its router selected, after any method override (ADR 021 §1.3). A realm
// route is named by its MIME type too, since realm routes share paths. The
// realm's fallback file and module serve, which answers whatever path and MIME
// type no router route claimed, is named with `path: '*'` and `mimeType: '*'`.
export type OAuthRoute =
  | { on: 'server'; method: OAuthRouteMethod; path: string }
  | {
      on: 'realm';
      method: OAuthRouteMethod;
      mimeType: SupportedMimeType | '*';
      path: string;
    };

export interface OAuthScope {
  name: string;
  // What consent says the scope lets the app do.
  description: string;
  // The short word Connected apps shows for it ("Read", "Change").
  label: string;
  // Whether consent marks it as one to think twice about.
  caution: boolean;
  // The routes a token holding this scope may reach. The provider never
  // reads these; the resource's controllers do.
  routes: readonly OAuthRoute[];
  // The most a realm lets a token holding this scope do, whatever its user
  // may (a ceiling, never a grant: the user's own permissions still decide).
  // A scope without one admits nothing in a realm, and no scope ever admits
  // administering one. A resource whose access tokens no realm accepts, such
  // as `/mcp`, uses it as the most its own controllers may do in a realm for
  // the caller, and as the ceiling of a tab token its grant bounds: realms
  // look an access token up for their own audience only, so that check, not
  // this field, keeps such a token out of them.
  realmPermission?: 'read' | 'write';
}

// The most a realm lets a caller holding `held` do: `write` if any held scope
// allows write, `read` if any allows read, and otherwise nothing.
export function realmPermissionCeiling(
  scopes: readonly OAuthScope[],
  held: readonly string[],
): 'read' | 'write' | undefined {
  let allowed = scopes
    .filter(({ name }) => held.includes(name))
    .map(({ realmPermission }) => realmPermission);
  return allowed.includes('write')
    ? 'write'
    : allowed.includes('read')
      ? 'read'
      : undefined;
}

// The scopes each scope includes, by name: a scope whose realm permission is
// `write` includes each scope whose realm permission is `read`, since a
// `write` ceiling reads as well (ADR 021 §1.3). A scope with no realm
// permission includes none and is included by none.
export function includedScopes(
  scopes: readonly OAuthScope[],
): Record<string, string[]> {
  let reading = scopes
    .filter(({ realmPermission }) => realmPermission === 'read')
    .map(({ name }) => name);
  return Object.fromEntries(
    scopes
      .filter(({ realmPermission }) => realmPermission === 'write')
      .map(({ name }) => [name, reading]),
  );
}

// The route a request reached, as its router registered it, after any method
// override (§1.3). On the realm server a HEAD request reaches the GET route
// registered for its path. In a realm, `mimeType` names the route's MIME type,
// and a request that reached no router route (a capture or a hashed
// stylesheet, which dispatch on their path) has no selected route at all.
export type SelectedRoute =
  | { on?: 'server'; method: string; path: string }
  | { on: 'realm'; method: string; mimeType: string; path: string };

// Kept for the realm server's existing callers.
export type SelectedServerRoute = { method: string; path: string };

// Whether a scope the caller holds admits the route its router selected.
// When the caller is refused, `scopes` names the scopes that would admit the
// route, and is empty when none does.
export function admitsRoute(
  scopes: readonly OAuthScope[],
  caller: { scopes: readonly string[] },
  route: SelectedRoute,
): { admitted: true } | { admitted: false; scopes: string[] } {
  let admitting = scopes
    .filter((scope) => scope.routes.some((mapped) => matches(mapped, route)))
    .map(({ name }) => name);
  if (admitting.some((name) => caller.scopes.includes(name))) {
    return { admitted: true };
  }
  return { admitted: false, scopes: admitting };
}

// Whether `level`, what a call asks of a realm, is more than `ceiling`, the
// most the caller's scopes allow there (`realmPermissionCeiling`, capped for
// a tab token by `oauthTabPermissionCeiling`). Nothing allows administering a
// realm, and a caller whose scopes allow nothing is over every ceiling. The
// one statement of the ceiling: Clear decides it here, and a re-ask after
// Clear reads the ceiling Clear recorded through it rather than deciding
// again (ADR 056 §1.3, §1.4).
export function exceedsCeiling(
  ceiling: 'read' | 'write' | undefined,
  level: 'read' | 'write' | 'administer',
): boolean {
  return (
    level === 'administer' ||
    !ceiling ||
    (level === 'write' && ceiling !== 'write')
  );
}

function matches(mapped: OAuthRoute, route: SelectedRoute): boolean {
  let method = route.method.toUpperCase() as OAuthRouteMethod;
  if (route.on === 'realm') {
    return (
      mapped.on === 'realm' &&
      mapped.path === route.path &&
      mapped.mimeType === route.mimeType &&
      mapped.method === method
    );
  }
  if (mapped.on !== 'server' || mapped.path !== route.path) {
    return false;
  }
  return (
    mapped.method === method || (method === 'HEAD' && mapped.method === 'GET')
  );
}

// What a `403 insufficient_scope` challenge names (§1.3): the scopes the
// caller holds as well as the ones that would admit the route (any one of
// them), held first, without duplicates. When no scope would admit the
// route, `needed` is empty and nothing is named: a client reads an empty
// list as "no OAuth token can do this".
export function stepUpScopes(
  held: readonly string[],
  needed: readonly string[],
): string[] {
  if (needed.length === 0) {
    return [];
  }
  return [...new Set([...held, ...needed])];
}

// The scopes whose realm permission covers what a route requires: the ones a
// caller refused at the realm's permission ceiling would need. Empty for
// `administer`, which no scope gives.
export function realmPermissionScopes(
  scopes: readonly OAuthScope[],
  requiredPermission: 'read' | 'write' | 'administer',
): string[] {
  if (requiredPermission === 'administer') {
    return [];
  }
  return scopes
    .filter(
      ({ realmPermission }) =>
        realmPermission === 'write' ||
        (realmPermission === 'read' && requiredPermission === 'read'),
    )
    .map(({ name }) => name);
}

// The scopes of a resource with only the routes a realm reaches, which the
// realm server hands each realm, since a realm can't read the registry
// (§1.3).
export function realmRouteScopes(scopes: readonly OAuthScope[]): OAuthScope[] {
  return scopes.map((scope) => ({
    ...scope,
    routes: scope.routes.filter(({ on }) => on === 'realm'),
  }));
}

// Whether a bearer token is an OAuth access token rather than one of Boxel's
// session JWTs. A JWT is three base64url segments joined by dots; the
// provider's access tokens are opaque base64url values with no dot. Anything
// that isn't JWT-shaped is looked up as an OAuth token, so a malformed value
// meets the lookup's refusal, not a JWT parser's.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
export function isOAuthAccessTokenShaped(token: string): boolean {
  return token.length > 0 && !JWT_SHAPE.test(token);
}

// Who a valid OAuth access token speaks for (ADR 021 §1.5): exactly the user,
// the grant, the client, the token's scopes and when the grant was created,
// and nothing taken from the request. It never carries `secureSession`
// (§1.6), and it is never turned into a session token's claims.
export interface OAuthCaller {
  // The user's Matrix ID, the user a session token names.
  user: string;
  // The user's internal ID (`users.id`).
  userId: string;
  grantId: string;
  clientId: string;
  // The token's scopes that its grant still approves for the resource.
  scopes: readonly string[];
  // When the grant was created (its consent), in epoch seconds.
  grantCreatedAt: number;
}

export type OAuthLookupResult =
  | { ok: true; caller: OAuthCaller }
  | { ok: false; reason: string };

// Why a verified caller was refused at a route: no scope maps the route, its
// scopes don't reach it (or don't reach the permission it requires), or it
// asked to act as another user.
export type OAuthCallerRefusal =
  | 'route-not-mapped'
  | 'insufficient-scope'
  | 'assume-user';

// What the realm server hands a realm so the realm can be one of a
// resource's controllers (§1.3, §1.5): the resource's identifier, its scopes
// with only their realm routes, the `WWW-Authenticate` challenge to answer a
// refusal with, and the shared lookup, which the realm calls at most once per
// request. A tab token may name another resource's grant
// (`oauth-tab-token.ts`), so the realm also gets, for each resource a tab
// token may name, its scopes with only their realm routes: such a token meets
// the route map and ceiling of the resource it names.
export interface RealmOAuthResource {
  resource: string;
  scopes: readonly OAuthScope[];
  challenge(options?: {
    error?: 'invalid_token' | 'insufficient_scope';
    scope?: string[];
  }): string;
  resolve(token: string): Promise<OAuthLookupResult>;
  // For each resource a tab token may name, by identifier, its scopes with
  // only their realm routes. `resource` is one of them. A tab token naming
  // any other is no credential here.
  tabResources: Readonly<Record<string, readonly OAuthScope[]>>;
  // The grant check for a tab token the realm has verified
  // (`oauth-tab-token.ts`): the same grant checks the lookup makes, by the
  // grant the token names, against the resource it names. Called at most
  // once per request, in place of `resolve`.
  resolveGrant(tabToken: {
    grantId: string;
    user: string;
    scopes: readonly string[];
    resource: string;
  }): Promise<OAuthLookupResult>;
  // Records a verified caller the realm refused, for the provider's
  // telemetry, with the resource whose route map or ceiling refused it and
  // the route the realm's router selected: its method, and the path pattern
  // it registered, which is undefined for a dispatch on the request's path
  // alone (it has no route). The realm logs its own line with the URL as
  // well. A hook that throws doesn't change the refusal: the realm logs the
  // error and answers as it would without the hook.
  refused?(
    caller: OAuthCaller,
    reason: OAuthCallerRefusal,
    resource: string,
    route: { method: string; path: string | undefined },
  ): void;
}
