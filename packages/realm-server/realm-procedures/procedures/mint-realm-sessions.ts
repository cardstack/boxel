// `mintRealmSessions`: a session for each realm the caller may reach, as a
// procedure. The work of `POST /_realm-auth`, whose adapter is the route's
// codec (`handlers/handle-realm-auth.ts`): the host and boxel-cli exchange
// the user's realm-server session here for the per-realm sessions they read
// and write realms with.
//
// The procedure admits nobody itself: the realm server's Clear does, as the
// descriptor below asks (`clear.ts`). A caller who isn't a user is refused
// there, and so is a credential that isn't the user's own with this server
// (a delegated session, a command session). No Boxel API scope maps the
// route, so no OAuth caller reaches it.

import * as Sentry from '@sentry/node';
import {
  fetchEffectivePermissionsByRealm,
  fetchSessionRoom,
  fetchUserPermissions,
  param,
  query,
  realmsThatOptOut,
  separatedByCommas,
  SESSION_TOKEN_TTL,
  upsertSessionRoom,
  type Expression,
} from '@cardstack/runtime-common';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { createJWT } from '../../jwt.ts';
import { realmPolicyPointer } from '../../lib/realm-policy-pointer.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { unprocessable } from '../work-refusals.ts';

export interface MintRealmSessionsInput {
  // Whether the realms anyone may read are included beside the realms the
  // user has a permission row of their own for. Left out, so are the user's
  // realms that hide from workspace lists.
  includePublicRealms: boolean;
}

// A realm session per realm, keyed by the realm's URL, newest-created realm
// first.
export type RealmSessions = Record<string, string>;

// What the procedure reads: the database, the Matrix client it makes a
// missing session room with, the key and server URL the sessions are minted
// with, and what it reads a realm's policy pointer with without mounting
// the realm.
type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'matrixClient'
  | 'realmSecretSeed'
  | 'realmsRootPath'
  | 'reconciler'
  | 'serverURL'
  | 'virtualNetwork'
>;

// The call names nothing but its caller, who must be a user. The sessions it
// mints aren't held to a connector's ceiling, so the connector never mints
// them.
export const mintRealmSessionsDescriptor = {
  name: 'mintRealmSessions',
  level: 'read',
  target: 'caller',
  posture: { callers: 'user', refusesConnector: true },
} as const satisfies ServerDescriptor<'user'>;

export const mintRealmSessions: ServerProcedure<
  MintRealmSessionsInput,
  RealmSessions,
  'user',
  Reads
> = defineProcedure(mintRealmSessionsDescriptor, mintRealmSessionsRun);

async function mintRealmSessionsRun(
  { includePublicRealms }: MintRealmSessionsInput,
  clearance: ServerClearance<UserRequester>,
  {
    dbAdapter,
    matrixClient,
    realmSecretSeed,
    realmsRootPath,
    reconciler,
    serverURL,
    virtualNetwork,
  }: Reads,
): Promise<RealmSessions | Refusal> {
  let matrixUserId = clearance.requester.bearer;
  let user = await getUserByMatrixUserId(dbAdapter, matrixUserId);
  if (!user) {
    return unprocessable(clearance.requester, 'User in JWT not found');
  }

  let permissionsForAllRealms = await fetchUserPermissions(dbAdapter, {
    userId: matrixUserId,
    onlyOwnRealms: false,
    includePublicRealms,
  });
  let accessibleRealmUrls = Object.keys(permissionsForAllRealms);
  if (!includePublicRealms) {
    // What the host lists as the user's workspaces leaves out a realm that
    // says it isn't one. The full answer still carries its session.
    let hidden = await realmsThatOptOut(
      dbAdapter,
      accessibleRealmUrls,
      'hiddenFromWorkspaceLists',
    );
    accessibleRealmUrls = accessibleRealmUrls.filter((url) => !hidden.has(url));
  }

  // Each accessible realm is checked against the registry without mounting
  // it: the permissions include every realm anyone may read unless the
  // caller left them out, and mounting each would cold-mount every public
  // realm on the server on the first call after a restart. A realm is
  // mounted on its first request, which the session holder makes later.
  //
  // The lookup follows the order the federated reads find a realm in:
  //   1. reconciler.mounted: realms mounted on this process, including
  //      those mid-start and legacy-registered mounts that have no
  //      realm_registry row (test fixtures and the pre-registry boot path);
  //   2. reconciler.knownByUrl: the in-memory mirror of realm_registry;
  //   3. realm_registry itself, for a realm a peer instance registered since
  //      this instance's last reconcile pass.
  let registeredUrls = new Set<string>();
  let urlsToProbe: string[] = [];
  for (let realmUrl of accessibleRealmUrls) {
    if (
      reconciler.mounted.has(realmUrl) ||
      reconciler.knownByUrl.has(realmUrl)
    ) {
      registeredUrls.add(realmUrl);
    } else {
      urlsToProbe.push(realmUrl);
    }
  }
  if (urlsToProbe.length > 0) {
    let rows = (await query(dbAdapter, [
      'SELECT url FROM realm_registry WHERE url IN (',
      ...separatedByCommas(urlsToProbe.map((url) => [param(url)])),
      ')',
    ] as Expression)) as { url: string }[];
    for (let { url } of rows) {
      registeredUrls.add(url);
    }
  }

  let sessionRoom = await ensureSessionRoom(matrixUserId, {
    dbAdapter,
    matrixClient,
  });

  for (let realmUrl of accessibleRealmUrls) {
    if (!registeredUrls.has(realmUrl)) {
      console.error(`Permissions found pointing to unknown realm ${realmUrl}`);
    }
  }

  // The realms newest-created first. The workspace chooser renders the
  // answer in its order, so a workspace keeps its position across sessions
  // and new workspaces come first; JSON keeps the insertion order of
  // non-numeric keys. Legacy-registered mounts without a realm_registry row
  // have no creation time and go last, in permission-row order.
  let orderedRealmUrls: string[] = [];
  if (registeredUrls.size > 0) {
    let orderedRows = (await query(dbAdapter, [
      'SELECT url FROM realm_registry WHERE url IN (',
      ...separatedByCommas([...registeredUrls].map((url) => [param(url)])),
      ') ORDER BY created_at DESC, url',
    ] as Expression)) as { url: string }[];
    orderedRealmUrls = orderedRows.map(({ url }) => url);
  }
  let alreadyOrdered = new Set(orderedRealmUrls);
  for (let realmUrl of accessibleRealmUrls) {
    if (registeredUrls.has(realmUrl) && !alreadyOrdered.has(realmUrl)) {
      orderedRealmUrls.push(realmUrl);
    }
  }

  // Each session claims what its realm enforces for the user, which a
  // realm's `*` or `users` row can widen beyond the user's own row; the
  // realm refuses a session whose claim differs.
  let effectivePermissions = await fetchEffectivePermissionsByRealm(dbAdapter, {
    userId: matrixUserId,
    realmURLs: orderedRealmUrls,
    matrixServerName: matrixClient.serverName,
  });

  let sessions: RealmSessions = {};
  for (let realmUrl of orderedRealmUrls) {
    let permissions = effectivePermissions[realmUrl];
    // A session that gives neither read nor write says whether the realm
    // names a policy, as the realm's own sign-in does, since the realm
    // refuses such a session whose claim is out of date. Read without
    // mounting the realm; a pointer that can't be read that way mints no
    // claim, and the realm's own sign-in replaces the session if it must.
    let namesPolicy = false;
    if (!permissions?.includes('read') && !permissions?.includes('write')) {
      namesPolicy = Boolean(
        await realmPolicyPointer(realmUrl, {
          reconciler,
          realmsRootPath,
          virtualNetwork,
        }),
      );
    }
    try {
      sessions[realmUrl] = createJWT(
        {
          user: matrixUserId,
          realm: realmUrl,
          permissions,
          sessionRoom,
          realmServerURL: serverURL,
          ...(namesPolicy ? { policy: true as const } : {}),
        },
        SESSION_TOKEN_TTL,
        realmSecretSeed,
      );
    } catch (error) {
      Sentry.withScope((scope) => {
        scope.setExtra('realmUrl', realmUrl);
        scope.setExtra('matrixUserId', matrixUserId);
        scope.setExtra('permissions', permissions);
        Sentry.captureException(error);
      });
      continue;
    }
  }
  return sessions;
}

// The room the user's sessions name. It is keyed by the user, not by realm,
// so a call that mints several sessions resolves it once. A missing one is
// made with the realm server's Matrix client, as `_server-session` makes one;
// `login()` is idempotent.
export async function ensureSessionRoom(
  matrixUserId: string,
  { dbAdapter, matrixClient }: Pick<Reads, 'dbAdapter' | 'matrixClient'>,
): Promise<string> {
  let sessionRoom = await fetchSessionRoom(dbAdapter, matrixUserId);
  if (sessionRoom) {
    return sessionRoom;
  }
  try {
    await matrixClient.login();
    sessionRoom = await matrixClient.createDM(matrixUserId);
    await upsertSessionRoom(dbAdapter, matrixUserId, sessionRoom);
    return sessionRoom;
  } catch (error) {
    Sentry.withScope((scope) => {
      scope.setExtra('matrixUserId', matrixUserId);
      Sentry.captureException(error);
    });
    throw new ProcedureFailure(500, 'Failed to ensure session room');
  }
}
