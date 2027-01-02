import type Koa from 'koa';
import type { DBAdapter, VirtualNetwork } from '@cardstack/runtime-common';
import type { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  asExpressions,
  dbAdapterQuerier,
  notifyAllFileChanges,
  param,
  PUBLISHED_DIRECTORY_NAME,
  removeRealmPermissions,
  SupportedMimeType,
  update,
  withChangeEvent,
  type ChangeEventInput,
  type ChangeJournal,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import { join } from 'path';
import * as Sentry from '@sentry/node';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  fetchRequestFromContext,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import {
  answeringFailures,
  registeredRealm,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import type { ClearHost } from '../realm-procedures/clear.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import {
  deleteRealm,
  type DeletedRealm,
} from '../realm-procedures/procedures/delete-realm.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import {
  removeRealmDatabaseArtifacts,
  removeRealmFiles,
} from './realm-destruction-utils.ts';
import {
  deletePublishedRowsBySourceUrl,
  deleteRegistryRowByUrl,
} from '../lib/realm-registry-writes.ts';
import { realmEventDispatcher } from '../realm-event-dispatcher.ts';
import { retireRealmEventRoom } from '../realm-event-rooms.ts';
import {
  announceHostURLChanges,
  deleteRealmHostURLs,
  type HostURLResolver,
} from '../lib/realm-host-urls.ts';
import { followKeyRemoved } from '../lib/key-limits.ts';

interface DeleteRealmJSON {
  data: {
    type: 'realm';
    id: string;
  };
}

// `DELETE /_delete-realm`: the codec and adapter of the route served from
// the `deleteRealm` procedure (`realm-procedures/procedures/delete-realm.ts`).
// The codec reads the realm from the body before Clear and refuses what this
// route never deletes: a bootstrap realm, which is the platform's whatever
// writes its permissions grant, and a published realm, which unpublishing
// removes.
export default function handleDeleteRealm(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return answeringFailures(
    serve(deleteRealm, server, deleteRealmCodec),
    async (ctxt, error: any) => {
      Sentry.captureException(error);
      await sendResponseForSystemError(ctxt, error.message, error);
    },
  );
}

export const deleteRealmCodec: ServeCodec<
  Record<string, never>,
  DeletedRealm,
  UserRequester
> = {
  target: deleteRealmTarget,
  async input() {
    return {};
  },
  async encode(ctxt) {
    await setContextResponse(
      ctxt,
      new Response(null, {
        status: 204,
        headers: {
          'content-type': SupportedMimeType.JSONAPI,
        },
      }),
    );
  },
};

async function deleteRealmTarget(
  ctxt: Koa.Context,
  { dbAdapter }: ClearHost,
): Promise<Target | Refusal> {
  let request = await fetchRequestFromContext(ctxt);
  let body = await request.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(body);
  } catch (_error) {
    return targetRefusal(
      ctxt,
      { code: 'invalid-input' },
      'Request body is not valid JSON-API - invalid JSON',
    );
  }

  try {
    assertIsDeleteRealmJSON(json);
  } catch (error: any) {
    return targetRefusal(
      ctxt,
      { code: 'invalid-input' },
      `Request body is not valid JSON-API - ${error.message}`,
    );
  }

  let found = await registeredRealm(dbAdapter, json.data.id);
  if ('refused' in found) {
    return targetRefusal(ctxt, found.refused, found.message);
  }
  if (found.registry.kind === 'bootstrap') {
    return targetRefusal(
      ctxt,
      { code: 'unprocessable' },
      `Realm ${found.realm} is a bootstrap realm and cannot be deleted`,
    );
  }
  if (found.registry.kind === 'published') {
    return targetRefusal(
      ctxt,
      { code: 'unprocessable' },
      'Published realms cannot be deleted directly',
    );
  }
  return found;
}

export interface SourceRealmDeletionDeps {
  dbAdapter: DBAdapter;
  matrixClient: MatrixClient;
  realmsRootPath: string;
  hostURLResolver: HostURLResolver;
  // The journal the realm's `delete-realm` event goes to. Absent when the
  // realm server records no history (`REALM_HISTORY_JOURNAL=off`).
  changeJournal?: ChangeJournal;
  // Spells the realm as automation snapshots name it, so the delete takes it
  // from every snapshot that reads it.
  virtualNetwork: Pick<VirtualNetwork, 'unresolveURL'>;
}

// Deletes a source realm and its published realms: their registry rows,
// permissions, index rows and host URLs in one transaction, then their files
// and event room. The transaction also appends the realm's `delete-realm`
// event, by `deletedBy`, which realm-historian reads as the signal to remove
// the realm's history. Returns the automations in other realms whose runs
// read the source realm, which the transaction took the realm from, for the
// caller to pause (`pauseReadersOfRealm`). It throws only when that
// transaction fails, and then nothing was deleted; every step after the
// commit reports its failure instead of throwing, so a realm this deleted is
// never answered as one that wasn't. It checks nothing: the caller decides
// who may delete the realm.
export async function deleteSourceRealm(
  {
    dbAdapter,
    matrixClient,
    realmsRootPath,
    hostURLResolver,
    changeJournal,
    virtualNetwork,
  }: SourceRealmDeletionDeps,
  {
    realmURL,
    registryId,
    diskId,
    deletedBy,
  }: {
    realmURL: string;
    registryId: string;
    diskId: string;
    // The user the realm's `delete-realm` event names as its author.
    deletedBy: string;
  },
): Promise<RealmResourceIdentifier[]> {
  let sourceRealmPath = join(realmsRootPath, diskId);

  // The journal finds the realm through its registry row, so the event is
  // appended before that row goes, on the same transaction.
  let deletion: ChangeEventInput = {
    realmURL,
    author: deletedBy,
    channel: 'system',
    intent: { kind: 'delete-realm' },
    changes: [],
  };

  // Captured inside the lock from `deletePublishedRowsBySourceUrl`'s
  // RETURNING so the post-commit FS sweep matches the rows the tx
  // actually deleted (no TOCTOU window between a pre-lock SELECT and
  // the in-tx DELETE).
  let publishedRealms: { url: string; disk_id: string }[] = [];
  // The hosts of the realm's host URLs, announced once the delete is
  // stored, so every process stops serving them (ADR 033 §1.3).
  let hostURLHosts: string[] = [];
  // The automations whose runs read the source realm.
  let readers: RealmResourceIdentifier[] = [];
  // The shares that go with the realm.
  let shareIds: string[] = [];

  // Serialize concurrent writers for this source realm. Lock is on the
  // source URL — a concurrent unpublish of one of the associated
  // published realms uses a different lock key (its own published URL),
  // so in the rare case of overlap, the handlers interleave at the
  // per-URL granularity rather than globally. Pragmatic for this PR;
  // multi-instance hardening could tighten this later.
  //
  // CS-10898: every DB write inside the callback runs on the lock-
  // holder's pinned querier, so the entire cleanup (registry-row
  // deletes, per-published permissions + DB artifacts, claimed-domains
  // soft-delete, source permissions + DB artifacts) commits atomically
  // or rolls back atomically. A failure halfway through no longer
  // leaves the realm half-deleted.
  await withChangeEvent(changeJournal, deletion, (appendChangeEvent) =>
    dbAdapter.withWriteLock(realmURL, async (txQuerier) => {
      // Only an adapter with no cross-connection locking passes no
      // transaction, and the realm server never runs on one.
      if (txQuerier) {
        await appendChangeEvent(txQuerier);
      }

      // Delete the published rows first so the RETURNING set is the
      // authoritative list of rows the tx will commit. Driving the
      // per-published cleanup off this set (instead of a pre-lock
      // SELECT) closes a TOCTOU race where a publish completing
      // between SELECT and lock would have its registry row deleted
      // here while its permissions + DB artifacts were never cleaned.
      // Within the tx, ordering is invisible to other connections —
      // the NOTIFY queues until COMMIT — so deleting before the
      // per-row cleanup is safe.
      publishedRealms = await deletePublishedRowsBySourceUrl(
        dbAdapter,
        realmURL,
        txQuerier,
      );

      for (let publishedRealm of publishedRealms) {
        await removeRealmPermissions(
          dbAdapter,
          new URL(publishedRealm.url),
          txQuerier,
        );
        await removeRealmDatabaseArtifacts({
          dbAdapter,
          realmURL: publishedRealm.url,
          querier: txQuerier,
          virtualNetwork,
        });
      }

      // The realm's host URLs. Deleting the registry row would delete them
      // too, but this keeps their hosts to announce.
      hostURLHosts = await deleteRealmHostURLs(
        txQuerier ?? dbAdapterQuerier(dbAdapter),
        registryId,
      );

      // The realm's site-name claims, found by its registry id, so their
      // site names are free again. They are marked removed before the
      // registry row goes, because deleting the row clears their realm id.
      let { nameExpressions, valueExpressions } = asExpressions({
        removed_at: Math.floor(Date.now() / 1000),
      });
      let q = txQuerier ?? dbAdapterQuerier(dbAdapter);
      await q([
        ...update(
          'claimed_domains_for_sites',
          nameExpressions,
          valueExpressions,
        ),
        ` WHERE realm_id = `,
        param(registryId),
        ` AND removed_at IS NULL`,
      ]);

      // Source realm's registry row.
      await deleteRegistryRowByUrl(dbAdapter, realmURL, txQuerier);

      // Server-issued unlisted-link slug for this realm. Hard-delete it so a
      // realm later recreated at the same endpoint can't reuse the old
      // unguessable slug — which would expose the new realm to anyone holding
      // the previous unlisted URL.
      await q([
        `DELETE FROM unlisted_realm_paths WHERE source_realm_url = `,
        param(realmURL),
      ]);

      await removeRealmPermissions(dbAdapter, new URL(realmURL), txQuerier);
      shareIds = (
        await q([
          `SELECT id FROM key_shares WHERE realm_url = `,
          param(realmURL),
        ])
      ).map((row) => String(row.id));
      readers = await removeRealmDatabaseArtifacts({
        dbAdapter,
        realmURL,
        querier: txQuerier,
        virtualNetwork,
      });
    }),
  );

  for (let id of shareIds) {
    followKeyRemoved({ kind: 'share', id });
  }

  // FS removals run after the DB transaction commits. If a removeRealmFiles
  // throws here we capture it but don't re-throw — orphan disk files are
  // recoverable by an out-of-band sweep, while a re-thrown error after a
  // successful commit would surface as a 500 on a delete that has, in
  // fact, succeeded from the DB's point of view (residual gap documented
  // in CS-10898).
  for (let publishedRealm of publishedRealms) {
    let publishedRealmPath = join(
      realmsRootPath,
      PUBLISHED_DIRECTORY_NAME,
      publishedRealm.disk_id,
    );
    try {
      removeRealmFiles(publishedRealmPath);
    } catch (error) {
      Sentry.captureException(error);
    }
  }
  try {
    removeRealmFiles(sourceRealmPath);
  } catch (error) {
    Sentry.captureException(error);
  }

  // The realm's event room has no grants left to follow, so it is
  // retired: its members are removed and the realm server leaves it, in
  // the background, and a removal that fails is tried again when a
  // realm server next starts. Through the realm server's own matrix
  // client, the one every realm it serves sends its events with, and so
  // the room's creator. The realm has no grantees left to tell.
  try {
    await retireRealmEventRoom(
      {
        realmURL,
        matrixClient,
        dbAdapter,
        dispatcher: realmEventDispatcher(),
      },
      { notifyGrantees: false },
    );
  } catch (error) {
    Sentry.captureException(error);
  }

  // CS-11156. Broadcast a bulk cache-invalidation for the source realm
  // and each removed published realm so any peer replicas that still
  // have these realms mounted drop their #sourceCache / #transpiledModuleCache
  // before the reconciler unmount lands via NOTIFY realm_registry.
  // Best-effort, fire-and-forget; missed NOTIFY is a bounded
  // staleness window resolved by the unmount itself, so a failure is
  // reported, not thrown, like the steps above.
  try {
    for (let publishedRealm of publishedRealms) {
      await notifyAllFileChanges(dbAdapter, publishedRealm.url);
    }
    await notifyAllFileChanges(dbAdapter, realmURL);
    await announceHostURLChanges(dbAdapter, hostURLResolver, hostURLHosts);
  } catch (error) {
    Sentry.captureException(error);
  }
  return readers;
}

function assertIsDeleteRealmJSON(
  json: unknown,
): asserts json is DeleteRealmJSON {
  if (typeof json !== 'object' || json == null) {
    throw new Error('json must be an object');
  }
  if (!('data' in json) || typeof json.data !== 'object' || json.data == null) {
    throw new Error('json is missing "data" object');
  }
  let { data } = json;
  if (!('type' in data) || data.type !== 'realm') {
    throw new Error('json.data.type must be "realm"');
  }
  if (!('id' in data) || typeof data.id !== 'string') {
    throw new Error('json.data.id is required and must be a string');
  }
}
