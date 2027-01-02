import { readConnectEnabled } from '../../lib/boxel-connect.ts';
import fsExtra from 'fs-extra';
const {
  writeFileSync,
  writeJSONSync,
  readdirSync,
  statSync,
  ensureDirSync,
  copySync,
} = fsExtra;
import { NodeAdapter } from '../../node-realm.ts';
import { buildMintRunToken, mintRunToken } from '../../lib/run-token.ts';
import { buildCreateOAuthTabAuth } from '../../lib/oauth-tab-token.ts';
import type {
  AccountStanding,
  AutomationAdmissionChecks,
} from '@cardstack/runtime-common/automation-admission';
import { automationRef } from '@cardstack/runtime-common/automation-declaration';
import {
  setAutomationRunTelemetrySink,
  type AutomationRunCapacityEvent,
  type AutomationRunEvent,
} from '@cardstack/runtime-common/automation-run-telemetry';
import { runTokenSecret } from '@cardstack/runtime-common/run-token';
import {
  createAutomationRun,
  startAutomationRunAttempt,
  type AutomationRun,
} from '@cardstack/runtime-common/automation-runs';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingHttpHeaders } from 'node:http';
import { dirname, join } from 'path';
import { createHash, randomUUID } from 'crypto';
import type {
  LooseSingleCardDocument,
  RealmPermissions,
  User,
  Subscription,
  Plan,
  RealmAdapter,
  RealmHistory,
  DefinitionLookup,
  Query,
  CardResource,
  FileMetaResource,
  QueryResultsMeta,
  LinkShapePolicy,
  ServedRealm,
  DBAdapter,
} from '@cardstack/runtime-common';
import {
  Realm,
  ri,
  rri,
  searchEntryWireQueryFromQuery,
  parseSearchEntryQueryFromPayload,
  baseRealm,
  VirtualNetwork,
  Worker,
  insertPermissions,
  IndexWriter,
  asExpressions,
  query,
  insert,
  param,
  unixTime,
  uuidv4,
  RealmPaths,
  PUBLISHED_DIRECTORY_NAME,
  DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  type MatrixConfig,
  type MediaCacheAdapter,
  type QueuePublisher,
  type QueueRunner,
  type Prerenderer,
  type PopulateCoordinator,
  CachingDefinitionLookup,
  CardDocumentCache,
} from '@cardstack/runtime-common';
import type { ModuleCompiler } from '@cardstack/runtime-common/transpile';
import { resetCatalogRealms } from '../../handlers/handle-fetch-catalog-realms.ts';
import { dirSync, setGracefulCleanup, type DirResult } from 'tmp';
import {
  getLocalConfig as getSynapseConfig,
  loginAsMatrixAdmin,
  registerUser,
} from '../../synapse.ts';
import { RealmServer } from '../../server.ts';
import type { LiveSearchCache } from '../../live-search-cache.ts';
import jsonwebtoken from 'jsonwebtoken';
const { sign: jwtSign } = jsonwebtoken;
import {
  RealmRegistryReconciler,
  type RealmRegistryRow,
} from '../../lib/realm-registry-reconciler.ts';
import { mountableRealmDiskPath } from '../../lib/realm-disk-path.ts';
import {
  installSecretsKeyring,
  LocalKeyProvider,
  resetSecretsAtRest,
  sealedColumnBindings,
  secretsKeyring,
} from '../../lib/secrets-at-rest/index.ts';
import {
  saveProxyEndpoint,
  type ProxyEndpoint,
} from '../../lib/proxy-endpoint-keys.ts';
import { incomingWebhookSecretBinding } from '../../lib/incoming-webhook-secrets.ts';
import { findRealm } from '../../lib/realm-routing.ts';
import { upsertPublishedRealmInRegistry } from '../../lib/realm-registry-writes.ts';

import {
  currentConnectionTenant,
  isSharedWork,
  PgAdapter,
  PgQueuePublisher,
  PgQueueRunner,
} from '@cardstack/postgres';
import type { RealmHttpServer as Server } from '../../server.ts';
import { Socket as NetSocket } from 'net';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';
import {
  Prerenderer as LocalPrerenderer,
  type Prerenderer as TestPrerenderer,
} from '../../prerender/index.ts';

import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import type {
  IncrementalIndexEventContent,
  MatrixEvent,
  RealmEvent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import { createRemotePrerenderer } from '../../prerender/remote-prerenderer.ts';
import { createPrerenderHttpServer } from '../../prerender/prerender-app.ts';
import { buildCreatePrerenderAuth } from '../../prerender/auth.ts';
import { Client as PgClient } from 'pg';
import {
  isEnvironmentMode,
  getEnvironmentSlug,
  serviceURL,
} from '../../lib/dev-service-registry.ts';

/**
 * In environment mode we shift test ports by a deterministic offset derived
 * from the environment slug so that parallel environments never collide.
 */
function environmentPortOffset(): number {
  if (!isEnvironmentMode()) {
    return 0;
  }
  let slug = getEnvironmentSlug();
  let hash = 0;
  for (let i = 0; i < slug.length; i++) {
    hash = ((hash << 5) - hash + slug.charCodeAt(i)) | 0;
  }
  // offset in range [1000, 9000) — keeps ports well within valid range
  return 1000 + (Math.abs(hash) % 8000);
}

/** Return a test port, shifted by a per-environment offset when needed. */
// Test-only: fetch the card/file-meta serializations matching a card-rooted
// `Query` through the entry engine, returning them in the
// `{ data, meta }` collection shape index assertions read. Requests the
// data-only fieldset (one full `item` per entry).
export async function searchCardsForTest(
  engine: Realm['realmIndexQueryEngine'],
  cardQuery: Query,
  opts?: Parameters<Realm['realmIndexQueryEngine']['searchEntries']>[1],
): Promise<{
  data: (CardResource | FileMetaResource)[];
  included: (CardResource | FileMetaResource)[];
  meta: QueryResultsMeta;
}> {
  let doc = await engine.searchEntries(
    parseSearchEntryQueryFromPayload(
      searchEntryWireQueryFromQuery(cardQuery, { fields: ['item'] }),
    ),
    opts,
  );
  // The top-level result items (one per entry, by the entry's `item` rel) land
  // in `data`; every other linked card/file-meta resource is sideloaded in
  // `included` — the legacy collection shape these assertions read.
  // Key by the full `(type, id)` the entry `item` relationship carries,
  // not `id` alone — matches the wire contract (and the store's resolver).
  let itemKeys = new Set<string>();
  for (let entry of doc.data) {
    let ref = entry.relationships.item?.data;
    if (ref) {
      itemKeys.add(`${ref.type}:${ref.id}`);
    }
  }
  let itemsByKey = new Map<string, CardResource | FileMetaResource>();
  let included: (CardResource | FileMetaResource)[] = [];
  for (let resource of doc.included ?? []) {
    if (resource.type !== 'card' && resource.type !== 'file-meta') {
      continue;
    }
    if (resource.id == null) {
      continue;
    }
    let key = `${resource.type}:${resource.id}`;
    if (itemKeys.has(key)) {
      itemsByKey.set(key, resource);
    } else {
      included.push(resource);
    }
  }
  let data = doc.data
    .map((entry) => entry.relationships.item?.data)
    .filter((ref): ref is NonNullable<typeof ref> => ref != null)
    .map((ref) => itemsByKey.get(`${ref.type}:${ref.id}`))
    .filter((item): item is CardResource | FileMetaResource => Boolean(item));
  return { data, included, meta: doc.meta };
}

export function testPort(basePort: number): number {
  return basePort + environmentPortOffset();
}

const testRealmURL = new URL(`http://127.0.0.1:${testPort(4444)}/`);
const testRealmHref = testRealmURL.href;

/** Build the default test-realm URL with an optional sub-path. */
export function testRealmURLFor(path: string): URL {
  return new URL(path, testRealmURL);
}

const migratedTestDatabaseTemplate = 'boxel_migrated_template';

export const testRealmServerMatrixUsername = 'node-test_realm-server';
export const testRealmServerMatrixUserId = `@${testRealmServerMatrixUsername}:localhost`;

export type RealmRequest = {
  get(path: string): Test;
  post(path: string): Test;
  put(path: string): Test;
  patch(path: string): Test;
  delete(path: string): Test;
  head(path: string): Test;
  // A CORS preflight, which a browser sends before any cross-origin request
  // carrying a header outside the safelist.
  options(path: string): Test;
};

export function withRealmPath(
  request: SuperTest<Test>,
  realmURL: URL,
): RealmRequest {
  let realmPath = realmURL.pathname.replace(/\/?$/, '/');
  let prefixPath = (path: string) => {
    if (path.startsWith('http://') || path.startsWith('https://')) {
      return path;
    }
    if (path.startsWith(realmPath)) {
      return path;
    }
    if (path.startsWith('/')) {
      return `${realmPath}${path.slice(1)}`;
    }
    return `${realmPath}${path}`;
  };
  return {
    get: (path: string) => request.get(prefixPath(path)),
    post: (path: string) => request.post(prefixPath(path)),
    put: (path: string) => request.put(prefixPath(path)),
    patch: (path: string) => request.patch(prefixPath(path)),
    delete: (path: string) => request.delete(prefixPath(path)),
    head: (path: string) => request.head(prefixPath(path)),
    options: (path: string) => request.options(prefixPath(path)),
  };
}

export { testRealmHref, testRealmURL };

const REALM_EVENT_TS_SKEW_BUFFER_MS = 2000;

// Stores each card's own rendering of a realm everyone may read as its
// publicly readable prerender too, current under the realm's epoch, which
// is what that render stores for such a realm. For a module that adds a host
// URL to an indexed realm and reads what the host URL serves, without making
// each test render every card again.
export async function storeRealmRenderingAsPubliclyReadable(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    `UPDATE prerendered_html AS ph SET
       publicly_readable_prerender_isolated_html = ph.isolated_html,
       publicly_readable_prerender_head_html = ph.head_html,
       publicly_readable_prerender_atom_html = ph.atom_html,
       publicly_readable_prerender_embedded_html = ph.embedded_html,
       publicly_readable_prerender_fitted_html = ph.fitted_html,
       publicly_readable_prerender_deps = ph.deps,
       publicly_readable_prerender_status = 'rendered',
       publicly_readable_prerender_epoch = COALESCE(
         (SELECT epoch FROM realm_publicly_readable_prerender_epoch AS e
           WHERE e.realm_url = ph.realm_url), 0)
     WHERE ph.type = 'instance' AND ph.realm_url =`,
    param(realmURL),
  ]);
}

export async function waitUntil<T>(
  condition: () => Promise<T>,
  options: {
    timeout?: number;
    interval?: number;
    timeoutMessage?: string | (() => string);
  } = {},
): Promise<T> {
  let timeout = options.timeout ?? 1000;
  let interval = options.interval ?? 250;

  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await condition();
    if (result) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  let message =
    typeof options.timeoutMessage === 'function'
      ? options.timeoutMessage()
      : options.timeoutMessage;
  throw new Error(
    'Timeout waiting for condition' + (message ? `: ${message}` : ''),
  );
}

// Run `fn` and report each database statement issued while it ran, with the
// connection tenant (see `withConnectionTenant` in `@cardstack/postgres`) it
// was charged to — `undefined` for untagged work — and whether it ran as
// shared work (`withSharedWork`). The statements are still run by the real
// adapter; this only reads the async context each one is issued in, which is
// the context the adapter's connection scheduler reads too.
export async function connectionTenantsDuring<T>(
  dbAdapter: PgAdapter,
  fn: () => Promise<T>,
): Promise<{
  result: T;
  statements: { sql: string; tenant: string | undefined; shared: boolean }[];
}> {
  let statements: {
    sql: string;
    tenant: string | undefined;
    shared: boolean;
  }[] = [];
  let execute = dbAdapter.execute;
  dbAdapter.execute = function (this: PgAdapter, ...args) {
    statements.push({
      sql: args[0],
      tenant: currentConnectionTenant(),
      shared: isSharedWork(),
    });
    return execute.apply(this, args);
  };
  try {
    return { result: await fn(), statements };
  } finally {
    dbAdapter.execute = execute;
  }
}

export interface IssuedStatement {
  sql: string;
  bind: unknown;
  // When it was issued, from the start of the run.
  atMs: number;
  // Whether the measured work issued it, rather than something else that
  // shares the adapter.
  own: boolean;
}

const MEASURED_REQUEST_HEADER = 'x-test-measured-request';

// Run `fn` and report each database statement issued while it ran, in order,
// each marked with whether `fn` issued it.
//
// A server's realms share one adapter, and they read the database on their own
// schedule: a realm whose policy is in use revalidates it on a timer, for one,
// which reads the policy card's index row. So a statement issued while `fn`
// runs isn't necessarily `fn`'s. Its own are the ones issued in its async
// context, or in the context of a request it sent `server` with the headers it
// is given. A request arrives in a context of its own, so one sent without
// them counts as someone else's.
export async function statementsDuring(
  dbAdapter: PgAdapter,
  server: Server,
  fn: (measured: Record<string, string>) => Promise<unknown>,
): Promise<IssuedStatement[]> {
  let statements: IssuedStatement[] = [];
  let measuring = new AsyncLocalStorage<true>();
  let start = performance.now();
  let markRequest = (request: { headers: IncomingHttpHeaders }) => {
    if (request.headers[MEASURED_REQUEST_HEADER]) {
      measuring.enterWith(true);
    }
  };
  let execute = dbAdapter.execute;
  dbAdapter.execute = function (this: PgAdapter, ...args) {
    statements.push({
      sql: args[0],
      bind: args[1]?.bind,
      atMs: Math.round((performance.now() - start) * 10) / 10,
      own: measuring.getStore() === true,
    });
    return execute.apply(this, args);
  };
  // Ahead of the server's own listener, which then runs in the marked context.
  server.prependListener('request', markRequest);
  try {
    await measuring.run(true, () => fn({ [MEASURED_REQUEST_HEADER]: 'true' }));
  } finally {
    server.off('request', markRequest);
    dbAdapter.execute = execute;
  }
  return statements;
}

// Run `fn` with `realm`'s compiled policy freshly validated, and the policy
// cache's clock stopped so that it stays so. A search that reads a policy a
// few seconds after it was last validated starts a revalidation, whose index
// read is the search's own but no part of its query.
//
// The clock is stopped past the cache's staleness bound, so the read here
// waits for a revalidation rather than being answered from an aging entry.
export async function withFreshPolicy<T>(
  realm: Realm,
  fn: () => Promise<T>,
): Promise<T> {
  let pinned = globalThis as { __boxelNow?: number };
  pinned.__boxelNow = Date.now() + 10_000;
  try {
    await realm.getCompiledPolicy();
    return await fn();
  } finally {
    delete pinned.__boxelNow;
  }
}

// Statements that read the realm index — the rows a search is answering from,
// as opposed to the bookkeeping around it.
export function indexReads<S extends { sql: string }>(statements: S[]): S[] {
  return statements.filter(({ sql }) => /\bFROM\s+boxel_index\b/i.test(sql));
}

// Statements that read the module definition cache.
export function definitionCacheReads<S extends { sql: string }>(
  statements: S[],
): S[] {
  return statements.filter(({ sql }) => /\bFROM\s+modules\b/i.test(sql));
}

export const testRealm = 'http://test-realm/';
export const localBaseRealm = isEnvironmentMode()
  ? `${serviceURL('realm-server')}/base`
  : 'http://localhost:4201/base';
// The catalog realm the test stack serves: the pinned catalog test subset
// (packages/catalog/test-subset.json), at the URL the prerender host bundle
// resolves `@cardstack/catalog/` to. The stack serves it over TLS, and an
// http URL for it answers with a redirect that a module load in the
// prerenderer cannot follow, so a definition the realm looks up in a catalog
// module would never load.
export const localCatalogRealm = isEnvironmentMode()
  ? `${serviceURL('realm-server')}/catalog/`
  : 'https://localhost:4201/catalog/';
export const matrixURL = new URL(
  isEnvironmentMode() ? serviceURL('matrix') : 'http://localhost:8008',
);
const testPrerenderHost = '127.0.0.1';
const testPrerenderPort = testPort(4460);

export const testRealmInfo = {
  name: 'Test Realm',
  backgroundURL: null,
  iconURL: null,
  showAsCatalog: null,
  visibility: 'public',
  realmUserId: testRealmServerMatrixUserId,
  publishable: null,
  lastPublishedAt: null,
  includePrerenderedDefaultRealmIndex: null,
  realmExtensionModules: null,
  anonymousRateLimitDefault: { requests: 300, windowSeconds: 60 },
};

import {
  realmInfoExtraKeys,
  withoutRealmInfoExtras,
} from '@cardstack/runtime-common/helpers/const';
import { createCallApiSender } from '../../lib/outbound/call-api-sender.ts';
import { publishedMountOf } from '../../lib/published-realm.ts';
import {
  createPolicyWriteAuditor,
  type PolicyPointerReader,
} from '../../lib/policy-share-audit.ts';
import { realmPolicyPointer } from '../../lib/realm-policy-pointer.ts';
import { meteredChargesFor } from '../../lib/metered-charge.ts';
import {
  checkPricingAtStartup,
  currentPricing,
  readPricing,
  type Pricing,
  type PricingReporter,
} from '../../lib/pricing.ts';
import {
  boxelApi,
  boxelApiForRealms,
} from '../../lib/oauth-provider/boxel-api.ts';
import {
  buildRegistry,
  oauthIssuer,
} from '../../lib/oauth-provider/registry.ts';
import type { RealmOAuthResource } from '@cardstack/runtime-common/oauth-route-admission';
import { testIndexVisitProducer } from './index-visit-producer.ts';
export { realmInfoExtraKeys, withoutRealmInfoExtras };

// Asserts the realm-lifecycle timestamps `/_federated-info` adds on top of the
// plain RealmInfo. Their values move with wall-clock time, so this checks
// presence and parseability rather than exact values.
export function assertRealmInfoExtras(
  assert: Assert,
  attributes: Record<string, unknown>,
  label = '_federated-info',
): void {
  for (let key of realmInfoExtraKeys) {
    let value = attributes[key];
    assert.ok(key in attributes, `${label} includes ${key}`);
    assert.ok(
      value === null ||
        (typeof value === 'string' && !Number.isNaN(Date.parse(value))),
      `${label} ${key} is null or a parseable timestamp, got ${JSON.stringify(value)}`,
    );
  }
}

// Asserts a `/_federated-index-counts` attributes payload. Each count is either
// null (index tables unavailable) or a non-negative integer; pass `expected` to
// pin specific values.
export function assertRealmIndexCounts(
  assert: Assert,
  attributes: Record<string, unknown>,
  expected: {
    cardCount?: number;
    fileCount?: number;
    definitionCount?: number;
  } = {},
): void {
  for (let key of ['cardCount', 'fileCount', 'definitionCount'] as const) {
    if (expected[key] !== undefined) {
      assert.strictEqual(attributes[key], expected[key], `${key}`);
      continue;
    }
    let value = attributes[key];
    assert.ok(
      value === null ||
        (typeof value === 'number' && Number.isInteger(value) && value >= 0),
      `${key} is null or a non-negative integer, got ${JSON.stringify(value)}`,
    );
  }
}

export const realmServerTestMatrix: MatrixConfig = {
  url: matrixURL,
  username: 'node-test_realm-server',
};
export const realmServerSecretSeed = "mum's the word";
export const realmSecretSeed = `shhh! it's a secret`;
export const grafanaSecret = `shhh! it's a secret`;
export const aiBotDelegationSecret = `delegation shared secret for tests`;

function getMatrixRegistrationSecret(): string {
  let secret =
    getSynapseConfig()?.registration_shared_secret ??
    process.env.MATRIX_REGISTRATION_SHARED_SECRET;

  if (!secret) {
    throw new Error(
      'Missing Matrix registration shared secret. Start Synapse first or set MATRIX_REGISTRATION_SHARED_SECRET.',
    );
  }

  return secret;
}

export const matrixRegistrationSecret = getMatrixRegistrationSecret();

// Tests that act as the synapse admin `@admin:localhost` (password
// `password`) call this first. CI registers only the realm-owning users, so
// the admin is registered on first use; a synapse that already has it keeps
// the same credentials.
export async function ensureMatrixAdminUser(): Promise<void> {
  try {
    await loginAsMatrixAdmin({
      matrixURL,
      adminUsername: 'admin',
      adminPassword: 'password',
    });
    return;
  } catch {
    // not registered yet
  }
  await registerUser({
    matrixURL,
    displayname: 'admin',
    username: 'admin',
    password: 'password',
    registrationSecret: matrixRegistrationSecret,
    admin: true,
  });
}
export const testCreatePrerenderAuth =
  buildCreatePrerenderAuth(realmSecretSeed);
export const testCreateOAuthTabAuth = buildCreateOAuthTabAuth(realmSecretSeed);

const PRERENDER_POOL_CAPACITY_OVERRIDE_ENV_KEYS = [
  'PRERENDER_PAGE_POOL_MIN',
  'PRERENDER_PAGE_POOL_MAX',
  'PRERENDER_PAGE_POOL_INITIAL',
  'PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX',
  'PRERENDER_HIGH_PRIORITY_THRESHOLD',
  'PRERENDER_POOL_IDLE_CONTRACTION_MS',
] as const;

function withEnvUnset<T>(keys: readonly string[], fn: () => T): T {
  let previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (let key of keys) {
      delete process.env[key];
    }
    return fn();
  } finally {
    for (let [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

let prerenderServer: Server | undefined;
let prerenderServerStart: Promise<void> | undefined;
const trackedServers = new Set<Server>();
const trackedPrerenderers = new Set<TestPrerenderer>();
const trackedDbAdapters = new Set<PgAdapter>();
const trackedQueuePublishers = new Set<QueuePublisher>();
const trackedQueueRunners = new Set<QueueRunner>();

export function cleanWhiteSpace(text: string) {
  return text
    .replace(/<!---->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createVirtualNetwork() {
  let virtualNetwork = new VirtualNetwork();
  virtualNetwork.addURLMapping(new URL(baseRealm.url), new URL(localBaseRealm));
  // Mirror the host's network.ts and main.ts symmetry: when the
  // baseRealm fake URL is registered as a URL alias, also register the
  // @cardstack/base/ realm-prefix mapping so unresolveURL on either
  // form canonicalises to the same RRI.
  virtualNetwork.addRealmMapping('@cardstack/base/', localBaseRealm);
  // The prerender host registers the catalog prefix too, so this side has to
  // agree with it for module keys to match across the two processes.
  virtualNetwork.addRealmMapping('@cardstack/catalog/', localCatalogRealm);
  return virtualNetwork;
}

let testDbCounter = 0;

// Build a reconciler suitable for tests. Pre-constructed realms (passed
// via `realms`) are registered into `mounted` so subsequent
// lookupOrMount() calls resolve from the fast path.
//
// When `dynamicMountDeps` is provided, prepareRealmFromRow constructs a
// real Realm from a registry row — required by Phase 3 stateless
// handler tests where /_create-realm + /_publish-realm only write to
// realm_registry and rely on the reconciler / lazy mount to mount on
// first request. Without these deps, lookupOrMount on an
// unpre-mounted URL throws (used by tests that don't exercise the
// dynamic-creation path).
//
// unmount on the test reconciler calls realm.unsubscribe() (matches
// production) and removes the realm from realms[] / virtualNetwork so
// the deletion-path assertions about file-watcher cleanup work the
// same way they did pre-Phase 3.
export function makeTestReconciler(
  dbAdapter: PgAdapter,
  realms: Realm[],
  dynamicMountDeps?: {
    realmsRootPath: string;
    virtualNetwork: VirtualNetwork;
    queue: QueuePublisher;
    matrixClient: MatrixClient;
    serverURL: URL;
    definitionLookup: CachingDefinitionLookup;
    enableFileWatcher?: boolean;
    // The change journal a realm mounted from its registry row appends its
    // writes to, as the production server's realms do; absent, they record
    // no history.
    history?: RealmHistory;
  },
): RealmRegistryReconciler {
  let reconciler: RealmRegistryReconciler = new RealmRegistryReconciler({
    dbAdapter,
    prepareRealmFromRow: (row: RealmRegistryRow) => {
      if (!dynamicMountDeps) {
        throw new Error(
          `test reconciler cannot construct realms; URL not pre-mounted: ${row.url}`,
        );
      }
      // Resolved as the production mount resolves it.
      let diskPath = mountableRealmDiskPath(
        row,
        dynamicMountDeps.realmsRootPath,
      );
      let adapter = new NodeAdapter(
        diskPath,
        dynamicMountDeps.enableFileWatcher,
      );
      let publishedMount = publishedMountOf(row);
      let reconciledRealm = new Realm(
        {
          url: row.url,
          canonicalName: ri(
            dynamicMountDeps.virtualNetwork.unresolveURL(row.url),
          ),
          adapter,
          secretSeed: realmSecretSeed,
          virtualNetwork: dynamicMountDeps.virtualNetwork,
          dbAdapter,
          queue: dynamicMountDeps.queue,
          matrixClient: dynamicMountDeps.matrixClient,
          realmServerURL: dynamicMountDeps.serverURL.href,
          definitionLookup: dynamicMountDeps.definitionLookup,
          callApi: createCallApiSender(dbAdapter, {
            ...(publishedMount.publishedFrom
              ? { publishedFrom: publishedMount.publishedFrom }
              : {}),
          }),
          // As the production server gives every realm it mounts.
          policyWriteAuditor: createPolicyWriteAuditor({
            dbAdapter,
            realmFor: (url: URL) =>
              findRealm(url, { realms, reconciler, dbAdapter }),
            virtualNetwork: dynamicMountDeps.virtualNetwork,
          }),
          ...(dynamicMountDeps.history
            ? { history: dynamicMountDeps.history }
            : {}),
          connectEnabled: readConnectEnabled,
        },
        // Mounted as the server mounts a realm from its registry row.
        publishedMount.realm,
      );
      realms.push(reconciledRealm);
      dynamicMountDeps.virtualNetwork.mount(reconciledRealm.handle);
      return reconciledRealm;
    },
    unmount: async (realm) => {
      realm.unsubscribe();
      if (dynamicMountDeps) {
        dynamicMountDeps.virtualNetwork.unmount(realm.handle);
      }
      let idx = realms.findIndex((r) => r.url === realm.url);
      if (idx !== -1) {
        realms.splice(idx, 1);
      }
    },
  });
  reconciler.registerExistingMounts(realms);
  return reconciler;
}

export function prepareTestDB(): void {
  // PID + monotonic counter rules out same-process collisions and makes
  // cross-process collisions essentially impossible. The previous
  // `Math.random() * 10_000_000` form had ~0.6% birthday-paradox collision
  // probability across ~350 tests in a shard, which surfaced in CI as
  // `database "test_db_<n>" already exists` from cloneTestDBFromTemplate.
  process.env.PGDATABASE = `test_db_${process.pid}_${++testDbCounter}`;
}

function pgAdminConnectionConfig() {
  return {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || '5432'),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || undefined,
    database: 'postgres',
  };
}

function quotePgIdentifier(identifier: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(identifier)) {
    throw new Error(`unsafe postgres identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

async function withPgDatabaseEnv<T>(
  databaseName: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  let previousDatabase = process.env.PGDATABASE;
  process.env.PGDATABASE = databaseName;
  try {
    return await fn();
  } finally {
    if (previousDatabase == null) {
      delete process.env.PGDATABASE;
    } else {
      process.env.PGDATABASE = previousDatabase;
    }
  }
}

async function dropDatabase(databaseName: string): Promise<void> {
  let client = new PgClient(pgAdminConnectionConfig());
  try {
    await client.connect();
    await client.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [databaseName],
    );
    // FORCE terminates any connection that opens after the terminate above,
    // such as a pool reconnecting, which would otherwise fail the drop.
    await client.query(
      `DROP DATABASE IF EXISTS ${quotePgIdentifier(databaseName)} WITH (FORCE)`,
    );
  } finally {
    await client.end();
  }
}

// A test database is a full copy of its template, often an indexed realm.
// Dropping it when its test ends keeps a shard's disk use at one test
// database plus its templates, instead of one database per test it has run.
// The drop is best-effort, but a failure is reported: a drop that keeps
// failing brings that growth back.
async function dropTestDatabase(databaseName: string): Promise<void> {
  try {
    await reportJobIdsPastRange(databaseName);
  } catch (e) {
    console.warn(
      `could not check the job ids of test database ${databaseName}: ${String(e)}`,
    );
  }
  try {
    await dropDatabase(databaseName);
  } catch (e) {
    console.warn(`could not drop test database ${databaseName}: ${String(e)}`);
  }
}

async function createTemplateSnapshot(
  sourceDatabaseName: string,
  templateDatabaseName: string,
): Promise<void> {
  let client = new PgClient(pgAdminConnectionConfig());
  try {
    await client.connect();
    await client.query(
      `SELECT pg_terminate_backend(pid)
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [templateDatabaseName],
    );
    await client.query(
      `DROP DATABASE IF EXISTS ${quotePgIdentifier(templateDatabaseName)}`,
    );
    await client.query(
      `CREATE DATABASE ${quotePgIdentifier(templateDatabaseName)} TEMPLATE ${quotePgIdentifier(
        sourceDatabaseName,
      )}`,
    );
    await client.query(
      `ALTER DATABASE ${quotePgIdentifier(templateDatabaseName)} WITH IS_TEMPLATE true`,
    );
  } finally {
    await client.end();
  }
}

async function cloneTestDBFromTemplate(
  templateDatabaseName: string,
  databaseName?: string,
): Promise<void> {
  let database = databaseName ?? process.env.PGDATABASE;
  if (!database) {
    throw new Error(
      'PGDATABASE must be set before cloning a test database (call prepareTestDB())',
    );
  }

  if (database === templateDatabaseName) {
    throw new Error(
      `refusing to create test DB using the same name as template database '${templateDatabaseName}'`,
    );
  }

  // Defensive: drop a same-named DB before creating. prepareTestDB() now
  // produces unique names, but a stray DB from a crashed prior run or a
  // shared cluster could otherwise resurface as "database already exists".
  await dropDatabase(database);
  let client = new PgClient(pgAdminConnectionConfig());
  try {
    await client.connect();
    await client.query(
      `CREATE DATABASE ${quotePgIdentifier(database)} TEMPLATE ${quotePgIdentifier(
        templateDatabaseName,
      )}`,
    );
  } catch (e: any) {
    if (e?.message?.includes('does not exist')) {
      throw new Error(
        `template database '${templateDatabaseName}' is missing. Run packages/realm-server/tests/scripts/prepare-test-pg.sh first.`,
        { cause: e },
      );
    }
    throw e;
  } finally {
    await client.end();
  }
  await startJobIdsAboveEarlierDatabases(database);
}

// The job ids test databases hand out start at this floor. Ids below it are
// free for a test to give a pass that has no `jobs` row, and never meet an id
// the table hands out.
export const TEST_DATABASE_JOB_ID_BASE = 100_000_000;
// Each test database's job ids start this far above the previous database's.
// A database that hands out more is reported when it is dropped (see
// `reportJobIdsPastRange`).
export const JOB_IDS_PER_TEST_DATABASE = 10_000;
// `jobs.id` is a 4-byte serial.
const MAX_JOB_ID = 2 ** 31 - 1;
let nextTestDatabaseJobIdFloor = TEST_DATABASE_JOB_ID_BASE;
// The floor each test database's job ids start at, by database name.
const testDatabaseJobIdFloors = new Map<string, number>();

// A job id names one job for as long as the prerender server runs, as it does
// in a deployment, where one database hands out every id. The test process
// shares one prerender server across every database it creates, and its tab
// keeps state keyed by the job a render is for: the realm routes an HTML
// visit read, and the store's caches for the render's scope. Two databases
// copied from one template would otherwise hand out the same ids, and a
// render for a job in one database would find state a job with the same id
// in an earlier database left on the tab: in a realm at the same URL, the
// routes that realm had.
async function startJobIdsAboveEarlierDatabases(
  databaseName: string,
): Promise<void> {
  let floor = nextTestDatabaseJobIdFloor;
  if (floor + JOB_IDS_PER_TEST_DATABASE > MAX_JOB_ID) {
    throw new Error(
      `test database ${databaseName} has no job ids left to start at: the next range starts at ${floor}, each test database's range is ${JOB_IDS_PER_TEST_DATABASE} ids, and jobs.id ends at ${MAX_JOB_ID}`,
    );
  }
  nextTestDatabaseJobIdFloor += JOB_IDS_PER_TEST_DATABASE;
  testDatabaseJobIdFloors.set(databaseName, floor);
  let client = new PgClient({
    ...pgAdminConnectionConfig(),
    database: databaseName,
  });
  try {
    await client.connect();
    let {
      rows: [{ next_id }],
    } = await client.query<{ next_id: string }>(
      `SELECT setval(
         pg_get_serial_sequence('jobs', 'id'),
         GREATEST((SELECT COALESCE(MAX(id), 0) FROM jobs), $1::bigint)
       ) + 1 AS next_id`,
      [floor],
    );
    if (Number(next_id) > floor + 1) {
      // A template whose jobs reach past the floor this copy was given. The
      // next database's ids start past the ids this copy hands out.
      nextTestDatabaseJobIdFloor = Math.max(
        nextTestDatabaseJobIdFloor,
        Number(next_id) + JOB_IDS_PER_TEST_DATABASE,
      );
      console.warn(
        `test database ${databaseName} starts its job ids at ${next_id}, above its floor ${floor}`,
      );
    }
  } finally {
    await client.end();
  }
}

// Reports a test database that handed out job ids past its range, into the
// range of the database after it, whose jobs can then meet its jobs' ids on
// the prerender tab. Called before the database is dropped.
async function reportJobIdsPastRange(databaseName: string): Promise<void> {
  let floor = testDatabaseJobIdFloors.get(databaseName);
  testDatabaseJobIdFloors.delete(databaseName);
  if (floor === undefined) {
    return;
  }
  let client = new PgClient({
    ...pgAdminConnectionConfig(),
    database: databaseName,
  });
  try {
    await client.connect();
    let {
      rows: [{ max_id }],
    } = await client.query<{ max_id: string | null }>(
      `SELECT MAX(id) AS max_id FROM jobs`,
    );
    if (Number(max_id ?? 0) >= floor + JOB_IDS_PER_TEST_DATABASE) {
      console.warn(
        `test database ${databaseName} handed out job ids up to ${max_id}, past its range ${floor}-${
          floor + JOB_IDS_PER_TEST_DATABASE - 1
        }; raise JOB_IDS_PER_TEST_DATABASE`,
      );
    }
  } finally {
    await client.end();
  }
}

export async function cloneTestDBFromMigratedTemplate(): Promise<void> {
  await cloneTestDBFromTemplate(migratedTestDatabaseTemplate);
}

// The database each adapter from createTestPgAdapter was given.
const testDatabaseNames = new WeakMap<PgAdapter, string>();

export async function createTestPgAdapter(options?: {
  templateDatabase?: string;
  databaseName?: string;
}): Promise<PgAdapter> {
  let databaseName = options?.databaseName ?? process.env.PGDATABASE;
  if (!databaseName) {
    throw new Error(
      'PGDATABASE must be set before creating a test adapter (call prepareTestDB())',
    );
  }
  await cloneTestDBFromTemplate(
    options?.templateDatabase ?? migratedTestDatabaseTemplate,
    databaseName,
  );
  let adapter = await withPgDatabaseEnv(
    databaseName,
    async () => new PgAdapter(),
  );
  testDatabaseNames.set(adapter, databaseName);
  return adapter;
}

// Closes an adapter from createTestPgAdapter and drops the database it was
// given (see dropTestDatabase). Any other adapter opened on that database is
// disconnected, so close those first.
export async function closeTestPgAdapter(adapter: PgAdapter): Promise<void> {
  if (!adapter.isClosed) {
    await adapter.close();
  }
  let databaseName = testDatabaseNames.get(adapter);
  if (databaseName) {
    await dropTestDatabase(databaseName);
  }
}

// Wait for a freshly bound listener and surface a bind failure (EADDRINUSE
// from a fixture whose port is still draining) as a rejected setup step.
// Without a listener for the 'error' event, node re-throws it from the event
// emitter and takes the whole test process down with it. The bind itself has
// already been requested by RealmServer.listen(); its error, if any, arrives
// on a later tick, so attaching here is not too late.
export async function awaitListening(server: Server): Promise<Server> {
  if (server.listening) {
    return server;
  }
  await new Promise<void>((resolve, reject) => {
    let onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    let onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
  });
  return server;
}

export async function closeServer(server: Server) {
  if (!server) {
    return;
  }
  // Capture the listening address before close() so we can poll the OS until
  // the port is fully unbound. node's `server.close(cb)` only waits for the
  // listener to stop accepting new connections — under load, the kernel can
  // hold the port in TIME_WAIT briefly and the next bind() races into
  // EADDRINUSE.
  let address = server.address();
  let host: string | undefined;
  let port: number | undefined;
  if (address && typeof address === 'object') {
    host = address.address;
    port = address.port;
  }

  // Force-close idle keep-alive sockets so server.close() resolves promptly.
  // Without this, a lingering connection from the host page (puppeteer fetching
  // from the realm server) can hold the port bound long after the test moves
  // on, causing EADDRINUSE when the next test tries to re-bind. http.Server
  // exposes these methods; Http2SecureServer does not — cast to widen at this
  // call site and let the optional chain swallow the missing case.
  (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
  (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((r) => server.close(() => r()));

  if (host && typeof port === 'number' && port > 0) {
    await awaitPortRelease(host, port);
  }
}

/**
 * Poll a TCP port on `host` until a fresh connect() is refused (i.e. nothing
 * is LISTENing there anymore). Used after `server.close()` returns to give
 * the kernel a chance to fully release the bind slot before the next fixture
 * tries to listen on the same port.
 *
 * Resolves on first refusal. Logs a clear diagnostic on timeout so the next
 * failure points to the leaked port rather than the downstream EADDRINUSE.
 */
export async function awaitPortRelease(
  host: string,
  port: number,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  let timeoutMs = options.timeoutMs ?? 2000;
  let intervalMs = options.intervalMs ?? 25;
  // Map the wildcard bind address back to a connectable loopback address.
  // Server.address() reports `::` for IPv6-any, `0.0.0.0` for IPv4-any —
  // neither is a valid connect target. Probe in the same address family the
  // listener was bound to: if we map `::` to `127.0.0.1` and the system has
  // IPv6-only binding behavior, the IPv4 probe gets ECONNREFUSED while the
  // original IPv6 listener is still bound, falsely reporting release.
  let connectHost = host;
  if (host === '::') {
    connectHost = '::1';
  } else if (host === '0.0.0.0') {
    connectHost = '127.0.0.1';
  }

  let started = Date.now();
  while (Date.now() - started < timeoutMs) {
    let stillListening = await new Promise<boolean>((resolve) => {
      let socket = new NetSocket();
      let settled = false;
      let done = (listening: boolean) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(listening);
      };
      socket.setTimeout(Math.max(50, intervalMs * 2));
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(true));
      socket.once('error', () => {
        // ECONNREFUSED is the expected signal that the port is fully released.
        // Anything else (host unreachable, etc.) we also treat as released —
        // we're not the right place to diagnose upstream network errors and
        // a non-listening socket is a non-listening socket.
        done(false);
      });
      socket.connect(port, connectHost);
    });

    if (!stillListening) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  console.warn(
    `awaitPortRelease: ${connectHost}:${port} still appears bound after ${timeoutMs}ms; ` +
      `the next fixture binding this port will likely EADDRINUSE.`,
  );
}

export function trackServer(server: Server): Server {
  trackedServers.add(server);
  server.once('close', () => trackedServers.delete(server));
  return server;
}

export async function closeTrackedServers(): Promise<void> {
  let servers = [...trackedServers].filter((server) => server.listening);
  await Promise.all(servers.map((server) => closeServer(server)));
}

export function trackPrerenderer(prerenderer: TestPrerenderer): void {
  trackedPrerenderers.add(prerenderer);
}

export function getPrerendererForTesting(options: {
  serverURL: string;
  maxPages?: number;
}): TestPrerenderer {
  let prerenderer =
    options.maxPages === undefined
      ? new LocalPrerenderer(options)
      : withEnvUnset(PRERENDER_POOL_CAPACITY_OVERRIDE_ENV_KEYS, () => {
          return new LocalPrerenderer(options);
        });
  trackPrerenderer(prerenderer);
  return prerenderer;
}

export async function stopTrackedPrerenderers(): Promise<void> {
  let prerenderers = [...trackedPrerenderers];
  trackedPrerenderers.clear();
  await Promise.all(
    prerenderers.map(async (prerenderer) => {
      try {
        await prerenderer.stop();
      } catch {
        // best-effort cleanup
      }
    }),
  );
}

export async function closeTrackedDbAdapters(): Promise<void> {
  let adapters = [...trackedDbAdapters];
  trackedDbAdapters.clear();
  for (let adapter of adapters) {
    if (!adapter.isClosed) {
      try {
        await adapter.close();
      } catch {
        // best-effort cleanup
      }
    }
  }
}

export async function destroyTrackedQueuePublishers(): Promise<void> {
  let publishers = [...trackedQueuePublishers];
  trackedQueuePublishers.clear();
  for (let publisher of publishers) {
    try {
      await publisher.destroy();
    } catch {
      // best-effort cleanup
    }
  }
}

export async function destroyTrackedQueueRunners(): Promise<void> {
  let runners = [...trackedQueueRunners];
  trackedQueueRunners.clear();
  for (let runner of runners) {
    try {
      await runner.destroy();
    } catch {
      // best-effort cleanup
    }
  }
}

async function waitForQueueIdle(
  databaseName: string,
  // Generous: a template build's queue drains the realm's whole-realm
  // prerender_html job (every card's HTML) after the index job resolves.
  timeout = 300000,
): Promise<void> {
  await waitUntil(
    async () => {
      let client = new PgClient({
        ...pgAdminConnectionConfig(),
        database: databaseName,
      });
      try {
        await client.connect();
        // A rejected job means the template would snapshot with silently
        // missing data (e.g. absent HTML) and surface later as confusing
        // failures in unrelated tests — fail here, loudly and immediately.
        let { rows: rejected } = await client.query<{
          id: number;
          job_type: string;
        }>(`SELECT id, job_type FROM jobs WHERE status = 'rejected'`);
        if (rejected.length > 0) {
          throw new Error(
            `job(s) rejected while waiting for queue to become idle: ${rejected
              .map((row) => `${row.job_type}#${row.id}`)
              .join(', ')}`,
          );
        }
        let {
          rows: [{ count: unfulfilledJobs }],
        } = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM jobs WHERE status = 'unfulfilled'`,
        );
        let {
          rows: [{ count: activeReservations }],
        } = await client.query<{ count: number }>(
          `SELECT COUNT(*)::int AS count FROM job_reservations WHERE completed_at IS NULL`,
        );
        return unfulfilledJobs === 0 && activeReservations === 0;
      } finally {
        await client.end();
      }
    },
    {
      timeout,
      interval: 50,
      timeoutMessage: 'waiting for queue to become idle',
    },
  );
}

// Pure diagnostics — never changes behavior. `_types` (and any reader of the
// precomputed `realm_meta`) returns instances from the `realm_meta` row whose
// `generation` equals `realm_generations.current_generation`. An empty result has
// three distinguishable causes, and this dump tells them apart in the CI log
// without needing another iteration:
//   1. The from-scratch index produced no instance rows at all
//      (boxel_index.instances = 0).
//   2. Instances were indexed but their `types` couldn't be resolved (a render
//      or module fetch failed) — `#fetchTypeSummary` requires `types->>0`, so
//      those rows silently drop out of `realm_meta` (null_types > 0).
//   3. No `realm_meta` row matches `current_generation` (a version mismatch —
//      e.g. a from-scratch reset left only orphan rows), so the JOIN is empty
//      even though instances exist (matched = NONE while instances > 0).
// Logged unconditionally as a one-liner; degraded/error instance rows are
// dumped only when something looks off. Every file row a file read cannot see
// (tombstoned, or errored in either channel) is listed on every call,
// including rows a fixture errors on purpose (see `logUnreadableFileRows`).
// Wrapped so a diagnostics failure can never affect a test result.
export async function logRealmIndexDiagnostics(
  dbAdapter: PgAdapter,
  realmURL: string,
  label: string,
): Promise<void> {
  try {
    let [versionRow] = await dbAdapter.execute(
      `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
      { bind: [realmURL] },
    );
    let currentVersion = versionRow?.current_generation ?? null;

    let metaRows = await dbAdapter.execute(
      `SELECT generation,
              COALESCE(jsonb_array_length(value->'instances'), -1) AS instances,
              COALESCE(jsonb_array_length(value->'files'), -1) AS files
       FROM realm_meta WHERE realm_url = $1 ORDER BY generation`,
      { bind: [realmURL] },
    );

    let [counts] = await dbAdapter.execute(
      `SELECT
         COUNT(*) FILTER (WHERE type = 'instance' AND (is_deleted IS NULL OR is_deleted = false)) AS instances,
         COUNT(*) FILTER (WHERE type = 'instance' AND types IS NULL AND (is_deleted IS NULL OR is_deleted = false)) AS null_types,
         COUNT(*) FILTER (WHERE type = 'instance' AND has_error = true AND (is_deleted IS NULL OR is_deleted = false)) AS errored
       FROM boxel_index WHERE realm_url = $1`,
      { bind: [realmURL] },
    );

    let metaSummary =
      metaRows
        .map(
          (r) => `v${r.generation}{instances:${r.instances},files:${r.files}}`,
        )
        .join(', ') || '(none)';
    let matched = metaRows.find((r) => r.generation === currentVersion);
    let nullTypes = Number(counts?.null_types ?? 0);
    let errored = Number(counts?.errored ?? 0);

    console.log(
      `[realm-index-diag ${label}] realm=${realmURL} current_generation=${currentVersion} ` +
        `realm_meta=[${metaSummary}] ` +
        `matched=${matched ? `instances:${matched.instances}` : 'NONE(version-mismatch)'} ` +
        `boxel_index.instances=${counts?.instances ?? '?'} null_types=${nullTypes} errored=${errored}`,
    );

    if (
      !matched ||
      Number(matched.instances) <= 0 ||
      nullTypes > 0 ||
      errored > 0
    ) {
      let badRows = await dbAdapter.execute(
        `SELECT url, has_error, error_doc->>'message' AS message
         FROM boxel_index
         WHERE realm_url = $1 AND type = 'instance'
           AND (types IS NULL OR has_error = true)
           AND (is_deleted IS NULL OR is_deleted = false)
         ORDER BY url
         LIMIT 25`,
        { bind: [realmURL] },
      );
      for (let r of badRows) {
        console.log(
          `[realm-index-diag ${label}]   instance ${r.url} has_error=${r.has_error} ` +
            `error_doc.message=${r.message ?? 'none'}`,
        );
      }
    }

    await logUnreadableFileRows(dbAdapter, realmURL, label);
  } catch (e) {
    console.log(
      `[realm-index-diag ${label}] failed to gather diagnostics for ${realmURL}: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// A file row that a file read (`getFile`, file search, a file-meta GET) cannot
// see, while a raw `SELECT ... FROM boxel_index` still finds it. Those reads
// skip a row that is tombstoned, that carries an index error, or whose
// `prerendered_html` row holds a render error at or above the index row's
// generation. A raw-SQL assertion passing beside a failing file read points
// at one of these three, and this dump names which. For a render error it
// also says whether the render request itself failed (`visitRequestFailure`,
// a row the reconcile sweep retries) or the render returned an error verdict
// (which stands), and when the row was rendered. Pure diagnostics: wrapped so
// it can never affect a test result.
export async function logUnreadableFileRows(
  dbAdapter: DBAdapter,
  realmURL: string,
  label: string,
): Promise<void> {
  try {
    let rows = await dbAdapter.execute(
      `SELECT i.url, i.generation, i.is_deleted, i.has_error,
              i.error_doc->>'message' AS index_error,
              ph.generation AS render_generation,
              ph.error_doc->>'message' AS render_error,
              ph.error_doc->>'status' AS render_status,
              ph.error_doc->>'visitRequestFailure' AS visit_request_failure,
              ph.rendered_at,
              left(ph.error_doc->>'stack', 800) AS render_stack,
              left(ph.diagnostics::text, 1000) AS render_diagnostics
       FROM boxel_index i
       LEFT JOIN prerendered_html ph
         ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type
       WHERE i.realm_url = $1 AND i.type = 'file'
         AND (i.is_deleted = true
              OR i.has_error = true
              OR (ph.error_doc IS NOT NULL AND ph.generation >= i.generation))
       ORDER BY i.url
       LIMIT 25`,
      { bind: [realmURL] },
    );
    // Each row stays on one prefixed line, so a grep on the prefix keeps every
    // field: free text that can span lines (error messages, the stack) is
    // JSON-encoded, and the stack, the only truncated field, goes last.
    let text = (value: unknown) =>
      value == null ? 'none' : JSON.stringify(String(value));
    for (let r of rows) {
      console.log(
        `[realm-index-diag ${label}]   file ${r.url} generation=${r.generation} ` +
          `is_deleted=${r.is_deleted} has_error=${r.has_error} ` +
          `index_error=${text(r.index_error)} ` +
          `render_generation=${r.render_generation ?? 'none'} ` +
          `render_error=${text(r.render_error)} ` +
          `render_status=${r.render_status ?? 'none'} ` +
          `visit_request_failure=${r.visit_request_failure ?? 'false'} ` +
          `rendered_at=${
            r.rendered_at != null
              ? new Date(Number(r.rendered_at)).toISOString()
              : 'none'
          } ` +
          `render_diagnostics=${r.render_diagnostics ?? 'none'} ` +
          `render_stack=${text(r.render_stack)}`,
      );
    }
  } catch (e) {
    console.log(
      `[realm-index-diag ${label}] failed to gather file-row diagnostics for ${realmURL}: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

interface CachedPermissionedRealmTemplateEntry {
  ready: Promise<void>;
}

const permissionedRealmTemplateCache = new Map<
  string,
  CachedPermissionedRealmTemplateEntry
>();
const permissionedRealmTemplateNamePrefix = `rs_tpl_${process.pid}_`;
const permissionedRealmBuilderDbNamePrefix = `rs_bld_${process.pid}_`;
const prerendererCacheIds = new WeakMap<object, number>();
let nextPrerendererCacheId = 1;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  let record = value as Record<string, unknown>;
  let keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`;
}

function hashCacheKeyPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function templateDatabaseNameForCacheKey(cacheKey: string): string {
  return `${permissionedRealmTemplateNamePrefix}${cacheKey.slice(0, 24)}`;
}

function builderDatabaseNameForCacheKey(cacheKey: string): string {
  return `${permissionedRealmBuilderDbNamePrefix}${cacheKey.slice(0, 24)}`;
}

function prerendererCacheKeyPart(prerenderer?: Prerenderer): string | null {
  if (!prerenderer) {
    return null;
  }
  let key = prerenderer as unknown as object;
  let id = prerendererCacheIds.get(key);
  if (!id) {
    id = nextPrerendererCacheId++;
    prerendererCacheIds.set(key, id);
  }
  return `injected:${id}`;
}

const testPrerenderURL = `http://${testPrerenderHost}:${testPrerenderPort}`;

async function startTestPrerenderServer(): Promise<string> {
  if (prerenderServer?.listening) {
    return testPrerenderURL;
  }
  if (prerenderServerStart) {
    await prerenderServerStart;
    return testPrerenderURL;
  }
  let server = createPrerenderHttpServer({
    maxPages: 1,
    fatalExitOnUncaught: false, // tests share the qunit process; see CS-10813
    // The suite reaches this server directly through
    // createRemotePrerenderer(url). Registering it would let a machine-wide
    // prerender manager route other stacks' index passes to it, rendering
    // them with this process's host bundle and sharing its single page.
    registerWithManager: false,
  });
  prerenderServer = server;
  trackServer(server);
  prerenderServerStart = new Promise<void>((resolve, reject) => {
    let onError = (error: Error) => {
      server.off('error', onError);
      prerenderServer = undefined;
      prerenderServerStart = undefined;
      if (server.listening) {
        server.close(() => reject(error));
      } else {
        reject(error);
      }
    };
    server.once('error', onError);
    server.listen(testPrerenderPort, testPrerenderHost, () => {
      server.off('error', onError);
      prerenderServerStart = undefined;
      resolve();
    });
  });
  await prerenderServerStart;
  return testPrerenderURL;
}

export async function stopTestPrerenderServer() {
  if (prerenderServer && prerenderServer.listening) {
    if (hasStopPrerenderer(prerenderServer)) {
      await prerenderServer.__stopPrerenderer?.();
    }
    await closeServer(prerenderServer);
  }
  prerenderServer = undefined;
  prerenderServerStart = undefined;
}

type StoppablePrerenderServer = Server & {
  __stopPrerenderer?: () => Promise<void>;
};

function hasStopPrerenderer(
  server: Server,
): server is StoppablePrerenderServer {
  return (
    typeof (server as StoppablePrerenderServer).__stopPrerenderer === 'function'
  );
}

export async function getTestPrerenderer(): Promise<Prerenderer> {
  let url = await startTestPrerenderServer();
  return createRemotePrerenderer(url);
}

type BeforeAfterCallback = (
  dbAdapter: PgAdapter,
  publisher: QueuePublisher,
  runner: QueueRunner,
) => Promise<void>;

type TestDatabaseTemplateProvider = string | (() => string | undefined);

// Installs the local development keyring for each test, as realm-server
// startup installs its keyring, for tests whose requests seal or open a
// stored secret.
export function setupSecretsKeyring(hooks: NestedHooks) {
  hooks.beforeEach(async function () {
    installSecretsKeyring(await new LocalKeyProvider().loadDataKeys());
  });
  hooks.afterEach(function () {
    resetSecretsAtRest();
  });
}

// Adds proxy endpoints as the application writes them, each key sealed under
// the installed keyring.
export async function insertProxyEndpoints(
  dbAdapter: PgAdapter,
  endpoints: ProxyEndpoint[],
): Promise<void> {
  for (let endpoint of endpoints) {
    await saveProxyEndpoint(dbAdapter, endpoint);
  }
}

// Adds an incoming webhook as the application writes it, its signing secret
// sealed under the installed keyring.
export async function insertIncomingWebhookRow(
  dbAdapter: PgAdapter,
  {
    id = uuidv4(),
    username,
    webhookPath,
    verificationType = 'HMAC_SHA256_HEADER',
    verificationConfig = { header: 'X-Hub-Signature-256', encoding: 'hex' },
    signingSecret,
  }: {
    id?: string;
    username: string;
    webhookPath: string;
    verificationType?: string;
    verificationConfig?: Record<string, unknown>;
    signingSecret: string;
  },
): Promise<string> {
  let sealed = secretsKeyring().seal(
    signingSecret,
    incomingWebhookSecretBinding({ id, username }),
  );
  await dbAdapter.execute(
    `INSERT INTO incoming_webhooks (
       id, username, webhook_path, verification_type, verification_config,
       signing_secret_ciphertext, signing_secret_nonce, signing_secret_tag,
       signing_secret_key_id, signing_secret_created_at, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, decode($6, 'base64'), decode($7, 'base64'),
       decode($8, 'base64'), $9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP,
       CURRENT_TIMESTAMP
     )`,
    {
      bind: [
        id,
        username,
        webhookPath,
        verificationType,
        JSON.stringify(verificationConfig),
        ...sealedColumnBindings(sealed),
      ],
    },
  );
  return id;
}

export function setupDB(
  hooks: NestedHooks,
  args: {
    before?: BeforeAfterCallback;
    after?: BeforeAfterCallback;
    beforeEach?: BeforeAfterCallback;
    afterEach?: BeforeAfterCallback;
    templateDatabase?: TestDatabaseTemplateProvider;
  } = {},
) {
  let dbAdapter: PgAdapter | undefined;
  let publisher: QueuePublisher | undefined;
  let runner: QueueRunner | undefined;
  let databaseName: string | undefined;

  const runBeforeHook = async () => {
    prepareTestDB();
    databaseName = process.env.PGDATABASE;
    let templateDatabase: string | undefined;
    if (typeof args.templateDatabase === 'function') {
      templateDatabase = args.templateDatabase();
      // A provider names its template once the module's `before` hook has
      // built it. QUnit times out each hook on its own and then runs the
      // next one, so a build that failed or overran its `before` hook reaches
      // here with no name. Cloning the plain migrated database instead would
      // index every realm from scratch inside this hook and fail as a second,
      // misleading timeout.
      if (!templateDatabase) {
        throw new Error(
          'the template database was not built; see the failure of this module’s `before` hook',
        );
      }
    } else {
      templateDatabase = args.templateDatabase;
    }
    dbAdapter = await createTestPgAdapter({
      templateDatabase,
    });
    trackedDbAdapters.add(dbAdapter);
    publisher = new PgQueuePublisher(dbAdapter);
    trackedQueuePublishers.add(publisher);
    runner = new PgQueueRunner({ adapter: dbAdapter, workerId: 'test-worker' });
    trackedQueueRunners.add(runner);
  };

  const runAfterHook = async () => {
    // Snapshot and clear closure refs up front so that, regardless of
    // how cleanup goes, the next test's beforeEach starts from a clean
    // slate. A partial-setup beforeEach (e.g. the create-DB step throws
    // after the previous test already closed its adapter) used to
    // cascade into "Called end on pool more than once" when the next
    // afterEach ran against stale closure state.
    let p = publisher;
    let r = runner;
    let a = dbAdapter;
    let d = databaseName;
    publisher = undefined;
    runner = undefined;
    dbAdapter = undefined;
    databaseName = undefined;

    // Each resource's cleanup is independent — a failure in one must
    // not skip the others. Matches the best-effort pattern used by
    // closeTrackedDbAdapters / destroyTrackedQueuePublishers / etc.
    if (p) {
      trackedQueuePublishers.delete(p);
      try {
        await p.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (r) {
      trackedQueueRunners.delete(r);
      try {
        await r.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (a) {
      trackedDbAdapters.delete(a);
      if (!a.isClosed) {
        try {
          await a.close();
        } catch {
          // best-effort cleanup
        }
      }
    }
    if (d) {
      await dropTestDatabase(d);
    }
  };

  // we need to pair before/after and beforeEach/afterEach. within this setup
  // function we can't mix before/after with beforeEach/afterEach as that will
  // result in an unbalanced DB lifecycle (e.g. creating a DB in the before hook and
  // destroying in the afterEach hook)
  if (args.before) {
    if (args.beforeEach || args.afterEach) {
      throw new Error(
        `cannot pair a "before" hook with a "beforeEach" or "afterEach" hook in setupDB--the DB setup must be balanced, you can either create a new DB in "before" or in "beforeEach" but not both`,
      );
    }
    hooks.before(async function () {
      await runBeforeHook();
      await args.before!(dbAdapter!, publisher!, runner!);
    });

    hooks.after(async function () {
      if (dbAdapter && publisher && runner) {
        await args.after?.(dbAdapter, publisher, runner);
      }
      await runAfterHook();
    });
  }

  if (args.beforeEach) {
    if (args.before || args.after) {
      throw new Error(
        `cannot pair a "beforeEach" hook with a "before" or "after" hook in setupDB--the DB setup must be balanced, you can either create a new DB in "before" or in "beforeEach" but not both`,
      );
    }
    hooks.beforeEach(async function () {
      await runBeforeHook();
      await args.beforeEach!(dbAdapter!, publisher!, runner!);
    });

    hooks.afterEach(async function () {
      if (dbAdapter && publisher && runner) {
        await args.afterEach?.(dbAdapter, publisher, runner);
      }
      await runAfterHook();
    });
  }
}

export async function getIndexHTML() {
  let url =
    process.env.HOST_URL ??
    (isEnvironmentMode() ? serviceURL('host') : 'http://localhost:4200/');
  let request = await fetch(url);
  return await request.text();
}

export async function createRealm({
  dir,
  definitionLookup,
  fileSystem = {},
  realmURL = testRealm,
  permissions = { '*': ['read'] },
  virtualNetwork,
  runner,
  publisher,
  dbAdapter,
  withWorker,
  prerenderer: providedPrerenderer,
  enableFileWatcher = false,
  cardSizeLimitBytes,
  fileSizeLimitBytes,
  audioSizeLimitBytes,
  videoSizeLimitBytes,
  transpileCoordinator,
  transpilerIdentity,
  moduleCompiler,
  fullIndexOnStartup,
  skipBootIndex,
  skipPrerenderHtml,
  mediaCacheAdapter,
  captureSyncWaitMs,
  readIndexDrainBudgetMs,
  linkShapePolicy,
  cardDocumentCache = new CardDocumentCache(),
  realmFor,
  oauth,
  policyPointerOf,
  published,
  history,
}: {
  dir: string;
  definitionLookup: DefinitionLookup;
  fileSystem?: Record<string, string | LooseSingleCardDocument>;
  realmURL?: string;
  permissions?: RealmPermissions;
  virtualNetwork: VirtualNetwork;
  matrixConfig?: MatrixConfig;
  publisher: QueuePublisher;
  runner?: QueueRunner;
  dbAdapter: PgAdapter;
  deferStartUp?: true;
  prerenderer?: Prerenderer;
  enableFileWatcher?: boolean;
  cardSizeLimitBytes?: number;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
  // CS-11030: optional cross-process transpile coordinator. Tests that
  // simulate two peer realms need each peer to hold its own coordinator
  // pointing at the same dbAdapter so the advisory-lock + NOTIFY plumbing
  // is the only thing serializing them — that's the behavior we want to
  // exercise.
  transpileCoordinator?: PopulateCoordinator;
  // Forwarded to the Realm constructor's `transpilerIdentity` option, so a
  // test can mount the same realm as two installations would.
  transpilerIdentity?: string;
  // Forwarded to the Realm constructor's `moduleCompiler` option, such as a
  // `ModuleCompilePool`'s. Absent, the realm compiles on the calling thread.
  moduleCompiler?: ModuleCompiler;
  // Forwarded to the Realm constructor's `fullIndexOnStartup` option so
  // tests can exercise the bootstrap-realm code path in `Realm.#startup`
  // (the kind='bootstrap' branch that triggers the CS-11245 broadcast).
  // Production sets this via `resolveFullIndexOnStartup`; tests opt in
  // explicitly because `createRealm` has no realm-registry row to read.
  fullIndexOnStartup?: true;
  // Forwarded to the Realm constructor's `skipBootIndex` option: the realm
  // mounts and serves without indexing, as the dev realm server's realms do on
  // the realm-server test stack, which starts it with
  // `REALM_SERVER_SKIP_BOOT_INDEX=true`.
  skipBootIndex?: true;
  // Lists this realm in the `skipPrerenderHtmlRealms` of the worker started
  // with `withWorker`, as the worker's `--skipPrerenderHtmlRealm` flag does:
  // a from-scratch index of the realm spawns no `prerender_html` job, so that
  // pass writes no `prerendered_html` rows and runs no module pre-warm. An
  // incremental pass, such as one after a write, still spawns one. The worker
  // registers its handlers on `runner`, and a runner keeps the handlers of
  // the last worker started on it, so when several realms share one runner
  // only the last `createRealm` call's setting applies.
  skipPrerenderHtml?: true;
  // Forwarded to the Realm constructor's `published` option. Production sets
  // it from the realm's registry row; a test realm has none to read it from.
  published?: true;
  // Forwarded to the Realm constructor's `history` option: the change journal
  // the realm's writes append to. Absent, the realm records no history.
  history?: RealmHistory;
  // if you are creating a realm  to test it directly without a server, you can
  // also specify `withWorker: true` to also include a worker with your realm
  withWorker?: true;
  // MediaCache object store for the realm's `_capture/` route; absent
  // means every capture request serves as an uncaptured miss.
  mediaCacheAdapter?: MediaCacheAdapter;
  // Shrinks the `_capture/` route's on-demand sync-wait budget so tests
  // can exercise the 503 + Retry-After path without holding real time.
  captureSyncWaitMs?: number;
  // Shrinks the card read endpoints' read-your-writes indexing-drain budget
  // so tests can exercise the bounded-wait path without holding real time.
  readIndexDrainBudgetMs?: number;
  // Decides this realm's link shape. A fixture has no admission gate to read a
  // load reading from, so it either pins a shape (`LinkShapePolicy.pinned`) or
  // supplies a policy over a reading the test itself drives. Absent, every
  // live read carries its closure.
  linkShapePolicy?: LinkShapePolicy;
  // The card+json response cache. Defaults to one per created realm, so the
  // suite exercises the same read path production runs; pass a configured
  // instance to read its stats, or `ttlMs: 0` to keep coalescing while
  // disabling retention.
  cardDocumentCache?: CardDocumentCache;
  // The other realms the realm can reach, for an explain on its policy card
  // that asks about a target in one of them.
  // Forwarded to the Realm constructor's `oauth` option: the OAuth resource
  // whose tokens the realm accepts.
  oauth?: RealmOAuthResource;
  realmFor?: (url: URL) => Promise<ServedRealm | undefined>;
  // A realm's policy pointer, read without mounting it, for the audit of a
  // policy change.
  policyPointerOf?: PolicyPointerReader;
}): Promise<{ realm: Realm; adapter: RealmAdapter }> {
  await insertPermissions(dbAdapter, new URL(realmURL), permissions);

  for (let username of Object.keys(permissions)) {
    if (username !== '*') {
      await ensureTestUser(dbAdapter, username);
    }
  }

  for (let [filename, contents] of Object.entries(fileSystem)) {
    let path = join(dir, filename);
    ensureDirSync(dirname(path));
    if (typeof contents === 'string') {
      writeFileSync(path, contents);
    } else {
      writeJSONSync(path, contents);
    }
  }

  let adapter = new NodeAdapter(dir, enableFileWatcher);
  let worker: Worker | undefined;
  if (withWorker) {
    if (!runner) {
      throw new Error(`must provider a QueueRunner when using withWorker`);
    }
    let prerenderer = providedPrerenderer ?? (await getTestPrerenderer());
    worker = new Worker({
      indexWriter: new IndexWriter(dbAdapter),
      queue: runner,
      dbAdapter,
      queuePublisher: publisher,
      virtualNetwork,
      matrixURL: realmServerTestMatrix.url,
      matrixServerName: 'localhost',
      secretSeed: realmSecretSeed,
      realmServerMatrixUsername: testRealmServerMatrixUsername,
      prerenderer,
      createIndexVisitProducer: testIndexVisitProducer(),
      createPrerenderAuth: testCreatePrerenderAuth,
      createOAuthTabAuth: testCreateOAuthTabAuth,
      mintRunToken: buildMintRunToken(realmSecretSeed),
      automationAdmissionChecks: testAutomationAdmissionChecks,
      mediaCacheAdapter,
      meteredCharges: meteredChargesFor(dbAdapter, testPricing),
      ...(skipPrerenderHtml ? { skipPrerenderHtmlRealms: [realmURL] } : {}),
    });
  }
  let matrixClient = new MatrixClient({
    serverName: 'localhost',
    matrixURL: realmServerTestMatrix.url,
    username: realmServerTestMatrix.username,
    seed: realmSecretSeed,
  });
  let realm = new Realm(
    {
      url: realmURL,
      canonicalName: ri(virtualNetwork.unresolveURL(realmURL)),
      adapter,
      secretSeed: realmSecretSeed,
      virtualNetwork,
      dbAdapter,
      queue: publisher,
      matrixClient,
      realmServerURL: new URL(new URL(realmURL).origin).href,
      definitionLookup,
      cardSizeLimitBytes:
        cardSizeLimitBytes ??
        Number(
          process.env.CARD_SIZE_LIMIT_BYTES ?? DEFAULT_CARD_SIZE_LIMIT_BYTES,
        ),
      fileSizeLimitBytes:
        fileSizeLimitBytes ??
        Number(
          process.env.FILE_SIZE_LIMIT_BYTES ?? DEFAULT_FILE_SIZE_LIMIT_BYTES,
        ),
      audioSizeLimitBytes:
        audioSizeLimitBytes ??
        Number(
          process.env.AUDIO_SIZE_LIMIT_BYTES ?? DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
        ),
      videoSizeLimitBytes:
        videoSizeLimitBytes ??
        Number(
          process.env.VIDEO_SIZE_LIMIT_BYTES ?? DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
        ),
      transpileCoordinator,
      transpilerIdentity,
      ...(moduleCompiler ? { moduleCompiler } : {}),
      mediaCacheAdapter,
      cardDocumentCache,
      ...(history ? { history } : {}),
      connectEnabled: readConnectEnabled,
      ...(realmFor
        ? {
            realmFor,
            policyWriteAuditor: createPolicyWriteAuditor({
              dbAdapter,
              realmFor,
              virtualNetwork,
              ...(policyPointerOf ? { policyPointerOf } : {}),
            }),
          }
        : {}),
      callApi: createCallApiSender(dbAdapter),
      ...(oauth ? { oauth } : {}),
    },
    {
      ...(fullIndexOnStartup ? { fullIndexOnStartup: true as const } : {}),
      ...(skipBootIndex ? { skipBootIndex: true as const } : {}),
      ...(published ? { published: true as const } : {}),
      ...(captureSyncWaitMs !== undefined ? { captureSyncWaitMs } : {}),
      ...(linkShapePolicy ? { linkShapePolicy } : {}),
      ...(readIndexDrainBudgetMs !== undefined
        ? { readIndexDrainBudgetMs }
        : {}),
    },
  );
  if (worker) {
    virtualNetwork.mount(realm.handle);
    await worker.run();
  }
  return { realm, adapter };
}

// Defense-in-depth for test bootstraps that don't share `tests/index.ts`:
// strip the dev TLS env vars before any fixture realm-server is spun up.
// `env-vars.sh` exports these whenever the local mkcert cert exists, which
// is now the CI default (the init action provisions it). Without this
// delete, an in-process fixture would bind the HTTPS+HTTP/2 dispatcher
// on its random `127.0.0.1:444X` port and supertest / direct-fetch
// callers in tests that connect plain HTTP would get 308-redirected to
// `https://…`, breaking every assertion that expects `200`/`4xx`.
// The qunit-runner-driven realm-server tests already do this in their
// own `tests/index.ts`; this call covers callers like the boxel-cli and
// workspace-sync vitest suites that consume the helpers without that
// bootstrap.
function stripTlsEnvVars() {
  delete process.env.REALM_SERVER_TLS_CERT_FILE;
  delete process.env.REALM_SERVER_TLS_KEY_FILE;
}

export async function runTestRealmServer({
  testRealmDir,
  realmsRootPath,
  fileSystem,
  realmURL,
  virtualNetwork,
  publisher,
  runner,
  dbAdapter,
  matrixConfig,
  matrixURL,
  permissions = { '*': ['read'] },
  enableFileWatcher = false,
  cardSizeLimitBytes,
  fileSizeLimitBytes,
  audioSizeLimitBytes,
  videoSizeLimitBytes,
  domainsForPublishedRealms = {
    boxelSpace: 'localhost',
    boxelSite: 'localhost',
  },
  prerenderer: providedPrerenderer,
  mediaCacheAdapter,
  readIndexDrainBudgetMs,
  linkShapePolicy,
  secureOriginURL,
  googleSignIn,
  connectEnabled,
  hostURLCacheTTLMs,
  oauthProvider,
  oauthTestResources,
  oauthTestDocumentOrigins,
  mcpTestTools,
  mcpProbe,
  oauthNewClientLimit,
  oauthUnconnectedClientCap,
  oauthAuthorizationLimit,
  oauthTokenLimit,
  oauthDeviceCodeLimit,
  oauthLoopbackNetworkCheck,
  secureOriginAppOrigins,
  accountSwitcherEnabled,
  matrixModuleSecret,
  clientAddress,
  cardDocumentCache,
  published,
  history,
  matrixAdmin,
  moduleCompiler,
}: {
  testRealmDir: string;
  realmsRootPath: string;
  fileSystem?: Record<string, string | LooseSingleCardDocument>;
  realmURL: URL;
  permissions?: RealmPermissions;
  virtualNetwork: VirtualNetwork;
  publisher: QueuePublisher;
  runner: QueueRunner;
  dbAdapter: PgAdapter;
  matrixURL: URL;
  matrixConfig?: MatrixConfig;
  enableFileWatcher?: boolean;
  cardSizeLimitBytes?: number;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
  domainsForPublishedRealms?: {
    boxelSpace?: string;
    boxelSite?: string;
  };
  prerenderer?: Prerenderer;
  mediaCacheAdapter?: MediaCacheAdapter;
  readIndexDrainBudgetMs?: number;
  // Threaded to both the realm and the server this helper builds: the card
  // read path reads it off the realm, and the search fan-out reads it off the
  // server, so a test that sets it gets the setting on both legs.
  linkShapePolicy?: LinkShapePolicy;
  // The Synapse admin account the server uses; omit for the local default.
  matrixAdmin?: { username: string; password: string };
  // Compiles the test realm's modules; absent, on the calling thread.
  moduleCompiler?: ModuleCompiler;
  // Gives the server a secure origin (see `lib/secure-origin.ts`).
  secureOriginURL?: URL;
  googleSignIn?: ConstructorParameters<typeof RealmServer>[0]['googleSignIn'];
  // Turns Boxel Connect on (see `lib/boxel-connect.ts`).
  connectEnabled?: boolean;
  // How long the server trusts a cached host URL lookup (`HostURLResolver`).
  hostURLCacheTTLMs?: number;
  // Turns on the OAuth provider (see `lib/oauth-provider/`); needs
  // `secureOriginURL` too.
  oauthProvider?: ConstructorParameters<typeof RealmServer>[0]['oauthProvider'];
  // Resources added to the provider's registry for this test.
  oauthTestResources?: ConstructorParameters<
    typeof RealmServer
  >[0]['__testOnlyOAuthResources'];
  // Client ID metadata documents served from a stub: each `https://` origin
  // maps to the stub's plain HTTP origin.
  oauthTestDocumentOrigins?: ReadonlyMap<string, string>;
  // Tools added to the MCP server at `/mcp` for this test.
  mcpTestTools?: ConstructorParameters<
    typeof RealmServer
  >[0]['__testOnlyMcpTools'];
  // Serves the MCP probe at `/mcp` (`lib/mcp-probe.ts`).
  mcpProbe?: boolean;
  // The provider's limit on new clients; omit for the production default.
  oauthNewClientLimit?: ConstructorParameters<
    typeof RealmServer
  >[0]['oauthNewClientLimit'];
  // The provider's cap on never-connected clients; omit for the production
  // default.
  oauthUnconnectedClientCap?: number;
  // The provider's limit on starting a flow; omit for the production default.
  oauthAuthorizationLimit?: ConstructorParameters<
    typeof RealmServer
  >[0]['oauthAuthorizationLimit'];
  // The provider's limits on its token endpoint; omit for the production
  // default.
  oauthTokenLimit?: ConstructorParameters<
    typeof RealmServer
  >[0]['oauthTokenLimit'];
  // The provider's limit on entering a device sign-in's user code; omit for
  // the production default.
  oauthDeviceCodeLimit?: ConstructorParameters<
    typeof RealmServer
  >[0]['oauthDeviceCodeLimit'];
  // Whether a boxel-cli code exchange from another network is refused; omit
  // for the production default, `log`.
  oauthLoopbackNetworkCheck?: ConstructorParameters<
    typeof RealmServer
  >[0]['oauthLoopbackNetworkCheck'];
  // App origins listed for the secure origin, as `--secureOriginAppOrigin`.
  secureOriginAppOrigins?: string[];
  accountSwitcherEnabled?: boolean;
  matrixModuleSecret?: string;
  // How the server works out a caller's address. Omit for none in front of
  // it, which makes every supertest request the same loopback caller.
  clientAddress?: ConstructorParameters<typeof RealmServer>[0]['clientAddress'];
  // Inject a cache configured for the test; omit for the production default.
  cardDocumentCache?: CardDocumentCache;
  // Builds the realm as a published one (see `createRealm`).
  published?: true;
  // The change journal the realm's writes append to; absent, no history.
  history?: RealmHistory;
}) {
  stripTlsEnvVars();
  let prerenderer = providedPrerenderer ?? (await getTestPrerenderer());
  let definitionLookup = new CachingDefinitionLookup(
    dbAdapter,
    prerenderer,
    virtualNetwork,
    testCreatePrerenderAuth,
  );
  let worker = new Worker({
    indexWriter: new IndexWriter(dbAdapter),
    queue: runner,
    dbAdapter,
    queuePublisher: publisher,
    virtualNetwork,
    matrixURL,
    matrixServerName: 'localhost',
    secretSeed: realmSecretSeed,
    realmServerMatrixUsername: testRealmServerMatrixUsername,
    prerenderer,
    createIndexVisitProducer: testIndexVisitProducer(),
    createPrerenderAuth: testCreatePrerenderAuth,
    createOAuthTabAuth: testCreateOAuthTabAuth,
    mintRunToken: buildMintRunToken(realmSecretSeed),
    automationAdmissionChecks: testAutomationAdmissionChecks,
    // The indexing worker persists declared captures when a store is
    // configured — same wiring as the production worker child.
    mediaCacheAdapter,
    meteredCharges: meteredChargesFor(dbAdapter, testPricing),
  });
  await worker.run();
  // Built once the realm is, which is before the realm reaches another.
  let reconciler: RealmRegistryReconciler | undefined;
  let realms: Realm[] = [];
  let { realm: testRealm, adapter: testRealmAdapter } = await createRealm({
    dir: testRealmDir,
    fileSystem,
    realmURL: realmURL.href,
    permissions,
    virtualNetwork,
    matrixConfig,
    publisher,
    dbAdapter,
    enableFileWatcher,
    definitionLookup,
    cardSizeLimitBytes,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    mediaCacheAdapter,
    readIndexDrainBudgetMs,
    ...(linkShapePolicy ? { linkShapePolicy } : {}),
    ...(cardDocumentCache ? { cardDocumentCache } : {}),
    ...(published ? { published: true as const } : {}),
    ...(history ? { history } : {}),
    ...(moduleCompiler ? { moduleCompiler } : {}),
    // The realm is one of the Boxel API's controllers whenever the server
    // runs the OAuth provider, as in production.
    ...(oauthProvider
      ? {
          oauth: boxelApiForRealms(
            boxelApi(dbAdapter, {
              issuer: oauthIssuer(realmURL.origin),
              registry: buildRegistry(oauthIssuer(realmURL.origin)),
            }),
          ),
        }
      : {}),
    // Every realm this server serves, the ones `/_create-realm` makes
    // included, reached as the production server reaches them: found
    // without being mounted.
    realmFor: async (url) =>
      reconciler
        ? await findRealm(url, { realms, reconciler, dbAdapter })
        : undefined,
    // A realm's policy pointer, read without mounting it, for the audit of a
    // policy change, as the production server reads it.
    policyPointerOf: async (url) =>
      reconciler
        ? await realmPolicyPointer(url, {
            reconciler,
            realmsRootPath,
            virtualNetwork,
          })
        : undefined,
  });

  await testRealm.logInToMatrix();

  virtualNetwork.mount(testRealm.handle);
  realms.push(testRealm);
  let matrixClient = new MatrixClient({
    serverName: 'localhost',
    matrixURL: realmServerTestMatrix.url,
    username: realmServerTestMatrix.username,
    seed: realmSecretSeed,
  });

  reconciler = makeTestReconciler(dbAdapter, realms, {
    realmsRootPath,
    virtualNetwork,
    queue: publisher,
    matrixClient,
    serverURL: new URL(realmURL.origin),
    definitionLookup,
    enableFileWatcher,
    ...(history ? { history } : {}),
  });
  let testRealmServer = new RealmServer({
    realms,
    reconciler,
    virtualNetwork,
    matrixClient,
    automationAccountStanding: testAutomationAdmissionChecks.accountStanding,
    realmServerSecretSeed,
    realmSecretSeed,
    matrixRegistrationSecret,
    realmsRootPath,
    dbAdapter,
    queue: publisher,
    getIndexHTML,
    grafanaSecret,
    aiBotDelegationSecret,
    serverURL: new URL(realmURL.origin),
    assetsURL: new URL(`http://example.com/notional-assets-host/`),
    domainsForPublishedRealms,
    definitionLookup,
    prerenderer,
    // The server shares the realm's journal, as the production server shares
    // one with every realm it mounts, so a realm it creates appends its
    // `scan` event there, and its writes once it is mounted.
    ...(history ? { changeJournal: history.journal } : {}),
    ...(linkShapePolicy ? { linkShapePolicy } : {}),
    ...(secureOriginURL ? { secureOriginURL } : {}),
    ...(googleSignIn ? { googleSignIn } : {}),
    ...(connectEnabled ? { connectEnabled } : {}),
    ...(hostURLCacheTTLMs !== undefined ? { hostURLCacheTTLMs } : {}),
    ...(oauthProvider ? { oauthProvider } : {}),
    ...(oauthTestResources
      ? { __testOnlyOAuthResources: oauthTestResources }
      : {}),
    ...(oauthTestDocumentOrigins
      ? { __testOnlyOAuthDocumentOrigins: oauthTestDocumentOrigins }
      : {}),
    ...(mcpTestTools ? { __testOnlyMcpTools: mcpTestTools } : {}),
    ...(mcpProbe ? { mcpProbe } : {}),
    ...(oauthNewClientLimit ? { oauthNewClientLimit } : {}),
    ...(oauthUnconnectedClientCap ? { oauthUnconnectedClientCap } : {}),
    ...(oauthAuthorizationLimit ? { oauthAuthorizationLimit } : {}),
    ...(oauthTokenLimit ? { oauthTokenLimit } : {}),
    ...(oauthDeviceCodeLimit ? { oauthDeviceCodeLimit } : {}),
    ...(oauthLoopbackNetworkCheck ? { oauthLoopbackNetworkCheck } : {}),
    ...(secureOriginAppOrigins ? { secureOriginAppOrigins } : {}),
    ...(accountSwitcherEnabled ? { accountSwitcherEnabled } : {}),
    ...(matrixModuleSecret ? { matrixModuleSecret } : {}),
    ...(clientAddress ? { clientAddress } : {}),
    ...(matrixAdmin
      ? {
          matrixAdminUsername: matrixAdmin.username,
          matrixAdminPassword: matrixAdmin.password,
        }
      : {}),
  });
  let testRealmHttpServer = await awaitListening(
    testRealmServer.listen(parseInt(realmURL.port)),
  );
  trackServer(testRealmHttpServer);
  try {
    await testRealmServer.start();
  } catch (err) {
    // Close the http listener so the port is released — otherwise a throw
    // from start() leaves the listener bound, causing EADDRINUSE on the next
    // retry.
    try {
      await closeServer(testRealmHttpServer);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
  return {
    testRealmDir,
    testRealm,
    testRealmServer,
    testRealmHttpServer,
    testRealmAdapter,
    matrixClient,
    virtualNetwork,
    realms,
    reconciler,
  };
}

// Use when a single RealmServer instance must expose multiple realms
// (e.g. server endpoints that federate across realms like /_search).
export async function runTestRealmServerWithRealms({
  realmsRootPath,
  realms,
  virtualNetwork,
  publisher,
  runner,
  dbAdapter,
  matrixURL,
  enableFileWatcher = false,
  domainsForPublishedRealms = {
    boxelSpace: 'localhost',
    boxelSite: 'localhost',
  },
  prerenderer: providedPrerenderer,
  liveSearchCache,
  linkShapePolicy,
  mediaCacheAdapter,
  clientAddress,
  secureOriginURL,
  googleSignIn,
  oauthProvider,
  matrixModuleSecret,
  rewriteRealmFiles,
}: {
  realmsRootPath: string;
  realms: {
    realmURL: URL;
    fileSystem?: Record<string, string | LooseSingleCardDocument>;
    permissions?: RealmPermissions;
    matrixConfig?: MatrixConfig;
    // The change journal and history reader the realm's writes and history
    // operations use; absent, the realm records no history.
    history?: RealmHistory;
    // The most bytes a file the realm takes may hold; absent, the default.
    fileSizeLimitBytes?: number;
  }[];
  virtualNetwork: VirtualNetwork;
  publisher: QueuePublisher;
  runner: QueueRunner;
  dbAdapter: PgAdapter;
  matrixURL: URL;
  enableFileWatcher?: boolean;
  domainsForPublishedRealms?: {
    boxelSpace?: string;
    boxelSite?: string;
  };
  prerenderer?: Prerenderer;
  // Inject a cache configured for the test (e.g. `ttlMs: 0` to keep
  // coalescing but disable retention). Omit for the production default.
  liveSearchCache?: LiveSearchCache;
  // Decides how much of each result's link graph the federated search carries.
  // Omit and every live read keeps its closure, which is what a server with no
  // admission gate to read a load from would do anyway.
  linkShapePolicy?: LinkShapePolicy;
  // The store every capture surface persists to: the worker's capture task,
  // each realm's `_screenshot/` route, and the server's `_screenshot-card`.
  mediaCacheAdapter?: MediaCacheAdapter;
  // How the server works out a caller's address. Omit for none in front of
  // it, which makes every supertest request the same loopback caller; a test
  // that tells callers apart trusts one hop and names each in
  // `X-Forwarded-For`.
  clientAddress?: ConstructorParameters<typeof RealmServer>[0]['clientAddress'];
  // Where the server's secure origin is, for a test that signs in on it.
  secureOriginURL?: URL;
  // Turns on the OAuth provider (see `lib/oauth-provider/`); needs
  // `secureOriginURL` and `clientAddress` too.
  oauthProvider?: ConstructorParameters<typeof RealmServer>[0]['oauthProvider'];
  googleSignIn?: ConstructorParameters<typeof RealmServer>[0]['googleSignIn'];
  // The secret every Boxel Synapse module presents to the realm server. Omit
  // and the module endpoints, such as `/_invite-check`, answer that they
  // aren't configured.
  matrixModuleSecret?: string;
  // How the worker's jobs rewrite a realm's files. Omit and they can't.
  rewriteRealmFiles?: ConstructorParameters<
    typeof Worker
  >[0]['rewriteRealmFiles'];
}) {
  stripTlsEnvVars();
  ensureDirSync(realmsRootPath);

  let prerenderer = providedPrerenderer ?? (await getTestPrerenderer());
  let definitionLookup = new CachingDefinitionLookup(
    dbAdapter,
    prerenderer,
    virtualNetwork,
    testCreatePrerenderAuth,
  );
  let worker = new Worker({
    indexWriter: new IndexWriter(dbAdapter),
    queue: runner,
    dbAdapter,
    queuePublisher: publisher,
    virtualNetwork,
    matrixURL,
    matrixServerName: 'localhost',
    secretSeed: realmSecretSeed,
    realmServerMatrixUsername: testRealmServerMatrixUsername,
    prerenderer,
    createIndexVisitProducer: testIndexVisitProducer(),
    createPrerenderAuth: testCreatePrerenderAuth,
    createOAuthTabAuth: testCreateOAuthTabAuth,
    mintRunToken: buildMintRunToken(realmSecretSeed),
    automationAdmissionChecks: testAutomationAdmissionChecks,
    mediaCacheAdapter,
    meteredCharges: meteredChargesFor(dbAdapter, testPricing),
    ...(rewriteRealmFiles ? { rewriteRealmFiles } : {}),
  });
  await worker.run();

  let createdRealms: Realm[] = [];
  let realmAdapters: RealmAdapter[] = [];
  let matrixUsers = ['test_realm', 'node-test_realm'];
  // Built once every realm is, which is before any of them reaches another.
  let reconciler: RealmRegistryReconciler | undefined;

  for (let [index, realmConfig] of realms.entries()) {
    let realmDir = join(realmsRootPath, `realm_${index}`);
    ensureDirSync(realmDir);
    let { realm, adapter } = await createRealm({
      dir: realmDir,
      fileSystem: realmConfig.fileSystem,
      realmURL: realmConfig.realmURL.href,
      permissions: realmConfig.permissions,
      virtualNetwork,
      matrixConfig: realmConfig.matrixConfig ?? {
        url: matrixURL,
        username: matrixUsers[index] ?? matrixUsers[0],
      },
      publisher,
      dbAdapter,
      enableFileWatcher,
      definitionLookup,
      mediaCacheAdapter,
      ...(realmConfig.history ? { history: realmConfig.history } : {}),
      ...(realmConfig.fileSizeLimitBytes !== undefined
        ? { fileSizeLimitBytes: realmConfig.fileSizeLimitBytes }
        : {}),
      // Each realm is one of the Boxel API's controllers whenever the server
      // runs the OAuth provider, as in production.
      ...(oauthProvider
        ? {
            oauth: boxelApiForRealms(
              boxelApi(dbAdapter, {
                issuer: oauthIssuer(realmConfig.realmURL.origin),
                registry: buildRegistry(
                  oauthIssuer(realmConfig.realmURL.origin),
                ),
              }),
            ),
          }
        : {}),
      // Every realm this server serves, reached as the production server
      // reaches them: found without being mounted.
      realmFor: async (url) =>
        reconciler
          ? await findRealm(url, {
              realms: createdRealms,
              reconciler,
              dbAdapter,
            })
          : undefined,
      policyPointerOf: async (url) =>
        reconciler
          ? await realmPolicyPointer(url, {
              reconciler,
              realmsRootPath,
              virtualNetwork,
            })
          : null,
    });
    await realm.logInToMatrix();
    virtualNetwork.mount(realm.handle);
    createdRealms.push(realm);
    realmAdapters.push(adapter);
  }

  let matrixClient = new MatrixClient({
    serverName: 'localhost',
    matrixURL: realmServerTestMatrix.url,
    username: realmServerTestMatrix.username,
    seed: realmSecretSeed,
  });

  let serverURL = new URL(realms[0].realmURL.origin);
  reconciler = makeTestReconciler(dbAdapter, createdRealms, {
    realmsRootPath,
    virtualNetwork,
    queue: publisher,
    matrixClient,
    serverURL,
    definitionLookup,
    enableFileWatcher,
  });
  let testRealmServer = new RealmServer({
    realms: createdRealms,
    reconciler,
    virtualNetwork,
    matrixClient,
    automationAccountStanding: testAutomationAdmissionChecks.accountStanding,
    realmServerSecretSeed,
    realmSecretSeed,
    matrixRegistrationSecret,
    realmsRootPath,
    dbAdapter,
    queue: publisher,
    getIndexHTML,
    grafanaSecret,
    aiBotDelegationSecret,
    serverURL,
    assetsURL: new URL(`http://example.com/notional-assets-host/`),
    domainsForPublishedRealms,
    definitionLookup,
    prerenderer,
    liveSearchCache,
    linkShapePolicy,
    mediaCacheAdapter,
    ...(clientAddress ? { clientAddress } : {}),
    ...(secureOriginURL ? { secureOriginURL } : {}),
    ...(googleSignIn ? { googleSignIn } : {}),
    ...(oauthProvider ? { oauthProvider } : {}),
    ...(matrixModuleSecret ? { matrixModuleSecret } : {}),
  });
  let testRealmHttpServer = await awaitListening(
    testRealmServer.listen(parseInt(serverURL.port)),
  );
  trackServer(testRealmHttpServer);
  await testRealmServer.start();

  return {
    realms: createdRealms,
    realmAdapters,
    testRealmServer,
    testRealmHttpServer,
    matrixClient,
  };
}

// Spins up one RealmServer per realm. Use for cross-realm behavior that doesn't
// require a shared server (authorization, permissions, etc.).
type PermissionedRealmsFixtureRealm = {
  realm: Realm;
  realmPath: string;
  realmHttpServer: Server;
  realmAdapter: RealmAdapter;
};

type InternalPermissionedRealmsSetupOptions = {
  realms: {
    realmURL: string;
    permissions: RealmPermissions;
    fileSystem?: Record<string, string | LooseSingleCardDocument>;
    fixture?: RealmFixtureName;
  }[];
  prerenderer?: Prerenderer;
};

async function startPermissionedRealmsFixture(
  dbAdapter: PgAdapter,
  publisher: QueuePublisher,
  runner: QueueRunner,
  { realms: realmConfigs, prerenderer }: InternalPermissionedRealmsSetupOptions,
): Promise<{ realms: PermissionedRealmsFixtureRealm[] }> {
  let realms: PermissionedRealmsFixtureRealm[] = [];

  for (let realmArg of realmConfigs.values()) {
    if (realmArg.fileSystem && realmArg.fixture) {
      throw new Error(
        'setupPermissionedRealms: pass either `fileSystem` or `fixture` per realm, not both',
      );
    }
    let testRealmDir = dirSync().name;
    if (!realmArg.fileSystem) {
      // The plural helper has historically left the disk empty by default;
      // preserve that — only copy a fixture onto disk when one is named.
      if (realmArg.fixture) {
        copySync(fixtureDir(realmArg.fixture), testRealmDir);
      }
    }
    let {
      testRealm: realm,
      testRealmHttpServer: realmHttpServer,
      testRealmAdapter: realmAdapter,
    } = await runTestRealmServer({
      virtualNetwork: await createVirtualNetwork(),
      testRealmDir,
      realmsRootPath: dirSync().name,
      realmURL: new URL(realmArg.realmURL),
      fileSystem: realmArg.fileSystem,
      permissions: realmArg.permissions,
      matrixURL,
      dbAdapter,
      publisher,
      runner,
      prerenderer,
    });
    realms.push({
      realm,
      realmPath: testRealmDir,
      realmHttpServer,
      realmAdapter,
    });
  }

  return { realms };
}

async function teardownPermissionedRealmsFixture(
  realms: PermissionedRealmsFixtureRealm[],
): Promise<void> {
  for (let realm of realms) {
    realm.realm.__testOnlyClearCaches();
    await closeServer(realm.realmHttpServer);
  }
}

export function setupPermissionedRealms(
  hooks: NestedHooks,
  {
    mode = 'beforeEach',
    realms: realmsArg,
    onRealmSetup,
    prerenderer,
    dbTemplateDatabase,
  }: {
    mode?: 'beforeEach' | 'before';
    realms: {
      realmURL: string;
      permissions: RealmPermissions;
      fileSystem?: Record<string, string | LooseSingleCardDocument>;
      fixture?: RealmFixtureName;
    }[];
    prerenderer?: Prerenderer;
    // Internal hook used by cached setup wrappers
    dbTemplateDatabase?: TestDatabaseTemplateProvider;
    onRealmSetup?: (args: {
      dbAdapter: PgAdapter;
      realms: PermissionedRealmsFixtureRealm[];
    }) => void;
  },
) {
  // We want 2 different realm users to test authorization between them - these
  // names are selected because they are already available in the test
  // environment (via register-realm-users.ts)
  let realms: PermissionedRealmsFixtureRealm[] = [];
  let _dbAdapter: PgAdapter;
  let _runner: QueueRunner | undefined;
  setupDB(hooks, {
    templateDatabase: dbTemplateDatabase,
    [mode]: async (
      dbAdapter: PgAdapter,
      publisher: QueuePublisher,
      runner: QueueRunner,
    ) => {
      _dbAdapter = dbAdapter;
      _runner = runner;
      ({ realms } = await startPermissionedRealmsFixture(
        dbAdapter,
        publisher,
        runner,
        {
          realms: realmsArg,
          prerenderer,
        },
      ));
      onRealmSetup?.({
        dbAdapter: _dbAdapter!,
        realms,
      });
    },
  });

  hooks[mode === 'beforeEach' ? 'afterEach' : 'after'](async function () {
    // An index pass leaves its HTML rendering to a queue job, which can still
    // be running when the test ends. The realms share one runner, so another
    // realm's worker may be running it, reading this realm over HTTP. Let it
    // finish while the servers are up: once they close, it retries each file it
    // reads for about 11 seconds, and `setupDB` waits for it. The servers close
    // even if the runner fails or a job overruns the wait, which is shorter
    // than the hook's own time limit. Otherwise their ports would stay bound
    // and the next test would fail too.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        _runner?.destroy(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 30_000);
        }),
      ]);
    } catch {
      // best-effort cleanup, as in `setupDB`
    } finally {
      clearTimeout(timer);
      _runner = undefined;
      await teardownPermissionedRealmsFixture(realms);
      realms = [];
    }
  });
}

export async function insertUser(
  dbAdapter: PgAdapter,
  matrixUserId: string,
  stripeCustomerId: string,
  stripeCustomerEmail: string | null,
): Promise<User> {
  let { valueExpressions, nameExpressions } = asExpressions({
    matrix_user_id: matrixUserId,
    stripe_customer_id: stripeCustomerId,
    stripe_customer_email: stripeCustomerEmail,
  });
  let result = await query(
    dbAdapter,
    insert('users', nameExpressions, valueExpressions),
  );

  return {
    id: result[0].id,
    matrixUserId: result[0].matrix_user_id,
    stripeCustomerId: result[0].stripe_customer_id,
    stripeCustomerEmail: result[0].stripe_customer_email,
    sessionRoomId: result[0].session_room_id ?? null,
  } as User;
}

// The prices a test worker charges at. A prerender tab costs
// (4 × 0.04048 + 16 × 0.004445) / 8 / 3600 USD a second and a worker process
// (2 × 0.03238 + 4 × 0.00356) / 2 / 3600 USD a second, at a margin of 2.
export function testPricing(): Pricing {
  let check = readPricing(testPricingEnv());
  if (!check.ok) {
    throw new Error(`test pricing failed: ${JSON.stringify(check.problems)}`);
  }
  return check.pricing;
}

// The `PRICING_*` environment `testPricing` reads.
export function testPricingEnv(): Record<string, string> {
  return {
    PRICING_PRERENDER_USD_PER_VCPU_HOUR: '0.04048',
    PRICING_PRERENDER_USD_PER_MEMORY_GB_HOUR: '0.004445',
    PRICING_PRERENDER_TASK_VCPUS: '4',
    PRICING_PRERENDER_TASK_MEMORY_GB: '16',
    PRICING_PRERENDER_TASK_TABS: '8',
    PRICING_WORKER_USD_PER_VCPU_HOUR: '0.03238',
    PRICING_WORKER_USD_PER_MEMORY_GB_HOUR: '0.00356',
    PRICING_WORKER_TASK_VCPUS: '2',
    PRICING_WORKER_TASK_MEMORY_GB: '4',
    PRICING_WORKER_TASK_PROCESSES: '2',
    PRICING_USD_PER_DOWNLOADED_GB: '0.045',
    PRICING_USD_PER_FILE_STORAGE_GB_MONTH: '0.30',
    PRICING_USD_PER_DATABASE_STORAGE_GB_MONTH: '0.115',
    PRICING_USD_PER_FILE_READ_GB: '0.03',
    PRICING_USD_PER_FILE_WRITTEN_GB: '0.06',
    PRICING_MARGIN: '2',
    PRICING_MINIMUM_BALANCE_FLOOR_CREDITS: '1000',
  };
}

// A pricing reporter that logs nothing, for tests that run the startup check.
export const silentPricingReporter: PricingReporter = {
  info() {},
  error() {},
  alert() {},
};

// Gives this test process `testPricing()` as the prices it checked at
// startup, for the module's tests, as a realm server or worker whose pricing
// check passed has them (`currentPricing()`). A process that had no prices
// before the module is left without them after it.
export function setupProcessPricing(hooks: NestedHooks, processName: string) {
  let pricedBefore = false;
  hooks.before(function () {
    pricedBefore = currentPricing() !== undefined;
    checkPricingAtStartup(processName, testPricingEnv(), silentPricingReporter);
  });
  hooks.after(function () {
    if (!pricedBefore) {
      checkPricingAtStartup(processName, {}, silentPricingReporter);
    }
  });
}

export async function ensureTestUser(
  dbAdapter: PgAdapter,
  matrixUserId: string,
) {
  await dbAdapter.execute(
    `INSERT INTO users (matrix_user_id) VALUES ($1) ON CONFLICT (matrix_user_id) DO NOTHING`,
    { bind: [matrixUserId] },
  );
}

export async function insertPlan(
  dbAdapter: PgAdapter,
  name: string,
  monthlyPrice: number,
  creditsIncluded: number,
  stripePlanId: string,
): Promise<Plan> {
  let { valueExpressions, nameExpressions } = asExpressions({
    name,
    monthly_price: monthlyPrice,
    credits_included: creditsIncluded,
    stripe_plan_id: stripePlanId,
  });
  let result = await query(
    dbAdapter,
    insert('plans', nameExpressions, valueExpressions),
  );
  return {
    id: result[0].id,
    name: result[0].name,
    monthlyPrice: parseFloat(result[0].monthly_price as string),
    creditsIncluded: result[0].credits_included,
    stripePlanId: result[0].stripe_plan_id,
  } as Plan;
}

export async function fetchSubscriptionsByUserId(
  dbAdapter: PgAdapter,
  userId: string,
): Promise<Subscription[]> {
  let results = (await query(dbAdapter, [
    `SELECT * FROM subscriptions WHERE user_id = `,
    param(userId),
  ])) as {
    id: string;
    user_id: string;
    plan_id: string;
    started_at: number;
    ended_at: number;
    status: string;
    stripe_subscription_id: string;
  }[];

  return results.map((result) => ({
    id: result.id,
    userId: result.user_id,
    planId: result.plan_id,
    startedAt: result.started_at,
    endedAt: result.ended_at,
    status: result.status,
    stripeSubscriptionId: result.stripe_subscription_id,
  }));
}

export function mtimes(
  path: string,
  realmURL: URL,
): { [path: string]: number } {
  const mtimes: { [path: string]: number } = {};
  let paths = new RealmPaths(realmURL);

  function traverseDir(currentPath: string) {
    const entries = readdirSync(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentPath, entry.name);
      if (entry.isDirectory()) {
        traverseDir(fullPath);
      } else if (entry.isFile()) {
        const stats = statSync(fullPath);
        // Floored from `mtimeMs`, as the realm adapter reports it. `Stats.mtime`
        // is rounded to the millisecond and can land a second later.
        mtimes[paths.fileURL(fullPath.substring(path.length)).href] = unixTime(
          stats.mtimeMs,
        );
      }
    }
  }
  traverseDir(path);
  return mtimes;
}

export async function insertJob(
  dbAdapter: PgAdapter,
  params: {
    job_type: string;
    args?: Record<string, any>;
    concurrency_group?: string | null;
    timeout?: number;
    status?: string;
    finished_at?: string | null;
    result?: Record<string, any> | null;
    priority?: number;
  },
): Promise<Record<string, any>> {
  let { valueExpressions, nameExpressions } = asExpressions({
    job_type: params.job_type,
    args: params.args ?? {},
    concurrency_group: params.concurrency_group ?? null,
    timeout: params.timeout ?? 240,
    status: params.status ?? 'unfulfilled',
    finished_at: params.finished_at ?? null,
    result: params.result ?? null,
    priority: params.priority ?? 0,
  });
  let result = await query(
    dbAdapter,
    insert('jobs', nameExpressions, valueExpressions),
  );
  return {
    id: result[0].id,
    job_type: result[0].job_type,
    args: result[0].args,
    concurrency_group: result[0].concurrency_group,
    timeout: result[0].timeout,
    status: result[0].status,
    finished_at: result[0].finished_at,
    result: result[0].result,
    priority: result[0].priority,
  };
}

export function setupMatrixRoom(
  hooks: NestedHooks,
  getRealmSetup: () => {
    testRealm: Realm;
    testRealmHttpServer: Server;
    request: { post(path: string): Test };
    serverRequest?: SuperTest<Test>;
    dir: DirResult;
    dbAdapter: PgAdapter;
  },
) {
  let matrixClient = new MatrixClient({
    serverName: 'localhost',
    matrixURL: realmServerTestMatrix.url,
    username: 'node-test_realm',
    seed: realmSecretSeed,
  });

  let testAuthRoomId: string | undefined;
  let testRealmEventRoomId: string | undefined;

  hooks.beforeEach(async function () {
    await matrixClient.login();

    let realmSetup = getRealmSetup();
    let openIdToken = await matrixClient.getOpenIdToken();
    if (!openIdToken) {
      throw new Error('matrixClient did not return an OpenID token');
    }

    let response = await (realmSetup.serverRequest ?? realmSetup.request)
      .post('/_server-session')
      .send(JSON.stringify(openIdToken))
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json');

    let jwt = response.header['authorization'];
    if (!jwt) {
      throw new Error('Realm server did not send Authorization header');
    }

    let payload = JSON.parse(
      Buffer.from(jwt.split('.')[1], 'base64').toString('utf8'),
    ) as { sessionRoom: string };
    console.log('Session room', payload.sessionRoom);

    let { joined_rooms: rooms } = await matrixClient.getJoinedRooms();

    if (!rooms.includes(payload.sessionRoom)) {
      await matrixClient.joinRoom(payload.sessionRoom);
    }

    testAuthRoomId = payload.sessionRoom;

    // A private test realm whose grants name this user sends its realm
    // events into a room of its own instead, which a host joins the way this
    // does.
    let eventRoomsResponse = await (
      realmSetup.serverRequest ?? realmSetup.request
    )
      .post('/_realm-event-rooms')
      .set('Accept', 'application/json')
      .set('Content-Type', 'application/json')
      .set('Authorization', jwt)
      .send(JSON.stringify({ realms: [realmSetup.testRealm.url] }));
    if (eventRoomsResponse.status !== 200) {
      throw new Error(
        `Realm server did not answer /_realm-event-rooms: ${eventRoomsResponse.status} ${eventRoomsResponse.text}`,
      );
    }
    testRealmEventRoomId = (
      eventRoomsResponse.body as { rooms: Record<string, string> }
    ).rooms[realmSetup.testRealm.url];
    if (testRealmEventRoomId && !rooms.includes(testRealmEventRoomId)) {
      await matrixClient.joinRoom(testRealmEventRoomId);
    }
  });

  return {
    matrixClient,
    // Every event the realm's events reach this user through at or after
    // `since`, however many that is, newest first: the session room, and the
    // realm's event room when it has one. The comparison is
    // inclusive so an event sent in the same millisecond the caller recorded
    // its start time still counts.
    getMessagesSince: async function (since: number) {
      let messages = await matrixClient.roomMessagesSince(
        testAuthRoomId!,
        since,
      );
      if (testRealmEventRoomId) {
        messages = [
          ...messages,
          ...(await matrixClient.roomMessagesSince(
            testRealmEventRoomId,
            since,
          )),
        ].sort((a, b) => b.origin_server_ts - a.origin_server_ts);
      }
      return messages;
    },
  };
}

export async function waitForRealmEvent(
  getMessagesSince: (since: number) => Promise<MatrixEvent[]>,
  since: number,
  options: {
    predicate?: (event: RealmEvent) => boolean;
    timeout?: number;
    timeoutMessage?: string;
  } = {},
): Promise<RealmEvent> {
  let { predicate = () => true, timeout, timeoutMessage } = options;

  let event = await waitUntil<RealmEvent | undefined>(
    async () => {
      let findMatchingEvent = (messages: MatrixEvent[]) =>
        messages.find((event): event is RealmEvent => {
          if (event.type !== APP_BOXEL_REALM_EVENT_TYPE) {
            return false;
          }
          return predicate(event as RealmEvent);
        });

      let matrixMessages = await getMessagesSince(since);
      let matchingEvent = findMatchingEvent(matrixMessages);

      if (!matchingEvent) {
        let skewedSince = Math.max(0, since - REALM_EVENT_TS_SKEW_BUFFER_MS);
        if (skewedSince !== since) {
          let skewedMessages = await getMessagesSince(skewedSince);
          matchingEvent = findMatchingEvent(skewedMessages);
        }
      }

      if (matchingEvent) {
        return matchingEvent;
      }

      return undefined;
    },
    {
      timeout: timeout ?? 5000,
      timeoutMessage,
    },
  );

  return event!;
}

export function findRealmEvent(
  events: MatrixEvent[],
  eventName: string,
  indexType: string,
): RealmEvent | undefined {
  return events.find(
    (m) =>
      m.type === APP_BOXEL_REALM_EVENT_TYPE &&
      m.content.eventName === eventName &&
      (realmEventIsIndex(m.content) ? m.content.indexType === indexType : true),
  ) as RealmEvent | undefined;
}

function realmEventIsIndex(
  event: RealmEventContent,
): event is IncrementalIndexEventContent {
  return event.eventName === 'index';
}

// The three realm fixtures available under tests/fixtures/. See CS-10009.
//   blank      — empty directory; for tests that need a working realm
//                with no card content.
//   simple     — one card def (Person), one instance, one non-card file; for
//                tests that need *some* indexed content but nothing exotic.
//   realistic  — kitchen-sink fixture with the full set of card defs,
//                instances, cyclic imports, error cases, Unicode filenames,
//                etc.; for tests that lean on that specific content.
export type RealmFixtureName = 'blank' | 'simple' | 'realistic';

export function fixtureDir(name: RealmFixtureName): string {
  return join(import.meta.dirname, '..', 'fixtures', name);
}

type InternalPermissionedRealmSetupOptions = {
  permissions: RealmPermissions;
  realmURL?: URL;
  fileSystem?: Record<string, string | LooseSingleCardDocument>;
  fixture?: RealmFixtureName;
  subscribeToRealmEvents?: boolean;
  prerenderer?: Prerenderer;
  published?: boolean;
  history?: RealmHistory;
  cardSizeLimitBytes?: number;
  fileSizeLimitBytes?: number;
  audioSizeLimitBytes?: number;
  videoSizeLimitBytes?: number;
  mediaCacheAdapter?: MediaCacheAdapter;
  readIndexDrainBudgetMs?: number;
  linkShapePolicy?: LinkShapePolicy;
  secureOriginURL?: URL;
  cardDocumentCache?: CardDocumentCache;
  oauthProvider?: ConstructorParameters<typeof RealmServer>[0]['oauthProvider'];
  connectEnabled?: boolean;
  hostURLCacheTTLMs?: number;
  moduleCompiler?: ModuleCompiler;
};

async function startPermissionedRealmFixture(
  dbAdapter: PgAdapter,
  publisher: QueuePublisher,
  runner: QueueRunner,
  {
    permissions,
    realmURL,
    fileSystem,
    fixture,
    subscribeToRealmEvents = false,
    prerenderer,
    published = false,
    history,
    cardSizeLimitBytes,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    mediaCacheAdapter,
    readIndexDrainBudgetMs,
    linkShapePolicy,
    secureOriginURL,
    cardDocumentCache,
    oauthProvider,
    connectEnabled,
    hostURLCacheTTLMs,
    moduleCompiler,
  }: InternalPermissionedRealmSetupOptions,
): Promise<{
  testRealmServer: Awaited<ReturnType<typeof runTestRealmServer>>;
  request: SuperTest<Test>;
  dir: DirResult;
}> {
  if (fileSystem && fixture) {
    throw new Error(
      'setupPermissionedRealm: pass either `fileSystem` or `fixture`, not both',
    );
  }
  let resolvedRealmURL = realmURL ?? testRealmURL;
  let dir = dirSync();

  let testRealmDir;

  if (published) {
    let publishedRealmId = uuidv4();
    let lastPublishedAt = Date.now();
    let ownerUsername = '@user:localhost';
    let sourceRealmURL = 'http://example.localhost/source';

    testRealmDir = join(
      dir.name,
      'realm_server_1',
      PUBLISHED_DIRECTORY_NAME,
      publishedRealmId,
    );

    await upsertPublishedRealmInRegistry(dbAdapter, {
      publishedRealmURL: resolvedRealmURL.href,
      publishedRealmId,
      ownerUsername,
      sourceRealmURL,
      lastPublishedAt,
    });
  } else {
    testRealmDir = join(dir.name, 'realm_server_1', 'test');
  }

  ensureDirSync(testRealmDir);

  // If a fileSystem is provided, the realm is populated through createRealm
  // from that object. Otherwise copy a fixture folder onto disk. Default to
  // `blank` — tests that need card content must opt in to `simple` or
  // `realistic`.
  if (!fileSystem) {
    copySync(fixtureDir(fixture ?? 'blank'), testRealmDir);
  }

  let virtualNetwork = createVirtualNetwork();

  let testRealmServer = await runTestRealmServer({
    virtualNetwork,
    testRealmDir,
    realmsRootPath: join(dir.name, 'realm_server_1'),
    realmURL: resolvedRealmURL,
    permissions,
    dbAdapter,
    runner,
    publisher,
    matrixURL,
    fileSystem,
    enableFileWatcher: subscribeToRealmEvents,
    cardSizeLimitBytes,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    prerenderer,
    mediaCacheAdapter,
    readIndexDrainBudgetMs,
    linkShapePolicy,
    secureOriginURL,
    cardDocumentCache,
    ...(oauthProvider ? { oauthProvider } : {}),
    ...(connectEnabled ? { connectEnabled } : {}),
    ...(hostURLCacheTTLMs !== undefined ? { hostURLCacheTTLMs } : {}),
    ...(published ? { published: true as const } : {}),
    ...(history ? { history } : {}),
    ...(moduleCompiler ? { moduleCompiler } : {}),
  });

  let request = supertest(testRealmServer.testRealmHttpServer);

  return {
    testRealmServer,
    request,
    dir,
  };
}

async function teardownPermissionedRealmFixture(
  testRealmServer?: Awaited<ReturnType<typeof runTestRealmServer>>,
): Promise<void> {
  if (!testRealmServer) {
    return;
  }

  let cleanupError: unknown;

  try {
    testRealmServer.testRealm.unsubscribe();
  } catch (error) {
    cleanupError ??= error;
  }

  try {
    if (!testRealmServer.matrixClient.isLoggedIn()) {
      await testRealmServer.matrixClient.login();
    }
  } catch (error) {
    cleanupError ??= error;
  }

  try {
    await closeServer(testRealmServer.testRealmHttpServer);
  } catch (error) {
    cleanupError ??= error;
  }

  try {
    resetCatalogRealms();
  } catch (error) {
    cleanupError ??= error;
  }

  if (cleanupError) {
    throw cleanupError;
  }
}

export function setupPermissionedRealm(
  hooks: NestedHooks,
  {
    permissions,
    realmURL,
    fileSystem,
    fixture,
    onRealmSetup,
    subscribeToRealmEvents = false,
    mode = 'beforeEach',
    prerenderer,
    dbTemplateDatabase,
    published = false,
    history,
    cardSizeLimitBytes,
    fileSizeLimitBytes,
    audioSizeLimitBytes,
    videoSizeLimitBytes,
    mediaCacheAdapter,
    readIndexDrainBudgetMs,
    linkShapePolicy,
    secureOriginURL,
    cardDocumentCache,
    oauthProvider,
    connectEnabled,
    hostURLCacheTTLMs,
    moduleCompiler,
  }: {
    permissions: RealmPermissions;
    realmURL?: URL;
    fileSystem?: Record<string, string | LooseSingleCardDocument>;
    fixture?: RealmFixtureName;
    onRealmSetup?: (args: {
      dbAdapter: PgAdapter;
      publisher: QueuePublisher;
      runner: QueueRunner;
      testRealmServer: Awaited<ReturnType<typeof runTestRealmServer>>;
      testRealm: Realm;
      testRealmPath: string;
      testRealmHttpServer: Server;
      testRealmAdapter: RealmAdapter;
      request: SuperTest<Test>;
      dir: DirResult;
      virtualNetwork: VirtualNetwork;
    }) => void;
    subscribeToRealmEvents?: boolean;
    mode?: 'beforeEach' | 'before';
    prerenderer?: Prerenderer;
    // Internal hook used by cached setup wrappers
    dbTemplateDatabase?: TestDatabaseTemplateProvider;
    published?: boolean;
    cardSizeLimitBytes?: number;
    fileSizeLimitBytes?: number;
    audioSizeLimitBytes?: number;
    videoSizeLimitBytes?: number;
    mediaCacheAdapter?: MediaCacheAdapter;
    readIndexDrainBudgetMs?: number;
    // Makes the realm and server this setup builds answer a live card read or
    // search with each card's relationships resolved and nothing side-loaded.
    linkShapePolicy?: LinkShapePolicy;
    // Gives the server a secure origin (see `lib/secure-origin.ts`).
    secureOriginURL?: URL;
    // Turns Boxel's OAuth provider on (see `lib/oauth-provider/`), which
    // needs a secure origin too. The realm is then one of the Boxel API's
    // controllers.
    oauthProvider?: ConstructorParameters<
      typeof RealmServer
    >[0]['oauthProvider'];
    // Turns Boxel Connect on (see `lib/boxel-connect.ts`).
    connectEnabled?: boolean;
    // How long the server trusts a cached host URL lookup (`HostURLResolver`).
    hostURLCacheTTLMs?: number;
    // Inject a cache configured for the test (e.g. one that holds its
    // computation open, so a second request is guaranteed to join rather than
    // race). Omit for the production default.
    cardDocumentCache?: CardDocumentCache;
    // The change journal the realm's writes append to. Omit for a realm that
    // records no history.
    history?: RealmHistory;
    // Compiles the realm's modules, such as a `ModuleCompilePool`'s. Omit to
    // compile on the calling thread.
    moduleCompiler?: ModuleCompiler;
  },
) {
  let testRealmServer: Awaited<ReturnType<typeof runTestRealmServer>>;

  setGracefulCleanup();

  setupDB(hooks, {
    templateDatabase: dbTemplateDatabase,
    [mode]: async (
      dbAdapter: PgAdapter,
      publisher: QueuePublisher,
      runner: QueueRunner,
    ) => {
      let {
        testRealmServer: server,
        request,
        dir,
      } = await startPermissionedRealmFixture(dbAdapter, publisher, runner, {
        realmURL,
        fileSystem,
        fixture,
        permissions,
        subscribeToRealmEvents,
        prerenderer,
        published,
        cardSizeLimitBytes,
        fileSizeLimitBytes,
        audioSizeLimitBytes,
        videoSizeLimitBytes,
        mediaCacheAdapter,
        readIndexDrainBudgetMs,
        linkShapePolicy,
        secureOriginURL,
        cardDocumentCache,
        oauthProvider,
        connectEnabled,
        hostURLCacheTTLMs,
        history,
        moduleCompiler,
      });
      testRealmServer = server;

      onRealmSetup?.({
        dbAdapter,
        publisher,
        runner,
        testRealmServer,
        testRealm: testRealmServer.testRealm,
        testRealmPath: testRealmServer.testRealmDir,
        testRealmHttpServer: testRealmServer.testRealmHttpServer,
        testRealmAdapter: testRealmServer.testRealmAdapter,
        virtualNetwork: testRealmServer.virtualNetwork,
        request,
        dir,
      });
    },
  });

  hooks[mode === 'beforeEach' ? 'afterEach' : 'after'](async function () {
    await teardownPermissionedRealmFixture(testRealmServer);
  });
}

type SetupPermissionedRealmCachedOptions = Omit<
  Parameters<typeof setupPermissionedRealm>[1],
  'dbTemplateDatabase'
>;

function permissionedRealmTemplateCacheKey(
  options: SetupPermissionedRealmCachedOptions,
): string {
  let resolvedRealmURL = options.realmURL ?? testRealmURL;
  // Canonicalize the fixture choice so callers that omit `fixture` (and
  // implicitly get 'blank') share a cache with callers that pass
  // `fixture: 'blank'` explicitly. When `fileSystem` is provided, the
  // fixture choice is irrelevant — fileSystem's own hash carries the
  // content.
  let resolvedFixture = options.fileSystem
    ? null
    : (options.fixture ?? 'blank');
  return hashCacheKeyPayload({
    version: 1,
    type: 'permissioned-realm',
    realmURL: resolvedRealmURL.href,
    permissions: options.permissions,
    fileSystem: options.fileSystem ?? null,
    fixture: resolvedFixture,
    subscribeToRealmEvents: Boolean(options.subscribeToRealmEvents),
    published: Boolean(options.published),
    cardSizeLimitBytes: options.cardSizeLimitBytes ?? null,
    fileSizeLimitBytes: options.fileSizeLimitBytes ?? null,
    audioSizeLimitBytes: options.audioSizeLimitBytes ?? null,
    videoSizeLimitBytes: options.videoSizeLimitBytes ?? null,
    // `readIndexDrainBudgetMs`, `linkShapePolicy`, `secureOriginURL`,
    // `connectEnabled` and `hostURLCacheTTLMs` are deliberately absent: each tunes request-time behavior on the live realm
    // or server and leaves no trace in the template database, so keying on
    // any of them would only fragment the template cache.
    prerenderer: prerendererCacheKeyPart(options.prerenderer),
    // The provider's startup may write rows of its own.
    oauthProvider: Boolean(options.oauthProvider),
  });
}

async function buildPermissionedRealmTemplate(
  cacheKey: string,
  options: SetupPermissionedRealmCachedOptions,
): Promise<void> {
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let builderDatabaseName = builderDatabaseNameForCacheKey(cacheKey);

  let dbAdapter: PgAdapter | undefined;
  let publisher: QueuePublisher | undefined;
  let runner: QueueRunner | undefined;
  let fixture:
    | Awaited<ReturnType<typeof startPermissionedRealmFixture>>
    | undefined;

  await dropDatabase(templateDatabaseName);
  await dropDatabase(builderDatabaseName);

  try {
    dbAdapter = await createTestPgAdapter({
      databaseName: builderDatabaseName,
      templateDatabase: migratedTestDatabaseTemplate,
    });
    publisher = new PgQueuePublisher(dbAdapter);
    runner = new PgQueueRunner({
      adapter: dbAdapter,
      workerId: 'template-worker',
    });

    fixture = await startPermissionedRealmFixture(
      dbAdapter,
      publisher,
      runner,
      {
        realmURL: options.realmURL,
        fileSystem: options.fileSystem,
        fixture: options.fixture,
        permissions: options.permissions,
        subscribeToRealmEvents: options.subscribeToRealmEvents,
        prerenderer: options.prerenderer,
        published: options.published,
        history: options.history,
        cardSizeLimitBytes: options.cardSizeLimitBytes,
        fileSizeLimitBytes: options.fileSizeLimitBytes,
      },
    );

    await waitForQueueIdle(builderDatabaseName);
    await logRealmIndexDiagnostics(
      dbAdapter,
      (options.realmURL ?? testRealmURL).href,
      'template-build',
    );
    await teardownPermissionedRealmFixture(fixture.testRealmServer);
    fixture = undefined;

    await publisher.destroy();
    publisher = undefined;
    await runner.destroy();
    runner = undefined;
    await dbAdapter.close();
    dbAdapter = undefined;

    await createTemplateSnapshot(builderDatabaseName, templateDatabaseName);
  } finally {
    if (fixture) {
      try {
        await teardownPermissionedRealmFixture(fixture.testRealmServer);
      } catch {
        // best-effort cleanup
      }
    }
    if (publisher) {
      try {
        await publisher.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (runner) {
      try {
        await runner.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (dbAdapter && !dbAdapter.isClosed) {
      try {
        await dbAdapter.close();
      } catch {
        // best-effort cleanup
      }
    }
    try {
      await dropDatabase(builderDatabaseName);
    } catch {
      // best-effort cleanup
    }
  }
}

async function acquirePermissionedRealmTemplate(
  options: SetupPermissionedRealmCachedOptions,
): Promise<{ cacheKey: string; templateDatabaseName: string }> {
  let cacheKey = permissionedRealmTemplateCacheKey(options);
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let existing = permissionedRealmTemplateCache.get(cacheKey);
  if (existing) {
    await existing.ready;
    return { cacheKey, templateDatabaseName };
  }

  let entry: CachedPermissionedRealmTemplateEntry = {
    ready: Promise.resolve(),
  };
  entry.ready = buildPermissionedRealmTemplate(cacheKey, options).catch(
    async (error) => {
      permissionedRealmTemplateCache.delete(cacheKey);
      try {
        await dropDatabase(templateDatabaseName);
      } catch {
        // best-effort cleanup
      }
      throw error;
    },
  );
  permissionedRealmTemplateCache.set(cacheKey, entry);
  await entry.ready;
  return { cacheKey, templateDatabaseName };
}

export function setupPermissionedRealmCached(
  hooks: NestedHooks,
  options: SetupPermissionedRealmCachedOptions,
) {
  // Validate before the cache lookup. The cache key canonicalizes
  // `fixture` to `null` when `fileSystem` is present (see
  // permissionedRealmTemplateCacheKey), so an invalid call passing
  // both would hash the same as a valid `fileSystem`-only call and
  // silently reuse that template — the throw in
  // startPermissionedRealmFixture only fires later at beforeEach,
  // after the misleading reuse. Mirror the same check up front so
  // an invalid combo errors at test-module load time, before any
  // cache work runs.
  if (options.fileSystem && options.fixture) {
    throw new Error(
      'setupPermissionedRealmCached: pass either `fileSystem` or `fixture`, not both',
    );
  }
  let acquiredTemplateDatabase: string | undefined;

  hooks.before(async function (assert) {
    // The first template acquisition builds the fixture realm's index — a
    // full boot whose queue drains the whole-realm prerender_html job. That
    // build runs inside the module's first test's budget, so extend it past
    // the suite-wide per-test timeout.
    assert.timeout(300_000);
    let { templateDatabaseName } =
      await acquirePermissionedRealmTemplate(options);
    acquiredTemplateDatabase = templateDatabaseName;
  });

  setupPermissionedRealm(hooks, {
    ...options,
    dbTemplateDatabase: () => acquiredTemplateDatabase,
  });
}

type SetupPermissionedRealmsCachedOptions = Omit<
  Parameters<typeof setupPermissionedRealms>[1],
  'dbTemplateDatabase'
>;

function permissionedRealmsTemplateCacheKey(
  options: SetupPermissionedRealmsCachedOptions,
): string {
  return hashCacheKeyPayload({
    version: 1,
    type: 'permissioned-realms',
    realms: options.realms,
    prerenderer: prerendererCacheKeyPart(options.prerenderer),
  });
}

async function buildPermissionedRealmsTemplate(
  cacheKey: string,
  options: SetupPermissionedRealmsCachedOptions,
): Promise<void> {
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let builderDatabaseName = builderDatabaseNameForCacheKey(cacheKey);

  let dbAdapter: PgAdapter | undefined;
  let publisher: QueuePublisher | undefined;
  let runner: QueueRunner | undefined;
  let fixture:
    | Awaited<ReturnType<typeof startPermissionedRealmsFixture>>
    | undefined;

  await dropDatabase(templateDatabaseName);
  await dropDatabase(builderDatabaseName);

  try {
    dbAdapter = await createTestPgAdapter({
      databaseName: builderDatabaseName,
      templateDatabase: migratedTestDatabaseTemplate,
    });
    publisher = new PgQueuePublisher(dbAdapter);
    runner = new PgQueueRunner({
      adapter: dbAdapter,
      workerId: 'template-worker',
    });

    fixture = await startPermissionedRealmsFixture(
      dbAdapter,
      publisher,
      runner,
      {
        realms: options.realms,
        prerenderer: options.prerenderer,
      },
    );

    await waitForQueueIdle(builderDatabaseName);
    for (let fixtureRealm of fixture.realms) {
      await logRealmIndexDiagnostics(
        dbAdapter,
        fixtureRealm.realm.url,
        'template-build',
      );
    }
    await teardownPermissionedRealmsFixture(fixture.realms);
    fixture = undefined;

    await publisher.destroy();
    publisher = undefined;
    await runner.destroy();
    runner = undefined;
    await dbAdapter.close();
    dbAdapter = undefined;

    await createTemplateSnapshot(builderDatabaseName, templateDatabaseName);
  } finally {
    if (fixture) {
      try {
        await teardownPermissionedRealmsFixture(fixture.realms);
      } catch {
        // best-effort cleanup
      }
    }
    if (publisher) {
      try {
        await publisher.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (runner) {
      try {
        await runner.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (dbAdapter && !dbAdapter.isClosed) {
      try {
        await dbAdapter.close();
      } catch {
        // best-effort cleanup
      }
    }
    try {
      await dropDatabase(builderDatabaseName);
    } catch {
      // best-effort cleanup
    }
  }
}

// Periodic heartbeat for long indexing phases. A from-scratch index runs as a
// single QUnit phase with no intermediate output, so a slow or stuck index
// surfaces only as an opaque `Test took longer than Nms` phase timeout — no
// signal about whether it was making progress or wedged. This logs elapsed
// time plus index progress (boxel_index rows per realm + unfulfilled job
// count) roughly every `intervalMs` while `fn` runs, so the next failure on
// this path shows a moving row count (slow) versus a frozen one (stuck) and
// which realm is mid-index. The next beat is scheduled only after the previous
// one finishes, so a progress query slower than `intervalMs` can't pile up
// concurrent queries on the same adapter during already-slow indexing. The
// timer is unref'd by the suite bootstrap, so it never keeps the process alive
// on its own; it only fires while the awaited work is holding the event loop.
export async function withIndexProgressHeartbeat<T>(
  label: string,
  dbAdapter: PgAdapter,
  fn: () => Promise<T>,
  { intervalMs = 15000 }: { intervalMs?: number } = {},
): Promise<T> {
  let startedAt = Date.now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let beat = async () => {
    let elapsedS = Math.round((Date.now() - startedAt) / 1000);
    let detail: string;
    try {
      let rows = await dbAdapter.execute(
        `SELECT realm_url, COUNT(*)::int AS rows FROM boxel_index GROUP BY realm_url ORDER BY realm_url`,
      );
      // Each unfulfilled job by type, age, and reservation state, so a slow
      // phase names the job it is waiting on. A reservation holds its job
      // only while `locked_until` is in the future, as the queue's claim
      // queries require: `running` is a held reservation, `stalled` one whose
      // lock lapsed without completing (a dead or wedged worker), and
      // `queued` a job nobody has reserved.
      let jobs = (await dbAdapter.execute(
        `SELECT j.id, j.job_type,
           EXTRACT(EPOCH FROM (now() - j.created_at))::int AS age_s,
           EXISTS (
             SELECT 1 FROM job_reservations r
             WHERE r.job_id = j.id AND r.completed_at IS NULL
               AND r.locked_until > NOW()
           ) AS held,
           EXISTS (
             SELECT 1 FROM job_reservations r
             WHERE r.job_id = j.id AND r.completed_at IS NULL
           ) AS reserved
         FROM jobs j WHERE j.status = 'unfulfilled' ORDER BY j.id`,
      )) as {
        id: number;
        job_type: string;
        age_s: number;
        held: boolean;
        reserved: boolean;
      }[];
      detail = ` boxel_index=[${rows
        .map((r) => `${r.realm_url}:${r.rows}`)
        .join(', ')}] unfulfilled_jobs=${jobs.length} [${jobs
        .map(
          (j) =>
            `${j.job_type}#${j.id} ${
              j.held ? 'running' : j.reserved ? 'stalled' : 'queued'
            } ${j.age_s}s`,
        )
        .join(', ')}]`;
    } catch (e) {
      detail = ` (progress query failed: ${(e as Error).message})`;
    }
    console.log(
      `[index-heartbeat] ${label} still running after ${elapsedS}s;${detail}`,
    );
  };
  let schedule = () => {
    timer = setTimeout(async () => {
      if (stopped) {
        return;
      }
      await beat();
      if (!stopped) {
        schedule();
      }
    }, intervalMs);
  };
  schedule();
  try {
    return await fn();
  } finally {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
    }
  }
}

// Template-database cache for an indexed base realm. Cold-indexing the whole
// base realm (every `.gts` definition rendered through the single-tab
// in-process prerenderer) is the most expensive setup in the suite — tens of
// seconds — and any test that does it inline pays that cost inside a QUnit
// phase bounded by `config.testTimeout`. Building it once here, snapshotting
// to a template database, and cloning that per test turns each test's
// `base.start()` into a no-op: the cloned database already holds base's
// `boxel_index` rows, so `isNewIndex()` is false and startup skips the
// from-scratch pass. It also holds the module definitions base's index pass
// looked up. It holds no prerendered HTML for base (see
// `buildBaseRealmTemplate`). A `reindex()` clears the realm's definitions
// when it completes, so a test that reindexes base renders its definitions
// again either way. Keyed by base source path + prerenderer identity so a
// different base directory or unrelated injected prerenderer doesn't reuse the
// wrong snapshot; built at most once per qunit process.
let baseRealmTemplateCache = new Map<string, { ready: Promise<void> }>();

function baseRealmTemplateCacheKey(
  basePath: string,
  prerenderer: Prerenderer,
): string {
  return hashCacheKeyPayload({
    version: 1,
    type: 'base-realm',
    basePath,
    prerenderer: prerendererCacheKeyPart(prerenderer),
  });
}

// Build (or reuse) a template database with the base realm indexed and
// return its name. Pass the resulting name as `setupDB`'s `templateDatabase`
// so each test clones a base-indexed database instead of re-indexing base.
// The template carries base's index but none of base's prerendered HTML, so
// it does not suit a test that reads base's HTML. `basePath` is the on-disk
// base realm source (packages/base).
export async function acquireBaseRealmTemplate(
  basePath: string,
  prerenderer: Prerenderer,
): Promise<string> {
  let cacheKey = baseRealmTemplateCacheKey(basePath, prerenderer);
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let existing = baseRealmTemplateCache.get(cacheKey);
  if (existing) {
    await existing.ready;
    return templateDatabaseName;
  }

  let entry: { ready: Promise<void> } = { ready: Promise.resolve() };
  entry.ready = buildBaseRealmTemplate(cacheKey, basePath, prerenderer).catch(
    async (error) => {
      baseRealmTemplateCache.delete(cacheKey);
      try {
        await dropDatabase(templateDatabaseName);
      } catch {
        // best-effort cleanup
      }
      throw error;
    },
  );
  baseRealmTemplateCache.set(cacheKey, entry);
  await entry.ready;
  return templateDatabaseName;
}

// Dedicated port for the throwaway base-realm server the template builder
// stands up so the prerenderer can fetch base modules during the cold index.
// Routed through `testPort()` like the rest of the suite so environment-mode
// runs offset it per environment — two parallel realm-test processes both
// building the template won't collide on `127.0.0.1` with EADDRINUSE. Kept
// just below the prerender port (testPort(4460)); the builder also tears its
// server down before any test's `beforeEach` binds its own ports.
const baseRealmTemplateBuilderPort = testPort(4459);

async function buildBaseRealmTemplate(
  cacheKey: string,
  basePath: string,
  prerenderer: Prerenderer,
): Promise<void> {
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let builderDatabaseName = builderDatabaseNameForCacheKey(cacheKey);

  let dbAdapter: PgAdapter | undefined;
  let publisher: QueuePublisher | undefined;
  let runner: QueueRunner | undefined;
  let httpServer: Server | undefined;
  let base: Realm | undefined;

  await dropDatabase(templateDatabaseName);
  await dropDatabase(builderDatabaseName);

  try {
    dbAdapter = await createTestPgAdapter({
      databaseName: builderDatabaseName,
      templateDatabase: migratedTestDatabaseTemplate,
    });
    publisher = new PgQueuePublisher(dbAdapter);
    runner = new PgQueueRunner({
      adapter: dbAdapter,
      workerId: 'base-template-worker',
    });

    let virtualNetwork = createVirtualNetwork();
    let localBaseRealmURL = new URL(
      `http://127.0.0.1:${baseRealmTemplateBuilderPort}/base/`,
    );
    virtualNetwork.addURLMapping(new URL(baseRealm.url), localBaseRealmURL);
    // Mirror the symmetry from createVirtualNetwork: register the
    // @cardstack/base/ realm-prefix mapping too. unresolveURL on the
    // virtual base-realm URL needs the prefix mapping to canonicalise
    // to RRI form, matching what the host-side prerender writes.
    virtualNetwork.addRealmMapping('@cardstack/base/', localBaseRealmURL.href);

    let definitionLookup = new CachingDefinitionLookup(
      dbAdapter,
      prerenderer,
      virtualNetwork,
      testCreatePrerenderAuth,
    );

    // The template holds base's index, not its prerendered HTML. A
    // from-scratch index of base spawns a whole-realm `prerender_html` job
    // that pre-warms base's module definitions and renders every base file
    // through the single in-process prerender tab. It takes longer than the
    // index itself, varies most under load, and the snapshot would wait for
    // it to drain. Nothing that clones this template reads base's HTML, and a
    // definition the pre-warm would have cached is looked up on first use.
    ({ realm: base } = await createRealm({
      definitionLookup,
      withWorker: true,
      skipPrerenderHtml: true,
      prerenderer,
      dir: basePath,
      realmURL: baseRealm.url,
      virtualNetwork,
      publisher,
      runner,
      dbAdapter,
      deferStartUp: true,
    }));
    virtualNetwork.mount(base.handle);

    let matrixClient = new MatrixClient({
      serverName: 'localhost',
      matrixURL: realmServerTestMatrix.url,
      username: realmServerTestMatrix.username,
      seed: realmSecretSeed,
    });
    let server = new RealmServer({
      realms: [base],
      reconciler: makeTestReconciler(dbAdapter, [base]),
      virtualNetwork,
      matrixClient,
      automationAccountStanding: testAutomationAdmissionChecks.accountStanding,
      realmServerSecretSeed,
      realmSecretSeed,
      grafanaSecret,
      aiBotDelegationSecret,
      matrixRegistrationSecret,
      realmsRootPath: dirSync().name,
      dbAdapter,
      queue: publisher,
      getIndexHTML,
      serverURL: new URL(`http://127.0.0.1:${baseRealmTemplateBuilderPort}`),
      assetsURL: new URL(`http://example.com/notional-assets-host/`),
      definitionLookup,
      prerenderer,
    });
    httpServer = server.listen(baseRealmTemplateBuilderPort);
    let phaseStartedAt = Date.now();
    let logPhase = (phase: string) => {
      let now = Date.now();
      console.log(
        `[base-template-build] ${phase} took ${now - phaseStartedAt}ms`,
      );
      phaseStartedAt = now;
    };
    await withIndexProgressHeartbeat(
      'base-realm template build (base.start)',
      dbAdapter,
      () => base!.start(),
    );
    logPhase('base.start');

    await withIndexProgressHeartbeat(
      'base-realm template build (queue drain)',
      dbAdapter,
      () => waitForQueueIdle(builderDatabaseName),
    );
    logPhase('queue drain');

    await closeServer(httpServer);
    httpServer = undefined;
    base.__testOnlyClearCaches();
    base = undefined;

    await publisher.destroy();
    publisher = undefined;
    await runner.destroy();
    runner = undefined;
    await dbAdapter.close();
    dbAdapter = undefined;
    logPhase('teardown');

    await createTemplateSnapshot(builderDatabaseName, templateDatabaseName);
    logPhase('snapshot');
  } finally {
    if (httpServer) {
      try {
        await closeServer(httpServer);
      } catch {
        // best-effort cleanup
      }
    }
    if (publisher) {
      try {
        await publisher.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (runner) {
      try {
        await runner.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (dbAdapter && !dbAdapter.isClosed) {
      try {
        await dbAdapter.close();
      } catch {
        // best-effort cleanup
      }
    }
    try {
      await dropDatabase(builderDatabaseName);
    } catch {
      // best-effort cleanup
    }
  }
}

async function acquirePermissionedRealmsTemplate(
  options: SetupPermissionedRealmsCachedOptions,
): Promise<{ cacheKey: string; templateDatabaseName: string }> {
  let cacheKey = permissionedRealmsTemplateCacheKey(options);
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let existing = permissionedRealmTemplateCache.get(cacheKey);
  if (existing) {
    await existing.ready;
    return { cacheKey, templateDatabaseName };
  }

  let entry: CachedPermissionedRealmTemplateEntry = {
    ready: Promise.resolve(),
  };
  entry.ready = buildPermissionedRealmsTemplate(cacheKey, options).catch(
    async (error) => {
      permissionedRealmTemplateCache.delete(cacheKey);
      try {
        await dropDatabase(templateDatabaseName);
      } catch {
        // best-effort cleanup
      }
      throw error;
    },
  );
  permissionedRealmTemplateCache.set(cacheKey, entry);
  await entry.ready;
  return { cacheKey, templateDatabaseName };
}

export function setupPermissionedRealmsCached(
  hooks: NestedHooks,
  options: SetupPermissionedRealmsCachedOptions,
) {
  // Same up-front validation as setupPermissionedRealmCached so the
  // per-realm fileSystem/fixture conflict errors at test-module load
  // time rather than at beforeEach inside startPermissionedRealmsFixture.
  for (let realm of options.realms) {
    if (realm.fileSystem && realm.fixture) {
      throw new Error(
        `setupPermissionedRealmsCached: realm "${realm.realmURL}" passed both \`fileSystem\` and \`fixture\` — pass one or the other, not both`,
      );
    }
  }
  let acquiredTemplateDatabase: string | undefined;

  hooks.before(async function (assert) {
    // See setupPermissionedRealmCached: the first acquisition builds the
    // fixture realms' indexes, whole-realm prerender_html jobs included.
    assert.timeout(300_000);
    let { templateDatabaseName } =
      await acquirePermissionedRealmsTemplate(options);
    acquiredTemplateDatabase = templateDatabaseName;
  });

  setupPermissionedRealms(hooks, {
    ...options,
    dbTemplateDatabase: () => acquiredTemplateDatabase,
  });
}

// Builds a template database once per key, for `setupDB`'s
// `templateDatabase`, so each test starts from realms already indexed. It is
// for a suite the cached realm helpers above don't fit, such as several realms
// on one realm server: `build` brings up what the suite's own `beforeEach`
// does and returns how to tear it down. Once the builder's queue drains, its
// database is snapshotted as the template.
//
// A realm that boots on a copy finds its index there and skips its boot index
// (see `Realm#startup`), so the copy has to hold what each test would index:
// `key` must change whenever what `build` writes does. The cache spans the
// whole test process, so a module's key must also differ from every other
// module's: use its full path (`import.meta.filename`), not its basename,
// which modules in different directories can share.
export function setupTestDatabaseTemplate(
  hooks: NestedHooks,
  {
    key,
    build,
  }: {
    key: unknown;
    build: (args: {
      dbAdapter: PgAdapter;
      publisher: QueuePublisher;
      runner: QueueRunner;
    }) => Promise<() => Promise<void>>;
  },
): () => string | undefined {
  let cacheKey = hashCacheKeyPayload({ kind: 'test-database-template', key });
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let acquiredTemplateDatabase: string | undefined;

  hooks.before(async function (assert) {
    // The first acquisition indexes every realm `build` brings up, inside the
    // module's first test's budget.
    assert.timeout(300_000);
    let existing = permissionedRealmTemplateCache.get(cacheKey);
    if (!existing) {
      existing = {
        ready: buildTestDatabaseTemplate(cacheKey, build).catch(
          async (error) => {
            permissionedRealmTemplateCache.delete(cacheKey);
            try {
              await dropDatabase(templateDatabaseName);
            } catch {
              // best-effort cleanup
            }
            throw error;
          },
        ),
      };
      permissionedRealmTemplateCache.set(cacheKey, existing);
    }
    await existing.ready;
    acquiredTemplateDatabase = templateDatabaseName;
  });

  return () => acquiredTemplateDatabase;
}

// The `simple` fixture realm at `simpleRealmServerURL`, alone on its own
// realm server. Every call writes the realm into a fresh directory. The
// `realm-server-test-template-database` lint rule lists this function by name
// as a realm starter, as it does any exported helper that brings up realms.
export const simpleRealmServerURL = new URL('http://127.0.0.1:0/test/');

export async function startSimpleRealmServer({
  dbAdapter,
  publisher,
  runner,
  domainsForPublishedRealms,
  secureOriginURL,
  googleSignIn,
  clientAddress,
  accountSwitcherEnabled,
  matrixModuleSecret,
}: {
  dbAdapter: PgAdapter;
  publisher: QueuePublisher;
  runner: QueueRunner;
  // These change how the server answers, not what it indexes, so every caller
  // shares the one template `setupSimpleRealmServerTemplate` builds.
  domainsForPublishedRealms?: Parameters<
    typeof runTestRealmServer
  >[0]['domainsForPublishedRealms'];
  secureOriginURL?: URL;
  googleSignIn?: Parameters<typeof runTestRealmServer>[0]['googleSignIn'];
  clientAddress?: Parameters<typeof runTestRealmServer>[0]['clientAddress'];
  accountSwitcherEnabled?: boolean;
  matrixModuleSecret?: string;
}): Promise<Server> {
  let realmsRootPath = join(dirSync().name, 'realm_server_simple');
  let testRealmDir = join(realmsRootPath, 'test');
  ensureDirSync(testRealmDir);
  copySync(fixtureDir('simple'), testRealmDir);
  let { testRealmHttpServer } = await runTestRealmServer({
    virtualNetwork: createVirtualNetwork(),
    testRealmDir,
    realmsRootPath,
    realmURL: simpleRealmServerURL,
    dbAdapter,
    publisher,
    runner,
    matrixURL,
    domainsForPublishedRealms,
    secureOriginURL,
    googleSignIn,
    clientAddress,
    accountSwitcherEnabled,
    matrixModuleSecret,
  });
  return testRealmHttpServer;
}

// A template database holding the realm `startSimpleRealmServer` brings up.
// Every module that uses it shares one key, so a test run indexes the realm
// once. Pass it to `setupDB` and call `startSimpleRealmServer` in its
// `beforeEach`.
export function setupSimpleRealmServerTemplate(hooks: NestedHooks) {
  return setupTestDatabaseTemplate(hooks, {
    key: 'simple-realm-server',
    build: async (args) => {
      let server = await startSimpleRealmServer(args);
      return () => closeServer(server);
    },
  });
}

async function buildTestDatabaseTemplate(
  cacheKey: string,
  build: Parameters<typeof setupTestDatabaseTemplate>[1]['build'],
): Promise<void> {
  let templateDatabaseName = templateDatabaseNameForCacheKey(cacheKey);
  let builderDatabaseName = builderDatabaseNameForCacheKey(cacheKey);

  let dbAdapter: PgAdapter | undefined;
  let publisher: QueuePublisher | undefined;
  let runner: QueueRunner | undefined;
  let teardown: (() => Promise<void>) | undefined;

  await dropDatabase(templateDatabaseName);
  await dropDatabase(builderDatabaseName);

  try {
    dbAdapter = await createTestPgAdapter({
      databaseName: builderDatabaseName,
      templateDatabase: migratedTestDatabaseTemplate,
    });
    publisher = new PgQueuePublisher(dbAdapter);
    runner = new PgQueueRunner({
      adapter: dbAdapter,
      workerId: 'template-worker',
    });

    teardown = await build({ dbAdapter, publisher, runner });
    await waitForQueueIdle(builderDatabaseName);
    await teardown();
    teardown = undefined;

    await publisher.destroy();
    publisher = undefined;
    await runner.destroy();
    runner = undefined;
    await dbAdapter.close();
    dbAdapter = undefined;

    await createTemplateSnapshot(builderDatabaseName, templateDatabaseName);
  } finally {
    if (teardown) {
      try {
        await teardown();
      } catch {
        // best-effort cleanup
      }
    }
    if (publisher) {
      try {
        await publisher.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (runner) {
      try {
        await runner.destroy();
      } catch {
        // best-effort cleanup
      }
    }
    if (dbAdapter && !dbAdapter.isClosed) {
      try {
        await dbAdapter.close();
      } catch {
        // best-effort cleanup
      }
    }
    try {
      await dropDatabase(builderDatabaseName);
    } catch {
      // best-effort cleanup
    }
  }
}

export function createJWT(
  realm: Realm,
  user: string,
  permissions: RealmPermissions['user'] = [],
) {
  return realm.createJWT(
    {
      user,
      realm: realm.url,
      permissions,
      sessionRoom: `test-session-room-for-${user}`,
      realmServerURL: realm.realmServerURL,
    },
    '7d',
  );
}

// Collects the telemetry events automation runs emit, until the test clears
// the sink with `setAutomationRunTelemetrySink(undefined)`. A `capacity`
// event belongs to no run: the test prerender server, which runs in this
// process, emits one on a timer while it holds a run's tab, including a tab
// an earlier test module's run left open. So it can arrive during any test,
// and is left out.
export function collectAutomationRunEvents() {
  let events: Exclude<AutomationRunEvent, AutomationRunCapacityEvent>[] = [];
  setAutomationRunTelemetrySink((event) => {
    if (event.kind !== 'capacity') {
      events.push(event);
    }
  });
  return events;
}

// Where `automationFixture` puts its Automation card in a realm, relative
// to the realm's root.
export const TEST_AUTOMATION_PATH = 'automation/test-run';

// Per-run caps that no test reaches unless it means to.
export const ROOMY_AUTOMATION_CAPS = {
  callApiCalls: 1000,
  responseBytes: 100 * 1024 * 1024,
  resolveCalls: 1000,
  aiCredits: 100000,
  writes: 1000,
  seconds: 600,
  dailyCredits: null,
  monthlyCredits: 100000,
};

// Fixture files for an Automation card at `path` (`TEST_AUTOMATION_PATH`) that
// declares `operations` (each type's operations by name) and `caps`, with a
// script beside it. The card adopts from the catalog's Automation card, so a
// module using it calls `setupCatalogTestSubset(hooks)`. A run of it is made
// with `createAutomationRunToken`'s `automation` option.
export function automationFixture({
  operations,
  caps = {},
  path = TEST_AUTOMATION_PATH,
  triggers = [],
  batchedAI = false,
}: {
  operations: {
    type: { module: string; name: string };
    names: string[];
  }[];
  caps?: Partial<Record<keyof typeof ROOMY_AUTOMATION_CAPS, number | null>>;
  // The card's triggers, as the card stores them (`kind`, `label`, and the
  // fields for that kind).
  triggers?: Record<string, unknown>[];
  // Where the card goes, relative to the realm's root, for a realm that
  // holds more than one.
  path?: string;
  // Whether the card turns on batched AI.
  batchedAI?: boolean;
}): Record<string, string> {
  let scriptName = `${path.split('/').pop()}-script.js`;
  return {
    [`${path}.json`]: JSON.stringify({
      data: {
        type: 'card',
        attributes: {
          cardInfo: { name: 'Test automation' },
          triggers,
          operations: operations.flatMap(({ type, names }) =>
            names.map((operation) => ({
              targetType: { module: type.module, name: type.name },
              operation,
            })),
          ),
          caps: { ...ROOMY_AUTOMATION_CAPS, ...caps },
          params: [],
          ...(batchedAI ? { batchedAI: true } : {}),
        },
        relationships: {
          script: { links: { self: `./${scriptName}` } },
        },
        meta: { adoptsFrom: automationRef },
      },
    }),
    [`${path}-script.js`]: 'export default async function () {}\n',
  };
}

// The run token of a new run of an automation in `realm`, acting as
// `actsAs`: what an automation run's calls carry. The run is started by
// `attempt` and is running, so the token is admitted until the run's row
// changes or `timeLimitSeconds` pass. `automation` is the automation card's
// path in the realm (`TEST_AUTOMATION_PATH` for `automationFixture`'s);
// without it the run is of a card that doesn't exist, so it declares
// nothing.
//
// A run's `callApi` is served only by a binding with an automation approval
// matching the version the run's attempt recorded. `approveBindings` gives
// the run what a switched-on automation whose key owners approved it has: a
// row for its automation, a recorded version, and an approval of that
// version by each binding in the realm as the token is made. A test
// that approves a binding after making the token makes a new one.
export async function createAutomationRunToken(
  dbAdapter: DBAdapter,
  realm: Realm,
  actsAs: string,
  {
    attempt = 1,
    readRealms = [],
    grantedRealms = [],
    writeRealms = [],
    writesCap = 100,
    timeLimitSeconds = 600,
    automation,
    approveBindings = false,
    trigger = 'test',
  }: {
    attempt?: number;
    readRealms?: string[];
    // Other realms the automation's card names, and those of them it gives
    // `write` (ADR 026 §1.6).
    grantedRealms?: string[];
    writeRealms?: string[];
    writesCap?: number;
    timeLimitSeconds?: number;
    automation?: string;
    approveBindings?: boolean;
    // The run's trigger label.
    trigger?: string;
  } = {},
): Promise<{ token: string; run: AutomationRun }> {
  let created = await createAutomationRun(dbAdapter, {
    automationId: rri(
      `${realm.url}${automation ?? `Automation/test-${randomUUID()}`}`,
    ),
    realm: ri(realm.url),
    trigger,
    slot: randomUUID(),
    actsAs,
  });
  let start = await startAutomationRunAttempt(dbAdapter, created.id, attempt);
  if (start.kind !== 'run') {
    throw new Error(`expected the test run to start, got ${start.kind}`);
  }
  if (approveBindings) {
    await approveRunForRealmBindings(dbAdapter, realm, start.run);
  }
  let token = mintRunToken({
    realmSecretSeed,
    run: start.run,
    realmURL: realm.url,
    readRealms,
    grantedRealms,
    writeRealms,
    writesCap,
    realmServerURL: realm.realmServerURL,
    timeLimitSeconds,
  });
  return { token, run: start.run };
}

// The worker's commit token for the run that `runToken` names: the same
// claims, marked `commit`, which only a realm's `/_run-commit` and
// `/_run-commit-check` admit, and which those routes require.
// A token that finishes a decided commit (`applyOnly`) comes back as it is.
export function runCommitTokenFor(runToken: string): string {
  let claims = jsonwebtoken.decode(runToken) as jsonwebtoken.JwtPayload;
  if (claims.run?.applyOnly) {
    return runToken;
  }
  return jsonwebtoken.sign(
    { ...claims, run: { ...claims.run, commit: true } },
    runTokenSecret(realmSecretSeed),
  );
}

const TEST_RUN_VERSION = {
  capabilityKey: 'test-run-capability',
  caps: JSON.stringify({ callApiCalls: 1000 }),
};

// Approves `run`'s automation for every binding in `realm`, whatever its
// state (so a suspended or changed binding still answers its own refusal), at the
// version the run records, as each key's owner approving the automation at
// switch-on does. The automation's row is written if it has none, with the
// run's identity as payer.
async function approveRunForRealmBindings(
  dbAdapter: DBAdapter,
  realm: Realm,
  run: AutomationRun,
): Promise<void> {
  await dbAdapter.execute(
    `INSERT INTO automations (automation_id, realm, payer, caps_snapshot, scheduled_since)
     VALUES ($1, $2, $3, '{}'::jsonb, now())
     ON CONFLICT (automation_id) DO NOTHING`,
    { bind: [run.automationId, run.realm, run.actsAs] },
  );
  // The run records a version but no operations, so its admission checks
  // the operations its card declares as the realm reads them.
  await dbAdapter.execute(
    `UPDATE automation_runs
        SET version_scope_key = $1, version_capability_key = $1,
            version_caps = $2::jsonb
      WHERE id = $3`,
    {
      bind: [TEST_RUN_VERSION.capabilityKey, TEST_RUN_VERSION.caps, run.id],
    },
  );
  await dbAdapter.execute(
    `INSERT INTO automation_key_approvals (automation_id, binding_id, approved_by, version, scope_key, capability_key, caps)
     SELECT $1, b.id, b.approved_by, '{"caps": {}}'::jsonb, $2, $2, $3::jsonb
       FROM key_bindings b
      WHERE b.realm_url = $4
     ON CONFLICT (automation_id, binding_id) DO UPDATE
       SET scope_key = EXCLUDED.scope_key,
           capability_key = EXCLUDED.capability_key, caps = EXCLUDED.caps`,
    {
      bind: [
        run.automationId,
        TEST_RUN_VERSION.capabilityKey,
        TEST_RUN_VERSION.caps,
        realm.url,
      ],
    },
  );
}

// Variant that builds a realm JWT from URL + seed instead of a Realm
// instance. Useful when the realm hasn't been mounted yet (Phase 3 lazy
// mount): the request that carries this JWT is the trigger that mounts
// the realm. Auth verification on the server side uses the same shared
// realmSecretSeed regardless of which Realm instance handles the
// request, so the token is accepted as long as the URL claim matches.
export function createJWTForRealmURL({
  realmURL,
  realmServerURL,
  user,
  permissions = [],
}: {
  realmURL: string;
  realmServerURL: string;
  user: string;
  permissions?: RealmPermissions['user'];
}) {
  return jwtSign(
    {
      user,
      realm: realmURL,
      permissions,
      sessionRoom: `test-session-room-for-${user}`,
      realmServerURL,
    },
    realmSecretSeed,
    { expiresIn: '7d' },
  );
}

export const cardInfo = {
  notes: null,
  name: null,
  summary: null,
  cardThumbnailURL: null,
};

// Builds the JSON string for a /realm.json RealmConfig card from a flat
// config object ({ name, iconURL, backgroundURL, ... }). The card stores
// `name` under cardInfo.name (matching the CardDef slot); other fields land
// on attributes directly. Mirrors the host helper so realm-server tests can
// build the same shape without depending on host.
// Waits, where needed, until the current anonymous rate-limit window has
// enough of itself left for a test's requests to land in it together. The
// limiter counts in fixed windows aligned to multiples of `windowSeconds`, so
// two requests either side of a boundary are counted in different windows,
// and a test that expects the second to be refused would see it admitted.
export async function clearOfRateLimitWindowEdge(
  limit: unknown,
  marginSeconds = 30,
): Promise<void> {
  let windowSeconds = (limit as { windowSeconds?: unknown } | undefined)
    ?.windowSeconds;
  if (typeof windowSeconds !== 'number' || windowSeconds <= 0) {
    return;
  }
  let margin = Math.min(marginSeconds, windowSeconds / 2);
  let left = windowSeconds - ((Date.now() / 1000) % windowSeconds);
  if (left < margin) {
    await new Promise((resolve) => setTimeout(resolve, left * 1000 + 50));
  }
}

export function realmConfigCardJSON(
  config: {
    name?: string;
    iconURL?: string;
    backgroundURL?: string;
    includePrerenderedDefaultRealmIndex?: boolean;
    allowArbitraryCaptures?: boolean;
    // The realm's own settings, which a card operation reads with
    // `realmConfig("key")`.
    config?: Record<string, unknown>;
    // The pointer to the realm's policy card. Typed loosely so a test can
    // write a malformed one.
    policy?: unknown;
  } = {},
): string {
  let attrs: Record<string, unknown> = {};
  if (config.name !== undefined) {
    attrs.cardInfo = { name: config.name };
  }
  if (config.iconURL !== undefined) {
    attrs.iconURL = config.iconURL;
  }
  if (config.backgroundURL !== undefined) {
    attrs.backgroundURL = config.backgroundURL;
  }
  if (config.includePrerenderedDefaultRealmIndex !== undefined) {
    attrs.includePrerenderedDefaultRealmIndex =
      config.includePrerenderedDefaultRealmIndex;
  }
  if (config.allowArbitraryCaptures !== undefined) {
    attrs.allowArbitraryCaptures = config.allowArbitraryCaptures;
  }
  if (config.config !== undefined) {
    attrs.config = config.config;
  }
  if (config.policy !== undefined) {
    attrs.policy = config.policy;
  }
  return JSON.stringify({
    data: {
      type: 'card',
      attributes: attrs,
      meta: {
        adoptsFrom: {
          module: '@cardstack/base/realm-config',
          name: 'RealmConfig',
        },
      },
    },
  });
}

// What the test Matrix server says of each account an automation run's
// admission asks about. An account not named here is usable; a test that
// deactivates one sets it here and clears it when it's done.
export const testAccountStandings = new Map<string, AccountStanding>();

// The admission checks a test worker uses: account standings read from
// `testAccountStandings` rather than the Matrix server, where the test users
// have no accounts.
export const testAutomationAdmissionChecks: AutomationAdmissionChecks = {
  accountStanding: async (user) => testAccountStandings.get(user) ?? 'usable',
};

// A resume's admission that admits every payer, for a test of what resuming
// does once its payer is admitted.
export async function admitAnyPayer(
  _payer: string,
  _firstRun: { at: number | null },
): Promise<undefined> {
  return undefined;
}
