import type Koa from 'koa';
import {
  ensureTrailingSlash,
  fetchRealmPermissions,
  insertPermissions,
  isMatrixUserId,
  isPermissionSubject,
  logger,
  namedRealmUsers,
  type RealmAction,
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
import { syncRealmEventRoom } from '../realm-event-rooms.ts';
import {
  appendRealmServerToUserAccountData,
  appendRealmToUserAccountData,
  impersonateAsMatrixAdmin,
  resolveAdminCreds,
  logoutMatrixAccessToken,
} from '../synapse.ts';
import { withWorkspaceListLock } from '../lib/workspace-list.ts';
import { dropCachesOfEveryoneGrant } from '../lib/everyone-grant.ts';
import { notifyRealmsListUpdated } from './archive-realm-utils.ts';

const log = logger('realm-server');

function parseBoolFlag(
  raw: string | null,
  name: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (raw === 'true') {
    return { ok: true, value: true };
  }
  if (raw === 'false') {
    return { ok: true, value: false };
  }
  if (raw == null) {
    return { ok: false, error: `${name} param must be specified` };
  }
  return {
    ok: false,
    error: `${name} param must be "true" or "false" (got "${raw}")`,
  };
}

export default function handleUpsertRealmUserPermission({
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
    // A grant under any other name stores a row no one can sign in as, so it
    // would answer as granted while granting nothing.
    if (!isPermissionSubject(user)) {
      await sendResponseForBadRequest(
        ctxt,
        `${JSON.stringify(user)} is not a user: name a user by their full Matrix id, such as @someone:example.com, or use * or users`,
      );
      return;
    }

    // realm_user_permissions is keyed by exact `realm_url` string. Normalise
    // to the canonical realm-root form (no querystring or fragment, single
    // trailing slash) so a caller passing `https://h/r` and another passing
    // `https://h/r/?token=...` write to the same row instead of a stray
    // permission whose URL the realm runtime never consults.
    let normalizedRealmURL = normalizeRealmURL(realm);
    if (!normalizedRealmURL) {
      await sendResponseForBadRequest(ctxt, `realm "${realm}" is not a URL`);
      return;
    }
    let normalizedRealmHref = normalizedRealmURL.href;

    let readResult = parseBoolFlag(ctxt.URL.searchParams.get('read'), 'read');
    if (!readResult.ok) {
      await sendResponseForBadRequest(ctxt, readResult.error);
      return;
    }
    let writeResult = parseBoolFlag(
      ctxt.URL.searchParams.get('write'),
      'write',
    );
    if (!writeResult.ok) {
      await sendResponseForBadRequest(ctxt, writeResult.error);
      return;
    }
    let read = readResult.value;
    let write = writeResult.value;
    if (!read && !write) {
      await sendResponseForBadRequest(
        ctxt,
        `at least one of read or write must be true (POST /_grafana-remove-realm-user-permission to revoke)`,
      );
      return;
    }
    if (write && !read) {
      await sendResponseForBadRequest(
        ctxt,
        `write permission requires read permission`,
      );
      return;
    }

    let actions: RealmAction[] = [];
    if (read) {
      actions.push('read');
    }
    if (write) {
      actions.push('write');
    }
    // The upsert writes every permission column, so the realm owner's flag is
    // carried over: it names the user the realm is indexed as (ADR 006 §1.2).
    // Every upsert grants `read`, which the owner keeps. Under the realm's
    // permissions lock, so an administrator's change made at the same moment
    // is judged against the rows this upsert leaves.
    let realmURL = new URL(normalizedRealmHref);
    let currentPermissions = await withRealmPermissionsLock(
      dbAdapter,
      realmURL,
      async (q) => {
        let current = await fetchRealmPermissions(dbAdapter, realmURL, q);
        let granted: RealmAction[] = current[user]?.includes('realm-owner')
          ? [...actions, 'realm-owner']
          : actions;
        await insertPermissions(dbAdapter, realmURL, { [user]: granted }, q);
        return current;
      },
    );
    if (currentPermissions[user]?.includes('realm-owner')) {
      actions.push('realm-owner');
    }
    if (user === '*') {
      await dropCachesOfEveryoneGrant(
        { dbAdapter, reconciler },
        normalizedRealmHref,
      );
    }

    // The realm's event room holds the users its grants name, so the grant
    // invites this user to it. Through the realm server's own matrix client,
    // the one every realm it serves sends its events with. Not awaited: it is
    // paced behind the realm's events and never rejects.
    void syncRealmEventRoom({
      realmURL: normalizedRealmHref,
      matrixClient,
      dbAdapter,
      dispatcher: realmEventDispatcher(),
    });

    // Push a live "your realms changed" signal so a running session re-derives
    // its list from `_realm-auth` without a reload. This also covers the case
    // where the account-data append below is a no-op (server already present),
    // which on its own produces no Matrix event. Best-effort: a delivery
    // failure must not fail the grant, and `sendEvent` is itself a no-op when
    // the user has no session room to deliver to.
    // A change to the `*` row moves the realm's events between its event room
    // and session rooms, so every user the realm names asks again which room
    // to listen in.
    await notifyRealmsListUpdated(
      sendEvent,
      user === '*' ? namedRealmUsers(currentPermissions) : [user],
    );

    // The granted user only learns about the realm on their next host
    // load if it's present in their matrix `app.boxel.realms`
    // account_data — that's what the host reads to render the workspace
    // list. Push the realm in here so the grant becomes visible without
    // the user manually adding it. Best-effort: a matrix failure logs a
    // warning and returns 200 so the DB grant doesn't roll back, and
    // re-running this endpoint is idempotent on both sides.
    // The `*` and `users` grants name no Matrix account to write to, so they
    // skip this sync.
    let matrixAccountDataWarning: string | undefined;
    let appendedToAccountData = false;
    if (isMatrixUserId(user)) {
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
          // Held around both writes, so neither overlaps another edit the
          // realm server makes of this user's account data.
          await withWorkspaceListLock(dbAdapter, user, async (signal) => {
            let { alreadyPresent } = await appendRealmToUserAccountData({
              matrixURL: matrixClient.matrixURL,
              userId: user,
              userAccessToken: token,
              realmURL: normalizedRealmHref,
              signal,
            });
            appendedToAccountData = !alreadyPresent;
            // Keep `app.boxel.realm-servers` in lockstep with `app.boxel.realms`
            // during the source-of-truth transition (CS-11655). Derive the
            // realm-server origin from the realm URL — the host normalises the
            // same way via the JWT's `realmServerURL` claim, but JWTs aren't
            // in scope on this admin-impersonate path.
            await appendRealmServerToUserAccountData({
              matrixURL: matrixClient.matrixURL,
              userId: user,
              userAccessToken: token,
              realmServerURL: ensureTrailingSlash(
                new URL(normalizedRealmHref).origin,
              ),
              signal,
            });
          });
        } catch (e: any) {
          matrixAccountDataWarning = `account_data sync failed: ${e?.message ?? String(e)}`;
          log.warn(
            `[grafana-upsert-realm-user-permission] ${matrixAccountDataWarning}`,
          );
        } finally {
          // The impersonation token never expires by default, so log it out
          // once the sync is done rather than leave a credential behind per
          // grant. It has no device, so this deletes only the token. The
          // admin token is shared across requests and stays logged in.
          // Best-effort: a logout failure does not change the sync result
          // reported above.
          if (userToken) {
            try {
              await logoutMatrixAccessToken({
                matrixURL: matrixClient.matrixURL,
                accessToken: userToken,
              });
            } catch (e: any) {
              log.warn(
                `[grafana-upsert-realm-user-permission] token logout failed: ${
                  e?.message ?? String(e)
                }`,
              );
            }
          }
        }
      } else {
        matrixAccountDataWarning = `account_data sync skipped: ${creds.reason}`;
      }
    } else {
      matrixAccountDataWarning = `account_data sync skipped: "${user}" is not a fully-qualified matrix user-id`;
    }

    let responseBody: Record<string, unknown> = {
      message: `Set ${actions.join('+')} on ${normalizedRealmHref} for user "${user}"`,
      appendedToAccountData,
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
