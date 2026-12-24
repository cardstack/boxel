// `mintDelegatedSession`: a read-only realm session for a named user on one
// realm, minted for ai-bot, as a procedure. The work of
// `POST /_delegate-session`, whose adapter is the route's codec
// (`handlers/handle-delegate-session.ts`).
//
// The procedure admits nobody itself: the realm server's Clear admits only
// the ai-bot service, which `aiBotDelegationAuthorization` identified by its
// signature over the body (`middleware/ai-bot-delegation.ts`). The session
// carries only `['read']` and is flagged `delegated`, so a realm accepts it
// read-only whatever the user's broader permissions: it never reads anything
// the user couldn't, and never writes.

import { randomUUID } from 'crypto';
import { fetchRealmPermissions, logger } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import RealmPermissionChecker from '@cardstack/runtime-common/realm-permission-checker';
import { createJWT } from '../../jwt.ts';
import { normalizeRealmURL } from '../../utils/realm-url.ts';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// Long enough to span a tool call, short enough to bound how stale a revoked
// realm permission can be when read through a delegated session.
const DELEGATED_TOKEN_TTL = '30m';

const log = logger('realm:delegate-session');

type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'matrixClient' | 'realmSecretSeed' | 'serverURL'
>;

export interface MintDelegatedSessionInput {
  // The request body ai-bot signed: `{ onBehalfOf, realm }`.
  body: string;
}

// What the route answers: the session, or why none was minted.
export type DelegatedSessionOutcome =
  | { kind: 'session'; token: string; realm: string }
  | { kind: 'bad-request'; message: string }
  | { kind: 'no-read-access'; message: string };

// The call is about the server, and only ai-bot makes it.
export const mintDelegatedSessionDescriptor = {
  name: 'mintDelegatedSession',
  level: 'read',
  target: 'server',
  posture: { callers: 'service', service: { name: 'ai-bot' } },
} as const satisfies ServerDescriptor<'service'>;

export const mintDelegatedSession: ServerProcedure<
  MintDelegatedSessionInput,
  DelegatedSessionOutcome,
  'service',
  Reads
> = defineProcedure(mintDelegatedSessionDescriptor, mintDelegatedSessionRun);

async function mintDelegatedSessionRun(
  { body }: MintDelegatedSessionInput,
  _clearance: ServerClearance<AdmittedRequester<'service'>>,
  { dbAdapter, matrixClient, realmSecretSeed, serverURL }: Reads,
): Promise<DelegatedSessionOutcome> {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(body);
  } catch {
    return { kind: 'bad-request', message: 'Request body is not valid JSON' };
  }

  let onBehalfOf = json?.onBehalfOf;
  if (typeof onBehalfOf !== 'string' || onBehalfOf.length === 0) {
    return {
      kind: 'bad-request',
      message: 'Request body must include a non-empty "onBehalfOf" string',
    };
  }
  let realm = json?.realm;
  if (typeof realm !== 'string' || realm.length === 0) {
    return {
      kind: 'bad-request',
      message: 'Request body must include a non-empty "realm" string',
    };
  }

  // Normalise to the canonical realm-root form so the permission lookup hits
  // the same realm_user_permissions row a write through other endpoints
  // produced (they key by the trailing-slash href; see normalizeRealmURL).
  let normalizedRealmURL = normalizeRealmURL(realm);
  if (!normalizedRealmURL) {
    return {
      kind: 'bad-request',
      message: `"realm" is not a valid URL: ${realm}`,
    };
  }
  let normalizedRealmHref = normalizedRealmURL.href;

  // Every delegation request is logged with a correlation id, requester, and
  // outcome, for forensic audit.
  let auditId = randomUUID();

  // Mirror the realm's own authorizer (RealmPermissionChecker): the user can
  // read if an exact permission row, the public `*` grant, or the `users`
  // grant (any user with a Boxel account) gives them read. Using the raw
  // realm_user_permissions rows alone would refuse a user who can really read
  // via a `users` grant, diverging from what the realm would accept.
  let permissionChecker = new RealmPermissionChecker(
    await fetchRealmPermissions(dbAdapter, normalizedRealmURL),
    dbAdapter,
    matrixClient.serverName,
  );
  if (!(await permissionChecker.can(onBehalfOf, 'read'))) {
    log.warn(
      `[delegate-session ${auditId}] denied: user ${onBehalfOf} has no read access to ${normalizedRealmHref}`,
    );
    return {
      kind: 'no-read-access',
      message: `User ${onBehalfOf} has no read access to ${normalizedRealmHref}`,
    };
  }

  let token = createJWT(
    {
      user: onBehalfOf,
      realm: normalizedRealmHref,
      permissions: ['read'],
      sessionRoom: undefined,
      realmServerURL: serverURL,
      delegated: true,
    },
    DELEGATED_TOKEN_TTL,
    realmSecretSeed,
  );

  log.info(
    `[delegate-session ${auditId}] granted: read-only session for ${onBehalfOf} on ${normalizedRealmHref}`,
  );
  return { kind: 'session', token, realm: normalizedRealmHref };
}
