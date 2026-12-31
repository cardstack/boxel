import type Koa from 'koa';
import {
  fetchRealmPermissions,
  insertPermissions,
  isMatrixUserId,
  logger,
  namedRealmUsers,
  param,
  query,
  SupportedMimeType,
  withRealmPermissionsLock,
} from '@cardstack/runtime-common';
import {
  sendResponseForBadRequest,
  setContextResponse,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';
import { realmEventDispatcher } from '../realm-event-dispatcher.ts';
import {
  retireRealmEventRoom,
  syncRealmEventRoom,
} from '../realm-event-rooms.ts';
import {
  impersonateAsMatrixAdmin,
  logoutMatrixAccessToken,
  removeRealmFromUserAccountData,
  resolveAdminCreds,
} from '../synapse.ts';
import { withWorkspaceListLock } from '../lib/workspace-list.ts';
import { dropCachesOfEveryoneGrant } from '../lib/everyone-grant.ts';
import { notifyRealmsListUpdated } from './archive-realm-utils.ts';

const log = logger('realm-server');

// Takes one `read` / `write` row off a realm: a user's, or the `*` row that
// grants everyone. Removing the `*` row leaves the access that other rows and
// the realm's policy grant, and leaves published copies of the realm public.
// The `*` row of a system realm is refused, because every other realm reads it
// through that row. The `users` row is refused; it is changed through the
// realm's permissions endpoint. A row under any other name is removed, even
// one that is no Matrix id, such as a bare `mary`: removing it names no one
// new, and it is how such a row, which grants nothing, gets cleaned up. The
// realm owner's row is refused: a row delete can't keep the owner's `read`
// and `realm-owner`, which every permission endpoint must preserve (ADR 006
// §1.2).
//
// No session is revoked here. A per-realm session token names the permission
// set it was minted with, and the realm compares that set against the user's
// effective permissions on every request, so the first request after the row
// is gone fails as a permission mismatch and the host re-authenticates
// against the realm's current grants.
export default function handleRemoveRealmUserPermission({
  dbAdapter,
  matrixClient,
  matrixAdminUsername,
  matrixAdminPassword,
  sendEvent,
  reconciler,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let realm = ctxt.URL.searchParams.get('realm');
    if (!realm) {
      await sendResponseForBadRequest(ctxt, `realm param must be specified`);
      return;
    }
    let user = ctxt.URL.searchParams.get('user');
    if (!user) {
      await sendResponseForBadRequest(ctxt, `user param must be specified`);
      return;
    }
    if (user === 'users') {
      await sendResponseForBadRequest(
        ctxt,
        `the "users" grant is changed through the realm's permissions endpoint`,
      );
      return;
    }
    let isEveryone = user === '*';
    // A row stored under a name that is no Matrix id belongs to no account, so
    // there is no workspace list to edit under it.
    let isAccount = isMatrixUserId(user);

    // realm_user_permissions is keyed by the exact `realm_url` string, and
    // the grant endpoint writes the canonical realm-root form, so the removal
    // normalises the same way to reach the row the grant wrote.
    let normalizedRealmURL = normalizeRealmURL(realm);
    if (!normalizedRealmURL) {
      await sendResponseForBadRequest(ctxt, `realm "${realm}" is not a URL`);
      return;
    }
    let normalizedRealmHref = normalizedRealmURL.href;

    if (isEveryone) {
      let [registryRow] = (await query(dbAdapter, [
        `SELECT kind FROM realm_registry WHERE url =`,
        param(normalizedRealmHref),
      ])) as { kind: string }[];
      if (registryRow?.kind === 'bootstrap') {
        await sendResponseForBadRequest(
          ctxt,
          `cannot remove the "*" grant of ${normalizedRealmHref}, a system realm that other realms read through it`,
        );
        return;
      }
    }

    // Under the realm's permissions lock, so an administrator's change made
    // at the same moment is judged against the rows this removal leaves.
    let realmURL = new URL(normalizedRealmHref);
    let currentPermissions = await withRealmPermissionsLock(
      dbAdapter,
      realmURL,
      async (q) => {
        let current = await fetchRealmPermissions(dbAdapter, realmURL, q);
        if (!current[user]?.includes('realm-owner')) {
          // An empty permission list deletes the row.
          await insertPermissions(dbAdapter, realmURL, { [user]: [] }, q);
        }
        return current;
      },
    );
    if (currentPermissions[user]?.includes('realm-owner')) {
      await sendResponseForBadRequest(
        ctxt,
        `cannot remove permissions of ${user}, the user this realm is indexed as`,
      );
      return;
    }
    let hadPermissionRow = currentPermissions[user] != null;

    if (isEveryone) {
      await dropCachesOfEveryoneGrant(
        { dbAdapter, reconciler },
        normalizedRealmHref,
      );
    }

    // The realm's event room holds exactly the users its grants name. The `*`
    // row names no one, so removing it leaves the room's members as they are.
    // A revoked grant retires the room before this answers: the realm's events
    // stop going to the room at once, in every process, the room is emptied
    // in the background, and the remaining grantees are told to ask for a
    // new one. Through the realm server's own matrix client, the one every
    // realm it serves sends its events with.
    if (isEveryone) {
      void syncRealmEventRoom({
        realmURL: normalizedRealmHref,
        matrixClient,
        dbAdapter,
        dispatcher: realmEventDispatcher(),
      });
    } else if (hadPermissionRow) {
      await retireRealmEventRoom({
        realmURL: normalizedRealmHref,
        matrixClient,
        dbAdapter,
        dispatcher: realmEventDispatcher(),
      });
    }

    // A running session re-derives its realm list from `_realm-auth` on this
    // signal, so the realm leaves the workspace chooser without a reload.
    // Best-effort: a delivery failure must not fail the removal, and
    // `sendEvent` is a no-op when the user has no session room.
    // A change to the `*` row moves the realm's events between its event room
    // and session rooms, so every user the realm names asks again which room
    // to listen in.
    await notifyRealmsListUpdated(
      sendEvent,
      isEveryone ? namedRealmUsers(currentPermissions) : [user],
    );

    // A legacy session lists its workspaces from the user's matrix
    // `app.boxel.realms` account_data, so the realm is taken out of that list
    // too. Best-effort: a matrix failure logs a warning and returns 200, the
    // DB row stays deleted, and re-running this endpoint is idempotent on
    // both sides. The `*` row belongs to no account, so it has no list to edit.
    let matrixAccountDataWarning: string | undefined;
    let removedFromAccountData = false;
    if (!isEveryone && !isAccount) {
      matrixAccountDataWarning = `account_data sync skipped: "${user}" is not a fully-qualified matrix user-id`;
    } else if (!isEveryone) {
      let creds = resolveAdminCreds(
        matrixClient.matrixURL,
        matrixAdminUsername,
        matrixAdminPassword,
      );
      if (creds.ok) {
        let userToken: string | undefined;
        try {
          userToken = await impersonateAsMatrixAdmin({
            matrixURL: matrixClient.matrixURL,
            adminUsername: creds.username,
            adminPassword: creds.password,
            userId: user,
          });
          let token = userToken;
          let { wasPresent } = await withWorkspaceListLock(
            dbAdapter,
            user,
            (signal) =>
              removeRealmFromUserAccountData({
                matrixURL: matrixClient.matrixURL,
                userId: user,
                userAccessToken: token,
                realmURL: normalizedRealmHref,
                signal,
              }),
          );
          removedFromAccountData = wasPresent;
        } catch (e: any) {
          matrixAccountDataWarning = `account_data sync failed: ${e?.message ?? String(e)}`;
          log.warn(
            `[grafana-remove-realm-user-permission] ${matrixAccountDataWarning}`,
          );
        } finally {
          // The impersonation token never expires by default, so it is logged
          // out once the sync is done rather than left behind per removal.
          // It has no device, so this deletes only the token; the admin token
          // is shared across requests and stays logged in. Best-effort: a
          // logout failure does not change the sync result reported above.
          if (userToken) {
            try {
              await logoutMatrixAccessToken({
                matrixURL: matrixClient.matrixURL,
                accessToken: userToken,
              });
            } catch (e: any) {
              log.warn(
                `[grafana-remove-realm-user-permission] token logout failed: ${
                  e?.message ?? String(e)
                }`,
              );
            }
          }
        }
      } else {
        matrixAccountDataWarning = `account_data sync skipped: ${creds.reason}`;
      }
    }

    let grantee = isEveryone ? 'everyone ("*")' : `user "${user}"`;
    let responseBody: Record<string, unknown> = {
      message: hadPermissionRow
        ? `Removed access to ${normalizedRealmHref} for ${grantee}`
        : `${normalizedRealmHref} has no permission row for ${grantee}; nothing to remove`,
      removedPermission: hadPermissionRow,
      removedFromAccountData,
    };
    if (matrixAccountDataWarning) {
      responseBody.matrixAccountDataWarning = matrixAccountDataWarning;
    }

    return setContextResponse(
      ctxt,
      new Response(JSON.stringify(responseBody), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  };
}
