import {
  baseRealm,
  fetchRealmPermissions,
  fetchUserPermissions,
  getReader,
  IndexWriter,
  insertPermissions,
  query,
  RealmPaths,
  type JobInfo,
  type Realm,
  type RealmInfo,
} from '@cardstack/runtime-common';
import {
  BrowserIndexVisitProducer,
  type IndexVisitInput,
  type IndexVisitProducer,
} from '@cardstack/runtime-common/index-runner/index-visit-producer';
import {
  withLinkedCardSnapshot,
  type LinkedCardReader,
} from '@cardstack/runtime-common/index-runner/linked-card-reader';
import {
  produceIndexVisit,
  readFileForIndexing,
  type IndexVisitFileRead,
  type IndexVisitRenderResult,
} from '@cardstack/runtime-common/index-runner/visit-file';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import { ModuleGraph } from '@cardstack/runtime-common/node-indexer/index-deps';
import {
  NodeIndexVisitProducer,
  type NodeIndexVisitOutput,
  type VisitDefinitions,
} from '@cardstack/runtime-common/node-indexer/index-visit';
import { ensureRealmOwnerPermissions } from '@cardstack/runtime-common/tasks/indexer';
import type { PgAdapter } from '@cardstack/postgres';
import { v4 as uuidv4 } from 'uuid';
import { lookupPlatformIconModuleIR } from '../../lib/platform-icon-modules.ts';
import { getTestPrerenderer, testCreatePrerenderAuth } from './index.ts';

export const NODE_INDEXER_VERSION = 'test-version';
const ICONS_URL = process.env.ICONS_URL ?? 'http://localhost:4206';

const jobInfo: JobInfo = {
  jobId: 4_000_000,
  reservationId: 1,
  priority: 0,
  queueWaitMs: null,
  concurrencyGroup: null,
  laneFamily: null,
};

export type NodeVisitResult = IndexVisitRenderResult & NodeIndexVisitOutput;

// Visits files of a test realm with either index visit producer, as an index
// pass does up to the writes. The realm must be served, and indexed: the Node
// producer reads linked cards from its committed rows.
export class IndexVisits {
  readonly definitions: NodeDefinitions;
  readonly ownerUserId: string;
  #realm: Realm;
  #dbAdapter: PgAdapter;
  #realmInfo: RealmInfo;
  #auth: string;

  static async of({
    realm,
    dbAdapter,
  }: {
    realm: Realm;
    dbAdapter: PgAdapter;
  }): Promise<IndexVisits> {
    let ownerUserId = await realm.getRealmOwnerUserId();
    await ensureRealmsHaveOwners(dbAdapter, { [realm.url]: ownerUserId });
    return new IndexVisits(
      realm,
      dbAdapter,
      ownerUserId,
      await realm.getRealmInfo(),
      await authFor(dbAdapter, ownerUserId, realm.url),
    );
  }

  private constructor(
    realm: Realm,
    dbAdapter: PgAdapter,
    ownerUserId: string,
    realmInfo: RealmInfo,
    auth: string,
  ) {
    this.#realm = realm;
    this.#dbAdapter = dbAdapter;
    this.#realmInfo = realmInfo;
    this.#auth = auth;
    this.ownerUserId = ownerUserId;
    this.definitions = new NodeDefinitions({
      dbAdapter,
      virtualNetwork: realm.virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion: NODE_INDEXER_VERSION,
      lookupIconModuleIR: lookupPlatformIconModuleIR,
      getAuthedFetch: async ({ realmURL, realmUsername }) =>
        this.#fetchWith(
          await authFor(dbAdapter, `@${realmUsername}:localhost`, realmURL),
        ),
    });
  }

  nodeProducer(
    definitions: VisitDefinitions = this.definitions.definitionsFor(
      this.ownerUserId,
    ),
  ): NodeIndexVisitProducer {
    let { virtualNetwork } = this.#realm;
    return new NodeIndexVisitProducer({
      version: NODE_INDEXER_VERSION,
      definitions,
      realmInfo: { ...this.#realmInfo },
      unresolveURL: (url) => virtualNetwork.unresolveURL(url),
      resolveURL: (reference, base) =>
        virtualNetwork.resolveURL(reference, base),
      iconsURL: ICONS_URL,
    });
  }

  async browserProducer(): Promise<BrowserIndexVisitProducer> {
    let prerenderer = await getTestPrerenderer();
    // The tab keeps the modules it loaded for as long as the epoch stays the
    // same, and another test may have left it others for the same realm URL.
    let loaderEpoch = uuidv4();
    return new BrowserIndexVisitProducer({
      realmURL: new URL(this.#realm.url),
      batch: () => ({
        loaderEpoch,
        splitPrerenderHtml: true,
        prerenderDefaultIndex: false,
      }),
      prerenderer,
      auth: () => this.#auth,
      batchId: `index-visits-${loaderEpoch}`,
      renderScopeRound: () => 0,
      consumeClearCacheForRender: () => false,
      consumeResetStoreForRender: () => true,
      logDebug() {},
      logWarn() {},
    });
  }

  // Reads the realm's committed index, as the visits of one pass do.
  async withLinks<T>(fn: (links: LinkedCardReader) => Promise<T>): Promise<T> {
    return await withLinkedCardSnapshot(
      {
        dbAdapter: this.#dbAdapter,
        virtualNetwork: this.#realm.virtualNetwork,
        realmURL: new URL(this.#realm.url),
        realmUserId: this.ownerUserId,
        fetch: this.#fetchWith(this.#auth),
      },
      async ({ links }) => await fn(links),
    );
  }

  // `file` is a path in the realm.
  async read(file: string): Promise<IndexVisitFileRead> {
    let realmURL = new URL(this.#realm.url);
    let fileRead = await readFileForIndexing({
      url: new RealmPaths(realmURL).fileURL(file),
      realmURL,
      ignoreMap: new Map(),
      realmPaths: new RealmPaths(realmURL),
      reader: this.#reader(),
      batch: await new IndexWriter(this.#dbAdapter).createBatch(
        realmURL,
        this.#realm.virtualNetwork,
        jobInfo,
      ),
      jobInfo,
      logDebug() {},
      logInfo() {},
      logWarn() {},
    });
    if (!fileRead || 'resumeRereads' in fileRead) {
      throw new Error(`${file} was not read`);
    }
    return fileRead;
  }

  async visit(
    producer: IndexVisitProducer,
    file: string,
    {
      fileRead,
      ...given
    }: Partial<Pick<IndexVisitInput, 'links' | 'openFile'>> & {
      fileRead?: IndexVisitFileRead;
    } = {},
  ): Promise<IndexVisitRenderResult> {
    let claimedAt = Date.now();
    let realmURL = new URL(this.#realm.url);
    return await produceIndexVisit({
      producer: {
        kind: producer.kind,
        version: producer.version,
        produce: (input) => producer.produce({ ...input, ...given }),
      },
      url: new RealmPaths(realmURL).fileURL(file),
      realmURL,
      fileRead: fileRead ?? (await this.read(file)),
      claimedAt,
      reader: this.#reader(),
      definitions: this.definitions.lookup,
      jobInfo,
      priority: 0,
      logWarn() {},
    });
  }

  async visitInNode(
    producer: NodeIndexVisitProducer,
    file: string,
    links: LinkedCardReader,
    given: {
      openFile?: IndexVisitInput['openFile'];
      fileRead?: IndexVisitFileRead;
    } = {},
  ): Promise<NodeVisitResult> {
    return (await this.visit(producer, file, {
      ...given,
      links,
    })) as NodeVisitResult;
  }

  moduleGraph(): ModuleGraph {
    let { lookupModule, lookupIconModuleIR } = this.definitions.definitionsFor(
      this.ownerUserId,
    );
    return new ModuleGraph({
      lookupModule,
      lookupIconModuleIR,
      iconsURL: ICONS_URL,
    });
  }

  #reader() {
    return getReader(this.#fetchWith(this.#auth), this.#realm.url);
  }

  // Fetches with the session that `auth` holds for the realm a URL is in.
  #fetchWith(auth: string): typeof globalThis.fetch {
    let sessions = Object.entries(JSON.parse(auth) as Record<string, string>);
    let { virtualNetwork } = this.#realm;
    return async (input, init) => {
      let request = new Request(input, init);
      let session = sessions.find(([realmURL]) =>
        request.url.startsWith(realmURL),
      );
      if (session) {
        request.headers.set('Authorization', session[1]);
      }
      return await virtualNetwork.fetch(request);
    };
  }
}

// The render sessions of an index pass that runs as `userId`.
async function authFor(
  dbAdapter: PgAdapter,
  userId: string,
  realmURL: string,
): Promise<string> {
  let { [baseRealm.url]: _servedByTheTestStack, ...permissions } =
    await fetchUserPermissions(dbAdapter, {
      userId,
      includePublicRealms: true,
    });
  return testCreatePrerenderAuth(
    userId,
    ensureRealmOwnerPermissions(permissions, realmURL),
    { realmAuthority: true },
  );
}

// Every realm of a deployed realm server has an owner, and the Node indexer
// reads a module as the owner of its realm. Test realms often have none, and
// the test stack's base realm is in another database.
async function ensureRealmsHaveOwners(
  dbAdapter: PgAdapter,
  owners: Record<string, string>,
): Promise<void> {
  await insertPermissions(dbAdapter, new URL(baseRealm.url), {
    '*': ['read'],
    '@base_realm:localhost': ['read', 'realm-owner'],
  });
  let ownerless = (await query(dbAdapter, [
    `SELECT realm_url FROM realm_user_permissions
     GROUP BY realm_url HAVING NOT bool_or(realm_owner)`,
  ])) as { realm_url: string }[];
  for (let { realm_url: realmURL } of ownerless) {
    let owner = owners[realmURL] ?? '@another_realm_owner:localhost';
    let { [owner]: actions = [] } = await fetchRealmPermissions(
      dbAdapter,
      new URL(realmURL),
    );
    await insertPermissions(dbAdapter, new URL(realmURL), {
      [owner]: [
        ...new Set([...actions, 'read' as const, 'realm-owner' as const]),
      ],
    });
  }
}
