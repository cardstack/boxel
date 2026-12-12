import type Koa from 'koa';
import {
  createResponse,
  isRealmArchived,
  logger,
  SupportedMimeType,
  systemInitiatedPriority,
  unarchiveRealm,
  type Realm,
  namedRealmUsers,
} from '@cardstack/runtime-common';
import { FULL_REINDEX_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/full-reindex';
import * as Sentry from '@sentry/node';
import {
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import {
  notifyRealmsListUpdated,
  resolveAndAuthorizeArchiveTarget,
} from './archive-realm-utils.ts';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';

const log = logger('handle-unarchive');

export default function handleUnarchiveRealm({
  dbAdapter,
  matrixClient,
  queue,
  sendEvent,
  serverURL,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let target = await resolveAndAuthorizeArchiveTarget(
      ctxt,
      dbAdapter,
      'unarchive',
      matrixClient.serverName,
      serverURL,
    );
    if (!target) {
      return;
    }
    let { realmURL, permissions } = target;

    try {
      // Capture archived state before clearing it: only a realm that was
      // actually archived needs its index rebuilt. Unarchiving an already-active
      // realm is a no-op and must not kick off an expensive full reindex.
      let wasArchived = await isRealmArchived(dbAdapter, new URL(realmURL));

      await unarchiveRealm(dbAdapter, new URL(realmURL));

      if (wasArchived) {
        // A realm's index is left to rot while it is archived, so restoring it
        // requires a full reindex to rebuild boxel_index from disk. Enqueue
        // (rather than awaiting) so the response returns promptly; the indexer
        // owns how a restored realm is brought back into the index sweep.
        await queue.publish<void>({
          jobType: `full-reindex`,
          concurrencyGroup: `full-reindex-group`,
          timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
          priority: systemInitiatedPriority,
          args: { realmUrls: [realmURL] },
        });
      }

      let response = createResponse({
        body: JSON.stringify(
          {
            data: {
              type: 'realm',
              id: realmURL,
              attributes: { archived: false },
            },
          },
          null,
          2,
        ),
        init: {
          status: 200,
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
        requestContext: withDisclosure({
          realm: { url: realmURL } as Realm,
          permissions,
        }),
      });
      await setContextResponse(ctxt, response);

      // Tell everyone the realm names that their realm list changed so a session
      // viewing the workspace chooser restores the realm to Your Workspaces —
      // and drops it from the Archived section if that session already has it
      // open — without a reload. Best-effort: the realm is already restored, so
      // a failed notify must not turn a successful unarchive into an error.
      try {
        await notifyRealmsListUpdated(sendEvent, namedRealmUsers(permissions));
      } catch (error) {
        Sentry.captureException(error);
      }
    } catch (error: any) {
      log.error(`Error unarchiving realm ${realmURL}:`, error);
      Sentry.captureException(error);
      await sendResponseForSystemError(ctxt, error.message);
    }
  };
}
