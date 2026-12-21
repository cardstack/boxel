import type Koa from 'koa';
import { resolve, join } from 'path';
import fsExtra from 'fs-extra';
const { ensureDirSync, writeFileSync, writeJSONSync } = fsExtra;
import * as Sentry from '@sentry/node';
import type {
  ChangeEventInput,
  ChangeJournal,
  DBAdapter,
  Realm,
  RealmInfo,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  createResponse,
  DEFAULT_PERMISSIONS,
  fetchRealmPermissions,
  insertPermissions,
  logger,
  param,
  query,
  realmEndpointPattern,
  realmURLFor,
  SupportedMimeType,
  userInitiatedPriority,
  withChangeEvent,
} from '@cardstack/runtime-common';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import { REALMS_LIST_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import {
  REALM_README_FILENAME,
  realmReadmeTemplate,
  shouldSeedRealmReadme,
} from '../lib/realm-readme.ts';
import type { SendEvent } from '@cardstack/runtime-common/send-event';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForSystemError,
  setContextResponse,
  requestUser,
  isOAuthRequest,
} from '../middleware/index.ts';
import {
  addToWorkspaceList,
  removeFromWorkspaceList,
  WorkspaceListEditError,
  type WorkspaceListDeps,
} from '../lib/workspace-list.ts';
import {
  deleteSourceRealm,
  type SourceRealmDeletionDeps,
} from './handle-delete-realm.ts';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';

const log = logger('realm-server');

export type CreateRealmDeps = {
  serverURL: URL;
  realms: Realm[];
  dbAdapter: DBAdapter;
  virtualNetwork: VirtualNetwork;
  realmsRootPath: string;
  reconciler: RealmRegistryReconciler;
  // The journal the new realm's `scan` event goes to. Absent when the realm
  // server records no history (`REALM_HISTORY_JOURNAL=off`).
  changeJournal?: ChangeJournal;
};

export type CreateRealmInput = {
  // matrix userIDs look like "@mango:boxel.ai"
  ownerUserId: string;
  endpoint: string;
  name: string;
  backgroundURL?: string;
  iconURL?: string;
};

export type CreateRealmResult = {
  url: string;
  realm: Realm;
  info: Partial<RealmInfo>;
};

interface RealmCreationJSON {
  data: {
    type: 'realm';
    attributes: {
      endpoint: string;
      name: string;
      backgroundURL?: string;
      iconURL?: string;
    };
  };
}

export { realmURLFor };

export async function createRealm(
  deps: CreateRealmDeps,
  { ownerUserId, endpoint, name, backgroundURL, iconURL }: CreateRealmInput,
): Promise<CreateRealmResult> {
  let {
    serverURL,
    realms,
    dbAdapter,
    virtualNetwork,
    realmsRootPath,
    reconciler,
    changeJournal,
  } = deps;

  // Server-root collision check. Read realms[] AND realm_registry —
  // every production realm has a registry row, but test fixtures
  // construct CLI-style realms via runTestRealmServer that don't
  // mirror to the registry. Either source matching the origin is a
  // collision.
  let serverRootUrl = serverURL.origin + '/';
  let realmAtServerRoot = realms.find((r) => {
    let realmUrl = new URL(r.url);
    return (
      realmUrl.href.replace(/\/$/, '') === realmUrl.origin &&
      realmUrl.hostname === serverURL.hostname
    );
  });
  if (realmAtServerRoot) {
    throw errorWithStatus(
      400,
      `Cannot create a realm: a realm is already mounted at the origin of this server: ${realmAtServerRoot.url}`,
    );
  }
  let serverRootRows = (await query(dbAdapter, [
    `SELECT url FROM realm_registry WHERE url =`,
    param(serverRootUrl),
  ])) as { url: string }[];
  if (serverRootRows.length > 0) {
    throw errorWithStatus(
      400,
      `Cannot create a realm: a realm is already mounted at the origin of this server: ${serverRootRows[0].url}`,
    );
  }
  if (!realmEndpointPattern.test(endpoint)) {
    throw errorWithStatus(
      400,
      `realm endpoint '${endpoint}' contains invalid characters`,
    );
  }

  let ownerUsername = getMatrixUsername(ownerUserId);
  let url = realmURLFor(serverURL, ownerUserId, endpoint);

  let existingRows = (await query(dbAdapter, [
    `SELECT url FROM realm_registry WHERE url =`,
    param(url),
  ])) as { url: string }[];
  if (existingRows.length > 0) {
    // boxel-cli's ensurePersonalRealm recognizes this collision by the
    // phrase "already exists" and extracts the single-quoted URL to re-link
    // the realm; keep both if rewording (packages/boxel-cli/src/lib/
    // personal-realm.ts, pinned by the collision test in
    // tests/server-endpoints/realm-lifecycle-test.ts).
    let error = errorWithStatus(
      400,
      `realm '${url}' already exists on this server`,
    );
    (error as AlreadyExistsError).existingRealmURL = url;
    throw error;
  }

  let realmPath = resolve(join(realmsRootPath, ownerUsername, endpoint));
  ensureDirSync(realmPath);

  let info: Partial<RealmInfo> = {
    name,
    ...(iconURL ? { iconURL } : {}),
    ...(backgroundURL ? { backgroundURL } : {}),
    publishable: true,
  };

  // The `scan` event that asks realm-historian to record the new realm's
  // seed files as its first revision, by the realm's creator.
  //
  // The journal writes the event only for a realm whose `realm_history_state`
  // row is already enabled. The realm's registry row is inserted on this same
  // transaction, so recording for a new realm has to be turned on there too,
  // before the append. A realm whose recording is turned on any later, such
  // as from the registry's NOTIFY, gets no scan, and its first revision isn't
  // its creator's.
  let seedScan: ChangeEventInput = {
    realmURL: url,
    author: ownerUserId,
    channel: 'system',
    intent: { kind: 'scan' },
    changes: [],
  };

  // Serialize against any other caller of withWriteLock for this
  // same URL (concurrent createRealm for the same endpoint, or a
  // concurrent publish/unpublish/delete). This is almost never a real
  // concurrency concern — the endpoint was already checked above for
  // collision.
  await withChangeEvent(changeJournal, seedScan, (appendChangeEvent) =>
    dbAdapter.withWriteLock(url, async (txQuerier) => {
      // The registry row and the realm's scan event commit on the lock's
      // transaction (below). Only an adapter with no cross-connection locking
      // passes none, and the realm server never runs on one.
      if (!txQuerier) {
        throw new Error(
          `cannot create the realm ${url}: the database adapter's write lock has no transaction to register it on`,
        );
      }
      await insertPermissions(dbAdapter, new URL(url), {
        [ownerUserId]: DEFAULT_PERMISSIONS,
      });

      // publishable lives in realm_metadata. A fresh realm has no
      // hostRoutingRules to seed (host mode picks them up from the
      // realm.json card once an operator edits one). Reset
      // all mutable metadata columns on conflict so a stale row (e.g.
      // left over from a previous realm at the same URL whose delete
      // didn't clean up) doesn't bleed into the new realm.
      await query(dbAdapter, [
        `INSERT INTO realm_metadata (url, publishable, show_as_catalog) VALUES (`,
        param(url),
        `,`,
        param(true),
        `,`,
        param(null),
        `) ON CONFLICT (url) DO UPDATE SET publishable = true, show_as_catalog = NULL, updated_at = now()`,
      ]);
      writeJSONSync(
        join(realmPath, 'realm.json'),
        {
          data: {
            type: 'card',
            attributes: {
              cardInfo: { name },
              ...(iconURL ? { iconURL } : {}),
              ...(backgroundURL ? { backgroundURL } : {}),
            },
            meta: {
              adoptsFrom: {
                module: '@cardstack/base/realm-config',
                name: 'RealmConfig',
              },
            },
          },
        },
        { spaces: 2 },
      );
      let indexCard: Record<string, any> = {
        data: {
          type: 'card',
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/workspace',
              name: 'Workspace',
            },
          },
        },
      };
      // Seed a Home README into the user's personal (first) realm. Best-effort:
      // a template read/write hiccup must not fail realm creation, so on error we
      // fall back to a README-less index card. When it succeeds, link the file via
      // the Workspace card's `readme` field so it renders on Home.
      if (shouldSeedRealmReadme(endpoint)) {
        try {
          writeFileSync(
            join(realmPath, REALM_README_FILENAME),
            realmReadmeTemplate(),
          );
          indexCard.data.relationships = {
            readme: {
              links: { self: `./${REALM_README_FILENAME}` },
              data: { type: 'file-meta', id: `./${REALM_README_FILENAME}` },
            },
          };
        } catch (err) {
          log.error(`failed to seed README for realm ${url}: ${err}`);
          Sentry.captureException(err);
        }
      }
      writeJSONSync(join(realmPath, 'index.json'), indexCard, { spaces: 2 });

      // Register the source realm in realm_registry. The INSERT emits
      // NOTIFY realm_registry; the reconciler on every instance picks
      // up the row, and the realm is lazy-mounted on first request.
      //
      // The seed files were written straight to disk, outside the realm, so
      // the realm's history learns of them from the `scan` event by the
      // creator, appended on the same transaction as the registry row: the
      // write lock's own. No instance can mount the realm before both commit,
      // so the scan comes before any write to it. A journal failure is handled
      // as `withChangeEvent` describes: normally only the event rolls back,
      // and the realm's first revision is then not attributed to its creator.
      await insertSourceRealmInRegistry(
        dbAdapter,
        {
          url,
          diskId: `${ownerUsername}/${endpoint}`,
          ownerUsername,
        },
        txQuerier,
      );
      await appendChangeEvent(txQuerier);
    }),
  );

  // virtualNetwork URL mapping was historically bridged here so a
  // virtual realm URL (e.g. cardstack.com/base/) routed to the
  // physical localhost URL. For dynamically-created realms via
  // /_create-realm, the URL is already a physical
  // serverURL-rooted URL (no remap needed), but preserve the
  // detection-and-add for any environment that maps it.
  let actualRealmURL = virtualNetwork.mapURL(url, 'virtual-to-real');
  if (actualRealmURL && actualRealmURL.href !== url) {
    virtualNetwork.addURLMapping(new URL(url), actualRealmURL);
  }

  // Mount the realm on the *handling* instance and let the mount
  // pipeline itself drive the one-and-only from-scratch-index, at
  // userInitiatedPriority so a backed-up queue of system-priority
  // jobs (e.g. a deploy-triggered reindex storm) does not stall realm
  // creation. lookupOrMount → ensureMounted → realm.start → #startup
  // sees `isNewIndex = true` for a freshly-registered realm and
  // enqueues exactly one job via publishFullIndex, which also updates
  // the realm's in-memory #stats / #ignoreData / #ignoreDataVersion
  // when the job completes.
  //
  // The 202 response with status:'pending' is for sibling instances —
  // they pick up the realm via NOTIFY realm_registry and lazy-mount
  // on first request. Mounting eagerly here also drains the queue
  // locally so the test framework's teardown (close server → drain
  // runner → close DB) doesn't race a worker mid-fetch on the now-
  // closed HTTP listener.
  let realm = await reconciler.lookupOrMount(url, {
    fromScratchIndexPriority: userInitiatedPriority,
  });
  if (!realm) {
    throw new Error(
      `expected realm ${url} to be mounted after createRealm — registry row missing or mount failed`,
    );
  }

  return { url, realm, info };
}

// What the request handler needs beyond `createRealm`: the caller's
// workspace list, and deleting the new realm again when the list can't take
// it.
export type CreateRealmRequestDeps = WorkspaceListDeps &
  SourceRealmDeletionDeps;

export default function handleCreateRealmRequest(
  deps: CreateRealmDeps,
  sendEvent: SendEvent,
  requestDeps: CreateRealmRequestDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let user = requestUser(ctxt);
    if (!user) {
      await sendResponseForSystemError(
        ctxt,
        'token is required to create realm',
      );
      return;
    }

    let ownerUserId = user;
    let request = await fetchRequestFromContext(ctxt);
    let body = await request.text();
    let json: Record<string, any>;
    try {
      json = JSON.parse(body);
    } catch (e) {
      await sendResponseForBadRequest(
        ctxt,
        'Request body is not valid JSON-API - invalid JSON',
      );
      return;
    }
    try {
      assertIsRealmCreationJSON(json);
    } catch (e: any) {
      await sendResponseForBadRequest(
        ctxt,
        `Request body is not valid JSON-API - ${e.message}`,
      );
      return;
    }

    let url: string | undefined;
    let realm: Realm | undefined;
    let info: Partial<RealmInfo> | undefined;
    let start = Date.now();
    try {
      let result = await createRealm(deps, {
        ownerUserId,
        ...json.data.attributes,
      });
      url = result.url;
      realm = result.realm;
      info = result.info;
      log.debug(`created new realm ${url} in ${Date.now() - start} ms`);
    } catch (e: any) {
      if ('status' in e && e.status === 400) {
        if (isOAuthRequest(ctxt) && typeof e.existingRealmURL === 'string') {
          await addOwnRealmToList(requestDeps, ownerUserId, e.existingRealmURL);
        }
        await sendResponseForBadRequest(ctxt, e.message);
      } else {
        log.error(
          `Error creating realm '${json.data.attributes.name}' for user ${ownerUserId}`,
          e,
        );
        await sendResponseForSystemError(
          ctxt,
          `${e.message}: at ${e.stack}`,
          e,
        );
      }
      return;
    } finally {
      let creationTimeMs = Date.now() - start;
      if (creationTimeMs > 30_000) {
        let msg = `it took a long time, ${creationTimeMs} ms, to create realm for ${ownerUserId}, ${JSON.stringify(
          json.data.attributes,
        )}`;
        console.error(msg);
        Sentry.captureMessage(msg);
      }
    }

    // For a caller with an OAuth token the new realm joins its owner's
    // workspace list here, before the response, so that the realm and the
    // list edit succeed or fail together: a realm the list can't take is
    // deleted again. A caller with a session token edits the list itself
    // after the response, as the app and every boxel-cli signed in to Matrix
    // do.
    if (isOAuthRequest(ctxt)) {
      try {
        await addToWorkspaceList(requestDeps, ownerUserId, url!);
      } catch (e: any) {
        log.error(
          `could not add ${url} to ${ownerUserId}'s workspace list, so it is deleted again: ${e?.message ?? e}`,
        );
        Sentry.captureException(e);
        let deleted = await deleteUnlistedRealm(requestDeps, url!, ownerUserId);
        // The add may have reached the list before Matrix stopped answering,
        // and the realm is gone, so it comes off the list again.
        if (
          deleted &&
          e instanceof WorkspaceListEditError &&
          e.mayHaveChanged
        ) {
          try {
            await removeFromWorkspaceList(requestDeps, ownerUserId, url!);
          } catch (removeError: any) {
            log.error(
              `${url} was deleted, and could not be taken off ${ownerUserId}'s workspace list: ${removeError?.message ?? removeError}`,
            );
            Sentry.captureException(removeError);
          }
        }
        await sendResponseForError(
          ctxt,
          503,
          'Service Unavailable',
          deleted
            ? 'The workspace was not created, because your workspace list could not be updated. Try again.'
            : `The workspace was created, but your workspace list could not be updated. Create it again to add it to your list: ${url}`,
        );
        return;
      }
    }

    // Phase 3 PR 2: createRealm wrote the realm directory + the
    // realm_registry row, then mounted + started the realm via the
    // reconciler so it's fully indexed on this instance. The 202 +
    // status:'pending' is for sibling instances — they pick up the
    // realm via NOTIFY realm_registry and lazy-mount on first
    // request. Clients should poll /<url>/_readiness-check before
    // treating the realm as ready globally.
    let response = createResponse({
      body: JSON.stringify(
        {
          data: {
            type: 'realm',
            id: url,
            attributes: {
              ...json.data.attributes,
              ...info,
              status: 'pending',
            },
          },
        },
        null,
        2,
      ),
      init: {
        status: 202,
        headers: {
          'content-type': SupportedMimeType.JSONAPI,
        },
      },
      requestContext: withDisclosure({
        realm,
        permissions: {
          [ownerUserId]: DEFAULT_PERMISSIONS,
        },
      }),
    });
    await setContextResponse(ctxt, response);

    // Tell the owner's other sessions their realm list changed so a session
    // viewing the workspace chooser refreshes without a reload. Best-effort:
    // the realm is already created and the response sent, so a failed notify
    // must not turn a successful creation into an error.
    try {
      await sendEvent(ownerUserId, REALMS_LIST_UPDATED_EVENT_TYPE);
    } catch (e: any) {
      log.error(
        `Failed to send ${REALMS_LIST_UPDATED_EVENT_TYPE} event after creating realm ${url} for ${ownerUserId}`,
        e,
      );
    }
    return;
  };
}

type AlreadyExistsError = Error & { status: number; existingRealmURL: string };

// An OAuth create that finds the caller's own realm already there may be one
// an earlier create left off the list (its list edit failed, and deleting it
// again failed too), so the list gets it now. The request still answers that
// the realm exists. Best-effort: the answer is the same either way.
async function addOwnRealmToList(
  deps: CreateRealmRequestDeps,
  user: string,
  realmURL: string,
) {
  try {
    let permissions = await fetchRealmPermissions(
      deps.dbAdapter,
      new URL(realmURL),
    );
    if (!permissions[user]?.includes('realm-owner')) {
      return;
    }
    await addToWorkspaceList(deps, user, realmURL);
  } catch (e: any) {
    log.warn(
      `could not add the existing ${realmURL} to ${user}'s workspace list: ${e?.message ?? e}`,
    );
  }
}

// Deletes a realm this request created but couldn't add to its owner's list,
// and says whether it is gone. A deletion that fails leaves the realm off the
// list; a later create at the same endpoint adds it (`addOwnRealmToList`).
async function deleteUnlistedRealm(
  deps: CreateRealmRequestDeps,
  url: string,
  ownerUserId: string,
): Promise<boolean> {
  try {
    let [row] = (await query(deps.dbAdapter, [
      `SELECT id, disk_id FROM realm_registry WHERE url =`,
      param(url),
    ])) as { id: string; disk_id: string }[];
    if (row) {
      await deleteSourceRealm(deps, {
        realmURL: url,
        registryId: row.id,
        diskId: row.disk_id,
        deletedBy: ownerUserId,
      });
    }
    return true;
  } catch (e: any) {
    log.error(
      `could not delete ${url} after its workspace list edit failed, so it exists off its owner's list: ${e?.message ?? e}`,
    );
    Sentry.captureException(e);
    return false;
  }
}

function assertIsRealmCreationJSON(
  json: any,
): asserts json is RealmCreationJSON {
  if (typeof json !== 'object') {
    throw new Error(`json must be an object`);
  }
  if (!('data' in json) || typeof json.data !== 'object') {
    throw new Error(`json is missing "data" object`);
  }
  let { data } = json;
  if (!('type' in data) || data.type !== 'realm') {
    throw new Error('json.data.type must be "realm"');
  }
  if (!('attributes' in data || typeof data.attributes !== 'object')) {
    throw new Error(`json.data is missing "attributes" object`);
  }
  let { attributes } = data;
  if (!('name' in attributes) || typeof attributes.name !== 'string') {
    throw new Error(
      `json.data.attributes.name is required and must be a string`,
    );
  }
  if (!('endpoint' in attributes) || typeof attributes.endpoint !== 'string') {
    throw new Error(
      `json.data.attributes.endpoint is required and must be a string`,
    );
  }
  if (
    'backgroundURL' in attributes &&
    typeof attributes.backgroundURL !== 'string'
  ) {
    throw new Error(`json.data.attributes.backgroundURL must be a string`);
  }
  if ('iconURL' in attributes && typeof attributes.iconURL !== 'string') {
    throw new Error(`json.data.attributes.iconURL must be a string`);
  }
}

function errorWithStatus(
  status: number,
  message: string,
): Error & { status: number } {
  let error = new Error(message);
  (error as Error & { status: number }).status = status;
  return error as Error & { status: number };
}
