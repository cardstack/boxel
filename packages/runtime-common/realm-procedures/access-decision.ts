// The access decision: whether a requester Identify found may act at a level
// in a realm, by the realm's permission rows. It is the ACL step of the
// realm's Clear (ADR 056 §1.1), as a function of values: the requester, the
// level, the rows, how the call came in, and a host for the few lookups it
// makes (a session's revocation, a user's effective permissions, whether the
// realm names a policy). It reads no request, no credential and no realm
// state, and it throws nothing it decides: a refusal is a value naming the
// error the realm raises for it, and what the realm records about the caller
// is a value too. The realm applies both (`Realm.#decide`), so a re-ask
// judges the caller again without verifying anything again.
//
// The OAuth caller and the automation run are judged by the realm's own
// steps for them before this is asked; this judges every other requester.

import type { RealmAction, RealmPermissions } from '../index.ts';
import { ensureTrailingSlash } from '../paths.ts';
import { acceptedCommandSessionClaim } from '../command-session.ts';
import { acceptedDiagnosticClaim } from '../diagnostic-session.ts';
import { acceptedRenderSessionClaim } from '../render-session.ts';
import { isRealmAdministrator } from '../db-queries/realm-permission-queries.ts';
import type { RequestContext, RequiredPermission } from '../realm.ts';
import { AuthenticationErrorMessages } from '../router.ts';
import type { Requester, VerifiedSession } from './requester.ts';

// How a call came in, as far as the decision needs to know: its method, for
// the realm-wide `HEAD` exemption, and how its log lines name the call
// (`METHOD url`, the URL with any token masked) and its media type.
export interface DecisionEntry {
  method: string;
  call: string;
  accept: string | null;
}

// How the call is asked about.
export interface DecisionCall {
  entry: DecisionEntry;
  // Asks whether a caller is permitted rather than enforcing it: the
  // realm-wide `HEAD` exemption does not apply (it exists so a discovery
  // probe reaches an answer without credentials, and a caller taking it has
  // not shown it may read anything), and a refusal is an ordinary answer the
  // caller has a fallback for, so it is not logged as a failed request.
  probe?: boolean;
  // The request is dispatched to an operational endpoint's own route (see
  // `RouteFacts.answersWithoutCredentials`), which admits any caller.
  answersWithoutCredentials?: boolean;
}

// What a user may do in the realm, by its rows.
export interface PermissionLookup {
  for(user: string): Promise<string[]>;
  can(user: string, action: RealmAction): Promise<boolean>;
}

// What the decision looks up, beyond the values it is given.
export interface AccessDecisionHost {
  // The realm's URL, and the realm server's.
  url: string;
  realmServerURL: string;
  // The Matrix server the realm's users are on, and the realm's own Matrix
  // user, which renders the realm's cards when it has no human owner.
  matrixServerName: string;
  matrixUserId: string;
  // A realm in one spelling, whichever spelling it arrived in; undefined
  // when it names no realm.
  sameRealmSpelling(realm: string): string | undefined;
  // Whether a user's sessions were revoked after one issued at `iat`.
  isSessionRevoked(user: string, iat: number | undefined): Promise<boolean>;
  // Whether `url` is an address this realm is served at besides its own URL
  // (a host URL, ADR 033).
  isHostURL(url: string): Promise<boolean>;
  // What each user may do, by these rows.
  permissions(rows: RealmPermissions): PermissionLookup;
  // Whether the realm names a policy. It may throw: a realm that can't read
  // its pointer judges no session by it.
  namesPolicy(): Promise<boolean>;
}

// What the realm records about the caller on the request context, which the
// routes read (see `RequestContext`).
export type DecisionRecord = Partial<
  Pick<
    RequestContext,
    | 'anonymous'
    | 'authenticatedUser'
    | 'realmAuthority'
    | 'unvouchedSession'
    | 'delegatedSession'
    | 'diagnosticSession'
    | 'principal'
  >
>;

// A line the realm logs for the decision, in order: a refusal's warning
// (left out for a probe), a warning that always goes out, with its error,
// or the diagnostic channel's record of a diagnostic session's use.
export type DecisionLogLine =
  | { kind: 'refusal'; message: string }
  | { kind: 'warning'; message: string; error: unknown }
  | { kind: 'diagnostic'; message: string };

// Which way the decision refused, which the realm turns into the decline it
// returns (`DECLINED_AS`): `authentication` and `authorization` are a
// credential the realm cannot accept, `coarse-authentication-required` is
// `acl-unauthenticated` and `coarse-permission-insufficient` is
// `acl-insufficient`.
export type DecisionError =
  | 'authentication'
  | 'authorization'
  | 'coarse-authentication-required'
  | 'coarse-permission-insufficient';

// The decision. Each carries what the realm records about the caller and
// the lines it logs. `failed` is no refusal: a lookup threw, or the
// credential's verification failed for a reason that goes on up, and the
// realm throws `error` as it is.
export type Decision = { record: DecisionRecord; log: DecisionLogLine[] } & (
  | { outcome: 'allowed' }
  | { outcome: 'refused'; error: DecisionError; message: string }
  | { outcome: 'failed'; error: unknown }
);

export async function decideAccess(
  requester: Requester,
  level: RequiredPermission,
  rows: RealmPermissions,
  call: DecisionCall,
  host: AccessDecisionHost,
): Promise<Decision> {
  let record: DecisionRecord = {};
  let log: DecisionLogLine[] = [];
  let decided = (
    outcome:
      | { outcome: 'allowed' }
      | { outcome: 'refused'; error: DecisionError; message: string },
  ): Decision => ({ ...outcome, record, log });
  try {
    return decided(
      await decide(requester, level, rows, call, host, record, log),
    );
  } catch (error) {
    return { outcome: 'failed', error, record, log };
  }
}

type Outcome =
  | { outcome: 'allowed' }
  | { outcome: 'refused'; error: DecisionError; message: string };

const allowed: Outcome = { outcome: 'allowed' };

async function decide(
  requester: Requester,
  requiredPermission: RequiredPermission,
  realmPermissions: RealmPermissions,
  { entry, probe = false, answersWithoutCredentials = false }: DecisionCall,
  host: AccessDecisionHost,
  record: DecisionRecord,
  log: DecisionLogLine[],
): Promise<Outcome> {
  let { call } = entry;
  let refuse = (
    message: string,
    error: DecisionError,
    errorMessage: string,
  ): Outcome => {
    log.push({ kind: 'refusal', message });
    return { outcome: 'refused', error, message: errorMessage };
  };
  let commandSessionIsForThisRealm = (token: VerifiedSession) =>
    acceptedCommandSessionClaim(token) !== undefined &&
    host.sameRealmSpelling(token.realm) === host.sameRealmSpelling(host.url);
  let presented =
    requester.kind === 'user' || requester.kind === 'unidentified'
      ? requester
      : undefined;

  if (
    requiredPermission !== 'administer' &&
    (answersWithoutCredentials ||
      (entry.method === 'HEAD' && !probe) ||
      // If the realm is public readable or writable, do not require a JWT
      (requiredPermission === 'read' &&
        realmPermissions['*']?.includes('read')) ||
      (requiredPermission === 'write' &&
        realmPermissions['*']?.includes('write')))
  ) {
    // Authorized without needing a token. Record what we can about who the
    // caller is for the read endpoints' indexing gate (identity, not
    // authority — see RequestContext): a verifiable token identifies them,
    // and no Authorization header at all marks them anonymous. Two cases
    // deliberately leave both fields unset, landing the caller in the gate's
    // conservative bucket: a token that fails verification (must not fail a
    // request that public permissions already authorized), and a request
    // carrying `X-Boxel-Assume-User` — honoring the indirection requires the
    // assume-user permission check the main path runs (and identity capture
    // must stay free of matrix round-trips), while recording the bearer
    // instead would desynchronize this identity from the assumed-user tag the
    // same client's writes carry, since writes always take the main path.
    //
    // A diagnostic session and a render session are read-only even where the
    // realm lets anyone write, so a write presented with one is refused rather
    // than answered as an anonymous one. The token's own claim decides it,
    // before verification and before any assume-user indirection, so the
    // refusal holds for a session that has expired too.
    if (
      presented &&
      requiredPermission !== 'read' &&
      !answersWithoutCredentials
    ) {
      if (presented.presentsAs === 'diagnostic') {
        return refuse(
          `auth failed for ${call} (accept: ${entry.accept}), a diagnostic session attempted ${requiredPermission}; diagnostic sessions are read-only`,
          'authorization',
          'Diagnostic sessions are read-only',
        );
      }
      if (presented.presentsAs === 'render') {
        return refuse(
          `auth failed for ${call} (accept: ${entry.accept}), a render session attempted ${requiredPermission}; render sessions are read-only`,
          'authorization',
          'Render sessions are read-only',
        );
      }
    }
    if (!presented) {
      record.anonymous = true;
    } else if (!presented.assumes) {
      let publicToken =
        presented.kind === 'user' ? presented.session : undefined;
      // A command session for another realm is not good here, so it
      // identifies no one.
      if (
        publicToken?.commandSession &&
        !commandSessionIsForThisRealm(publicToken)
      ) {
        publicToken = undefined;
      }
      // A connect session is admitted, or refused as dead, by the realm's
      // connect-session admission, and a route that answers without
      // credentials never reaches it. Here it is one more credential the
      // route does not take, so it identifies no one, whichever realm it
      // names.
      if (presented.presentsAs === 'connect') {
        publicToken = undefined;
      }
      if (publicToken?.diagnostic) {
        return await admitDiagnosticSession(
          entry,
          publicToken,
          host,
          record,
          log,
          {
            refuse,
            recordOnly: true,
          },
        );
      }
      if (publicToken) {
        record.authenticatedUser = publicToken.user;
        if (publicToken.realmAuthority) {
          record.realmAuthority = true;
        }
        // A render session is never a principal, here as on the main path.
        if (publicToken.renderSession) {
          return allowed;
        }
        record.unvouchedSession = {
          user: publicToken.user,
          iat: publicToken.iat,
          delegated: Boolean(publicToken.delegated),
          realm: publicToken.realm,
        };
      }
    }
    return allowed;
  }

  if (!presented) {
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}) missing auth header`,
      'coarse-authentication-required',
      AuthenticationErrorMessages.MissingAuthHeader,
    );
  }
  if (presented.kind === 'unidentified' || !presented.session) {
    let failure =
      presented.kind === 'unidentified' ? presented.failure : undefined;
    if (failure?.kind === 'expired') {
      return refuse(
        `JWT verification failed for ${call} (accept: ${entry.accept}): ${failure.message}, expired at ${failure.expiredAt}`,
        'authentication',
        AuthenticationErrorMessages.TokenExpired,
      );
    }
    if (failure?.kind === 'invalid') {
      return refuse(
        `JWT verification failed for ${call} (accept: ${entry.accept}): ${failure.message}`,
        'authentication',
        AuthenticationErrorMessages.TokenInvalid,
      );
    }
    if (failure?.kind === 'rejected') {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), ${failure.reason}`,
        'authentication',
        AuthenticationErrorMessages.TokenInvalid,
      );
    }
    if (failure?.kind === 'error') {
      throw failure.error;
    }
    throw new Error(
      `a ${presented.kind} requester carrying no realm session reached the session decision`,
    );
  }
  let token = presented.session;
  if (token.realmAuthority) {
    record.realmAuthority = true;
  }

  // Checked against the token's bearer before any assume-user indirection,
  // and ahead of the delegated branch below, so revoking a user also kills
  // sessions delegated on their behalf.
  if (await host.isSessionRevoked(token.user, token.iat)) {
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}), session for user ${token.user} was issued at ${token.iat} which predates that user's session revocation`,
      'authentication',
      AuthenticationErrorMessages.SessionRevoked,
    );
  }

  // A command session is good only in the realm it names, so a command's tab
  // can't replay one realm's session at another realm its user may reach. In
  // its own realm it is judged as an ordinary session below.
  if (token.commandSession && !commandSessionIsForThisRealm(token)) {
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}), command session for user ${token.user} is for realm ${token.realm}, not ${host.url}`,
      'authentication',
      AuthenticationErrorMessages.TokenInvalid,
    );
  }

  let realmPermissionChecker = host.permissions(realmPermissions);
  let user = token.user;

  if (token.diagnostic) {
    if (requiredPermission !== 'read') {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), diagnostic session ${token.diagnostic.id} attempted ${requiredPermission}; diagnostic sessions are read-only`,
        'authorization',
        'Diagnostic sessions are read-only',
      );
    }
    if (!(await realmPermissionChecker.can(user, 'read'))) {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), diagnostic session ${token.diagnostic.id} reads as ${user}, who lacks read permission`,
        'authentication',
        AuthenticationErrorMessages.PermissionMismatch,
      );
    }
    return await admitDiagnosticSession(entry, token, host, record, log, {
      refuse,
    });
  }

  // A render session reads, and does nothing else, as the user it names,
  // whatever that user may do here; it never assumes another user, and its
  // `permissions` claim is never matched. It reads only while its user still
  // may. The realm's own Matrix account, which a realm with no human owner
  // renders as, reads this realm on a session minted for it, and is judged by
  // its permissions anywhere else, since every realm on the server shares it.
  // A read its user may not make is refused as any of that user's would be,
  // so a search the ACL declines answers with no rows.
  if (token.renderSession) {
    if (!acceptedRenderSessionClaim(token)) {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), render session for user ${user} is malformed`,
        'authentication',
        AuthenticationErrorMessages.TokenInvalid,
      );
    }
    if (requiredPermission !== 'read') {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), render session for user ${user} attempted ${requiredPermission}; render sessions are read-only`,
        'authorization',
        'Render sessions are read-only',
      );
    }
    let ownAccountHere =
      user === host.matrixUserId &&
      host.sameRealmSpelling(token.realm) === host.sameRealmSpelling(host.url);
    if (!ownAccountHere && !(await realmPermissionChecker.can(user, 'read'))) {
      record.authenticatedUser = user;
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), render session reads as ${user}, who lacks read permission`,
        'coarse-permission-insufficient',
        'Insufficient permissions to perform this action',
      );
    }
    record.authenticatedUser = user;
    return allowed;
  }

  // Delegated read-only session (minted by the realm-server's
  // /_delegate-session endpoint for ai-bot). It is bound to a single user and
  // deliberately scoped to ['read'] even when that user has broader
  // permissions, so neither the exact-permissions-match invariant used for
  // normal sessions below nor the assume-user indirection applies. Enforce
  // instead the two guarantees the delegation design promises: the session is
  // read-only, and it grants no more than the bound user can already read.
  if (token.delegated) {
    // Single-realm scope. Delegated tokens are signed with the realm-server
    // seed shared across every realm on this server and this branch skips the
    // normal exact-permissions match, so without this check a token minted for
    // realm A could be replayed against realm B whenever the bound user also
    // has read on B. Bind the token to the realm it names.
    if (ensureTrailingSlash(token.realm) !== ensureTrailingSlash(host.url)) {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), delegated session for user ${user} is scoped to realm ${token.realm}, not ${host.url}`,
        'authentication',
        AuthenticationErrorMessages.TokenInvalid,
      );
    }
    if (requiredPermission !== 'read') {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), delegated session for user ${user} attempted ${requiredPermission}; delegated sessions are read-only`,
        'authorization',
        'Delegated sessions are read-only',
      );
    }
    if (!(await realmPermissionChecker.can(user, 'read'))) {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), delegated session for user ${user} but user lacks read permission`,
        'authentication',
        AuthenticationErrorMessages.PermissionMismatch,
      );
    }
    record.authenticatedUser = user;
    record.delegatedSession = true;
    return allowed;
  }

  // A session that names one of this realm's host URLs is for the published
  // copy that answered there before this realm took its address over (ADR 033
  // §1.10). A client that still has the copy open would write its edits here.
  // `authorization` is final: a client signs in again only on the other. A
  // realm server session names no realm, so it is none of these.
  if (
    requiredPermission !== 'read' &&
    token.realm &&
    host.sameRealmSpelling(token.realm) !== host.sameRealmSpelling(host.url) &&
    (await host.isHostURL(token.realm))
  ) {
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}), session for user ${user} is for the published copy ${token.realm}, whose address ${host.url} took over`,
      'authorization',
      'This published workspace was replaced at its address, so it can no longer be edited here',
    );
  }

  let assumedUser = presented.assumes;
  let didAssumeUser = false;
  if (assumedUser && (await realmPermissionChecker.can(user, 'assume-user'))) {
    user = assumedUser;
    didAssumeUser = true;
  }

  // if the client is the realm matrix user then we permit all actions
  if (user === host.matrixUserId) {
    record.authenticatedUser = user;
    return allowed;
  }

  let userPermissions = await realmPermissionChecker.for(user);
  if (
    !didAssumeUser &&
    JSON.stringify(token.permissions?.sort()) !==
      JSON.stringify(userPermissions.sort())
  ) {
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}), for user ${user} token permissions do not match realm permissions for user. token permissions: ${JSON.stringify(token.permissions?.sort())}, user's realm permissions: ${JSON.stringify(userPermissions.sort())}`,
      'authentication',
      AuthenticationErrorMessages.PermissionMismatch,
    );
  }

  // The `policy` claim tells the host that a policy judges a user the session
  // gives neither read nor write. A session minted before the realm dropped
  // its policy would keep saying so for its whole life, so the realm refuses
  // it like a stale permission, and the host signs in again. A session
  // without the claim stands: the host signs in again before it refuses
  // anything on that session's word. A realm that can't read its pointer
  // judges no session by it.
  if (
    token.policy === true &&
    !didAssumeUser &&
    !userPermissions.includes('read') &&
    !userPermissions.includes('write')
  ) {
    let namesPolicy = true;
    try {
      namesPolicy = await host.namesPolicy();
    } catch (error) {
      log.push({
        kind: 'warning',
        message: `could not read the policy pointer of ${host.url} while checking the session of ${user}; not checking its policy claim`,
        error,
      });
    }
    if (!namesPolicy) {
      return refuse(
        `auth failed for ${call} (accept: ${entry.accept}), the session for user ${user} says a policy judges them, but the realm names no policy`,
        'authentication',
        AuthenticationErrorMessages.PermissionMismatch,
      );
    }
  }

  if (
    !(requiredPermission === 'administer'
      ? isRealmAdministrator(
          realmPermissions,
          user,
          host.matrixServerName,
          new URL(host.url),
          new URL(host.realmServerURL),
        )
      : await realmPermissionChecker.can(user, requiredPermission))
  ) {
    // The token verified and the user is known; only their permission fell
    // short. The realm's policy judges such a caller by who they are, so the
    // identity is kept with the refusal.
    record.authenticatedUser = user;
    return refuse(
      `auth failed for ${call} (accept: ${entry.accept}), for user ${user} permissions insufficient. requires ${requiredPermission}, but user permissions: ${JSON.stringify(userPermissions.sort())}`,
      'coarse-permission-insufficient',
      'Insufficient permissions to perform this action',
    );
  }
  record.authenticatedUser = user;
  if (!didAssumeUser) {
    record.principal = user;
  }
  return allowed;
}

// Admits a verified diagnostic session to a read: the caller is the realm
// owner the session names, reading with realm authority as the indexer's
// render does, and the use is logged on the diagnostic channel with the mint
// it came from. A session whose scope doesn't cover this realm, or outside
// its lifetime, is refused. `recordOnly` is for a request the realm answers
// without credentials, which the session identifies but does not authorize;
// there a session that is not valid here, or whose owner's sessions have been
// revoked since it was minted, leaves the caller unidentified rather than
// failing a request the realm would answer anyway. The main path has checked
// revocation before it gets here.
async function admitDiagnosticSession(
  entry: DecisionEntry,
  token: VerifiedSession,
  host: AccessDecisionHost,
  record: DecisionRecord,
  log: DecisionLogLine[],
  {
    refuse,
    recordOnly = false,
  }: {
    refuse: (
      message: string,
      error: DecisionError,
      errorMessage: string,
    ) => Outcome;
    recordOnly?: boolean;
  },
): Promise<Outcome> {
  let claim = acceptedDiagnosticClaim(token, [host.url]);
  if (
    recordOnly &&
    (!claim || (await host.isSessionRevoked(token.user, token.iat)))
  ) {
    return allowed;
  }
  if (!claim) {
    return refuse(
      `auth failed for ${entry.call} (accept: ${entry.accept}), diagnostic session ${token.diagnostic?.id} is not valid for realm ${host.url}`,
      'authentication',
      AuthenticationErrorMessages.TokenInvalid,
    );
  }
  record.authenticatedUser = token.user;
  record.diagnosticSession = { scope: claim.scope, realm: claim.realm };
  if (token.realmAuthority) {
    record.realmAuthority = true;
  }
  log.push({
    kind: 'diagnostic',
    message: `diagnostic session ${claim.id} ${recordOnly ? 'presented on' : 'read'} ${entry.call} as ${token.user}; minted for card ${claim.card}, operator note: ${JSON.stringify(claim.note)}`,
  });
  return allowed;
}
