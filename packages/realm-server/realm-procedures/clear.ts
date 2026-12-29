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
// 1. Who may call: a user, a caller who presented no credential, an
//    automation run, a worker job, the service the route names, as the
//    route's posture admits them.
// 2. What the credential itself allows. For a run, its admission: the
//    person it acts as kept their sessions, its row says it is running,
//    owned by the token's attempt, as the token's person, and that person
//    is a direct writer of its realm (ADR 026 §1.5). For a user, a
//    connector caller on a route it may never call, a
//    credential with a ceiling on a route that runs the caller's code in a
//    render, a credential bound to one realm, a read-only session asked for
//    more, and on a route for the user's own session, anything else.
// 3. A secure session, where the route needs one.
// 4. The OAuth ceiling against the level (ADR 021 §1.3), unless the call
//    reaches no realm. The route map is checked before Identify finishes,
//    by the controller, and not here.
// 5. The target: nothing to judge for the caller; for a realm, its ACL
//    (the caller's own row, `*`, and `users` for a user with an account),
//    the realm's administrators for `administer` or where the posture asks
//    for them at another level (`asAdministrator`), its direct writers for a
//    call made in a person's name; for several realms, which the caller
//    reads, which it reaches only through their policy, and which serve it
//    nothing (`clearRealms`). For a caller who presented no credential on a
//    route that carries the realms it can't read, those realms are left to
//    be asked by the work, since asking a policy is not Clear's.
// 6. The archived seal, where the route asks for it. Several realms are
//    sealed by `clearRealms`: nothing is served from an archived one.
//
// A run is cleared only for a call about its caller, and goes from its
// admission straight to its clearance: it has no secure session, no OAuth
// ceiling and no realm to be judged in. A run refused because its person is
// no longer a direct writer is stopped as well, as a realm's Clear stops it,
// so every later call answers that the run is not running. A worker job acts
// for the platform and names no user, so it has no credential to judge, no
// secure session and no ceiling, and no realm's ACL is asked about it: only
// the archived seal can refuse it once the route admits it.
//
// A service is cleared only for a call about the server itself, and only on
// a route that names it: its own Identify verified its credential, and no
// user stands behind it, so it goes from step 1 straight to its clearance. A
// worker job on a call about the server does the same. A call about the
// server admits nobody else.

import {
  automationRunForCall,
  fetchRealmPermissions,
  isDirectWriter,
  isRealmAdministrator,
  isRealmArchived,
  isSessionRevoked,
  logger,
  runActsAsDirectWriter,
  stopAutomationRunNotADirectWriter,
  type DBAdapter,
  type ReportRunChange,
  type VirtualNetwork,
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
  Requester,
  RunRequester,
  UserRequester,
} from '@cardstack/runtime-common/realm-procedures/requester';
import { liveSecureSessionClient } from '../lib/secure-session.ts';
import type {
  AdmittedRun,
  ServerClearance,
  ServerOutcome,
  Subject,
  Target,
} from './clearance.ts';
import { clearRealms } from './authorize-realms.ts';
import type {
  AdmittedRequester,
  ServerCallers,
  ServerDescriptor,
  ServerPosture,
} from './procedure.ts';

const log = logger('realm-server');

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
  // Resolves the realm a run's row names, to ask whether the person the run
  // acts as is a direct writer of it.
  virtualNetwork: VirtualNetwork;
  // Told when Clear stops a run it refused because its person is no longer
  // a direct writer.
  reportRunChange?: ReportRunChange;
}

// `C` is who the descriptor's posture admits, so the clearance names the
// requester Clear guarantees (`AdmittedRequester`).
export async function clear<C extends ServerCallers>(
  requester: Requester,
  descriptor: ServerDescriptor<C>,
  target: Target,
  transport: Transport,
  host: ClearHost,
): Promise<ServerOutcome<AdmittedRequester<C>>> {
  let { level, posture } = descriptor;
  // Who is calling, before step 1 says the route admits them.
  let caller: Requester = requester;
  if (target.kind !== descriptor.target) {
    throw new Error(
      `${descriptor.name} names a ${descriptor.target} target, but was cleared for a ${target.kind}`,
    );
  }
  if (
    target.kind === 'server'
      ? posture.callers !== 'service' && posture.callers !== 'worker'
      : posture.callers === 'service'
  ) {
    throw new Error(
      `${descriptor.name} names a ${target.kind} target, but a service is cleared only for the server, and only a service or a worker job for it`,
    );
  }
  if ((posture.callers === 'service') !== (posture.service !== undefined)) {
    throw new Error(
      posture.service
        ? `${descriptor.name} names a service, but admits ${posture.callers}`
        : `${descriptor.name} admits a service without naming it`,
    );
  }
  // A call about the server goes from step 1 straight to its clearance, so
  // its posture can't ask for what only a user's session has.
  if (
    target.kind === 'server' &&
    (posture.requiresSecureSession ||
      posture.ownSessionOnly ||
      posture.asPerson)
  ) {
    throw new Error(
      `${descriptor.name} names a server target, whose callers have no session of their own to judge`,
    );
  }

  if (posture.asAdministrator && target.kind !== 'realm') {
    throw new Error(
      `${descriptor.name} asks for administrators, which are judged only for a realm target`,
    );
  }
  // The connector is refused where the credential is judged (step 2), which
  // several realms and the server never reach.
  if (
    posture.refusesConnector &&
    target.kind !== 'realm' &&
    target.kind !== 'caller'
  ) {
    throw new Error(
      `${descriptor.name} refuses the connector, which is judged only for a caller or realm target`,
    );
  }

  if (admitsRuns(posture.callers)) {
    if (target.kind !== 'caller') {
      throw new Error(
        `${descriptor.name} admits a run, which is cleared only for a call about its caller`,
      );
    }
    // A run goes from its admission straight to its clearance, so a posture
    // that admits one can't also ask for what only a user's session has.
    if (posture.requiresSecureSession || posture.ownSessionOnly) {
      throw new Error(
        `${descriptor.name} admits a run, which has no secure session and no session of its own`,
      );
    }
  }

  // 1. Who may call.
  if (!admits(requester, posture.callers)) {
    return callerRefusal(caller, posture);
  }

  // A worker job, or a service on the route that names it: the only callers a
  // call about the server admits. Step 1 admitted only a worker job where the
  // posture names one.
  if (target.kind === 'server') {
    let named = posture.service;
    if (
      named &&
      (caller.kind !== 'service' ||
        caller.service !== named.name ||
        (named.name === 'operator' &&
          (caller.service !== 'operator' || caller.scope !== named.scope)))
    ) {
      return callerRefusal(caller, posture);
    }
    return mint<ServerClearance<AdmittedRequester<C>>>({
      requester,
      level,
      transport,
      subject: { kind: 'server' },
    });
  }

  // 2, for a run: its admission, after which it is cleared.
  if (caller.kind === 'run') {
    let admittedRun = await admitRun(caller, posture, host);
    if (isRefusal(admittedRun)) {
      return admittedRun;
    }
    return mint<ServerClearance<AdmittedRequester<C>>>({
      // The run's requester, naming its automation, which its row gave.
      requester: withAutomation(requester, admittedRun.row.automationId),
      effectiveUser: caller.bearer,
      level,
      transport,
      subject: { kind: 'caller' },
      admittedRun,
    });
  }
  let user = caller.kind === 'user' ? caller.bearer : undefined;

  // 2. What the credential itself allows. For several realms, what a
  // credential bound to one realm or given to a command may read of them is
  // part of reading them, which `clearRealms` judges at step 5, in the words
  // the federated routes answer with.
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
    if (
      !id ||
      !client ||
      (posture.secureSessionClient && client !== posture.secureSessionClient)
    ) {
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
  if (caller.kind === 'user' && caller.oauth && !posture.reachesNoRealm) {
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

  return mint<ServerClearance<AdmittedRequester<C>>>({
    requester,
    ...(user ? { effectiveUser: user } : {}),
    level,
    transport,
    subject,
    ...(secureSession ? { secureSession } : {}),
  });
}

// Whether a route that admits `callers` admits this requester. Nobody else
// (a credential that failed to verify, a realm's own dispatch, a capture
// token) is ever admitted.
function admits<C extends ServerCallers>(
  requester: Requester,
  callers: C,
): requester is AdmittedRequester<C> {
  switch (requester.kind) {
    case 'user':
      return callers !== 'run' && callers !== 'worker' && callers !== 'service';
    case 'anonymous':
      return callers === 'user-or-anonymous';
    case 'run':
      return admitsRuns(callers);
    case 'service':
      return callers === 'service';
    case 'worker':
      return callers === 'worker';
    default:
      return false;
  }
}

function admitsRuns(callers: ServerCallers): boolean {
  return callers === 'run' || callers === 'user-or-run';
}

// The refusal of a caller the route doesn't admit, in the route's words:
// one who presented no credential is told a token is required (401), and
// anyone else is told so too, unless the route says they may never call
// (403).
function callerRefusal(requester: Requester, posture: ServerPosture): Refusal {
  let messages = posture.messages;
  if (requester.kind !== 'anonymous' && messages?.notACaller) {
    return refusal(
      requester,
      'final',
      { code: 'forbidden' },
      messages.notACaller,
    );
  }
  return refusal(
    requester,
    'unauthenticated',
    { code: 'authentication-required' },
    (requester.kind === 'anonymous' ? messages?.anonymous : undefined) ??
      'a token is required',
  );
}

// A run's requester naming the automation its row gives; any other
// requester as it is.
function withAutomation<R extends Requester>(
  requester: R,
  automationId: string,
): R {
  if (requester.kind !== 'run') {
    return requester;
  }
  let run = (requester as RunRequester).run;
  return { ...requester, run: { ...run, automationId } };
}

// A run's admission: what its token says, checked against what is true now.
// The person the run acts as must have kept their sessions since the token
// was minted; the run's row must say the run is running, owned by the
// token's attempt, as the token's person; and that person must still be a
// direct writer of the run's realm (ADR 026 §1.5). All of it is read on
// every call, so a cancel, a finish, a newer attempt taking the run over or
// the person losing direct write refuses the next call. A call refused for
// direct write also stops the run, as a realm's Clear does, and tells
// whoever reports the run's changes. Each refusal is worded as the route
// asks (`RunRefusalWords`).
async function admitRun(
  requester: RunRequester,
  posture: ServerPosture,
  host: ClearHost,
): Promise<AdmittedRun | Refusal> {
  let words = posture.messages?.run;
  let token = requester.token;
  if (!token) {
    // A run requester carries the claims of the token it was built from;
    // one built without them names a run nobody vouched for.
    return refusal(
      requester,
      'unauthenticated',
      { code: 'authentication-required' },
      AuthenticationErrorMessages.TokenInvalid,
    );
  }
  let refused = (why: string) =>
    log.warn(`run-token call refused: run ${token.runId}: ${why}`);
  // Two indexed row reads, which go to the database together.
  let [revoked, call] = await Promise.all([
    isSessionRevoked(host.dbAdapter, token.actsAs, token.iat),
    automationRunForCall(host.dbAdapter, token.runId, token.attempt),
  ]);
  if (revoked) {
    refused(
      `the sessions of ${token.actsAs}, whom it acts as, were revoked after the token was minted`,
    );
    return refusal(
      requester,
      'unauthenticated',
      { code: 'authentication-required' },
      words?.revoked ?? AuthenticationErrorMessages.SessionRevoked,
    );
  }
  // Once the row is read, a refusal names the run's automation too.
  let named = call.run
    ? withAutomation(requester, call.run.automationId)
    : requester;
  if (!call.ok) {
    refused(
      `attempt ${token.attempt}: ${call.reason}${call.run ? ` (state ${call.run.state}, attempt ${call.run.attempt})` : ''}`,
    );
    let message =
      words?.notRunning?.message(call.reason, call.run?.state) ??
      'The automation run is not running';
    return words?.notRunning?.forbidden
      ? refusal(named, 'final', { code: 'forbidden' }, message)
      : refusal(
          named,
          'unauthenticated',
          { code: 'authentication-required' },
          message,
        );
  }
  let { run } = call;
  if (run.actsAs !== token.actsAs) {
    refused(`it acts as ${run.actsAs}, but the token names ${token.actsAs}`);
    return refusal(
      named,
      'unauthenticated',
      { code: 'authentication-required' },
      words?.mismatch ?? AuthenticationErrorMessages.TokenInvalid,
    );
  }
  if (
    !(await runActsAsDirectWriter(
      {
        dbAdapter: host.dbAdapter,
        virtualNetwork: host.virtualNetwork,
        matrixServerName: host.matrixServerName,
      },
      run,
    ))
  ) {
    refused(
      `${run.actsAs}, whom it acts as, is not a direct writer of ${run.realm}; the run stops`,
    );
    if (
      await stopAutomationRunNotADirectWriter(
        host.dbAdapter,
        token.runId,
        token.attempt,
      )
    ) {
      await host.reportRunChange?.(token.runId);
    }
    return refusal(
      named,
      'final',
      { code: 'not-a-direct-writer' },
      "The person this run acts as is not a direct writer of the automation's workspace, so the run has stopped",
    );
  }
  return { row: run, attempt: token.attempt };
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
  // The connector reaches no call its posture keeps from it: one that
  // administers a realm or the caller's account, mints a credential, runs a
  // command, or spends what its scopes don't cover (ADR 056 §1.5). A Boxel
  // API token goes on to be judged by its ceiling and the target.
  if (
    requester.oauth?.connector &&
    (posture.asAdministrator || posture.refusesConnector)
  ) {
    return refusal(
      requester,
      'final',
      { code: 'forbidden' },
      'this can’t be done through /mcp',
    );
  }
  // Code the caller chose may run in a render only under a tab token, which
  // holds it to the grant (ADR 021 §1.5). A route with no tab-token path
  // refuses every credential with a ceiling, before the ceiling is asked:
  // more scope wouldn't admit it, so the caller is told what would. A route
  // that mints tab tokens admits an OAuth access token's caller, whose grant
  // they are minted from, and refuses the rest.
  let mintsTabTokens =
    posture.rendersCallersCode === 'under-tab-tokens' &&
    via === 'oauth' &&
    requester.oauth?.grant !== undefined;
  if (
    posture.rendersCallersCode &&
    !mintsTabTokens &&
    (requester.oauth !== undefined || limits.ceiling !== undefined)
  ) {
    return refusal(
      requester,
      'final',
      { code: 'render-credential-unavailable' },
      'this runs code you chose in a render, and no credential your connection can limit exists for it yet',
    );
  }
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

  // A route that asks for the realm's administrators at `read` or `write`
  // (`asAdministrator`) admits the callers `administer` does. The archived
  // seal still applies at the route's own level: only `administer` passes it
  // (ADR 056 §1.5).
  let administers = level === 'administer' || posture.asAdministrator === true;
  let allowed: boolean;
  if (requester.kind === 'worker') {
    allowed = true;
  } else if (level === 'administer' || posture.asAdministrator) {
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
        administers ? 'final' : 'unauthenticated',
        { code: 'authentication-required' },
        posture.messages?.unauthenticated?.(target.realm) ??
          `Authorization required for realm ${target.realm}`,
      );
    }
    return refusal(
      requester,
      administers ? 'final' : 'insufficient',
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
    ...(requester.kind === 'user' || requester.kind === 'run'
      ? { effectiveUser: requester.bearer }
      : {}),
    message,
  };
}
