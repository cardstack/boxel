import type Koa from 'koa';

import type { CreateRoutesArgs } from '../routes.ts';
import {
  fetchSessionRoom,
  fetchUserPermissions,
  param,
  query,
  realmsThatOptOut,
  separatedByCommas,
  SESSION_TOKEN_TTL,
  SupportedMimeType,
  upsertSessionRoom,
  type Expression,
} from '@cardstack/runtime-common';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { getUserByMatrixUserId } from '@cardstack/billing/billing-queries';
import { createJWT } from '../jwt.ts';
import { realmPolicyPointer } from '../lib/realm-policy-pointer.ts';
import {
  sendResponseForError,
  setContextResponse,
} from '../middleware/index.ts';
import * as Sentry from '@sentry/node';

export default function handleRealmAuth({
  dbAdapter,
  matrixClient,
  realmSecretSeed,
  realmsRootPath,
  reconciler,
  serverURL,
  virtualNetwork,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let token = ctxt.state.token as RealmServerTokenClaim;
    let { user: matrixUserId } = token;
    let user = await getUserByMatrixUserId(dbAdapter, matrixUserId);

    if (!user) {
      await sendResponseForError(
        ctxt,
        422,
        'Unprocessable Entity',
        'User in JWT not found',
      );
      return;
    }

    // `?include-public=false` limits the response to the realms the user has
    // a permission row of their own for — the set the host lists as the
    // user's workspaces, less those that hide from it
    // (`RealmConfig.hiddenFromWorkspaceLists`). `?include-public=true` adds every world-readable
    // realm, for a client that wants a session for any realm it may read.
    // Without the parameter, public realms are included, which is what
    // clients that predate it rely on for their public-realm tokens.
    let includePublicRealms =
      ctxt.URL.searchParams.get('include-public') !== 'false';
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
      accessibleRealmUrls = accessibleRealmUrls.filter(
        (url) => !hidden.has(url),
      );
    }

    // Validate each accessible realm URL against the registry WITHOUT
    // mounting it. Unless `include-public=false`, the permissions include
    // every '*'-readable realm in addition to the user's own; routing
    // each row through reconciler.lookupOrMount would cold-mount every
    // public-readable realm on the server on the first post-restart
    // _realm-auth call (boxel realm list, host login). Phase 3's lazy-
    // mount contract is "mount on first per-realm request" — the per-
    // realm JWT itself is fine to issue from registry presence alone;
    // the mount happens later, when the holder actually hits a realm
    // endpoint and findOrMountRealm/lookupOrMount runs there.
    //
    // Mirrors identifyFederatedCaller's three-step lookup order
    // (CS-11238):
    //   1. reconciler.mounted — covers realms currently mounted on
    //      this process, including the mid-start window AND legacy-
    //      registered mounts from registerExistingMounts that have
    //      no realm_registry row (test fixtures and the pre-Phase-3
    //      boot path use this — the reconciler intentionally does
    //      not put them in knownByUrl so the unmount phase doesn't
    //      tear them down).
    //   2. reconciler.knownByUrl — in-memory mirror of realm_registry,
    //      refreshed at boot, on NOTIFY, and by the safety-net poll.
    //   3. Direct realm_registry probe — covers the gap between a
    //      peer instance's INSERT+NOTIFY and this instance's next
    //      reconcile pass.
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

    // Resolve the user's session room ONCE per request. The session room
    // is keyed by matrixUserId in the DB, not by realm, so calling
    // realm.ensureSessionRoom() per accessible realm (as this handler
    // used to) was N redundant DB reads on the fast path and forced us
    // to materialize each realm as a `Realm` instance on the cold path.
    // For the create branch we use the realm-server's matrix client,
    // matching how _server-session creates session rooms — at this
    // point in the request lifecycle the caller has already exchanged
    // an OpenID token via _server-session, so the server client is
    // already logged in. login() is idempotent (cached promise).
    let sessionRoom: string | null = await fetchSessionRoom(
      dbAdapter,
      matrixUserId,
    );
    if (!sessionRoom) {
      try {
        await matrixClient.login();
        sessionRoom = await matrixClient.createDM(matrixUserId);
        await upsertSessionRoom(dbAdapter, matrixUserId, sessionRoom);
      } catch (error) {
        Sentry.withScope((scope) => {
          scope.setExtra('matrixUserId', matrixUserId);
          Sentry.captureException(error);
        });
        await sendResponseForError(
          ctxt,
          500,
          'Internal Server Error',
          'Failed to ensure session room',
        );
        return;
      }
    }

    for (let realmUrl of accessibleRealmUrls) {
      if (!registeredUrls.has(realmUrl)) {
        console.error(
          `Permissions found pointing to unknown realm ${realmUrl}`,
        );
      }
    }

    // Enumerate the response's realms newest-created-first. The workspace
    // chooser renders this list in response order (and prepends realms
    // created mid-session), so this is what keeps a workspace's position
    // stable across sessions with new workspaces at the front; without it
    // the permissions query's UNION returns hash-order rows. JSON object key
    // order follows insertion order for non-numeric keys, so the ordering
    // survives the trip to the client. Legacy-registered mounts without a
    // realm_registry row (test fixtures, pre-Phase-3 boots) have no creation
    // time and go last, keeping their permission-row order.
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

    let sessions: { [realm: string]: string } = {};
    for (let realmUrl of orderedRealmUrls) {
      let permissions = permissionsForAllRealms[realmUrl];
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
          scope.setExtra('permissionsForAllRealms', permissionsForAllRealms);
          Sentry.captureException(error);
        });
        continue;
      }
    }

    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(sessions, null, 2), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  };
}
