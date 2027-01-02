import './instrument.ts';
import './setup-logger.ts'; // This should be first
import './lib/wtfnode-on-signal.ts';
import { findOrMountRealm } from './lib/realm-routing.ts';
import {
  Notifications,
  readNotificationsEnabled,
} from './lib/notifications/index.ts';
import { DEFAULT_GOOGLE_ISSUER } from './lib/google-sign-in.ts';
import { readConnectEnabled } from './lib/boxel-connect.ts';
import { readMcpProbeEnabled } from './lib/mcp-probe.ts';
import {
  ACCOUNT_SETUP_LIMIT,
  ACCOUNT_SETUP_LIMIT_VAR,
  parseAccountSetupLimit,
} from './lib/session-room.ts';
import { callerLimitFormat } from './lib/oauth-provider/caller-limit.ts';
import {
  readAuthorizationLimit,
  readDeviceCodeLimit,
  readLoopbackNetworkCheck,
  readTokenLimit,
  readNewClientLimit,
  readOAuthProviderConfig,
  readUnconnectedClientCap,
} from './lib/oauth-provider/config.ts';
import { writeSync } from 'node:fs';
import {
  CardDocumentCache,
  Realm,
  VirtualNetwork,
  isPrefixForm,
  logger,
  Deferred,
  CachingDefinitionLookup,
  claimHostShellGeneration,
  reportableHostShellGeneration,
  parseRateLimitSpec,
  markRealmPublishable,
  ri,
} from '@cardstack/runtime-common';
import { NodeAdapter } from './node-realm.ts';
import { sizeLimitsFromEnv } from './lib/size-limits.ts';
import yargs from 'yargs';
import { RealmServer } from './server.ts';
import * as Sentry from '@sentry/node';
import {
  PgAdapter,
  PgQueuePublisher,
  PostgresChangeJournal,
  SessionProbe,
  startSessionSampling,
} from '@cardstack/postgres';
import { GitRealmHistoryReader } from '@cardstack/realm-historian/src/reader';
import { gitSupportsSha256 } from '@cardstack/realm-historian/src/repo-format';
import { MatrixClient } from '@cardstack/runtime-common/matrix-client';

import 'decorator-transforms/globals';
import { createRemotePrerenderer } from './prerender/remote-prerenderer.ts';
import { buildCreatePrerenderAuth } from './prerender/auth.ts';
import { createMediaCacheAdapterFromEnv } from './media-cache/index.ts';
import {
  isEnvironmentMode,
  getEnvironmentSlug,
  serviceURL,
  registerService,
  deregisterEnvironment,
} from './lib/dev-service-registry.ts';
import { writeRuntimeMetadataFile } from './lib/runtime-metadata-file.ts';
import { runRegistryBackfillWithAdvisoryLock } from './lib/realm-registry-backfill.ts';
import {
  RealmRegistryReconciler,
  type RealmRegistryRow,
} from './lib/realm-registry-reconciler.ts';
import { mountableRealmDiskPath } from './lib/realm-disk-path.ts';
import { findRealm } from './lib/realm-routing.ts';
import { RealmFileChangesListener } from './lib/realm-file-changes-listener.ts';
import { RealmIndexUpdatedListener } from './lib/realm-index-updated-listener.ts';
import { ModuleCacheInvalidationListener } from './lib/module-cache-invalidation-listener.ts';
import { ModuleCacheCoordinator } from './lib/module-cache-coordination.ts';
import { JobsFinishedListener } from './lib/jobs-finished-listener.ts';
import { JobScopedSearchCache } from './job-scoped-search-cache.ts';
import { startHealthSampler } from './health-sampler.ts';
import { realmEventDispatcher } from './realm-event-dispatcher.ts';
import { emptyAllRetiredRealmEventRooms } from './realm-event-rooms.ts';
import { healthCheckUserAgents } from './middleware/index.ts';
import {
  isDeployedServerURL,
  startOutboundGuard,
} from './lib/outbound/client.ts';
import { createCallApiSender } from './lib/outbound/call-api-sender.ts';
import { publishedMountOf } from './lib/published-realm.ts';
import {
  createPolicyWriteAuditor,
  seedSharedKeyOpenings,
} from './lib/policy-share-audit.ts';
import { setKeyLimitNoticeSender } from './lib/key-limits.ts';
import { setKeyApprovalNoticeSender } from './lib/automation-key-approval-notices.ts';
import { createSendEvent } from '@cardstack/runtime-common/send-event';
import { realmPolicyPointer } from './lib/realm-policy-pointer.ts';
import { probeIntervalFromEnv } from './lib/key-grant-rejection.ts';
import {
  keyLimitDefaultsFromEnv,
  setKeyLimitDefaults,
} from './lib/key-limit-settings.ts';
import {
  reportPlaintextCensus,
  reportSealedCensus,
  secretsKeyring,
  startSecretsAtRest,
} from './lib/secrets-at-rest/index.ts';
import { initIndexerVersion } from './lib/indexer-version.ts';
import { buildLinkShapePolicy } from './search-inflight.ts';
import { startEventLoopHeartbeat } from './liveness/event-loop-heartbeat.ts';
import { startLivenessResponder } from './liveness/index.ts';
import { resolveFullIndexOnStartup } from './lib/full-index-on-startup.ts';
import {
  matrixFederationAllowlistFromEnv,
  matrixServerNameFromEnv,
} from './utils/matrix-server-name.ts';
import { systemInitiatedIndexPriority } from '@cardstack/runtime-common/jobs/indexing';
import { checkPricingAtStartup } from './lib/pricing.ts';
import { recordCurrentPricing } from './lib/metered-charge.ts';
import { startRecordingFileTraffic } from './lib/file-traffic.ts';
import { transpilerIdentity } from './lib/transpiler-identity.ts';
import { ModuleCompilePool } from './lib/module-compile-pool.ts';
import { NodeDefinitionPool } from './lib/node-definition-pool.ts';
import { boxelApi, boxelApiForRealms } from './lib/oauth-provider/boxel-api.ts';
import { buildRegistry, oauthIssuer } from './lib/oauth-provider/registry.ts';

// FD-level synchronous stderr write — `writeSync(2, ...)` calls the
// write(2) syscall directly, bypassing Node's stream layer.
// `process.stderr.write` is libuv-async when stderr is a pipe (the
// Docker / ECS case), so it can be lost if the process exits before
// libuv flushes. Stamps that fire just before death need to use the
// FD-level form. Proof the Node process actually started, at what
// pid/ppid, independent of the logger pipeline.
writeSync(
  2,
  `[realm-server] STARTUP pid=${process.pid} ppid=${process.ppid} argv=${JSON.stringify(process.argv)}\n`,
);

let log = logger('main');
checkPricingAtStartup('realm-server');
const runtimeMetadataFile = process.env.TEST_HARNESS_REALM_SERVER_METADATA_FILE;

function writeRuntimeMetadata(payload: unknown): void {
  writeRuntimeMetadataFile(runtimeMetadataFile, 'realm-server', payload);
}

if (process.env.NODE_ENV === 'test') {
  (globalThis as any).__environment = 'test';
}

const REALM_SERVER_SECRET_SEED = process.env.REALM_SERVER_SECRET_SEED;
if (!REALM_SERVER_SECRET_SEED) {
  console.error(
    `The REALM_SERVER_SECRET_SEED environment variable is not set. Please make sure this env var has a value`,
  );
  process.exit(-1);
}

const REALM_SECRET_SEED = process.env.REALM_SECRET_SEED;
if (!REALM_SECRET_SEED) {
  console.error(
    `The REALM_SECRET_SEED environment variable is not set. Please make sure this env var has a value`,
  );
  process.exit(-1);
}

const GRAFANA_SECRET = process.env.GRAFANA_SECRET;
if (!GRAFANA_SECRET) {
  console.error(
    `The GRAFANA_SECRET environment variable is not set. Please make sure this env var has a value`,
  );
  process.exit(-1);
}

// The Grafana whose signing keys verify operator actions proxied through it.
// Local and test runs work without it, so its absence is a warning, not a
// startup failure.
const GRAFANA_URL = process.env.GRAFANA_URL || undefined;
if (!GRAFANA_URL) {
  console.warn(
    `GRAFANA_URL is not set: operator actions proxied through Grafana will be refused`,
  );
}

const MATRIX_URL = process.env.MATRIX_URL;
if (!MATRIX_URL) {
  console.error(
    `The MATRIX_URL environment variable is not set. Please make sure this env var has a value`,
  );
  process.exit(-1);
}

const REALM_SERVER_MATRIX_USERNAME = process.env.REALM_SERVER_MATRIX_USERNAME;
if (!REALM_SERVER_MATRIX_USERNAME) {
  console.error(
    `The REALM_SERVER_MATRIX_USERNAME environment variable is not set. Please make sure this env var has a value`,
  );
  process.exit(-1);
}

const MATRIX_REGISTRATION_SHARED_SECRET =
  process.env.MATRIX_REGISTRATION_SHARED_SECRET;

// Shared secret authenticating ai-bot's delegation requests (CS-11552).
// Optional: when unset, the /_delegate-session endpoint responds 503 and mints
// nothing, so the pull-model feature stays inert until the secret is
// provisioned (and rotated, CS-11567) alongside ai-bot.
const AI_BOT_DELEGATION_SECRET = process.env.AI_BOT_DELEGATION_SECRET;

// Shared secret every Boxel Synapse module presents when it calls the realm
// server, such as the invite module asking `/_invite-check` whether one user
// may invite another (ADR 011 §1.6, ADR 061 §1.4). Each module reads the same
// value from its config in homeserver.yaml. The old name is read while
// deployments move to the new one. Optional: when unset those endpoints
// respond 503, which the modules treat as a denial.
const MATRIX_MODULE_SECRET =
  process.env.MATRIX_MODULE_SECRET || process.env.MATRIX_INVITE_CHECK_SECRET;

// Keeps other accounts on the secure origin and switches between them
// (ADR 061 §1.5). Off unless `true`: a deployment turns it on only once its
// homeserver loads the `boxel_handoff` module.
const ACCOUNT_SWITCHER_ENABLED =
  process.env.ACCOUNT_SWITCHER_ENABLED === 'true';

// Synapse admin credentials. Optional: only consumed by operator-action
// endpoints that need to admin-impersonate a target user to read or write
// their account_data on their behalf (synapse admin tokens can read but
// not write another user's account_data). When unset on a localhost
// matrix homeserver, the grafana upsert handler defaults to the dev
// admin/password pair register-matrix-users.ts creates.
const MATRIX_ADMIN_USERNAME = process.env.MATRIX_ADMIN_USERNAME;
const MATRIX_ADMIN_PASSWORD = process.env.MATRIX_ADMIN_PASSWORD;

// How long shutdown waits for queued realm events to go out. Kept well inside
// the grace period a deploy gives a stopping task before it is killed.
const REALM_EVENT_DRAIN_MS = 10_000;

// The Google client the secure window signs in with: the Matrix server's own,
// so a user sees no new consent. Both unset, the secure window offers only a
// password. GOOGLE_OAUTH_ISSUER points it at a stand-in provider in tests.
const GOOGLE_OAUTH_CLIENT_ID = process.env.GOOGLE_OAUTH_CLIENT_ID;
const GOOGLE_OAUTH_CLIENT_SECRET = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
const googleSignIn =
  GOOGLE_OAUTH_CLIENT_ID && GOOGLE_OAUTH_CLIENT_SECRET
    ? {
        clientId: GOOGLE_OAUTH_CLIENT_ID,
        clientSecret: GOOGLE_OAUTH_CLIENT_SECRET,
        issuer: process.env.GOOGLE_OAUTH_ISSUER || DEFAULT_GOOGLE_ISSUER,
      }
    : undefined;

if (process.env.DISABLE_MODULE_CACHING === 'true') {
  console.warn(
    `module caching has been disabled, module executables will be served directly from the filesystem`,
  );
}

const ENABLE_FILE_WATCHER = process.env.ENABLE_FILE_WATCHER === 'true';
// REALM_SERVER_FULL_INDEX_ON_STARTUP is a three-state override (resolved in
// lib/full-index-on-startup.ts) that controls whether each realm runs a
// from-scratch index when its process boots. The `isNewIndex` branch in
// Realm.start() is independent of this flag, so a brand-new (empty) index
// still builds on first boot regardless of which value is set here.
//   - default (unset, or any value other than 'true' / 'false'): only
//     kind='bootstrap' realms (the ones passed via the CLI --path args,
//     e.g. base / catalog / skills) full-index on startup. kind='source'
//     (user realms) and kind='published' realms skip the boot reindex.
//   - 'true': every realm full-indexes on startup, regardless of kind.
//     Matches the pre-flip behavior.
//   - 'false': suppresses the env-driven full-index for every kind. Used by
//     the cached-index dev flow (scripts/import-cached-index.sh) where the
//     index tables were just restored from a recent CI snapshot.
// The deploy-time platform-code reindex flows through a different path
// (handle-post-deployment.ts + boxel-ui checksum), so flipping the default
// here does not affect post-deploy reindex storms.
const FULL_INDEX_ON_STARTUP_OVERRIDE =
  process.env.REALM_SERVER_FULL_INDEX_ON_STARTUP;
// When set to 'true', skip the unconditional modules-cache clear on startup.
// Used by the software-factory test harness, which restores a known-good
// modules cache from a template database (URLs already rewritten to match
// the runtime port) and would otherwise pay a full cold prerender on every
// test's first lookupDefinition.
const SKIP_MODULES_CACHE_CLEAR_ON_STARTUP =
  process.env.REALM_SERVER_SKIP_MODULES_CACHE_CLEAR_ON_STARTUP === 'true';
// When set to 'true', every realm in this process mounts and serves source
// without running a from-scratch index on startup (even on a new/empty index).
// Definitions resolve lazily via the prerenderer on first lookup. Used by the
// realm-server test stack's boot realm server: the suite runs its own
// in-process realms and only needs the boot realms to serve source, so
// skipping their boot index removes both the ~minutes-long startup wait and
// the prerender-pool contention that index would create with the tests.
const SKIP_BOOT_INDEX = process.env.REALM_SERVER_SKIP_BOOT_INDEX === 'true';

// How long a grant whose key the vendor rejected waits between probes.
const KEY_GRANT_PROBE_INTERVAL_MS = probeIntervalFromEnv();
// The limits a share or key gets where its owner set none.
setKeyLimitDefaults(keyLimitDefaultsFromEnv());
// CS-10953 cross-process prerender coalesce. Off by default — flip on
// after a stage burn-in. Effectively inert at N=1 (no contention; the
// in-process #inFlight coalescer already dedups same-process callers),
// but the extra BEGIN/try-lock/COMMIT roundtrip on every cache miss is
// measurable, so we ship dormant and flip explicitly. At N>1 enables
// 1-prerender-per-fleet on cold fan-out.
const PRERENDER_COALESCE_ACROSS_PROCESSES =
  process.env.PRERENDER_COALESCE_ACROSS_PROCESSES === 'true';

// How much of a card's link graph each live read carries, chosen per realm
// from the load this process is under. The construction, and why it is not an
// operator setting, live beside the gate it reads in `search-inflight.ts`.
const linkShapePolicy = buildLinkShapePolicy();

// The rate limit callers a realm's policy admits without a session get, as
// `requests/windowSeconds`, through every policy grant that sets none of its
// own. Unset, `DEFAULT_ANONYMOUS_RATE_LIMIT`. Every realm reports it in its
// info, so a policy's editor can show it. A value that is not a limit stops
// the server rather than leaving every realm on a limit nobody chose.
const anonymousRateLimit = process.env.BOXEL_ANONYMOUS_RATE_LIMIT
  ? parseRateLimitSpec(process.env.BOXEL_ANONYMOUS_RATE_LIMIT)
  : undefined;
if (process.env.BOXEL_ANONYMOUS_RATE_LIMIT && !anonymousRateLimit) {
  throw new Error(
    `BOXEL_ANONYMOUS_RATE_LIMIT must be a limit as requests/windowSeconds, for example 300/60, not "${process.env.BOXEL_ANONYMOUS_RATE_LIMIT}"`,
  );
}

// The limit on first-time account setups, as named parts of
// `requests/windowSeconds` (see `parseCallerLimit`). Unset,
// `ACCOUNT_SETUP_LIMIT`. A value that is not a limit stops the server rather
// than leaving the limit on something nobody chose.
const accountSetupCallerLimit = process.env[ACCOUNT_SETUP_LIMIT_VAR]
  ? parseAccountSetupLimit(process.env[ACCOUNT_SETUP_LIMIT_VAR])
  : undefined;
if (process.env[ACCOUNT_SETUP_LIMIT_VAR] && !accountSetupCallerLimit) {
  throw new Error(
    `${ACCOUNT_SETUP_LIMIT_VAR} must be ${callerLimitFormat(ACCOUNT_SETUP_LIMIT)}, not "${process.env[ACCOUNT_SETUP_LIMIT_VAR]}"`,
  );
}

let {
  port,
  matrixURL,
  realmsRootPath,
  serviceName = 'realm-server',
  serverURL = isEnvironmentMode()
    ? serviceURL(serviceName)
    : `https://localhost:${port}`,
  distURL = isEnvironmentMode()
    ? serviceURL('host')
    : (process.env.HOST_URL ?? 'https://localhost:4200'),
  path: paths,
  fromUrl: fromUrls,
  toUrl: toUrls,
  username: usernames,
  publishable: publishableRealmURLs = [],
  useRegistrationSecretFunction,
  migrateDB,
  workerManagerPort,
  workerManagerUrl,
  livenessPort,
  prerendererUrl,
  secureOriginURL: secureOriginURLArg,
  securePort,
  secureOriginAppOrigin,
} = yargs(process.argv.slice(2))
  .usage('Start realm server')
  .options({
    port: {
      description: 'port number',
      demandOption: true,
      type: 'number',
    },
    fromUrl: {
      description: 'the source of the realm URL proxy',
      demandOption: true,
      type: 'array',
    },
    toUrl: {
      description: 'the target of the realm URL proxy',
      demandOption: true,
      type: 'array',
    },
    realmsRootPath: {
      description: 'the path in which dynamically created realms are created',
      demandOption: true,
      type: 'string',
    },
    serverURL: {
      description: 'the unresolved URL of the realm server',
      type: 'string',
    },
    path: {
      description: 'realm directory path',
      demandOption: true,
      type: 'array',
    },
    distURL: {
      description:
        'the URL of a deployed host app. (This can be provided instead of the --distPath)',
      type: 'string',
    },
    matrixURL: {
      description: 'The matrix homeserver for the realm',
      demandOption: true,
      type: 'string',
    },
    username: {
      description: 'The matrix username for the realm user',
      demandOption: true,
      type: 'array',
    },
    publishable: {
      description:
        'The URL of a mounted realm to mark publishable at startup, matching one of the --fromUrl values. Repeat for each realm.',
      type: 'array',
    },
    migrateDB: {
      description:
        'When this flag is set the database will automatically migrate when server is started',
      type: 'boolean',
    },
    useRegistrationSecretFunction: {
      description:
        'The flag should be set when running matrix tests where the synapse instance is torn down and restarted multiple times during the life of the realm server.',
      type: 'boolean',
    },
    workerManagerPort: {
      description:
        'The port the worker manager is running on. used to wait for the workers to be ready',
      type: 'number',
    },
    workerManagerUrl: {
      description:
        'The full URL of the worker manager. Used in branch mode instead of workerManagerPort.',
      type: 'string',
    },
    livenessPort: {
      description:
        'Loopback-only port on which to answer GET /_liveness with this process’s main-thread liveness, served off a worker thread so the answer survives a saturated event loop. Omit to not serve it at all.',
      type: 'number',
    },
    prerendererUrl: {
      demandOption: true,
      description: 'URL of the prerender server to invoke',
      type: 'string',
    },
    serviceName: {
      description:
        'Traefik service name for registration in branch mode (default: realm-server)',
      type: 'string',
    },
    secureOriginURL: {
      description:
        'Where the secure origin serves its page shell. Requests to its host are answered by the secure origin alone. Defaults, when --securePort is given, to https://localhost:<securePort>/secure (its Traefik hostname in branch mode).',
      type: 'string',
    },
    securePort: {
      description:
        'Port for a listener that serves the secure origin and nothing else, for local development. Omit where the secure origin is a hostname routed to --port.',
      type: 'number',
    },
    secureOriginAppOrigin: {
      description:
        "An origin, besides --serverURL's, whose app pages may frame the secure origin's credential fields. Repeatable. A host starting with `*.` stands for every subdomain of the rest, and a port of `*` for every port of the host. For the host's dev server and test runner in development, the host PR previews on staging, and a host app served from the developer's own machine (`https://localhost:*`, `http://localhost:*` and the same for `127.0.0.1`) on staging and production.",
      type: 'array',
      string: true,
    },
  })
  .parseSync();

if (fromUrls.length !== toUrls.length) {
  console.error(
    `Mismatched number of URLs, the --fromUrl params must be matched to the --toUrl params`,
  );
  process.exit(-1);
}
if (fromUrls.length < paths.length) {
  console.error(
    `not enough url pairs were provided to satisfy the paths provided. There must be at least one --fromUrl/--toUrl pair for each --path parameter`,
  );
  process.exit(-1);
}

if (paths.length !== usernames.length) {
  console.error(
    `not enough usernames were provided to satisfy the paths provided. There must be at least one --username set for each --path parameter`,
  );
  process.exit(-1);
}

if (!useRegistrationSecretFunction && !MATRIX_REGISTRATION_SHARED_SECRET) {
  console.error(
    `The MATRIX_REGISTRATION_SHARED_SECRET environment variable is not set. Please make sure this env var has a value (or specify --useRegistrationSecretFunction)`,
  );
  process.exit(-1);
}

let virtualNetwork = new VirtualNetwork();
let urlMappings: [URL, URL][] = [];
for (let i = 0; i < fromUrls.length; i++) {
  let from = String(fromUrls[i]);
  let to = new URL(String(toUrls[i]));
  if (!isPrefixForm(from)) {
    let fromURL = new URL(from);
    virtualNetwork.addURLMapping(fromURL, to);
    urlMappings.push([fromURL, to]);
    // Convention: https://cardstack.com/X/ aliases @cardstack/X/. Register
    // the realm-prefix mapping too so unresolveURL on either form
    // canonicalises to the same RRI form. This matters for cross-process
    // cache keys (e.g. host prerender writes definitions cache keyed by
    // internalKeyFor; realm-server reads back with the same VN). Without
    // this, the realm-server would see only the URL mapping for base and
    // the host's RRI-form keys would never match.
    let m = from.match(/^https:\/\/cardstack\.com\/([^/]+)\/$/);
    if (m) {
      virtualNetwork.addRealmMapping(`@cardstack/${m[1]}/`, to.href);
    }
  } else {
    virtualNetwork.addRealmMapping(from, to.href);
    urlMappings.push([to, to]); // use toUrl for both in hrefs
  }
}
// The secure origin (see lib/secure-origin.ts). Guarded on a real port for the
// same reason as `livenessPort` below; 0 is allowed in branch mode, where
// Traefik finds the listener by the port it is given.
const secureServiceName = `${serviceName}-secure`;
const secureListenerPort =
  typeof securePort === 'number' &&
  Number.isInteger(securePort) &&
  (securePort > 0 || (securePort === 0 && isEnvironmentMode()))
    ? securePort
    : undefined;
const secureOriginURL =
  secureOriginURLArg ??
  (secureListenerPort === undefined
    ? undefined
    : isEnvironmentMode()
      ? `${serviceURL(secureServiceName)}/secure`
      : `https://localhost:${secureListenerPort}/secure`);

// Boxel's OAuth provider, on only where BOXEL_OAUTH_PROVIDER_ENABLED is `true`
// or `pre-registered`.
// Read before anything starts, so a missing or malformed configuration stops
// the server at boot instead of at the first OAuth request.
const oauthProvider = readOAuthProviderConfig(process.env, {
  secureOriginURL,
});
const oauthNewClientLimit = oauthProvider
  ? readNewClientLimit(process.env)
  : undefined;
const oauthUnconnectedClientCap = oauthProvider
  ? readUnconnectedClientCap(process.env)
  : undefined;
const oauthAuthorizationLimit = oauthProvider
  ? readAuthorizationLimit(process.env)
  : undefined;
const oauthTokenLimit = oauthProvider ? readTokenLimit(process.env) : undefined;
const oauthDeviceCodeLimit = oauthProvider
  ? readDeviceCodeLimit(process.env)
  : undefined;
const oauthLoopbackNetworkCheck = oauthProvider
  ? readLoopbackNetworkCheck(process.env)
  : undefined;

// Boxel Connect, on only where BOXEL_CONNECT_ENABLED is `true`.
const connectEnabled = readConnectEnabled(process.env);

let hrefs = urlMappings.map(([from, to]) => [from.href, to.href]);
let publishableRealms = publishableRealmURLs.map((url) => new URL(String(url)));
for (let realmURL of publishableRealms) {
  if (!hrefs.some(([from]) => from === realmURL.href)) {
    console.error(
      `--publishable=${realmURL.href} doesn't match the --fromUrl of any mounted realm`,
    );
    process.exit(-1);
  }
}
let dist: URL = new URL(distURL);
let autoMigrate = migrateDB || undefined;

log.info(
  `Realm server boot config: port=${port} serverURL=${serverURL} distURL=${distURL} matrixURL=${matrixURL} realmsRootPath=${realmsRootPath} migrateDB=${Boolean(
    migrateDB,
  )} secureOriginURL=${secureOriginURL ?? 'none'} securePort=${secureListenerPort ?? 'none'} workerManagerPort=${workerManagerPort ?? 'none'} livenessPort=${livenessPort ?? 'none'} prerendererUrl=${prerendererUrl} enableFileWatcher=${ENABLE_FILE_WATCHER} fullIndexOnStartupOverride=${FULL_INDEX_ON_STARTUP_OVERRIDE ?? 'unset (bootstrap-only)'}`,
);
log.info(`Realm paths: ${paths.map(String).join(', ')}`);
initIndexerVersion();

// Refuse to boot with an outbound guard a deployed server must not run with,
// and report the guard's effective settings.
try {
  startOutboundGuard({ serverURL: String(serverURL) });
} catch (e: any) {
  console.error(`Outbound guard self-check failed: ${e.message}`);
  process.exit(-1);
}

// Start beating before anything else, so the shared buffer reflects a turning
// event loop for the whole of boot rather than only from the point the server is
// assembled. The responder reads that buffer from a thread of its own; when
// `--livenessPort` is omitted there is no responder and the heartbeat is a
// no-cost timer.
const heartbeat = startEventLoopHeartbeat();
// Guarded on a real port rather than merely present: yargs turns
// `--livenessPort=` and `--no-livenessPort` into 0, and a bare `--livenessPort`
// into NaN. Zero would bind an arbitrary ephemeral port and log it as a success
// while a check aimed at the configured one is refused forever — a wedge that
// never was, reported by logs that look fine.
const livenessResponder =
  typeof livenessPort === 'number' &&
  Number.isInteger(livenessPort) &&
  livenessPort > 0
    ? startLivenessResponder({ buffer: heartbeat.buffer, port: livenessPort })
    : undefined;

const getIndexHTML = async () => {
  let response = await fetch(distURL);
  if (!response.ok) {
    throw new Error(
      `Received unsuccessful response fetching index.html from host app URL: ${response.status} - ${await response.text()}`,
    );
  }
  return await response.text();
};

// At boot, the host app may not yet be reachable: vite's first
// optimizer pass takes several seconds; in env mode Traefik's macOS
// file-watcher reloads can race the realm-server's first probe; and
// fresh shells without `mkcert -install` may still be missing trust
// for a TLS handshake until NODE_EXTRA_CA_CERTS propagates. A single
// fetch attempt with `process.exit(-2)` on failure turns any of these
// transient conditions into a crash-loop that takes the whole stack
// down. Retry with linear backoff for ~30s before giving up.
const SMOKE_TEST_TIMEOUT_MS = 30_000;
const SMOKE_TEST_BACKOFF_MS = 2_000;
const smokeTestHostApp = async () => {
  let started = Date.now();
  let lastError: Error | undefined;
  while (Date.now() - started < SMOKE_TEST_TIMEOUT_MS) {
    try {
      await getIndexHTML();
      return;
    } catch (e) {
      lastError = e as Error;
      let cause = (e as { cause?: { message?: string; code?: string } }).cause;
      let detail = cause?.code || cause?.message || lastError.message;
      console.warn(
        `Host app URL ${distURL} not yet reachable (${detail}); retrying in ${SMOKE_TEST_BACKOFF_MS}ms…`,
      );
      await new Promise((r) => setTimeout(r, SMOKE_TEST_BACKOFF_MS));
    }
  }
  throw lastError ?? new Error('host app smoke test timed out');
};

// Report the host-shell token this realm server is serving to the prerender
// manager. The manager echoes it on heartbeat responses so prerender servers
// recycle their browsers when it changes — i.e. when a deploy ships a new
// host bundle. Runs at boot (after the smoke test confirmed the shell is
// reachable): a deploy restarts this process, so a new bundle is reported
// here and picked up by the prerender fleet. Best-effort — a missing or
// unreachable manager must never block realm-server boot.
const reportHostShellToManager = async (dbAdapter: PgAdapter) => {
  try {
    let html = await getIndexHTML();
    let { createHash } = await import('crypto');
    let hash = createHash('md5').update(html).digest('hex').slice(0, 8);
    // The generation this shell occupies in the ordering, claimed here because
    // this is the only place that knows the token — the host is static files
    // in S3, so there is no artifact to carry a number of its own. Every task
    // claiming the same token reads back the same generation, so a rolling
    // deploy reports one number rather than one per task.
    //
    // Guarded separately from the report: a database that cannot answer must
    // not cost the fleet its recycle, which is what the token alone drives.
    // Reporting the token with no generation is the degraded state this is
    // designed for — rows then carry no generation and stay out of a repair,
    // rather than carrying a wrong one.
    let generation: number | undefined;
    try {
      generation = reportableHostShellGeneration(
        await claimHostShellGeneration(dbAdapter, hash, Date.now()),
        hash,
      );
    } catch (e: any) {
      console.warn(
        `Failed to claim a generation for host shell token ${hash}: ${e?.message ?? e}`,
      );
    }
    // Report to the manager URL the realm server already uses (prerendererUrl);
    // PRERENDER_MANAGER_URL is only set on the prerender-server tasks.
    let managerURL = prerendererUrl.replace(/\/$/, '');
    let response = await fetch(`${managerURL}/host-shell`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/vnd.api+json',
        Accept: 'application/vnd.api+json',
      },
      body: JSON.stringify({
        data: {
          attributes: {
            hash,
            ...(generation === undefined ? {} : { generation }),
          },
        },
      }),
    });
    if (response.ok) {
      console.log(
        `Reported host shell token ${hash}${
          generation === undefined ? '' : ` (generation ${generation})`
        } to prerender manager at ${managerURL}`,
      );
    } else {
      console.warn(
        `Prerender manager rejected host shell report: ${response.status}`,
      );
    }
  } catch (e: any) {
    console.warn(
      `Failed to report host shell token to prerender manager: ${e?.message ?? e}`,
    );
  }
};

(async () => {
  // Refuse to boot a deployed server without its KMS-wrapped data key, and
  // report which provider and data keys are in effect.
  try {
    await startSecretsAtRest({
      deployed: isDeployedServerURL(String(serverURL)),
    });
  } catch (e: any) {
    console.error(`Secrets-at-rest self-check failed: ${e.message}`);
    process.exit(-1);
  }
  // Without it, the load balancer's probe on `/` falls through to the host app,
  // which is slower and can fail the probe under load or during boot.
  if (
    isDeployedServerURL(String(serverURL)) &&
    healthCheckUserAgents().length === 0
  ) {
    console.warn(
      `HEALTH_CHECK_USER_AGENTS is not set, so no health check is answered from memory. Set it to your load balancer's health-check user-agent prefix (see docs/realm-server-health-signals.md).`,
    );
  }
  try {
    await smokeTestHostApp();
  } catch (e: any) {
    Sentry.captureException(e);
    let cause = e?.cause as { message?: string; code?: string } | undefined;
    let detail = cause?.code
      ? `${cause.code}${cause.message ? `: ${cause.message}` : ''}`
      : (cause?.message ?? e.message);
    console.error(`Unable to fetch from host app URL ${distURL}: ${detail}`);
    process.exit(-2);
  }
  let realms: Realm[] = [];
  let sizeLimits = sizeLimitsFromEnv();
  let dbAdapter = new PgAdapter({ autoMigrate });
  let queue = new PgQueuePublisher(dbAdapter);
  await reportPlaintextCensus(dbAdapter);
  await reportSealedCensus(dbAdapter, secretsKeyring());
  // The AI charges this process writes record its pricing version, so it
  // records what the version stands for, as every worker does. Not awaited, so
  // a slow or failing insert never holds up the start; `recordCurrentPricing`
  // logs any failure.
  void recordCurrentPricing(dbAdapter, 'realm-server');
  let stopRecordingFileTraffic = startRecordingFileTraffic(dbAdapter);
  // DB-backed job-scoped search cache, shared across replicas via Postgres.
  // One instance per process, shared between the request handlers (via
  // RealmServer → createRoutes) and the JobsFinishedListener so a
  // `jobs_finished` NOTIFY evicts the same entries the handlers populate.
  let searchCache = new JobScopedSearchCache(dbAdapter);
  searchCache.startJanitor();
  // Periodic event-loop-lag + in-flight-search + heap sampler. Emits a
  // `realm:health` line every interval, so a stalled `_search` can be checked
  // against whether the process's event loop was starved at the time, and heap
  // growth toward the OOM limit is visible (and alertable) on a calm process
  // before a search storm — not only inside saturation windows.
  // The session table is read on a connection of its own, outside the pool,
  // so a starved pool cannot silence the reading that explains it.
  // Compiles every mounted realm's modules on worker threads, so a large
  // module's compile holds up only its own request.
  let moduleCompilePool = new ModuleCompilePool();
  // Parses and resolves modules for the realm server's Node definition
  // builds on worker threads. Its threads start only when a build needs one.
  let nodeDefinitionPool = new NodeDefinitionPool();
  let sessionSampling = startSessionSampling(new SessionProbe());
  let stopHealthSampler = startHealthSampler({
    connectionStats: () => dbAdapter.connectionStats,
    sessionStats: sessionSampling.latest,
    compilePoolStats: () => moduleCompilePool.takeStats(),
    definitionPoolStats: () => nodeDefinitionPool.takeStats(),
  });
  let reconciler: RealmRegistryReconciler | undefined;
  let fileChangesListener: RealmFileChangesListener | undefined;
  let indexUpdatedListener: RealmIndexUpdatedListener | undefined;
  let jobsFinishedListener: JobsFinishedListener | undefined;
  let notifications: Notifications | undefined;
  let moduleCacheInvalidationListener:
    | ModuleCacheInvalidationListener
    | undefined;
  let moduleCacheCoordinator: ModuleCacheCoordinator | undefined;

  if (workerManagerUrl) {
    await waitForWorkerManager(workerManagerUrl);
  } else if (workerManagerPort != null) {
    await waitForWorkerManager(`http://localhost:${workerManagerPort}`);
  }

  let matrixClient = new MatrixClient({
    matrixURL: new URL(MATRIX_URL),
    serverName: matrixServerNameFromEnv(),
    federationAllowlist: matrixFederationAllowlistFromEnv(),
    username: REALM_SERVER_MATRIX_USERNAME,
    seed: REALM_SECRET_SEED,
  });
  let prerenderer = createRemotePrerenderer(prerendererUrl);
  let createPrerenderAuth = buildCreatePrerenderAuth(
    REALM_SECRET_SEED,
    serverURL,
  );

  // CS-10953: optionally construct a cross-process prerender coalescer
  // (advisory-lock + NOTIFY) and wire it into CachingDefinitionLookup.
  // Off by default — flip via PRERENDER_COALESCE_ACROSS_PROCESSES=true.
  // The listener has to be `start()`ed before any coordinated load can
  // park on it, so we spin it up here, before the CachingDefinitionLookup
  // would ever serve its first lookup.
  if (PRERENDER_COALESCE_ACROSS_PROCESSES) {
    moduleCacheCoordinator = new ModuleCacheCoordinator({ dbAdapter });
    await moduleCacheCoordinator.start();
  }

  let definitionLookup = new CachingDefinitionLookup(
    dbAdapter,
    prerenderer,
    virtualNetwork,
    createPrerenderAuth,
    moduleCacheCoordinator,
  );

  // One store shared by every realm this server mounts; the `_capture/`
  // route serves every request as an uncaptured miss when none is configured.
  let mediaCacheAdapter = createMediaCacheAdapterFromEnv();
  // One journal shared by every realm this server mounts. Each write appends
  // its change event through it, on the write's own transaction, for the
  // realms whose recording is on, and create-realm appends a new realm's
  // `scan` event through it. `REALM_HISTORY_JOURNAL=off` is the kill switch:
  // no realm and no create-realm gets a journal, so nothing touches it.
  // `REALM_HISTORY_RECORD_NEW_REALMS=true` turns recording on for each realm
  // created from here on, once the rollout reaches this environment.
  let changeJournal =
    process.env.REALM_HISTORY_JOURNAL === 'off'
      ? undefined
      : new PostgresChangeJournal({
          recordNewRealms:
            process.env.REALM_HISTORY_RECORD_NEW_REALMS === 'true',
        });
  // One history reader for every realm this server mounts, so its cap on git
  // processes is this task's. It reads the repos realm-historian writes under
  // `REALM_HISTORY_ROOT`, read-only, and never calls realm-historian. Without
  // the variable, or with a git that can't read SHA-256 repos, the history
  // operations answer `history-unavailable`.
  let historyReader: GitRealmHistoryReader | undefined;
  if (changeJournal && process.env.REALM_HISTORY_ROOT) {
    if (await gitSupportsSha256()) {
      historyReader = new GitRealmHistoryReader({
        historyRoot: process.env.REALM_HISTORY_ROOT,
      });
    } else {
      log.error(
        'the git on PATH does not support the SHA-256 object format, so realm history is unavailable',
      );
    }
  }

  // One card+json response cache for the whole process, shared across every
  // realm it mounts: entries are keyed on absolute card URLs, and the byte
  // cap is meant to bound this process's heap rather than each realm's share
  // of it.
  let cardDocumentCache = new CardDocumentCache();

  // Names the installed packages that compile modules, so a module compiled
  // under other ones isn't served from a cache. The same installation gives
  // the same value in every process, so peers serving the same realm share
  // their compiles. Without it the server still serves, with only
  // `TRANSPILE_VERSION` to tell one transpiler from another.
  let transpilerId: string | undefined;
  try {
    transpilerId = transpilerIdentity();
    log.info(`Transpiler identity: ${transpilerId}`);
  } catch (e) {
    log.error(
      `Could not compute the transpiler identity; cached module compiles are checked against TRANSPILE_VERSION alone: ${String(e)}`,
    );
  }

  if (SKIP_MODULES_CACHE_CLEAR_ON_STARTUP) {
    log.info('Skipping modules cache clear on startup (opted out via env)');
  } else {
    log.info('Clearing modules cache...');
    await definitionLookup.clearAllDefinitions();
  }

  // Backfill realm_registry from CLI args (bootstrap), on-disk source realms,
  // and on-disk published realms. Runs before Realm construction so the
  // registry reflects known state before anything mounts. Shadow data only in
  // Phase 1: no reader depends on these rows yet (see CS-10888, CS-10889).
  // Guarded by a pg advisory lock so, in a future multi-instance deployment,
  // only one process does the disk scan per startup wave (CS-10890).
  await runRegistryBackfillWithAdvisoryLock(dbAdapter, {
    dbAdapter,
    realmsRootPath,
    serverURL: new URL(String(serverURL)),
    bootstrapRealms: paths.map((p, i) => ({
      diskPath: String(p),
      url: hrefs[i][0],
    })),
  });

  // A realm the server mounts never goes through create-realm, which is what
  // seeds realm_metadata.publishable for a realm made in the app. Without the
  // flag the host doesn't offer the Host submode and _publish-realm refuses
  // the realm, so set it for each mount the start script names.
  for (let realmURL of publishableRealms) {
    await markRealmPublishable(dbAdapter, realmURL);
  }
  if (publishableRealms.length > 0) {
    log.info(
      `Marked publishable: ${publishableRealms.map((url) => url.href).join(', ')}`,
    );
  }

  // Validate per-CLI-path username invariant. Phase 3 no longer constructs
  // realms here — the reconciler does it via mountFromRow once registry
  // rows are read — but we still want the misconfiguration to fail fast.
  for (let [i] of paths.entries()) {
    let username = String(usernames[i]);
    if (username.length === 0) {
      console.error(`missing username for realm ${hrefs[i][0]}`);
      process.exit(-1);
    }
  }

  let registrationSecretDeferred: Deferred<string>;
  async function getRegistrationSecret() {
    if (process.send) {
      registrationSecretDeferred = new Deferred();
      process.send('get-registration-secret');
      return registrationSecretDeferred.promise;
    } else {
      return undefined;
    }
  }

  // Domains to use for when users publish their realms.
  // PUBLISHED_REALM_BOXEL_SPACE_DOMAIN is used to form urls like "mike.boxel.space/game-mechanics"
  // PUBLISHED_REALM_BOXEL_SITE_DOMAIN is used to form urls like "mike.boxel.site"
  let defaultPublishedDomain = isEnvironmentMode()
    ? `realm-server.${getEnvironmentSlug()}.localhost`
    : 'localhost:4201';
  let domainsForPublishedRealms = {
    boxelSpace:
      process.env.PUBLISHED_REALM_BOXEL_SPACE_DOMAIN || defaultPublishedDomain,
    boxelSite:
      process.env.PUBLISHED_REALM_BOXEL_SITE_DOMAIN || defaultPublishedDomain,
  };

  // Tells a user a notice about their keys was recorded for them, so a session
  // they have open shows that one is waiting.
  let sendKeyNoticeEvent = createSendEvent({ matrixClient, dbAdapter });
  setKeyLimitNoticeSender(sendKeyNoticeEvent);
  setKeyApprovalNoticeSender(sendKeyNoticeEvent);

  // One for every realm this process serves: a policy card in one realm can
  // govern another, so the audit of a write looks across all of them.
  let policyRealmFor = (url: URL) =>
    reconciler
      ? findRealm(url, { realms, reconciler, dbAdapter })
      : Promise.resolve(undefined);
  let policyWriteAuditor = createPolicyWriteAuditor({
    dbAdapter,
    realmFor: policyRealmFor,
    virtualNetwork,
    policyPointerOf: async (url: string) =>
      reconciler
        ? await realmPolicyPointer(url, {
            reconciler,
            realmsRootPath,
            virtualNetwork,
          })
        : null,
    sendEvent: sendKeyNoticeEvent,
  });

  // Each realm is one of the Boxel API's controllers while the OAuth provider
  // is on (ADR 021 §1.5): it gets the realm routes the API's scopes map, and
  // the shared lookup.
  let realmOAuth = oauthProvider
    ? boxelApiForRealms(
        boxelApi(dbAdapter, {
          issuer: oauthIssuer(serverURL),
          registry: buildRegistry(oauthIssuer(serverURL), [], {
            mode: oauthProvider.mode,
          }),
        }),
      )
    : undefined;

  // Construct the reconciler before the server so the server can hold a
  // reference to it. The reconciler doesn't begin its background poll
  // loop until reconciler.start() is called below, after server.start()
  // has finished its first reconcile pass.
  reconciler = new RealmRegistryReconciler({
    dbAdapter,
    bootstrapRealms: hrefs.map(([url]) => url),
    prepareRealmFromRow: (row: RealmRegistryRow) => {
      // The directory `mayNameRealmPolicy` reads a realm's `realm.json` from
      // to decide whether to mount it, so the file it reads is the one the
      // mounted realm reads its policy pointer from.
      let diskPath = mountableRealmDiskPath(row, realmsRootPath);
      const reconciledAdapter = new NodeAdapter(diskPath, ENABLE_FILE_WATCHER);
      let publishedMount = publishedMountOf(row);
      let fullIndexOnStartup = resolveFullIndexOnStartup(
        row.kind,
        FULL_INDEX_ON_STARTUP_OVERRIDE,
      );
      const reconciledRealm = new Realm(
        {
          url: row.url,
          // The prefixes are registered from this process's configuration
          // before any realm is mounted, so a realm's name in them is fixed.
          canonicalName: ri(virtualNetwork.unresolveURL(row.url)),
          adapter: reconciledAdapter,
          secretSeed: REALM_SECRET_SEED,
          virtualNetwork,
          dbAdapter,
          queue,
          matrixClient,
          realmServerURL: serverURL,
          definitionLookup,
          // CS-11030: reuse the same coordinator that powers
          // CachingDefinitionLookup's cross-process coalesce. Distinct
          // coalesce keys ("transpile|..." vs the prerender key shape)
          // route through the shared MODULE_CACHE_POPULATED_CHANNEL —
          // waiters key off the int64 hash of the full coalesceKey, so
          // crosstalk between the two flows is a benign hash miss in
          // each direction.
          transpileCoordinator: moduleCacheCoordinator,
          transpilerIdentity: transpilerId,
          moduleCompiler: moduleCompilePool.compile,
          cardSizeLimitBytes: sizeLimits.card,
          fileSizeLimitBytes: sizeLimits.file,
          audioSizeLimitBytes: sizeLimits.audio,
          videoSizeLimitBytes: sizeLimits.video,
          mediaCacheAdapter,
          cardDocumentCache,
          realmFor: (url: URL) =>
            reconciler
              ? findRealm(url, { realms, reconciler, dbAdapter })
              : Promise.resolve(undefined),
          callApi: createCallApiSender(dbAdapter, {
            probeIntervalMs: KEY_GRANT_PROBE_INTERVAL_MS,
            ...(publishedMount.publishedFrom
              ? { publishedFrom: publishedMount.publishedFrom }
              : {}),
          }),
          policyWriteAuditor,
          connectEnabled: readConnectEnabled,
          ...(realmOAuth ? { oauth: realmOAuth } : {}),
          ...(changeJournal
            ? {
                history: {
                  journal: changeJournal,
                  ...(historyReader ? { reader: historyReader } : {}),
                },
              }
            : {}),
        },
        {
          ...(fullIndexOnStartup ? { fullIndexOnStartup: true as const } : {}),
          ...publishedMount.realm,
          // The boot index is system-initiated work, so it inherits the same
          // per-realm tier the post-deploy sweep uses: the base realm above
          // the system tier, every other realm at it. Without this the base
          // realm's boot reindex can only be served by the all-priority pool,
          // behind any backlog already queued there.
          fromScratchIndexPriority: systemInitiatedIndexPriority(row.url),
          ...(SKIP_BOOT_INDEX ? { skipBootIndex: true as const } : {}),
          ...(process.env.DISABLE_MODULE_CACHING === 'true'
            ? { disableModuleCaching: true }
            : {}),
          linkShapePolicy,
          ...(anonymousRateLimit ? { anonymousRateLimit } : {}),
        },
      );
      // Publish synchronously into realms[] + virtualNetwork. The
      // reconciler awaits realm.start() separately — by the time start()
      // begins (which awaits a multi-minute fullIndex on a fresh DB),
      // the realm is already reachable on the request path. This keeps
      // worker self-fetches (e.g., `<realm>/_mtimes`) and concurrent
      // request handlers from re-entering ensureMounted() on an
      // in-flight mount.
      realms.push(reconciledRealm);
      virtualNetwork.mount(reconciledRealm.handle);
      return reconciledRealm;
    },
    unmount: async (realm) => {
      realm.unsubscribe();
      virtualNetwork.unmount(realm.handle);
      const idx = realms.indexOf(realm);
      if (idx >= 0) {
        realms.splice(idx, 1);
      }
    },
  });

  if (readNotificationsEnabled()) {
    notifications = new Notifications({
      dbAdapter,
      realmsRootPath,
      serverURL: new URL(serverURL),
      realmFor: (url) =>
        findOrMountRealm(url, { realms, reconciler: reconciler!, dbAdapter }),
    });
  }

  let server = new RealmServer({
    ...(notifications ? { notifications } : {}),
    realms,
    reconciler,
    mediaCacheAdapter,
    ...(changeJournal ? { changeJournal } : {}),
    virtualNetwork,
    matrixClient,
    realmsRootPath,
    realmServerSecretSeed: REALM_SERVER_SECRET_SEED,
    realmSecretSeed: REALM_SECRET_SEED,
    grafanaSecret: GRAFANA_SECRET,
    grafanaURL: GRAFANA_URL,
    aiBotDelegationSecret: AI_BOT_DELEGATION_SECRET,
    matrixModuleSecret: MATRIX_MODULE_SECRET,
    dbAdapter,
    queue,
    searchCache,
    definitionLookup,
    assetsURL: process.env.ASSETS_URL_OVERRIDE
      ? new URL(process.env.ASSETS_URL_OVERRIDE)
      : dist,
    hostURL: dist,
    getIndexHTML,
    serverURL: new URL(serverURL),
    matrixRegistrationSecret: MATRIX_REGISTRATION_SHARED_SECRET,
    matrixAdminUsername: MATRIX_ADMIN_USERNAME,
    matrixAdminPassword: MATRIX_ADMIN_PASSWORD,
    enableFileWatcher: ENABLE_FILE_WATCHER,
    domainsForPublishedRealms,
    getRegistrationSecret: useRegistrationSecretFunction
      ? getRegistrationSecret
      : undefined,
    prerenderer,
    reportHostShell: () => reportHostShellToManager(dbAdapter),
    linkShapePolicy,
    ...(accountSetupCallerLimit ? { accountSetupCallerLimit } : {}),
    ...(secureOriginURL ? { secureOriginURL: new URL(secureOriginURL) } : {}),
    secureOriginAppOrigins: (secureOriginAppOrigin ?? []).map(String),
    accountSwitcherEnabled: ACCOUNT_SWITCHER_ENABLED,
    ...(googleSignIn ? { googleSignIn } : {}),
    connectEnabled,
    mcpProbe: readMcpProbeEnabled(process.env),
    ...(oauthProvider
      ? {
          oauthProvider,
          oauthNewClientLimit,
          oauthUnconnectedClientCap,
          oauthAuthorizationLimit,
          oauthTokenLimit,
          oauthDeviceCodeLimit,
          oauthLoopbackNetworkCheck,
        }
      : {}),
  });

  const secureHttpServer =
    secureListenerPort === undefined
      ? undefined
      : server.listenSecureOrigin(secureListenerPort);
  secureHttpServer?.on('listening', () => {
    if (isEnvironmentMode()) {
      registerService(secureHttpServer, secureServiceName, { http2: true });
    }
  });

  let httpServer = server.listen(port);
  httpServer.on('listening', () => {
    let actualPort =
      (httpServer.address() as import('net').AddressInfo | null)?.port ?? port;
    writeRuntimeMetadata({
      pid: process.pid,
      port: actualPort,
    });
    if (isEnvironmentMode()) {
      // The realm-server serves HTTP/2 over TLS in env mode (see
      // createListener); Traefik must negotiate h2 to this backend.
      registerService(httpServer, serviceName, {
        wildcardSubdomains: true,
        http2: true,
      });
    }
  });
  let stopping = false;
  let stopRealmServer = (notifyParent = false) => {
    if (stopping) return;
    stopping = true;
    let stopPort =
      (httpServer.address() as import('net').AddressInfo | null)?.port ?? port;
    console.log(`stopping realm server on port ${stopPort}...`);
    if (isEnvironmentMode()) {
      deregisterEnvironment();
    }
    // Close per-realm file watchers (sane → fs.watch) on shutdown.
    // Each mounted Realm owns a NodeAdapter watcher that holds FSWatcher
    // handles open; leaving them pins the event loop and prevents the
    // process from exiting naturally. Safe to run before httpServer.close
    // — watchers only feed cache invalidation, not request serving.
    for (let r of realms) {
      try {
        r.unsubscribe();
      } catch (err) {
        console.error(`error unsubscribing realm ${r.url}:`, err);
      }
    }
    // The plain `http.Server`, the standard-mode `net.Server` dispatcher,
    // and the env-mode `Http2SecureServer` (see `server.ts`) all expose
    // `closeAllConnections()`. It force-closes in-flight TLS / HTTP/2 /
    // keep-alive sessions instead of waiting for peers to release them —
    // without it `close()` can hang for a tab-keep-alive (or Traefik
    // backend session) lifetime.
    for (let listener of [httpServer, secureHttpServer]) {
      if (typeof (listener as any)?.closeAllConnections === 'function') {
        (listener as any).closeAllConnections();
      }
    }
    secureHttpServer?.close();
    searchCache.stopJanitor();
    stopHealthSampler();
    httpServer.close(() => {
      (async () => {
        await Promise.all([
          reconciler?.shutDown(),
          fileChangesListener?.shutDown(),
          indexUpdatedListener?.shutDown(),
          jobsFinishedListener?.shutDown(),
          moduleCacheInvalidationListener?.shutDown(),
          notifications?.close(),
          moduleCacheCoordinator?.shutDown(),
          livenessResponder?.stop(),
          sessionSampling.stop(),
          stopRecordingFileTraffic(),
        ]);
        // Stopped only once the responder is gone, never before: the loop is
        // still turning while the shutdown above runs, and a check arriving in
        // that window should read a beating heartbeat rather than a frozen one.
        heartbeat.stop();
        // Queued realm events still need the database to resolve their rooms,
        // so they get a bounded chance to go out before it closes. Losing one
        // can leave open tabs showing a realm as still indexing.
        if (!(await realmEventDispatcher().drain(REALM_EVENT_DRAIN_MS))) {
          let { queuedEvents, sendsInFlight } =
            realmEventDispatcher().takeStats();
          console.warn(
            `realm events still undelivered at shutdown: ${queuedEvents} queued, ${sendsInFlight} sends in flight`,
          );
        }
        queue.destroy(); // warning this is async
        dbAdapter.close(); // warning this is async
        console.log(`realm server on port ${stopPort} has stopped`);
        if (notifyParent && process.send) {
          process.send('stopped');
        }
        process.exit(0);
      })().catch((err) => {
        console.error('error during shutdown', err);
        process.exit(1);
      });
    });
  };
  // SIGTERM/SIGINT take the same shutdown path as the IPC `stop`
  // message, so process-group sweeps from `mise dev` and equivalent
  // orchestrators trigger graceful cleanup (close httpServer, unsubscribe
  // realm watchers, drain queue + DB) instead of leaking the open
  // handles into a SIGKILL escalation.
  // `writeSync(2, ...)` (FD-level, syscall-synchronous) for the same
  // reason as the STARTUP stamp at the top of this file.
  process.on('SIGTERM', () => {
    writeSync(
      2,
      `[realm-server] SIGTERM received pid=${process.pid} ppid=${process.ppid}\n`,
    );
    stopRealmServer(false);
  });
  process.on('SIGINT', () => {
    writeSync(
      2,
      `[realm-server] SIGINT received pid=${process.pid} ppid=${process.ppid}\n`,
    );
    stopRealmServer(false);
  });
  process.on('message', (message) => {
    if (message === 'stop') {
      stopRealmServer(true);
    } else if (message === 'kill') {
      console.log(`Ending server process...`);
      process.exit(0);
    } else if (
      typeof message === 'string' &&
      message.startsWith('registration-secret:') &&
      registrationSecretDeferred
    ) {
      registrationSecretDeferred.fulfill(
        message.substring('registration-secret:'.length),
      );
    } else if (
      typeof message === 'string' &&
      message.startsWith('execute-sql:')
    ) {
      let sql = message.substring('execute-sql:'.length);
      dbAdapter
        .execute(sql)
        .then((results) => {
          if (process.send) {
            let serializedResults = JSON.stringify(results);
            process.send(`sql-results:${serializedResults}`);
          }
        })
        .catch((e) => {
          if (process.send) {
            process.send(`sql-error:${e.message}`);
          }
        });
    }
  });
  process.on('disconnect', () => {
    console.log(`realm server IPC disconnected, shutting down...`);
    stopRealmServer(false);
  });

  // CS-11119: cross-instance #inFlightSearch invalidation. Sibling of
  // fileChangesListener — same lookup function, different channel. Fires
  // at INDEX-UPDATE time (peer's worker batch.done committed boxel_index)
  // rather than write time, so post-update callers on this replica don't
  // coalesce into pre-update pending promises.
  indexUpdatedListener = new RealmIndexUpdatedListener({
    dbAdapter,
    lookupMountedRealm: (url) => realms.find((r) => r.url === url),
    listMountedRealms: () => realms,
    isRealmRegistered: async (url) =>
      (
        await dbAdapter.execute('SELECT 1 FROM realm_registry WHERE url = $1', {
          bind: [url],
        })
      ).length > 0,
  });
  // Armed before any realm mounts, so a database crash after a realm reads
  // its index is never missed (see `RealmIndexUpdatedListener`).
  await indexUpdatedListener.armCrashDetection();

  // Phase 3: server.start() awaits reconciler.reconcile() to do the
  // initial pinned mount (bootstrap realms — base, catalog) before the
  // HTTP listener accepts traffic. Non-pinned realms (source, published)
  // wait for first-request mount via reconciler.lookupOrMount().
  await server.start();

  // A realm event room retired while a process was stopping, or whose
  // removals failed, is emptied now; a deleted realm never mounts again to
  // retry it. Not awaited: it is paced with the realms' events and never
  // rejects.
  void emptyAllRetiredRealmEventRooms({
    matrixClient,
    dbAdapter,
    dispatcher: realmEventDispatcher(),
  });

  // Now that the HTTP listener is accepting traffic and serving the new host
  // shell, tell the prerender manager which shell we're serving so the fleet
  // recycles after a host redeploy. Reporting earlier (before the listener is
  // live) races a rolling deploy: the manager could echo the new token while
  // the load balancer still routes to the old task, so a prerender would
  // recycle against the old shell, record the new token, and stop retrying.
  // The post-deployment hook reports again once the service is fully stable.
  // Fire-and-forget — a missing/unreachable manager must never affect serving.
  void reportHostShellToManager(dbAdapter);

  // Begin the reconciler's background poll loop (LISTEN realm_registry +
  // 30s safety poll). It picks up changes from peer instances (publish,
  // unpublish, delete) and reconciles them into local mounted state.
  await reconciler.start();

  // Records, once, the shared-key openings already in force in the realms
  // the deploy that began holding them listed, so calls visitors could make
  // keep working. Not awaited: it mounts those realms and retries any whose
  // policy can't be read yet, and never rejects.
  void seedSharedKeyOpenings({ dbAdapter, realmFor: policyRealmFor }).catch(
    (err: unknown) =>
      log.warn(`could not record shared-key openings in force: ${String(err)}`),
  );

  // Cross-instance cache invalidation. Realm.write() emits NOTIFY
  // realm_file_changes; this listener receives those and forwards to the
  // local Realm's invalidateCache(path). Under single-instance the writer
  // has already invalidated its own caches synchronously, so self-echoes
  // are idempotent no-ops. Lookups go through the same `realms` array the
  // reconciler maintains via mountFromRow / unmount.
  fileChangesListener = new RealmFileChangesListener({
    dbAdapter,
    lookupMountedRealm: (url) => realms.find((r) => r.url === url),
    listMountedRealms: () => realms,
  });
  await fileChangesListener.start();

  await indexUpdatedListener.start();

  // CS-11179: NOTIFY-driven eviction for the DB-backed JobScopedSearchCache.
  // On `jobs_finished` it drops the finished job's cache rows immediately
  // instead of waiting for the janitor to reclaim them past their TTL. Shares
  // the same searchCache instance the request handlers populate (passed into
  // RealmServer above).
  jobsFinishedListener = new JobsFinishedListener({
    dbAdapter,
    searchCache,
  });
  await jobsFinishedListener.start();

  // Cross-instance module-cache invalidation (CS-10952). When a peer
  // realm-server emits NOTIFY module_cache_invalidated, replay the bump on
  // this instance's CachingDefinitionLookup so its in-flight prerenders
  // observe the invalidation at persist time and discard stale results.
  // Self-notify is harmless — the emitter already bumped synchronously
  // before the DELETE; a second bump from the listener loop is idempotent.
  moduleCacheInvalidationListener = new ModuleCacheInvalidationListener({
    dbAdapter,
    definitionLookup,
  });
  await moduleCacheInvalidationListener.start();

  await notifications?.start();

  let actualPort =
    (httpServer.address() as import('net').AddressInfo | null)?.port ?? port;
  log.info(`Realm server listening on port ${actualPort} is serving realms:`);
  // realms[] is populated by the reconciler from realm_registry rows, so
  // hrefs[index] / paths[index] do not correspond. Log just the realm URLs;
  // URL mappings are logged separately below.
  for (let { url } of realms) {
    log.info(`    ${url}`);
  }
  if (hrefs.length) {
    log.info('CLI URL mappings:');
    for (let [from, to] of hrefs) {
      log.info(`    ${from} => ${to}`);
    }
  }
  log.info(`Using host url: '${distURL}' for card pre-rendering`);

  if (process.send) {
    process.send('ready');
  }
})().catch((e: any) => {
  Sentry.captureException(e);
  console.error(
    `Unexpected error encountered starting realm, stopping server`,
    e,
  );
  process.exit(-3);
});

async function waitForWorkerManager(url: string) {
  let isReady = false;
  let timeoutMs = isEnvironmentMode() ? 120_000 : 30_000;
  let timeout = Date.now() + timeoutMs;
  let normalizedUrl = url.replace(/\/$/, '') + '/';
  do {
    try {
      let response = await fetch(normalizedUrl);
      if (response.ok) {
        let json = await response.json();
        isReady = json.ready;
      }
    } catch (error) {
      // Worker manager hasn't started yet, continue retrying
    }
    if (!isReady) {
      // Add a small delay between retries to avoid hammering the server
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } while (!isReady && Date.now() < timeout);
  if (!isReady) {
    throw new Error(
      `timed out waiting for worker manager to be ready at ${url}`,
    );
  }
  log.info('workers are ready');
}
