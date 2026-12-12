// The realm server's Clear: the one place a realm-server call is admitted or
// refused (ADR 056 §1.5). It takes the requester Identify built, the
// descriptor of the operation the call asks for, and the target the call
// names, and answers with the clearance the procedure runs under or a
// refusal as a value. It sends no request and reads no response, so the
// route's adapter (`serve`, `http.ts`) and a caller in the process (the
// connector's `RealmAccess`) get one decision from one piece of code, through
// `execute` (`server.ts`). What it reads of the server (`ClearHost`) is a
// slice of `RealmServerDeps`, which every caller hands it.
//
// It runs a realm's Clear's checks in a realm's order (ADR 056 §1.1), with
// two differences: the realm it judges is the target's, not the URL's, and it
// stops at the coarse decision, since nothing on the realm server asks a
// realm's policy. Where a realm's policy matters, the work reaches the realm
// and the realm judges it. In order:
//
// 1. Who may call: a user, or on a route open to them, a caller who
//    presented no credential.
// 2. What the credential itself allows: a credential bound to one realm, a
//    read-only session asked for more, and on a route for the user's own
//    session, anything else.
// 3. A secure session, where the route needs one.
// 4. The OAuth ceiling against the level (ADR 021 §1.3). The route map is
//    checked before Identify finishes, by the controller, and not here.
// 5. The target: nothing to judge for the caller; for a realm, its ACL
//    (the caller's own row, `*`, and `users` for a user with an account),
//    the realm's administrators for `administer`, its direct writers for a
//    call made in a person's name; for several realms, which the caller
//    reads, which it reaches only through their policy, and which serve it
//    nothing (`clearRealms`). For a caller who presented no credential on a
//    route that carries the realms it can't read, those realms are left to
//    be asked by the work, since asking a policy is not Clear's.
// 6. The archived seal, where the route asks for it. Several realms are
//    sealed by `clearRealms`: nothing is served from an archived one.
//
// It admits no run: no realm-server Identify builds a run requester, so a
// run is refused at step 1. It doesn't clear the server as a target, and
// throws for one.

import {
  fetchRealmPermissions,
  isDirectWriter,
  isRealmAdministrator,
  isRealmArchived,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  accountCheck,
  effectiveRealmPermissions,
} from '@cardstack/runtime-common/realm-permission-checker';
import { AuthenticationErrorMessages } from '@cardstack/runtime-common/router';
import {
  realmPermissionCeiling,
  realmPermissionScopes,
  stepUpScopes,
  type OAuthScope,
} from '@cardstack/runtime-common/oauth-route-admission';
import type { Level } from '@cardstack/runtime-common/realm-procedures/clearance';
import {
  mint,
  type Transport,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
  type RefusalKind,
  type RefusalReason,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type {
  AnonymousRequester,
  Requester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { liveSecureSessionClient } from '../lib/secure-session.ts';
import type {
  ServerClearance,
  ServerOutcome,
  Subject,
  Target,
} from './clearance.ts';
import { clearRealms } from './authorize-realms.ts';
import type { ServerDescriptor, ServerPosture } from './procedure.ts';

// The facts Clear may ask for.
export interface ClearHost {
  dbAdapter: DBAdapter;
  // The paired homeserver's name: a realm's `users` row admits only a user
  // of it with a Boxel account, and a bot is only ever one of its users.
  matrixServerName: string;
  // This realm server's URL: a bot administers only a realm in its own
  // namespace on it.
  serverURL: string;
  // The scopes of the OAuth resource the caller's token is for, where there
  // is one, which a ceiling refusal names the step-up scopes from (ADR 021
  // §1.3). Absent without the provider, when no OAuth caller gets here.
  oauthResource?: { scopes: readonly OAuthScope[] };
}

// `R` is the requester the descriptor's posture admits, which Clear
// guarantees: a user (the default), or for a route open to callers with no
// credential, a user or an anonymous caller.
export async function clear<R extends Requester = UserRequester>(
  requester: Requester,
  descriptor: ServerDescriptor,
  target: Target,
  transport: Transport,
  host: ClearHost,
): Promise<ServerOutcome<R>> {
  let { level, posture } = descriptor;
  if (target.kind !== descriptor.target) {
    throw new Error(
      `${descriptor.name} names a ${descriptor.target} target, but was cleared for a ${target.kind}`,
    );
  }
  if (target.kind === 'server') {
    throw new Error(
      `the realm server's Clear does not clear a ${target.kind} target (${descriptor.name})`,
    );
  }

  // 1. Who may call.
  let caller = callerOf(requester, posture);
  if (!caller) {
    return refusal(
      requester,
      'unauthenticated',
      { code: 'authentication-required' },
      'a token is required',
    );
  }
  let user = caller.kind === 'user' ? caller.bearer : undefined;

  // 2. What the credential itself allows. For several realms, what a
  // credential bound to one realm or given to a command may read of them is
  // part of reading them, which `clearRealms` judges at step 5, in the words
  // the federated routes have always answered with.
  if (caller.kind === 'user' && target.kind !== 'realms') {
    let refused = credentialRefusal(caller, level, target, posture);
    if (refused) {
      return refused;
    }
  }

  // 3. A secure session.
  let secureSession: ServerClearance['secureSession'];
  if (posture.requiresSecureSession) {
    let id = caller.kind === 'user' ? caller.secureSession : undefined;
    let client = id
      ? await liveSecureSessionClient(host.dbAdapter, user, id)
      : undefined;
    if (!id || !client) {
      return refusal(
        requester,
        'final',
        { code: 'forbidden' },
        posture.messages?.secureSession ??
          'this is not a session signed in on the secure origin',
      );
    }
    secureSession = { id, client };
  }

  // 4. The OAuth ceiling against the level.
  if (caller.kind === 'user' && caller.oauth) {
    let { ceiling } = caller.limits;
    if (!ceilingReaches(ceiling, level)) {
      let resourceScopes = host.oauthResource?.scopes ?? [];
      // The refusal names the scopes to sign in again for (ADR 021 §1.3),
      // unless the token's scopes already reach the level and the tab's
      // purpose is what held it lower: a capture never writes, whatever its
      // grant holds, so there is nothing to sign in again for. As the
      // realm's Clear words it.
      let scopeCeiling = realmPermissionCeiling(
        resourceScopes,
        caller.oauth.scopes,
      );
      let scopesAllow =
        level !== 'administer' &&
        (scopeCeiling === 'write' || scopeCeiling === level);
      return refusal(
        requester,
        'final',
        {
          code: 'ceiling-exceeded',
          scope: stepUpScopes(
            caller.oauth.scopes,
            scopesAllow ? [] : realmPermissionScopes(resourceScopes, level),
          ),
        },
        `requires ${level}, scopes allow ${ceiling ?? 'nothing'}`,
      );
    }
  }

  // 5. The target, and 6. the archived seal.
  let subject: Subject;
  if (target.kind === 'caller') {
    subject = { kind: 'caller' };
  } else if (target.kind === 'realms') {
    let judged = await clearRealms(requester, target.realms, host, {
      ...(posture.unreadableRealms
        ? { unreadableRealms: posture.unreadableRealms }
        : {}),
      deferAnonymousAdmission: posture.unreadableRealms === 'carry',
    });
    if (isRefusal(judged)) {
      return judged;
    }
    let { requester: _judged, ...decided } = judged;
    subject = { kind: 'realms', ...decided };
  } else {
    let judged = await judgeRealm(
      requester,
      user,
      level,
      target,
      posture,
      host,
    );
    if ('refusal' in judged) {
      return judged;
    }
    subject = judged;
  }

  return mint<ServerClearance<R>>({
    requester: requester as R,
    ...(user ? { effectiveUser: user } : {}),
    level,
    transport,
    subject,
    ...(secureSession ? { secureSession } : {}),
  });
}

// The caller a route admits: a user, or on a route open to them, a caller
// who presented no credential. Anyone else (a run, a credential that failed
// to verify, a realm's own dispatch) is undefined.
function callerOf(
  requester: Requester,
  posture: ServerPosture,
): UserRequester | AnonymousRequester | undefined {
  if (requester.kind === 'user') {
    return requester;
  }
  if (
    requester.kind === 'anonymous' &&
    posture.callers === 'user-or-anonymous'
  ) {
    return requester;
  }
  return undefined;
}

// What the credential itself refuses, apart from the user's permissions.
// Every such refusal is final: no grant to the user could change it.
function credentialRefusal(
  requester: UserRequester,
  level: Level,
  target: Extract<Target, { kind: 'caller' | 'realm' }>,
  posture: ServerPosture,
): Refusal | undefined {
  let { via, limits } = requester;
  // A delegated session is good for one realm, and a diagnostic session
  // scoped to its card's realm for that realm alone. Neither is the user's
  // own session with this server, so neither speaks for the user where the
  // call names no realm, and neither reaches another realm.
  let bound = via === 'delegated' || limits.boundRealm !== undefined;
  if (
    bound &&
    (target.kind === 'caller' || limits.boundRealm !== target.realm)
  ) {
    return refusal(
      requester,
      'final',
      { code: 'authentication-required' },
      AuthenticationErrorMessages.TokenInvalid,
    );
  }
  // A command session is good in the realms its command was given, so it
  // speaks for its user neither where the call names no realm nor in a realm
  // the command wasn't given.
  if (
    limits.commandRealms &&
    (target.kind === 'caller' || !limits.commandRealms.includes(target.realm))
  ) {
    return refusal(
      requester,
      'final',
      { code: 'authentication-required' },
      AuthenticationErrorMessages.TokenInvalid,
    );
  }
  // A delegated or diagnostic session only reads.
  if ((via === 'delegated' || via === 'diagnostic') && level !== 'read') {
    return refusal(
      requester,
      'final',
      { code: 'forbidden' },
      `a ${via} session may only read`,
    );
  }
  if (
    posture.ownSessionOnly &&
    (via !== 'session' || limits.realmAuthority || limits.commandRealms)
  ) {
    return refusal(
      requester,
      'final',
      { code: 'forbidden' },
      posture.messages?.ownSession ??
        'this can be done only in the user’s own session',
    );
  }
  return undefined;
}

// Whether an OAuth caller's ceiling lets it act at `level`: a `read`
// ceiling reads, a `write` ceiling reads and writes, and no ceiling
// administers (ADR 021 §1.3: no scope admits administering a realm). No
// ceiling reaches nothing.
export function ceilingReaches(
  ceiling: 'read' | 'write' | undefined,
  level: Level,
): boolean {
  if (!ceiling || level === 'administer') {
    return false;
  }
  return level === 'read' || ceiling === 'write';
}

// Steps 5 and 6 for one realm: the realm's ACL, administrators or direct
// writers, as the level and the posture ask, then the archived seal.
async function judgeRealm(
  requester: Requester,
  user: string | undefined,
  level: Level,
  target: Extract<Target, { kind: 'realm' }>,
  posture: ServerPosture,
  host: ClearHost,
): Promise<Extract<Subject, { kind: 'realm' }> | Refusal> {
  let { dbAdapter, matrixServerName } = host;
  let realmURL = new URL(target.realm);
  let rows = await fetchRealmPermissions(dbAdapter, realmURL);
  let actions = user
    ? await effectiveRealmPermissions(
        rows,
        user,
        matrixServerName,
        accountCheck(dbAdapter, user),
      )
    : [...(rows['*'] ?? [])];

  let allowed: boolean;
  if (level === 'administer') {
    allowed =
      !!user &&
      isRealmAdministrator(
        rows,
        user,
        matrixServerName,
        realmURL,
        new URL(host.serverURL),
      );
  } else {
    allowed = actions.includes(level);
  }
  if (allowed && posture.asPerson) {
    allowed =
      !!user &&
      (await isDirectWriter(dbAdapter, realmURL, user, matrixServerName));
  }
  if (!allowed) {
    // Administration is the ACL's alone to grant, so its refusal is final
    // whoever asked (ADR 006 §1.2).
    if (!user) {
      return refusal(
        requester,
        level === 'administer' ? 'final' : 'unauthenticated',
        { code: 'authentication-required' },
        `Authorization required for realm ${target.realm}`,
      );
    }
    return refusal(
      requester,
      level === 'administer' ? 'final' : 'insufficient',
      { code: 'forbidden' },
      posture.messages?.forbidden?.(user, target.realm) ??
        `${user} does not have enough permission to ${level} ${target.realm}`,
    );
  }

  let archived = await isRealmArchived(dbAdapter, realmURL);
  if (archived && posture.refuseArchived && level !== 'administer') {
    return refusal(
      requester,
      'final',
      { code: 'archived' },
      posture.messages?.archived?.(target.realm) ??
        `${target.realm} is archived`,
    );
  }

  return {
    kind: 'realm',
    realm: target.realm,
    registry: target.registry,
    rows,
    actions,
    ...(archived ? { archived: true as const } : {}),
  };
}

function refusal(
  requester: Requester,
  kind: RefusalKind,
  reason: RefusalReason,
  message: string,
): Refusal {
  return {
    refusal: true,
    kind,
    reason,
    requester,
    ...(requester.kind === 'user' ? { effectiveUser: requester.bearer } : {}),
    message,
  };
}
