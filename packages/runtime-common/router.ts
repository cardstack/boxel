import { withholdsErrorStacks } from './create-response.ts';
import {
  transientDefinitionRefusal,
  isOperationFailure,
} from './card-operations/types.ts';
import { CardError, responseWithError } from './error.ts';
import type { RequestContext } from './index.ts';
import { RealmPaths, logger } from './index.ts';
import { isTransientDefinitionLookupError } from './definition-lookup.ts';
import { isDefinitionNotReadyError } from './search-bounds.ts';
import type { Refusal } from './realm-procedures/refusal.ts';
import type { Requester } from './realm-procedures/requester.ts';
import type { Level } from './realm-procedures/clearance.ts';
import type { BaseDescriptor } from './realm-procedures/contract.ts';

// Whom a refusal thrown during admission refused, when the request context
// cannot say. A run is recorded on the context only once it is admitted, so
// a run-token call refused after its token decoded carries the run the token
// names here, and `refusalOf` keeps it (`realm-procedures/clearance.ts`).
export interface RefusedIdentity {
  requester: Requester;
  // Whom the call would have acted as.
  effectiveUser?: string;
}
export class AuthenticationError extends Error {
  refused?: RefusedIdentity;
  constructor(message?: string, refused?: RefusedIdentity) {
    super(message);
    this.refused = refused;
  }
}
export class AuthorizationError extends Error {
  refused?: RefusedIdentity;
  constructor(message?: string, refused?: RefusedIdentity) {
    super(message);
    this.refused = refused;
  }
}
// Thrown at the realm request boundary when a request targets an archived
// (sealed) realm. Surfaced as a 403 carrying an "archived" marker so the
// client can render the sealed state rather than a generic forbidden error.
export class ArchivedRealmError extends Error {}
// A `const` object (rather than a TS `enum`) so the declaration is
// erasable and runs under Node's native `--experimental-strip-types`.
export const AuthenticationErrorMessages = {
  MissingAuthHeader: 'Missing Authorization header',
  // Could happen if the user's permissions were changed during the life of the JWT
  PermissionMismatch:
    "User permissions in the JWT payload do not match the server's permissions",
  TokenExpired: 'Token expired',
  TokenInvalid: 'Token invalid',
  // The token was issued before this user's sessions were revoked. Clients with
  // a live matrix session recover by re-authenticating, same as for an expired
  // token, so this is deliberately a 401 rather than a 403.
  SessionRevoked: 'Session revoked',
} as const;
export type AuthenticationErrorMessages =
  (typeof AuthenticationErrorMessages)[keyof typeof AuthenticationErrorMessages];

// A route answers with a response, or with a refusal as a value, which the
// realm's pipeline words through the one mapper (ADR 055 §1.4).
export type RouteHandler = (
  request: Request,
  requestContext: RequestContext,
) => Promise<Response | Refusal>;

function formatUnknownError(
  error: unknown,
  { withStack = true }: { withStack?: boolean } = {},
): string {
  if (error instanceof Error) {
    return (withStack && error.stack?.trim()) || error.message;
  }

  if (
    error === null ||
    error === undefined ||
    typeof error === 'string' ||
    typeof error === 'number' ||
    typeof error === 'boolean' ||
    typeof error === 'bigint'
  ) {
    return String(error);
  }

  try {
    let serialized = JSON.stringify(error);
    if (serialized && serialized !== '{}') {
      return serialized;
    }
  } catch {
    // fall through to object tag
  }

  let tag = Object.prototype.toString.call(error);
  return tag === '[object Object]' ? 'non-Error object thrown' : tag;
}

export type Method = 'GET' | 'QUERY' | 'POST' | 'PATCH' | 'DELETE' | 'HEAD';

import { SupportedMimeType } from './supported-mime-type.ts';
export { SupportedMimeType };

function isHTTPMethod(method: unknown): method is Method {
  if (typeof method !== 'string') {
    return false;
  }
  return ['GET', 'QUERY', 'POST', 'PATCH', 'DELETE', 'HEAD'].includes(method);
}

export function extractSupportedMimeType(
  rawAcceptHeader: null | string | [string],
): SupportedMimeType | undefined {
  if (!rawAcceptHeader) {
    return undefined;
  }
  let acceptMimeTypes = Array.isArray(rawAcceptHeader)
    ? rawAcceptHeader
    : rawAcceptHeader.split(/,\s*/);
  let supportedMimeTypes = Object.values(SupportedMimeType);
  for (const candidateMimeType of acceptMimeTypes) {
    if (supportedMimeTypes.includes(candidateMimeType as SupportedMimeType)) {
      return candidateMimeType as SupportedMimeType;
    }
  }
  // A media type is its type and subtype; its parameters qualify it without
  // making it a different type. The pass above compares whole header values,
  // so it answers only for the one spelling a registered type is written in —
  // which is every spelling anything sent until a registered type carried a
  // parameter of its own. One does now: the operations envelope is
  // `application/vnd.api+json` with an `ext` naming its extension, and the
  // ways a client legitimately writes that (a space after the semicolon, an
  // unquoted value, a `charset` alongside, its URI in a list with another
  // extension's) are all the same media type and none of them is that string.
  //
  // So a second pass compares the parts. It only ever adds a match where the
  // first pass found none, and it prefers the registered type whose own
  // extensions the candidate carries — otherwise a body that named the
  // envelope's extension would route to the plain JSON:API family and be
  // answered as though it had named none.
  for (const candidateMimeType of acceptMimeTypes) {
    let matched = matchParameterized(candidateMimeType, supportedMimeTypes);
    if (matched) {
      return matched;
    }
  }
  return undefined;
}

interface ParsedMediaType {
  type: string;
  // The extension URIs the `ext` parameter names, which JSON:API writes as a
  // space-separated list. Compared case-sensitively — they are URIs — while
  // the type and the parameter's name are not.
  extensions: string[];
}

function parseMediaType(value: string): ParsedMediaType {
  let [type, ...parameters] = value.split(';');
  let extensions: string[] = [];
  for (let parameter of parameters) {
    let separator = parameter.indexOf('=');
    if (separator === -1) {
      continue;
    }
    if (parameter.slice(0, separator).trim().toLowerCase() !== 'ext') {
      continue;
    }
    let raw = parameter.slice(separator + 1).trim();
    if (raw.startsWith('"') && raw.endsWith('"')) {
      raw = raw.slice(1, -1);
    }
    extensions.push(...raw.split(/\s+/).filter(Boolean));
  }
  return { type: type.trim().toLowerCase(), extensions };
}

function matchParameterized(
  candidate: string,
  supportedMimeTypes: SupportedMimeType[],
): SupportedMimeType | undefined {
  let sent = parseMediaType(candidate);
  if (!sent.type) {
    return undefined;
  }
  let plain: SupportedMimeType | undefined;
  for (let supported of supportedMimeTypes) {
    let registered = parseMediaType(supported);
    if (registered.type !== sent.type) {
      continue;
    }
    if (registered.extensions.length === 0) {
      plain ??= supported;
      continue;
    }
    if (
      registered.extensions.every((extension) =>
        sent.extensions.includes(extension),
      )
    ) {
      return supported;
    }
  }
  return plain;
}

type RouteTable<T> = Map<SupportedMimeType, Map<Method, Map<string, T>>>;

// The path a request is routed on: its path within the realm with a leading
// slash, keeping the trailing slash that names a directory, so a route for a
// path never matches the directory of the same name.
export function routedPath(paths: RealmPaths, request: Request): string {
  // we construct a new URL within RealmPath.local() param that strips off the query string
  let requestPath = `/${paths.local(new URL(request.url))}`;
  // add a leading and trailing slashes back so we can match on routing rules for directories.
  return request.url.endsWith('/') && requestPath !== '/'
    ? `${requestPath}/`
    : requestPath;
}

function lookupRouteTable<T>(
  routeTable: RouteTable<T>,
  paths: RealmPaths,
  request: Request,
) {
  if (!isHTTPMethod(request.method)) {
    return;
  }
  let requestPath = routedPath(paths, request);

  let acceptMimeType = extractSupportedMimeType(
    request.headers.get('Accept') as unknown as null | string | [string],
  );
  let matched = acceptMimeType
    ? matchRoute(
        routeTable.get(acceptMimeType)?.get(request.method),
        requestPath,
      )
    : undefined;
  if (matched !== undefined) {
    return matched;
  }
  // Fall back to Content-Type when `Accept` doesn't match a route. This
  // supports POST/PATCH routes where the request body type (e.g.
  // application/octet-stream) is the meaningful discriminator rather than the
  // desired response type.
  //
  // The fall-through is on failing to match a *route*, not on the family
  // holding no routes for the method. A family can hold routes for this
  // method and none for this path — `application/json` has three `POST`
  // routes, all of them other paths — and stopping there would answer "no
  // such route" to a request whose `Content-Type` named one.
  let contentType = extractSupportedMimeType(
    request.headers.get('Content-Type') as unknown as null | string | [string],
  );
  if (!contentType || contentType === acceptMimeType) {
    return;
  }
  return matchRoute(
    routeTable.get(contentType)?.get(request.method),
    requestPath,
  );
}

function matchRoute<T>(
  routes: Map<string, T> | undefined,
  requestPath: string,
): T | undefined {
  if (!routes) {
    return undefined;
  }
  for (let [route, value] of routes) {
    // let's take care of auto escaping '/' and anchoring in our route regex's
    // to make it more readable in our config
    let routeRegExp = new RegExp(`^${route.replace('/', '\\/')}$`);
    if (routeRegExp.test(requestPath)) {
      return value;
    }
  }
  return undefined;
}

export interface RouteOptions {
  // The route takes the realm ACL's recorded outcome instead of being refused
  // by it: a request the ACL declined still reaches the route's dispatch,
  // which is the one place anything may admit it. Every other route is
  // refused with the ACL's own refusal before its handler runs.
  consumesCoarseOutcome?: true;
  // No policy grant reaches what the route serves: the file tree, and the
  // realm's root where a byte read names it. Only the realm ACL admits a
  // caller to it. In
  // a realm with a policy, a caller the ACL does not let read the realm is
  // told nothing is there, as they are told of every card no grant admits
  // them to, rather than that they may not look. A `HEAD`, which the ACL
  // admits from anyone, is answered with the realm's discovery response
  // when the ACL would not let its caller read the realm, whether or not the
  // realm has a policy.
  coarseReadOnly?: true;
  // The route applies an archived realm's seal itself to a caller the realm
  // ACL declined outright and its policy was handed, at the point where it
  // would run what that caller asked for. Anything it refuses them before that
  // point is refused as it is while the realm is active, so a caller no grant
  // admits is not told the realm is archived. Only a route that consumes the
  // ACL's outcome can take this. Every other route that does meets such a
  // caller with the seal as soon as it admits them.
  appliesArchivedSeal?: true;
  // The route admits every verified user the realm ACL refused, whether or
  // not the realm names a policy, and answers one the policy has nothing for
  // as a realm whose grants admit nothing would. A realm's search is the one:
  // a federated search answers such a user with no rows from a realm with no
  // policy, so the realm's own search does too, and it doesn't tell a caller
  // who may not read the realm whether the realm names a policy. Only a route
  // that consumes the ACL's outcome can take this. Every other consuming route
  // admits a refused user only in a realm that names a policy, and a realm
  // with none answers them with the ACL's refusal. A request that
  // authenticated nobody is told to authenticate either way.
  admitsVerifiedNonReaders?: true;
  // The route is one of the realm's operational endpoints, which answer a
  // caller without credentials and keep working while the realm is archived:
  // the realm's credential check and its seal both let through a request the
  // router dispatches here. The route is the exemption, rather than its path
  // or a media type the request carries, so a request for that path which the
  // router hands to another route (a directory of the same name, or a media
  // type the endpoint does not answer) needs the credentials that route needs
  // and is sealed like any other.
  operationalEndpoint?: true;
  // The route answers on the realm ACL alone, by decision: a caller the ACL
  // declines is refused with the ACL's own refusal in a realm with a policy
  // as in one without, because what the route serves or does is something no
  // policy grant reaches. It changes nothing about how a request is answered,
  // since a route that does not consume the ACL's outcome is refused by it
  // anyway. It records that the route was weighed and left to the ACL, so
  // that a route that says nothing about the policy is one nobody decided.
  aclOnly?: true;
  // The route answers an automation run's write itself, and writes nothing
  // of the run's to the realm before the run commits (ADR 027 §1.2): it
  // stages the write in the run's overlay, or refuses what it can't stage.
  // A run's write to a route without it is refused before the route runs.
  takesRunWrites?: true;
  // The route stages an automation run's write in the run's overlay, which
  // only a run acting as a direct writer of the realm may do (ADR 026 §1.5):
  // Clear refuses a run whose person the realm ACL declined (`not-a-direct-
  // writer`). A `removal` route also refuses a run that may only read the
  // realm, which has no overlay to stage the removal in. Only a route that
  // takes run writes can take this.
  stagesRunWrites?: 'write' | 'removal';
  // What the route would run for a caller who isn't signed in, where a grant
  // could admit one: the operations any one of which the realm's policy has to
  // open to such callers (`any` for any at all, `any-write` for any write),
  // and how the request counts against the realm's anonymous rate limit. Only
  // a route that consumes the ACL's outcome can take this. A route without it
  // answers such a caller as the ACL does.
  anonymous?: AnonymousRouteOptions;
  // The route answers a `HEAD` with the headers a read's `GET` sends, and the
  // realm ACL lets every `HEAD` through, so its passing says nothing about the
  // caller. Clear asks the read question for such a `HEAD` instead: a caller
  // who may read is admitted; one the realm's policy judges, or one its
  // anonymous admission admits to `anonymous`'s operations, is admitted with
  // the ACL's refusal recorded, for the read to be gated as theirs; anyone
  // else gets the realm's discovery answer, which says nothing about the path.
  // With `skipsRealmInternal`, a realm-internal dispatch, which the ACL does
  // not judge, is not asked: it gets the read's headers, as the realm reads
  // them.
  headAsksRead?: {
    anonymous: AnonymousRouteOptions;
    skipsRealmInternal?: true;
  };
  // The route answers questions about writes as well as reads, under a call
  // judged as a read: the capability check. Clear settles the call's write
  // lane too, once it admits the call: what the realm ACL would say of a
  // write, whether the realm's policy judges a write it declines, and
  // whether it admits a caller who isn't signed in to writes. The clearance
  // carries the answer (`Clearance.writeLane`).
  settlesWriteLane?: true;
  // Of the verified users the realm ACL refused, the route admits only those
  // the realm's policy lets update at least one of its modules: the lint
  // route, which a policy-only contributor runs before saving a module. Clear
  // asks the policy which paths its grants let the caller `update` on the
  // module types (`grantedPaths`), and refuses anyone it grants none to with
  // the ACL's own refusal, as it refuses them on a route left to the ACL.
  // A caller who isn't signed in is told to authenticate as the ACL tells
  // them. Only a route that consumes the ACL's outcome can take this.
  admitsOnlyModuleWriters?: true;
  // Of the verified users the realm ACL refused, the route serves only the
  // report on a write of their own: the indexing errors route, which a
  // policy-only contributor asks how a write they made indexed. Clear admits
  // them as it admits them to any route that consumes the ACL's outcome, and
  // the route refuses everything else they ask with the ACL's own refusal,
  // since only it can tell whose write a report is on. A caller who isn't
  // signed in is told to authenticate as the ACL tells them. Only a route that
  // consumes the ACL's outcome can take this.
  admitsOnlyOwnWriteReports?: true;
  // Clear vouches for the session the call presents, even where the realm
  // ACL let it through without checking it (a public read): it records the
  // session's user as the call's principal (`Clearance.principal`) unless the
  // session was revoked or delegated to a realm. It refuses nothing: a
  // session it doesn't vouch for is no one to the route. The automation views
  // read who is looking from it, so they never verify a credential themselves
  // (ADR 056 §1.3).
  vouchesSession?: true;
  // Only an automation run may call the route: one in its own realm
  // (`own-realm`), or one in any realm it writes (`written-realm`). Clear
  // refuses anyone else, once every other step has admitted them, with
  // `not-a-run` in the route's own words (`refusal`).
  admitsOnlyRuns?: AdmitsOnlyRuns;
}

export interface AdmitsOnlyRuns {
  from: 'own-realm' | 'written-realm';
  refusal: { title?: string; detail: string };
}

export interface AnonymousRouteOptions {
  operations: readonly string[] | 'any' | 'any-write';
  counted: 'once-served' | 'by-handler' | 'never';
}

// What a route declares about itself, beside its registration: its name,
// the level a call to it asks for, and its posture, which is how it wants
// clearance's answer treated, as the options its route is registered with.
// The router reads the level and the options from here, so a route's level
// comes from what the route declares and never from its HTTP method
// (ADR 055 §1.2). A realm procedure's `RealmDescriptor`
// (`realm-procedures/procedure.ts`) is this shape: a procedure registered as
// a route declares one value for both.
export interface RouteDescriptor extends BaseDescriptor<RouteOptions> {}

// A route as its router registered it, which an OAuth controller matches a
// scope's route map against (ADR 021 §1.3).
export interface RegisteredRoute {
  method: Method;
  mimeType: SupportedMimeType;
  path: string;
}

export interface Route {
  handler: RouteHandler;
  registered: RegisteredRoute;
  descriptor: RouteDescriptor;
  consumesCoarseOutcome: boolean;
  coarseReadOnly: boolean;
  appliesArchivedSeal: boolean;
  admitsVerifiedNonReaders: boolean;
  operationalEndpoint: boolean;
  aclOnly: boolean;
  takesRunWrites: boolean;
  stagesRunWrites?: RouteOptions['stagesRunWrites'];
  anonymous?: AnonymousRouteOptions;
  headAsksRead?: RouteOptions['headAsksRead'];
  settlesWriteLane?: true;
  admitsOnlyModuleWriters?: true;
  admitsOnlyOwnWriteReports?: true;
  vouchesSession?: true;
  admitsOnlyRuns?: AdmitsOnlyRuns;
}

export interface RouteDescription {
  method: Method;
  mimeType: SupportedMimeType;
  path: string;
  name: string;
  level: Level;
  consumesCoarseOutcome: boolean;
  coarseReadOnly: boolean;
  appliesArchivedSeal: boolean;
  admitsVerifiedNonReaders: boolean;
  operationalEndpoint: boolean;
  aclOnly: boolean;
  takesRunWrites: boolean;
  stagesRunWrites?: RouteOptions['stagesRunWrites'];
  anonymous?: AnonymousRouteOptions;
  headAsksRead?: RouteOptions['headAsksRead'];
  settlesWriteLane?: true;
  admitsOnlyModuleWriters?: true;
  admitsOnlyOwnWriteReports?: true;
  vouchesSession?: true;
  admitsOnlyRuns?: AdmitsOnlyRuns;
}

// The flags a route's posture generates, which a registered route and every
// dispatch answering a request carry.
export function routeFlagsOf(posture: RouteOptions) {
  return {
    consumesCoarseOutcome: posture.consumesCoarseOutcome === true,
    coarseReadOnly: posture.coarseReadOnly === true,
    appliesArchivedSeal: posture.appliesArchivedSeal === true,
    admitsVerifiedNonReaders: posture.admitsVerifiedNonReaders === true,
    operationalEndpoint: posture.operationalEndpoint === true,
    aclOnly: posture.aclOnly === true,
    takesRunWrites: posture.takesRunWrites === true,
    ...(posture.stagesRunWrites
      ? { stagesRunWrites: posture.stagesRunWrites }
      : {}),
    ...(posture.anonymous ? { anonymous: posture.anonymous } : {}),
    ...(posture.headAsksRead ? { headAsksRead: posture.headAsksRead } : {}),
    ...(posture.settlesWriteLane ? { settlesWriteLane: true as const } : {}),
    ...(posture.admitsOnlyModuleWriters
      ? { admitsOnlyModuleWriters: true as const }
      : {}),
    ...(posture.admitsOnlyOwnWriteReports
      ? { admitsOnlyOwnWriteReports: true as const }
      : {}),
    ...(posture.vouchesSession ? { vouchesSession: true as const } : {}),
    ...(posture.admitsOnlyRuns
      ? { admitsOnlyRuns: posture.admitsOnlyRuns }
      : {}),
  };
}

// A route served from a procedure (`Realm.serve`): it registers under the
// procedure's descriptor, and is answered by the adapter that runs it.
export interface ServedRoute {
  descriptor: RouteDescriptor;
  handle: RouteHandler;
}

function routeOf(
  handler: RouteHandler | ServedRoute,
  descriptor: RouteDescriptor | undefined,
): [RouteHandler, RouteDescriptor] {
  if (typeof handler !== 'function') {
    return [handler.handle, handler.descriptor];
  }
  if (!descriptor) {
    throw new Error('a route registered with a handler needs its descriptor');
  }
  return [handler, descriptor];
}

export class Router {
  #routeTable: RouteTable<Route> = new Map<
    SupportedMimeType,
    Map<Method, Map<string, Route>>
  >();
  log = logger('realm:router');
  #paths: RealmPaths;
  constructor(mountURL: URL) {
    this.#paths = new RealmPaths(mountURL);
  }

  get(path: string, mimeType: SupportedMimeType, served: ServedRoute): Router;
  get(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  get(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'GET', path, ...routeOf(handler, descriptor));
    return this;
  }
  query(path: string, mimeType: SupportedMimeType, served: ServedRoute): Router;
  query(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  query(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'QUERY', path, ...routeOf(handler, descriptor));
    return this;
  }
  post(path: string, mimeType: SupportedMimeType, served: ServedRoute): Router;
  post(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  post(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'POST', path, ...routeOf(handler, descriptor));
    return this;
  }
  patch(path: string, mimeType: SupportedMimeType, served: ServedRoute): Router;
  patch(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  patch(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'PATCH', path, ...routeOf(handler, descriptor));
    return this;
  }
  delete(
    path: string,
    mimeType: SupportedMimeType,
    served: ServedRoute,
  ): Router;
  delete(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  delete(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'DELETE', path, ...routeOf(handler, descriptor));
    return this;
  }
  head(path: string, mimeType: SupportedMimeType, served: ServedRoute): Router;
  head(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ): Router;
  head(
    path: string,
    mimeType: SupportedMimeType,
    handler: RouteHandler | ServedRoute,
    descriptor?: RouteDescriptor,
  ): Router {
    this.setRoute(mimeType, 'HEAD', path, ...routeOf(handler, descriptor));
    return this;
  }

  // Registers a route under its descriptor: the route's level is the
  // descriptor's, and its options are generated from the descriptor's
  // posture.
  private setRoute(
    mimeType: SupportedMimeType,
    method: Method,
    path: string,
    handler: RouteHandler,
    descriptor: RouteDescriptor,
  ) {
    let { posture } = descriptor;
    if (posture.admitsOnlyModuleWriters && !posture.consumesCoarseOutcome) {
      // Clear reads the flag only where the route consumes the ACL's outcome,
      // so on any other route it would be silently ignored.
      throw new Error(
        `${method} ${path} admits only module writers, which needs a route that consumes the ACL's outcome`,
      );
    }
    if (posture.admitsOnlyOwnWriteReports && !posture.consumesCoarseOutcome) {
      throw new Error(
        `${method} ${path} admits only reports on a caller's own writes, which needs a route that consumes the ACL's outcome`,
      );
    }
    let routeFamily = this.#routeTable.get(mimeType);
    if (!routeFamily) {
      routeFamily = new Map();
      this.#routeTable.set(mimeType, routeFamily);
    }
    let routes = routeFamily.get(method);
    if (!routes) {
      routes = new Map();
      routeFamily.set(method, routes);
    }
    routes.set(path, {
      handler,
      registered: { method, mimeType, path },
      descriptor,
      ...routeFlagsOf(descriptor.posture),
    });
  }

  // Every registered route, in registration order within each family, so a
  // caller can check what each route is named, the level it asks for, and
  // what it does with the realm ACL's outcome, with an automation run's
  // writes and with a caller who isn't signed in, without having to reach it
  // with a request.
  routes(): RouteDescription[] {
    let descriptions: RouteDescription[] = [];
    for (let [mimeType, family] of this.#routeTable) {
      for (let [method, routes] of family) {
        for (let [path, route] of routes) {
          descriptions.push({
            method,
            mimeType,
            path,
            name: route.descriptor.name,
            level: route.descriptor.level,
            consumesCoarseOutcome: route.consumesCoarseOutcome,
            coarseReadOnly: route.coarseReadOnly,
            appliesArchivedSeal: route.appliesArchivedSeal,
            admitsVerifiedNonReaders: route.admitsVerifiedNonReaders,
            operationalEndpoint: route.operationalEndpoint,
            aclOnly: route.aclOnly,
            takesRunWrites: route.takesRunWrites,
            ...(route.stagesRunWrites
              ? { stagesRunWrites: route.stagesRunWrites }
              : {}),
            ...(route.anonymous ? { anonymous: route.anonymous } : {}),
            ...(route.headAsksRead ? { headAsksRead: route.headAsksRead } : {}),
            ...(route.settlesWriteLane
              ? { settlesWriteLane: route.settlesWriteLane }
              : {}),
            ...(route.admitsOnlyModuleWriters
              ? { admitsOnlyModuleWriters: route.admitsOnlyModuleWriters }
              : {}),
            ...(route.admitsOnlyOwnWriteReports
              ? { admitsOnlyOwnWriteReports: route.admitsOnlyOwnWriteReports }
              : {}),
            ...(route.vouchesSession
              ? { vouchesSession: route.vouchesSession }
              : {}),
            ...(route.admitsOnlyRuns
              ? { admitsOnlyRuns: route.admitsOnlyRuns }
              : {}),
          });
        }
      }
    }
    return descriptions;
  }

  lookupRoute(request: Request): Route | undefined {
    return lookupRouteTable(this.#routeTable, this.#paths, request);
  }

  async handle(
    request: Request,
    requestContext: RequestContext,
    route: Route,
  ): Promise<Response | Refusal> {
    try {
      return await route.handler(request, requestContext);
    } catch (err) {
      return this.answerThrown(err, request, requestContext);
    }
  }

  // The answer to an error a route's work threw, whether the route runs a
  // handler or is served from a procedure: a `CardError` as its own response,
  // a definition the request could not read just now as its 503, and
  // anything else as an unexpected exception.
  answerThrown(
    err: unknown,
    request: Request,
    requestContext: RequestContext,
  ): Response {
    // A route returns the archived seal as a refusal, where the realm would
    // run what a caller its policy admitted asked for. One thrown instead
    // goes up to the realm's request boundary, which answers it as the
    // refusal it is (ADR 055 §1.5).
    if (err instanceof ArchivedRealmError) {
      throw err;
    }
    if (err instanceof CardError) {
      // Without this line a thrown CardError is indistinguishable in the
      // request log from a handler that returned the same status
      // deliberately (e.g. a 404 from a routed endpoint that can't
      // otherwise produce one), which makes such failures undiagnosable
      // from CI logs alone.
      this.log.warn(
        `handler for ${request.method} ${request.url} threw CardError ` +
          `(status ${err.status}): ${err.message}`,
      );
      return responseWithError(err, requestContext);
    }
    // A definition the request needed could not be read just now: its
    // module's prerender timed out or its server was unavailable. That says
    // nothing about the card, so it is answered as the card operations
    // answer a definition still being rendered, by the branch below: a
    // `definition-not-ready` 503 with `Retry-After`.
    let refusal =
      isTransientDefinitionLookupError(err) || isDefinitionNotReadyError(err)
        ? transientDefinitionRefusal(err.codeRef)
        : err;
    // A refusal from the operation core that reaches a route answering in
    // statuses rather than an operations envelope, saying the realm can't do
    // this now but can shortly — a write that gave up waiting for its locks,
    // or a definition the request could not read. It is answered as its
    // 503, with the `Retry-After` its `meta` names, since retrying is what
    // the caller should do. Any other refusal is the route's own to shape,
    // and one that reaches here stays an unexpected exception, logged with
    // its stack below.
    if (isOperationFailure(refusal) && refusal.error.status === 503) {
      this.log.warn(
        `handler for ${request.method} ${request.url} threw ${refusal.error.code} ` +
          `(status ${refusal.error.status}): ${refusal.error.detail}`,
      );
      let cardError = new CardError(refusal.error.detail, {
        status: refusal.error.status,
        title: refusal.error.title,
      });
      if (refusal.error.meta) {
        cardError.meta = refusal.error.meta;
      }
      return responseWithError(cardError, requestContext);
    }

    this.log.error(err);

    // The full error stays in the log above; the response names only what
    // went wrong for a caller that may not see a stack (see
    // `withholdsErrorStacks`).
    let detail = withholdsErrorStacks(500, requestContext)
      ? formatUnknownError(err, { withStack: false })
      : formatUnknownError(err);
    return new Response(`unexpected exception in realm ${detail}`, {
      status: 500,
    });
  }
}
