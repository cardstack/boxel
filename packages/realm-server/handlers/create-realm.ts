import { dirname, resolve, join } from 'path';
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
  DEFAULT_PERMISSIONS,
  insertPermissions,
  logger,
  param,
  query,
  realmEndpointPattern,
  realmURLFor,
  userInitiatedPriority,
  withChangeEvent,
} from '@cardstack/runtime-common';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import { mkdir, readFile, rename } from '../lib/limited-fs.ts';
import { insertSourceRealmInRegistry } from '../lib/realm-registry-writes.ts';
import {
  REALM_README_FILENAME,
  realmReadmeTemplate,
  shouldSeedRealmReadme,
} from '../lib/realm-readme.ts';
import type { RealmRegistryReconciler } from '../lib/realm-registry-reconciler.ts';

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
  // A directory of realm files the realm starts with, instead of the seed
  // files. It is moved into place, so it must be on the filesystem that holds
  // the realms.
  filesFrom?: string;
};

export type CreateRealmResult = {
  url: string;
  realm: Realm;
  info: Partial<RealmInfo>;
};

export interface RealmCreationJSON {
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
  input: CreateRealmInput,
): Promise<CreateRealmResult> {
  let { url, info } = await registerRealm(deps, input);
  let realm = await mountCreatedRealm(deps, url);
  return { url, realm, info };
}

// The part of `createRealm` that makes the realm: its files, permissions,
// metadata and registry row. The realm is not mounted or indexed yet, which
// `mountCreatedRealm` does.
export async function registerRealm(
  deps: CreateRealmDeps,
  {
    ownerUserId,
    endpoint,
    name,
    backgroundURL,
    iconURL,
    filesFrom,
  }: CreateRealmInput,
): Promise<Omit<CreateRealmResult, 'realm'>> {
  let {
    serverURL,
    realms,
    dbAdapter,
    virtualNetwork,
    realmsRootPath,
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
    throw new RealmCreationRefused(
      `Cannot create a realm: a realm is already mounted at the origin of this server: ${realmAtServerRoot.url}`,
    );
  }
  let serverRootRows = (await query(dbAdapter, [
    `SELECT url FROM realm_registry WHERE url =`,
    param(serverRootUrl),
  ])) as { url: string }[];
  if (serverRootRows.length > 0) {
    throw new RealmCreationRefused(
      `Cannot create a realm: a realm is already mounted at the origin of this server: ${serverRootRows[0].url}`,
    );
  }
  if (!realmEndpointPattern.test(endpoint)) {
    throw new RealmCreationRefused(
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
    throw new RealmCreationRefused(
      `realm '${url}' already exists on this server`,
      url,
    );
  }

  let realmPath = resolve(join(realmsRootPath, ownerUsername, endpoint));
  if (filesFrom) {
    await prepareRealmConfig(filesFrom, name);
    await mkdir(dirname(realmPath), { recursive: true });
    await rename(filesFrom, realmPath);
  } else {
    ensureDirSync(realmPath);
  }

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
  // transaction, so the journal turns recording on for it there too, before
  // the append, when it records new realms. A realm whose recording is turned
  // on any later, such as from the registry's NOTIFY, gets no scan, and its
  // first revision isn't its creator's.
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
      if (!filesFrom) {
        writeJSONSync(
          join(realmPath, 'realm.json'),
          realmConfigDocument({ name, iconURL, backgroundURL }),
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
      }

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
      // Like the append, turning recording on runs under a savepoint, so a
      // journal failure costs the realm only its history, never its creation.
      // It has a savepoint of its own: a failed append must not undo it, or
      // the realm would never be backfilled either.
      if (changeJournal) {
        await txQuerier(['SAVEPOINT record_new_realm']);
        try {
          await changeJournal.recordNewRealm(txQuerier, url);
          await txQuerier(['RELEASE SAVEPOINT record_new_realm']);
        } catch (err) {
          await txQuerier(['ROLLBACK TO SAVEPOINT record_new_realm']);
          log.error(
            `could not turn realm-history recording on for the new realm ${url}, so it records nothing until it is turned on with realm-historian's scripts/enable.ts: ${err}`,
          );
          Sentry.captureException(err);
        }
      }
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

  return { url, info };
}

// Mounts a realm `registerRealm` made, and indexes it. Resolves once its
// first index is done, which for a realm that started with many files can take
// minutes.
export async function mountCreatedRealm(
  { reconciler }: Pick<CreateRealmDeps, 'reconciler'>,
  url: string,
): Promise<Realm> {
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

  return realm;
}

function realmConfigDocument({
  name,
  iconURL,
  backgroundURL,
}: Pick<CreateRealmInput, 'name' | 'iconURL' | 'backgroundURL'>) {
  return {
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
  };
}

// Names the realm whose files are in `path`, and takes the policy pointer out
// of its `realm.json`. A new realm is its owner's alone, and a policy could
// admit others. A `realm.json` that is missing or doesn't parse, which a realm
// reads no settings from, is written anew.
async function prepareRealmConfig(path: string, name: string): Promise<void> {
  let realmJsonPath = join(path, 'realm.json');
  let document: any;
  try {
    document = JSON.parse(await readFile(realmJsonPath));
  } catch (error: any) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (document?.data?.attributes) {
    let { policy: _policy, ...attributes } = document.data.attributes;
    document.data.attributes = {
      ...attributes,
      cardInfo: { ...attributes.cardInfo, name },
    };
  } else {
    document = realmConfigDocument({ name });
  }
  writeJSONSync(realmJsonPath, document, { spaces: 2 });
}

// Asserts a `/_create-realm` body is a realm's JSON:API document, naming
// what is wrong with it otherwise.
export function assertIsRealmCreationJSON(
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
  let problem = realmCreationAttributesProblem(data.attributes);
  if (problem) {
    throw new Error(`json.data.attributes.${problem}`);
  }
}

// What is wrong with a realm's attributes, named from the attribute on (`name
// is required and must be a string`), or undefined when nothing is. The
// route's body check and the connector's input check share it.
export function realmCreationAttributesProblem(
  attributes: any,
): string | undefined {
  if (!('name' in attributes) || typeof attributes.name !== 'string') {
    return `name is required and must be a string`;
  }
  if (!('endpoint' in attributes) || typeof attributes.endpoint !== 'string') {
    return `endpoint is required and must be a string`;
  }
  if (
    'backgroundURL' in attributes &&
    typeof attributes.backgroundURL !== 'string'
  ) {
    return `backgroundURL must be a string`;
  }
  if ('iconURL' in attributes && typeof attributes.iconURL !== 'string') {
    return `iconURL must be a string`;
  }
  return undefined;
}

// Why `createRealm` made no realm, for a reason of the call's rather than
// the server's: a realm already at this server's origin, an endpoint with
// characters a realm URL can't hold, or a realm already at the endpoint,
// whose URL `existingRealmURL` names. Its `status` is 400, for a caller that
// lets it escape to Koa.
export class RealmCreationRefused extends Error {
  readonly status = 400;
  readonly existingRealmURL?: string;
  constructor(message: string, existingRealmURL?: string) {
    super(message);
    this.name = 'RealmCreationRefused';
    this.existingRealmURL = existingRealmURL;
  }
}
