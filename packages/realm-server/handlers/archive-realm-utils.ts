import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import { REALMS_LIST_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { fetchRequestFromContext } from '../middleware/index.ts';
import { registeredRealm, targetRefusal } from '../realm-procedures/http.ts';
import type { ClearHost } from '../realm-procedures/clear.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import type { CreateRoutesArgs } from '../routes.ts';

// The realm an archive or a restore names, read from its JSON:API body
// before Clear, which then refuses a caller who doesn't administer it:
//   - the body must name a realm by URL, else 400;
//   - a source realm_registry row must exist for it, else 404 (a permission
//     row alone is not proof the realm exists, so a stale or manual grant
//     can't let an arbitrary URL be archived);
//   - published and bootstrap realms are not archivable, else 422.
export function archiveTarget(
  action: 'archive' | 'unarchive',
): (ctxt: Koa.Context, deps: ClearHost) => Promise<Target | Refusal> {
  return async (ctxt, { dbAdapter }) => {
    let request = await fetchRequestFromContext(ctxt);
    let body = await request.text();
    let json: Record<string, any>;
    try {
      json = JSON.parse(body);
    } catch (e) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Request body is not valid JSON-API - invalid JSON',
      );
    }

    let realmId = json?.data?.id;
    if (
      json?.data?.type !== 'realm' ||
      typeof realmId !== 'string' ||
      realmId.length === 0
    ) {
      return targetRefusal(
        ctxt,
        { code: 'invalid-input' },
        'Request body must be JSON-API with { data: { type: "realm", id: <realmURL> } }',
      );
    }

    // Normalized as the registry spells realms (no query or fragment, one
    // trailing slash); an invalid URL is a 400, and a realm the registry
    // doesn't list a 404.
    let found = await registeredRealm(dbAdapter, realmId);
    if ('refused' in found) {
      return targetRefusal(ctxt, found.refused, found.message);
    }
    if (found.registry.kind !== 'source') {
      return targetRefusal(
        ctxt,
        { code: 'unprocessable' },
        `Realm ${found.realm} is a ${found.registry.kind} realm and cannot be ${action}d`,
      );
    }
    return found;
  };
}

// Tells each of `users` that their realm list changed, so a session showing
// the workspace chooser picks up an archive, restore or delete without a
// reload. An administrator who isn't the realm's owner can make the change,
// so it goes to every user the realm's permission rows name, not only the
// caller. Best-effort per user: one failed send doesn't stop the rest.
export async function notifyRealmsListUpdated(
  sendEvent: CreateRoutesArgs['sendEvent'],
  users: string[],
): Promise<void> {
  await Promise.all(
    users.map(async (user) => {
      try {
        await sendEvent(user, REALMS_LIST_UPDATED_EVENT_TYPE);
      } catch (error) {
        Sentry.captureException(error);
      }
    }),
  );
}
