import {
  CAPTURE_URL_TOKEN_PARAM,
  type CaptureURLTokenClaims,
} from '../capture-url-token.ts';
import { presentsAsDiagnosticSession } from '../diagnostic-session.ts';
import { maskLoggedURL } from '../logged-url.ts';
import { oauthTabTokenOf, type OAuthTabPurpose } from '../oauth-tab-token.ts';
import {
  isOAuthAccessTokenShaped,
  type OAuthLookupResult,
  type OAuthScope,
  type RealmOAuthResource,
} from '../oauth-route-admission.ts';
import {
  ensureTrailingSlash,
  isCaptureServingPath,
  type RealmPaths,
} from '../paths.ts';
import type { RealmResourceIdentifier } from '../realm-identifiers.ts';
import type { TokenClaims } from '../realm.ts';
import { presentsAsRenderSession } from '../render-session.ts';
import {
  presentsAsConnectSession,
  unverifiedConnectClaims,
} from '../connect-session.ts';
import {
  runTokenContext,
  runTokenOf,
  type RunTokenContext,
} from '../run-token.ts';
import type { RefusalReason } from './refusal.ts';

// Who is calling a realm or the realm server: one value for every way in,
// built once from whatever credential the call presented. It is total, so
// every credential family maps to one of its states and a credential that
// fails to verify is `unidentified` rather than a refusal: what a failed
// credential means (nobody, on a public read; a final refusal, elsewhere) is
// clearance's decision, made per family. It is lazy, so it carries what
// clearance needs to vouch for a user (when the credential was issued, the
// limits the credential itself sets) and nothing has been checked beyond the
// credential's signature and expiry: revocation, the permission-claim match
// and assume-user run in clearance, only when something needs to know the
// user. Who is calling holds in every realm a call reaches, so one requester
// serves them all. The one per-realm fact it carries is a realm session's
// claims (`UserRequester.session`), which name the realm that minted the
// session; clearance checks them against the realm it judges for.
export type Requester =
  | UserRequester
  | RunRequester
  | UnidentifiedRequester
  | AnonymousRequester
  | RealmInternalRequester
  | CaptureRequester
  | WorkerRequester
  | ServiceRequester;

// How a user's credential came in. A realm session, including the realm's
// own Matrix user's and a render's, is `session`; a read-only session minted
// for ai-bot is `delegated`; an operator's diagnostic session is
// `diagnostic`; an OAuth access token is `oauth`, and the tab token a render
// holds for an OAuth grant is `tab`. A connect session a site holds for its
// visitor (ADR 052) is `connect`. A signed capture URL is no user's
// session: it is a `CaptureRequester` beside the caller it came with.
export type UserVia =
  | 'connect'
  | 'session'
  | 'delegated'
  | 'diagnostic'
  | 'oauth'
  | 'tab';

// What a user's credential itself caps, apart from the user's permissions.
// Set when the requester is built, read by clearance.
export interface RequesterLimits {
  // The most an OAuth caller may do, from its token's scopes, or a connect
  // session in its realm (`write`: never administration). Only an OAuth
  // caller, a tab token for its grant, or a connect session has one. A refusal at the ceiling
  // is final: the realm's policy is never asked about it. The realm server's
  // builder (`requesterFromOAuthCaller`) sets it from the token. A realm's
  // Identify (`Realm#identifyOAuth`) leaves it unset, since the ceiling a
  // realm holds the caller to depends on the resource the token names, which
  // Clear resolves; the requester a cleared call's context records
  // (`oauthRequester`) carries the ceiling Clear found.
  ceiling?: 'read' | 'write';
  // The one realm the credential is good for: a delegated session's, a
  // connect session's, or the card's realm of a diagnostic session scoped to
  // it.
  boundRealm?: string;
  // The realms a command session's command was given. The credential reads
  // these as its user, and any other realm only as a caller who isn't signed
  // in would.
  commandRealms?: string[];
  // The session is one a realm renders its own cards under: it reads what
  // the realm ACL grants it and reaches no policy grant.
  realmAuthority?: true;
  // What the tab a tab token belongs to is doing.
  tabPurpose?: OAuthTabPurpose;
}

// A call for which a credential names a user.
export interface UserRequester {
  kind: 'user';
  // The user who presented the credential: the session's user, or the OAuth
  // grant's user. The user the call acts as can differ under assume-user,
  // which clearance decides and the clearance records as its effective user.
  bearer: string;
  via: UserVia;
  // When the credential was issued, in epoch seconds, so the operator's
  // revoke-sessions cutoff applies to every session-family credential. For
  // an OAuth caller it is when its grant was created, where the builder
  // knows it; the caller's revocation is its grant's, applied by the
  // provider's lookup on every request, so nothing applies the cutoff to
  // it.
  issuedAt?: number;
  // The OAuth client acting for the user, for an `oauth` or `tab` requester.
  oauth?: {
    clientId: string;
    scopes: readonly string[];
    // The grant the provider's lookup found for the token, where the
    // requester was built from the lookup: what the provider's telemetry
    // records a refusal of the caller under.
    grant?: { id: string; userId: string };
    // The scopes of the OAuth resource the token was issued for, which set
    // the ceiling a realm's Clear holds the caller to and name the scopes a
    // refusal at it asks for: the realm's own for an access token presented
    // to it, the resource a tab token names, `/mcp`'s for a caller through
    // the connector. Every Identify that builds an OAuth requester sets them.
    resourceScopes: readonly OAuthScope[];
    // The resource a tab token names, where it isn't the realm's own: its
    // route map is the one the caller meets.
    resource?: string;
    // The token is for `/mcp`, the connector's resource. The realm server's
    // Clear refuses such a caller every call whose posture keeps it from the
    // connector, whatever its scopes (ADR 056 §1.5).
    connector?: true;
  };
  // The `secure_sessions` row a realm-server session signed in on the secure
  // origin names (ADR 005 §1.2). Set only from a session token that carries
  // the secure-session claim, which only a sign-in on the secure origin
  // mints; never for an OAuth caller or a tab token (ADR 021 §1.6). Whether
  // the row is still live is the realm server's Clear's to ask.
  secureSession?: string;
  limits: RequesterLimits;
  // What a realm session's credential says, once its signature and expiry
  // verified, for clearance to judge: its permission claim, its policy claim,
  // and the claims that make it a render, diagnostic or delegated session.
  // Only a requester built from a realm session has it.
  session?: VerifiedSession;
  // The user the call asks to act as (`X-Boxel-Assume-User`). Whether it may
  // is clearance's decision.
  assumes?: string;
  // The family the credential claims to be of, read before it is verified.
  // A diagnostic or render session is read-only by its claim alone.
  presentsAs?: PresentedFamily;
}

// A realm session's claims, as its verification returned them.
export type VerifiedSession = TokenClaims & { iat: number; exp: number };

// A family a credential can claim before it is verified.
export type PresentedFamily = 'diagnostic' | 'render' | 'connect';

// Why a credential did not identify anyone: it expired, it did not verify,
// or verifying it failed for a reason that is no refusal and goes on up.
// A run token that verified but names no run is `malformed`. An OAuth token
// the realm can't take (sent outside the header, in a body too large to look
// through, or one the provider's lookup refused) carries the reason Clear
// refuses it with: such a token is refused for good wherever it is sent.
export type CredentialFailure =
  // `claims` are a connect session's, whose signature verified before its
  // lifetime was found to have run out.
  | {
      kind: 'expired';
      message: string;
      expiredAt: unknown;
      claims?: Record<string, unknown>;
    }
  | { kind: 'invalid'; message: string }
  | { kind: 'error'; error: unknown }
  // A session that verified but that the realm won't take as one (a
  // realm-authority claim on a session of no family that carries it), and
  // why.
  | { kind: 'rejected'; reason: string }
  | { kind: 'malformed' }
  | { kind: 'oauth'; reason: RefusalReason; message: string };

// A call carrying an automation run's token. The run acts as a person, who
// is the bearer; which realms the run may read or write, and what it may
// write in each, are per realm and so belong to the clearance.
export interface RunRequester {
  kind: 'run';
  bearer: string;
  run: {
    id: string;
    attempt: number;
    // The automation card the run belongs to, from the run's row. Unset on a
    // refusal made before the row is read: the token names the run and whom
    // it acts as, but not its card.
    automationId?: RealmResourceIdentifier;
  };
  // The run token's claims, as its verification returned them, where the
  // requester was built from the token: what the run's admission checks
  // against the run's row.
  token?: RunTokenContext;
}

// A call whose credential failed where failing is not final: a token that
// did not verify on a public read, or an assume-user header on the public
// path, which that path cannot honour. Distinct from `anonymous`: nothing is
// known about this caller, so what depends on identity takes the
// conservative answer.
export interface UnidentifiedRequester {
  kind: 'unidentified';
  // Why the credential the call presented did not identify anyone. Unset on
  // a requester read back from a request context, which does not record it.
  failure?: CredentialFailure;
  // As on a user: the call's assume-user header, and the family the
  // credential claims, which hold whether or not it verified.
  assumes?: string;
  presentsAs?: PresentedFamily;
}

// A call that presented no credential at all.
export interface AnonymousRequester {
  kind: 'anonymous';
  // The caller's address, where the realm admitted them by it.
  address?: string;
}

// A call a realm makes to itself from inside the realm server: allowed,
// judged by no ACL, and never sealed.
export interface RealmInternalRequester {
  kind: 'realm-internal';
  // Who the credential the realm's own call carried identifies, if it
  // carried one. No ACL judges the call, but a step of Clear that asks again
  // (a `HEAD`'s read question, a capability check's write lane) asks about
  // this caller.
  credential?: UserRequester | UnidentifiedRequester;
}

// A worker job's call to the realm server, whose signature the realm server
// verified under the secret it shares with its workers. The platform makes it
// on its own behalf, so it names no user. No realm is ever called by one.
export interface WorkerRequester {
  kind: 'worker';
}

// A capture-URL token (`?token=` on a `_capture/` GET), which authorizes
// exactly that one GET without an Authorization header, beside whoever the
// rest of the call's credential identifies. Identify checks only what the
// token is (its signature and expiry, under its family's key). Whether it
// authorizes this call (its scope, its realm, the URL it is bound to, the
// user's revocation and read permission) is Clear's to decide, and a token
// that doesn't is a fall-through: Clear then judges the call as `presented`,
// as if no token had come, so a public realm still serves and a private realm
// still refuses the usual way.
export interface CaptureRequester {
  kind: 'capture';
  // The URL the token came on, which is the one capture it may authorize.
  url: string;
  token:
    | { verified: true; claims: CaptureURLTokenClaims & VerifiedTimes }
    | { verified: false; failure: string };
  // Who the call's other credential identifies.
  presented: UserRequester | UnidentifiedRequester | AnonymousRequester;
}

type VerifiedTimes = { iat: number; exp: number };

// A service calling the realm server with a credential of its own, which the
// service's own Identify verified: an operator with an operator token for one
// family of operator endpoints, the monitor with the monitoring token, the
// deploy with the realm server's secret seed, Stripe with a webhook
// delivery's signature,
// ai-bot with its delegation signature, the homeserver's modules with the
// Matrix module secret, or the sender of a delivery to an incoming webhook
// with the webhook's signature.
// No user stands behind it, so it reaches no realm: the realm server's Clear
// clears it only for a call about the server itself, and a realm never
// admits one.
export type ServiceRequester =
  | {
      kind: 'service';
      service: 'operator';
      // The family of operator endpoints the token names.
      scope: string;
      // When the token was signed, in epoch seconds.
      issuedAt: number;
    }
  | {
      kind: 'service';
      service: 'monitoring' | 'deploy' | 'stripe' | 'ai-bot' | 'homeserver';
    }
  | {
      kind: 'service';
      service: 'webhook';
      // The incoming webhook whose signing secret signed the delivery, and
      // the user who owns it, whom the delivery's commands and automation
      // runs act as. The owner is what the work runs for, not who is
      // calling: the caller is the webhook's sender.
      webhook: { id: string; path: string; owner: string };
    };

export type ServiceName = ServiceRequester['service'];

// A requester as a refusal or a clearance names it: who the caller is, without
// what Identify read from their credential for Clear to judge.
export function withoutCredential(requester: Requester): Requester {
  switch (requester.kind) {
    case 'user': {
      let { session: _s, assumes: _a, presentsAs: _p, ...user } = requester;
      if (user.oauth?.grant) {
        let { grant: _g, ...oauth } = user.oauth;
        return { ...user, oauth };
      }
      return user;
    }
    case 'run': {
      let { token: _t, ...run } = requester;
      return run;
    }
    case 'unidentified':
      return { kind: 'unidentified' };
    case 'realm-internal':
      return { kind: 'realm-internal' };
    case 'capture':
      return withoutCredential(requester.presented);
    default:
      return requester;
  }
}

// Identify, for a call that comes in over HTTP: the one place a realm reads
// the credential a request carries, and turns it into the requester Clear
// judges (ADR 056 §1.1). It never refuses. A credential that verifies is the
// requester it names; one that does not is `unidentified`, with why, and
// Clear decides what that means for the call. It checks only what the
// credential is: a session's signature and expiry, a run token's, a
// capture-URL token's, and an OAuth token's provider lookup. Revocation, the
// permission-claim match, assume-user, a run's row, a capture token's binding
// and an OAuth token's route, scopes and ceiling are decisions, made by
// Clear.
//
// A realm-internal dispatch is no caller the ACL judges, but carries the
// credential the realm server gave it, which a route's re-ask judges. A call
// carrying a run token (`automation`) is the run it names and nothing else:
// a run is judged as the run's identity alone (ADR 026 §1.5).
export async function requesterFromRequest(
  request: Request,
  { isLocal, automation }: { isLocal: boolean; automation: boolean },
  deps: IdentifyDeps,
): Promise<Requester> {
  if (isLocal) {
    let credential = requesterFromSession(request, deps);
    return {
      kind: 'realm-internal',
      ...(credential.kind === 'anonymous' ? {} : { credential }),
    };
  }
  if (automation) {
    return requesterFromRunToken(request, deps);
  }
  let presented =
    (await requesterFromOAuth(request, deps)) ??
    requesterFromSession(request, deps);
  return requesterFromCaptureToken(request, presented, deps) ?? presented;
}

// What Identify verifies credentials with: each family's verifier, which
// holds the realm's keys, and the OAuth resource a realm that is one of the
// Boxel API's resources answers as.
export interface IdentifyDeps {
  // The realm, to tell a capture path from any other.
  paths: RealmPaths;
  // A realm session, of any family, under that family's key. `reject` hears
  // why a token that verified is still no session (it throws after).
  verifySession(
    token: string,
    reject: (reason: string) => void,
  ): VerifiedSession;
  // A run token, under the run-token key and within its expiry.
  verifyRunToken(token: string): VerifiedSession;
  // A capture-URL token, under the capture-URL key and within its expiry.
  verifyCaptureToken(token: string): CaptureURLTokenClaims & VerifiedTimes;
  oauth?: IdentifyOAuthDeps;
}

export interface IdentifyOAuthDeps {
  resource: Pick<RealmOAuthResource, 'scopes' | 'resolve' | 'resolveGrant'>;
  // A tab token this realm can take, as what it names; undefined for one it
  // can't (minted elsewhere, expired, naming a resource or grant it doesn't
  // know), which is judged as a session that doesn't verify.
  verifyTabToken(
    request: Request,
    token: string,
  ):
    | {
        user: string;
        grantId: string;
        resource: string;
        resourceScopes: readonly OAuthScope[];
        scopes: string[];
        purpose: OAuthTabPurpose;
      }
    | undefined;
  info(message: string): void;
}

// A realm session, of any family, as the requester it names.
export function requesterFromSession(
  request: Request,
  deps: Pick<IdentifyDeps, 'verifySession'>,
): UserRequester | UnidentifiedRequester | AnonymousRequester {
  let header = request.headers.get('Authorization');
  if (!header) {
    return { kind: 'anonymous' };
  }
  let assumes = request.headers.get('X-Boxel-Assume-User') || undefined;
  let token = header.replace('Bearer ', '');
  let presentsAs: PresentedFamily | undefined = presentsAsDiagnosticSession(
    token,
  )
    ? 'diagnostic'
    : presentsAsRenderSession(token)
      ? 'render'
      : presentsAsConnectSession(token)
        ? 'connect'
        : undefined;
  let presented = {
    ...(assumes ? { assumes } : {}),
    ...(presentsAs ? { presentsAs } : {}),
  };
  let connect = presentsAs === 'connect';
  let session: VerifiedSession;
  let rejected: string | undefined;
  try {
    session = deps.verifySession(token, (reason) => (rejected = reason));
  } catch (e: any) {
    let failure =
      rejected !== undefined
        ? ({ kind: 'rejected', reason: rejected } as const)
        : credentialFailureOf(e);
    let claims = connect ? unverifiedConnectClaims(token) : undefined;
    return {
      kind: 'unidentified',
      failure:
        failure.kind === 'expired' && claims ? { ...failure, claims } : failure,
      ...presented,
    };
  }
  return {
    kind: 'user',
    bearer: session.user,
    via: connect
      ? 'connect'
      : session.diagnostic
        ? 'diagnostic'
        : session.delegated
          ? 'delegated'
          : 'session',
    issuedAt: session.iat,
    session,
    limits: {
      ...(session.realmAuthority ? { realmAuthority: true as const } : {}),
      ...(session.delegated || connect
        ? { boundRealm: ensureTrailingSlash(session.realm) }
        : {}),
      ...(connect ? { ceiling: 'write' as const } : {}),
    },
    ...presented,
  };
}

// A run token, as the run it names: verified under the run-token key and
// within its expiry, which is the run's time limit. Whether a realm admits
// the run is its admission's to decide.
export function requesterFromRunToken(
  request: Request,
  deps: Pick<IdentifyDeps, 'verifyRunToken'>,
): RunRequester | UnidentifiedRequester | AnonymousRequester {
  let runToken = runTokenOf(request.headers.get('Authorization'));
  if (!runToken) {
    return { kind: 'anonymous' };
  }
  let claims: VerifiedSession;
  try {
    claims = deps.verifyRunToken(runToken);
  } catch (e: any) {
    return { kind: 'unidentified', failure: credentialFailureOf(e) };
  }
  let token = runTokenContext(claims);
  if (!token) {
    return { kind: 'unidentified', failure: { kind: 'malformed' } };
  }
  return {
    kind: 'run',
    bearer: token.actsAs,
    run: { id: token.runId, attempt: token.attempt },
    token,
  };
}

// An OAuth token, in a realm that is one of the Boxel API's resources (ADR
// 021 §1.3), as the caller the provider's lookup finds for it: an access
// token, or a tab token, which is judged as the OAuth caller whose grant it
// names, against the resource it names, whose route map and ceiling it then
// meets. Undefined when the request carries no OAuth token, or a tab token
// the realm can't take, which is judged as any session that doesn't verify:
// a realm anyone may read answers it as it answers nobody, and any other
// refuses it. A tab reads realms on other servers, such as the base realm,
// with the same tokens, and no client stands behind it to restart an OAuth
// flow on a refusal.
//
// A token in the query string or a form-encoded body, one in a form body
// too large to look through, and one the lookup refuses are `unidentified`
// with the reason Clear refuses them with, as RFC 6750 §3.1 says, whatever
// the realm's permissions: none is judged as a session.
export async function requesterFromOAuth(
  request: Request,
  deps: Pick<IdentifyDeps, 'oauth'>,
): Promise<UserRequester | UnidentifiedRequester | undefined> {
  let oauth = deps.oauth;
  if (!oauth) {
    return undefined;
  }
  let refusedToken = (
    reason: RefusalReason,
    message: string,
  ): UnidentifiedRequester => ({
    kind: 'unidentified',
    failure: { kind: 'oauth', reason, message },
  });
  if (new URL(request.url).searchParams.has('access_token')) {
    return refusedToken({ code: 'token-not-in-header' }, 'not in the header');
  }
  let header = request.headers.get('Authorization') ?? '';
  let tabToken = oauthTabTokenOf(header);
  let tabPurpose: OAuthTabPurpose | undefined;
  // The resource a tab token names, whose route map and ceiling the caller
  // meets, where it isn't the realm's own.
  let tabResource: { id: string; scopes: readonly OAuthScope[] } | undefined;
  let result: OAuthLookupResult;
  if (tabToken) {
    let verified = oauth.verifyTabToken(request, tabToken);
    if (!verified) {
      return undefined;
    }
    tabPurpose = verified.purpose;
    tabResource = { id: verified.resource, scopes: verified.resourceScopes };
    result = await oauth.resource.resolveGrant({
      grantId: verified.grantId,
      user: verified.user,
      scopes: verified.scopes,
      resource: verified.resource,
    });
    if (!result.ok) {
      oauth.info(
        `OAuth tab token not accepted for ${request.method} ${maskLoggedURL(request.url)}, judged as a session: its grant was refused`,
      );
      return undefined;
    }
  } else {
    let bearer = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header)?.[1];
    if (header && !(bearer && isOAuthAccessTokenShaped(bearer))) {
      return undefined;
    }
    // A token in a form-encoded body is refused as one in the query string
    // is, whatever the header carries, as the realm server's controllers do.
    if (
      (request.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase() === 'application/x-www-form-urlencoded'
    ) {
      let body = await readFormBody(request);
      if (body === undefined) {
        return refusedToken(
          { code: 'form-body-too-large' },
          'form body too large to read',
        );
      }
      if (new URLSearchParams(body).has('access_token')) {
        return refusedToken(
          { code: 'token-not-in-header' },
          'not in the header',
        );
      }
    }
    if (!bearer) {
      return undefined;
    }
    result = await oauth.resource.resolve(bearer);
  }
  if (!result.ok) {
    return refusedToken({ code: 'token-refused' }, result.reason);
  }
  let { caller } = result;
  let assumes = request.headers.get('X-Boxel-Assume-User') || undefined;
  return {
    kind: 'user',
    bearer: caller.user,
    via: tabPurpose ? 'tab' : 'oauth',
    issuedAt: caller.grantCreatedAt,
    oauth: {
      clientId: caller.clientId,
      scopes: caller.scopes,
      grant: { id: caller.grantId, userId: caller.userId },
      resourceScopes: tabResource?.scopes ?? oauth.resource.scopes,
      ...(tabResource ? { resource: tabResource.id } : {}),
    },
    limits: tabPurpose ? { tabPurpose } : {},
    ...(assumes ? { assumes } : {}),
  };
}

// A capture-URL token, beside whoever the call's other credential
// identified (`presented`). Only a `GET` of a capture path carries one;
// anything else, or such a `GET` without a token, is undefined, and the
// call is judged as `presented` alone.
export function requesterFromCaptureToken(
  request: Request,
  presented: UserRequester | UnidentifiedRequester | AnonymousRequester,
  deps: Pick<IdentifyDeps, 'paths' | 'verifyCaptureToken'>,
): CaptureRequester | undefined {
  if (request.method !== 'GET') {
    return undefined;
  }
  let url = new URL(request.url);
  if (
    !deps.paths.inRealm(url) ||
    !isCaptureServingPath(deps.paths.local(url))
  ) {
    return undefined;
  }
  let token = url.searchParams.get(CAPTURE_URL_TOKEN_PARAM);
  if (!token) {
    return undefined;
  }
  try {
    return {
      kind: 'capture',
      url: request.url,
      token: { verified: true, claims: deps.verifyCaptureToken(token) },
      presented,
    };
  } catch (e) {
    return {
      kind: 'capture',
      url: request.url,
      token: { verified: false, failure: `${e}` },
      presented,
    };
  }
}

// Why a token did not verify, from the error its verifier threw.
function credentialFailureOf(e: any): CredentialFailure {
  return e?.constructor?.name === 'TokenExpiredError'
    ? { kind: 'expired', message: e.message, expiredAt: e.expiredAt }
    : e?.constructor?.name === 'JsonWebTokenError'
      ? { kind: 'invalid', message: e.message }
      : { kind: 'error', error: e };
}

// The most of a form-encoded body Identify reads to look for a token in it,
// as the realm server's OAuth controllers do.
const OAUTH_FORM_BODY_LIMIT_BYTES = 64 * 1024;

// A form-encoded request body as text, read from a clone so the handler can
// still read it, or undefined when it is larger than the limit.
async function readFormBody(request: Request): Promise<string | undefined> {
  let reader = request.clone().body?.getReader();
  if (!reader) {
    return '';
  }
  let chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    size += value.byteLength;
    if (size > OAUTH_FORM_BODY_LIMIT_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  let bytes = new Uint8Array(size);
  let offset = 0;
  for (let chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
