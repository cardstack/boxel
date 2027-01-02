import './instrument.ts';
import './setup-logger.ts'; // This should be first
import './lib/wtfnode-on-signal.ts';
import { writeSync } from 'node:fs';

// Swallow EPIPE from stdout/stderr so a torn-down parent (worker manager
// SIGKILL'd or its dev-log-tee dead during dev-all Ctrl-C) doesn't make
// every subsequent `log.info` an uncaughtException. See the matching
// comment in worker-manager.ts (CS-11084).
const swallowEpipe = (err: NodeJS.ErrnoException) => {
  if (err?.code !== 'EPIPE') {
    throw err;
  }
};
process.stdout.on('error', swallowEpipe);
process.stderr.on('error', swallowEpipe);

// FD-level synchronous stderr write — `writeSync(2, ...)` calls the
// write(2) syscall directly, bypassing Node's stream layer.
// `process.stderr.write` is libuv-async when stderr is a pipe (the
// Docker / ECS case), so it can be lost if the process exits before
// libuv flushes. Stamps that fire just before death need to use the
// FD-level form. Proof the Node process actually started, at what
// pid/ppid, independent of the logger pipeline.
writeSync(
  2,
  `[worker] STARTUP pid=${process.pid} ppid=${process.ppid} argv=${JSON.stringify(process.argv)}\n`,
);

import {
  Worker,
  VirtualNetwork,
  isPrefixForm,
  logger,
  IndexWriter,
  type StatusArgs,
  type IndexingProgressEvent,
} from '@cardstack/runtime-common';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import { BROADCAST_REALM_EVENT } from '@cardstack/runtime-common/worker-request';
import { enableIndexPassHandoff } from '@cardstack/runtime-common/index-runner/pass-handoff';
import { enableShadowIndex } from '@cardstack/runtime-common/jobs/shadow-index';
import { indexerVersion } from '@cardstack/runtime-common/indexer-version';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import { ModuleCacheInvalidationListener } from './lib/module-cache-invalidation-listener.ts';
import {
  encodeWorkerRequestIpc,
  requestRealmRewrite,
} from './lib/worker-request-forwarder.ts';
import yargs from 'yargs';
import * as Sentry from '@sentry/node';
import {
  PgAdapter,
  PgQueuePublisher,
  PgQueueRunner,
  type JobObserver,
} from '@cardstack/postgres';
import { createRemotePrerenderer } from './prerender/remote-prerenderer.ts';
import {
  formatHeapTelemetry,
  heapTelemetry,
} from './prerender/heap-telemetry.ts';
import { buildCreatePrerenderAuth } from './prerender/auth.ts';
import { createMediaCacheAdapterFromEnv } from './media-cache/index.ts';
import { finalizeChildReservationAsFailure } from './lib/finalize-child-fatal-failure.ts';
import { receiveSecretsKeyring } from './lib/secrets-at-rest/index.ts';
import { readFromDisk } from './lib/disk-reader.ts';
import { initIndexerVersion } from './lib/indexer-version.ts';
import { sizeLimitsFromEnv } from './lib/size-limits.ts';
import { getInstanceId } from './lib/instance-id.ts';
import { lookupPlatformIconModuleIR } from './lib/platform-icon-modules.ts';
import { matrixServerNameFromEnv } from './utils/matrix-server-name.ts';
import { checkPricingAtStartup } from './lib/pricing.ts';
import {
  meteredChargesFor,
  recordCurrentPricing,
} from './lib/metered-charge.ts';
import { deleteExpiredOAuthProviderRows } from './lib/oauth-provider/cleanup.ts';
import { buildMintRunToken } from './lib/run-token.ts';
import { buildCreateOAuthTabAuth } from './lib/oauth-tab-token.ts';
import { aiBatchSettlementFor } from './lib/ai-batch-settle.ts';
import { buildAutomationAdmissionChecks } from './lib/automation-admission-checks.ts';

let log = logger('worker');
checkPricingAtStartup('worker');

// How often a running job's worker logs its memory. A job that outgrows the
// worker can be killed without a chance to log anything, so the samples taken
// while it ran are what show its growth.
const JOB_HEAP_SAMPLE_INTERVAL_MS = 15_000;

// See `enableIndexPassHandoff`: off until every realm server publishing index
// jobs follows a handed-off job to the job it handed its work to.
enableIndexPassHandoff(process.env.INDEX_PASS_HANDOFF === 'true');

// See `enableShadowIndex`: the stage 1 shadow indexer, off unless the
// environment sets `SHADOW_INDEX=true`. Off, no index pass enqueues a
// `shadow_index` job. The jobs run only on shadow-index workers
// (`--shadowIndexCount` on the worker manager).
enableShadowIndex(process.env.SHADOW_INDEX === 'true');
// Whether `shadow_index` jobs run the Node indexer: build its definition
// entries, compare them with those a prerender tab builds, and compare the rows
// it computes with the committed ones. Off unless the environment sets
// `SHADOW_DEFINITIONS=true`.
const SHADOW_DEFINITIONS = process.env.SHADOW_DEFINITIONS === 'true';
// Whether definition lookups answer with the Node builder's definitions where
// they are trusted (ADR 075). Off unless the environment sets
// `PROMOTE_NODE_DEFINITIONS=true`. The shadow's own lookups never do.
const PROMOTE_NODE_DEFINITIONS =
  process.env.PROMOTE_NODE_DEFINITIONS === 'true';
// Where the environment's host loads its icon modules from, which is how a
// row's `deps` name them.
const ICONS_URL = process.env.ICONS_URL;

const REALM_SECRET_SEED = process.env.REALM_SECRET_SEED;
if (!REALM_SECRET_SEED) {
  log.error(
    `The REALM_SECRET_SEED environment variable is not set. Please make sure this env var has a value`,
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

let workerId = `${getInstanceId()}-pid-${process.pid}`;

let {
  matrixURL,
  fromUrl: fromUrls,
  toUrl: toUrls,
  priority = 0,
  migrateDB,
  prerendererUrl,
  indexJobsOnly = false,
  shadowIndexOnly = false,
  realmsRootPath,
  skipPrerenderHtmlRealm: skipPrerenderHtmlRealms = [],
} = yargs(process.argv.slice(2))
  .usage('Start worker')
  .options({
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
    migrateDB: {
      description:
        'When this flag is set the database will automatically migrate when server is started',
      type: 'boolean',
    },
    matrixURL: {
      description: 'The matrix homeserver for the realm server',
      demandOption: true,
      type: 'string',
    },
    priority: {
      description:
        'The minimum priority of jobs that the worker should process (defaults to 0)',
      type: 'number',
    },
    prerendererUrl: {
      description: 'URL of the prerender server to invoke',
      demandOption: true,
      type: 'string',
    },
    indexJobsOnly: {
      description:
        'When set, the worker only registers (and therefore only claims) indexing job types, making it a dedicated index lane that other job types cannot occupy',
      type: 'boolean',
    },
    shadowIndexOnly: {
      description:
        'When set, the worker registers only the shadow_index job type, making it the shadow indexer lane. Every other worker leaves that type out.',
      type: 'boolean',
    },
    realmsRootPath: {
      description:
        "Where the volume that holds the realms' files is mounted: the realm server's own --realmsRootPath. The Node indexer then reads the files it visits there, and over HTTP those it doesn't find. Without it, it reads every file over HTTP.",
      type: 'string',
    },
    skipPrerenderHtmlRealm: {
      description:
        'Realm URL whose from-scratch index must not spawn the follow-on prerender_html job. Repeatable. A test-harness affordance: the realm ends up indexed but never rendered, so anything reading its prerendered HTML sees nothing at all rather than something late. No deployment sets this.',
      type: 'array',
    },
  })
  .parseSync();

log.info(
  `starting worker with pid ${process.pid} and priority ${priority}${
    indexJobsOnly ? ' (index jobs only)' : ''
  }${shadowIndexOnly ? ' (shadow index only)' : ''}${
    skipPrerenderHtmlRealms.length
      ? `, not spawning prerender_html for ${skipPrerenderHtmlRealms.join(', ')}`
      : ''
  }`,
);
let runsNodeIndexer = SHADOW_DEFINITIONS && shadowIndexOnly;
if (runsNodeIndexer && !ICONS_URL) {
  log.error(
    `The ICONS_URL environment variable is not set. The Node indexer needs the host's icons URL to compute a row's deps`,
  );
  process.exit(-1);
}
initIndexerVersion();

let prerenderer = createRemotePrerenderer(prerendererUrl);
if (fromUrls.length !== toUrls.length) {
  log.error(
    `Mismatched number of URLs, the --fromUrl params must be matched to the --toUrl params`,
  );
  process.exit(-1);
}

let virtualNetwork = new VirtualNetwork();
let urlMappings: [URL | string, URL][] = [];
for (let i = 0; i < fromUrls.length; i++) {
  let from = String(fromUrls[i]);
  let to = new URL(String(toUrls[i]));
  urlMappings.push([isPrefixForm(from) ? from : new URL(from), to]);
  if (!isPrefixForm(from)) {
    virtualNetwork.addURLMapping(new URL(from), to);
    // Convention: https://cardstack.com/X/ aliases @cardstack/X/. Also
    // register the realm-prefix mapping so unresolveURL on either form
    // produces the same canonical RRI — same reasoning as main.ts.
    let m = from.match(/^https:\/\/cardstack\.com\/([^/]+)\/$/);
    if (m) {
      virtualNetwork.addRealmMapping(`@cardstack/${m[1]}/`, to.href);
    }
  } else {
    virtualNetwork.addRealmMapping(from, to.href);
  }
}
// The worker has no single server URL of its own: each token names the origin
// its realm is mapped to, and ids in prefix form resolve through the mappings.
let createPrerenderAuth = buildCreatePrerenderAuth(
  REALM_SECRET_SEED,
  undefined,
  (realm) => virtualNetwork.toURL(realm),
);
let createOAuthTabAuth = buildCreateOAuthTabAuth(REALM_SECRET_SEED, {
  resolveRealmURL: (realm) => virtualNetwork.toURL(realm),
});
let autoMigrate = migrateDB || undefined;

(async () => {
  // The worker manager unwrapped the data keys and ran the self-check at its
  // own startup; a worker takes its keyring from the manager, so starting or
  // respawning one never calls KMS.
  try {
    await receiveSecretsKeyring();
  } catch (e: any) {
    log.error(`Could not get the secrets keyring: ${e.message}`);
    process.exit(-1);
  }

  function reportStatus({
    jobId,
    status,
    realm,
    url,
    deps,
    indexerVersion,
  }: StatusArgs) {
    if (process.send) {
      process.send(
        `status|${JSON.stringify({ jobId, status, realm, url, deps, indexerVersion })}`,
      );
    }
  }

  function reportProgress(event: IndexingProgressEvent) {
    // Emit on every worker, including ECS — the manager's
    // IndexingEventSink turns these into `[indexing-progress]` log lines
    // and `job_progress` row writes that feed the cluster-wide Boxel Jobs
    // dashboard (CS-10930). Local-only HTML endpoints stay gated in
    // worker-manager.ts.
    if (process.send) {
      process.send(`progress|${JSON.stringify(event)}`);
    }
  }

  // Generic worker → manager request bridge, for a request whose answer nothing
  // waits for. A worker child hands the manager an arbitrary typed payload over
  // the IPC channel; the manager dispatches on `type` and forwards it to the
  // realm server. A worker-originated request is a `type` here plus a matching
  // handler on the manager and the realm server — the transport doesn't change.
  function sendWorkerRequest(type: string, payload: unknown) {
    if (process.send) {
      process.send(encodeWorkerRequestIpc(type, payload));
    }
  }

  // A worker child holds no matrix client, so it can't broadcast a realm event
  // itself. It requests one through the manager, which broadcasts it through the
  // realm's matrix session rooms. The task calls the `reportRealmEvent` callback
  // in TaskArgs without knowing this transport.
  function reportRealmEvent(event: RealmEventContent) {
    sendWorkerRequest(BROADCAST_REALM_EVENT, event);
  }

  // Logs this worker's memory as each job starts and finishes, and at an
  // interval while it runs, so a job whose memory grows with its input can be
  // told apart from one that holds steady.
  let observeJob: JobObserver = ({ jobId, jobType }) => {
    let startedAt = Date.now();
    let elapsed = () => `${Math.round((Date.now() - startedAt) / 1000)}s`;
    let logHeap = (phase: string) =>
      log.info(
        `job ${jobId} (${jobType}) ${phase}: ${formatHeapTelemetry(heapTelemetry())}`,
      );
    logHeap('started');
    let timer = setInterval(
      () => logHeap(`running for ${elapsed()}`),
      JOB_HEAP_SAMPLE_INTERVAL_MS,
    );
    timer.unref();
    return () => {
      clearInterval(timer);
      logHeap(`finished after ${elapsed()}`);
    };
  };

  let dbAdapter = new PgAdapter({ autoMigrate });
  let queue = new PgQueueRunner({
    adapter: dbAdapter,
    workerId,
    priority,
    observeJob,
  });
  let worker = new Worker({
    indexWriter: new IndexWriter(dbAdapter),
    queue,
    virtualNetwork,
    matrixURL: new URL(matrixURL),
    matrixServerName: matrixServerNameFromEnv(),
    secretSeed: REALM_SECRET_SEED,
    reportStatus,
    reportProgress,
    reportRealmEvent,
    rewriteRealmFiles: (realmURL, files, opts) =>
      requestRealmRewrite({
        realmURL,
        files,
        ...opts,
        urlMappings,
        secret: REALM_SECRET_SEED,
      }),
    realmServerMatrixUsername: REALM_SERVER_MATRIX_USERNAME,
    dbAdapter,
    queuePublisher: new PgQueuePublisher(dbAdapter),
    prerenderer,
    createPrerenderAuth,
    createOAuthTabAuth,
    mintRunToken: buildMintRunToken(REALM_SECRET_SEED),
    // An automation run's admission asks the Matrix server whether the
    // account the run acts as can still sign in, with the admin credentials
    // the realm server also holds, and checks the run's spending at this
    // process's prices.
    automationAdmissionChecks: buildAutomationAdmissionChecks({
      dbAdapter,
      matrixURL: new URL(matrixURL),
      matrixAdminUsername: process.env.MATRIX_ADMIN_USERNAME,
      matrixAdminPassword: process.env.MATRIX_ADMIN_PASSWORD,
    }),
    indexJobsOnly,
    shadowIndexOnly,
    skipPrerenderHtmlRealms: skipPrerenderHtmlRealms.map(String),
    mediaCacheAdapter: createMediaCacheAdapterFromEnv(),
    meteredCharges: meteredChargesFor(dbAdapter),
    oauthProviderCleanup: () => deleteExpiredOAuthProviderRows(dbAdapter),
    aiBatchSettlement: aiBatchSettlementFor(dbAdapter),
    nodeVisitSettings:
      runsNodeIndexer && ICONS_URL
        ? {
            iconsURL: ICONS_URL.replace(/\/$/, ''),
            fileSizeLimitBytes: sizeLimitsFromEnv().file,
          }
        : undefined,
    readFromDisk:
      runsNodeIndexer && realmsRootPath
        ? readFromDisk({ dbAdapter, realmsRootPath })
        : undefined,
    createNodeDefinitions:
      runsNodeIndexer || (PROMOTE_NODE_DEFINITIONS && !shadowIndexOnly)
        ? ({ getAuthedFetch }) =>
            new NodeDefinitions({
              dbAdapter,
              virtualNetwork,
              matrixServerName: matrixServerNameFromEnv(),
              getAuthedFetch,
              indexerVersion: indexerVersion(),
              lookupIconModuleIR: lookupPlatformIconModuleIR,
            })
        : undefined,
  });

  // An index pass in another process invalidates a module while this one may
  // be building it from the source it replaced. Hearing of it, the lookup
  // discards that build. The tab entries a parity check builds are the ones
  // every reader uses, so a stale one would reach them.
  if (worker.nodeDefinitions) {
    for (let definitionLookup of [
      worker.nodeDefinitions.lookup,
      worker.definitionLookup,
    ]) {
      await new ModuleCacheInvalidationListener({
        dbAdapter,
        definitionLookup,
      }).start();
    }
  }

  await worker.run();
  log.info(`worker started`);
  if (process.send) {
    process.send(`ready:${workerId}`);
  }
  // Recorded after the worker reports ready, so a slow or failing insert
  // never holds up its start; `recordCurrentPricing` logs any failure.
  void recordCurrentPricing(dbAdapter, 'worker');

  // Handle graceful shutdown. Registered against four triggers
  // (SIGINT/SIGTERM, parent IPC disconnect, and a `'stop'` message from the
  // manager), so the manager's IPC `'stop'` and a bash-trap SIGTERM can
  // both fire on the same child during dev-all teardown. The guard makes
  // shutdown idempotent — without it, the second invocation would call
  // `pool.end()` a second time and pg-pool throws `Called end on pool
  // more than once` synchronously from `dbAdapter.close()`.
  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    log.info(`Shutting down worker ${workerId}...`);
    try {
      await queue.destroy();
      await dbAdapter.close();
      log.info(`Worker ${workerId} shut down gracefully`);
      process.exit(0);
    } catch (err) {
      log.error(`Error during worker shutdown:`, err);
      process.exit(1);
    }
  };
  // `writeSync(2, ...)` (FD-level, syscall-synchronous) for the same
  // reason as the STARTUP stamp at the top of this file.
  process.on('SIGINT', () => {
    writeSync(
      2,
      `[worker] SIGINT received pid=${process.pid} ppid=${process.ppid}\n`,
    );
    shutdown();
  });
  process.on('SIGTERM', () => {
    writeSync(
      2,
      `[worker] SIGTERM received pid=${process.pid} ppid=${process.ppid}\n`,
    );
    shutdown();
  });
  process.on('disconnect', () => {
    writeSync(
      2,
      `[worker] disconnect received pid=${process.pid} ppid=${process.ppid}\n`,
    );
    shutdown();
  });
  process.on('message', (message) => {
    if (message === 'stop') {
      shutdown(); // warning this is async
    }
  });

  // Fatal-error backstop. Without these handlers a child that hits an
  // unhandled promise rejection or uncaught exception exits silently,
  // and the parent's `worker.on('exit')` finalizes the in-flight
  // reservation as 'interrupted' — which the per-job reservation cap
  // explicitly excludes. The result is an infinite respawn loop on any
  // deterministic crash that doesn't surface through pg-queue's own
  // catch path.
  //
  // We log, capture, and best-effort mark our reservation as a real
  // failure ('completed'), then exit so the parent can spawn a
  // replacement. The 5-second cap on the finalize race prevents a
  // damaged DB connection from blocking exit indefinitely.
  let isFatalHandlerRunning = false;
  const fatalExit = (reason: unknown, source: string) => {
    if (isFatalHandlerRunning || isShuttingDown) {
      return;
    }
    isFatalHandlerRunning = true;
    log.error(`Fatal ${source} in worker child ${workerId}:`, reason as Error);
    try {
      Sentry.captureException(reason);
    } catch {
      // best-effort
    }
    (async () => {
      try {
        await Promise.race([
          finalizeChildReservationAsFailure(dbAdapter, workerId),
          new Promise<void>((r) => setTimeout(r, 5000).unref()),
        ]);
      } catch (e) {
        log.error(`Fatal handler finalize failed for ${workerId}:`, e);
      } finally {
        process.exit(1);
      }
    })();
  };
  process.on('unhandledRejection', (reason) => {
    fatalExit(reason, 'unhandledRejection');
  });
  process.on('uncaughtException', (err) => {
    fatalExit(err, 'uncaughtException');
  });
})().catch((e: any) => {
  Sentry.captureException(e);
  log.error(
    `worker: Unexpected error encountered starting worker, stopping worker`,
    e,
  );
  process.exit(1);
});
