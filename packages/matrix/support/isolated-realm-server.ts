import { spawn, type ChildProcess } from 'child_process';
import { resolve, join } from 'path';
// @ts-expect-error no types
import { dirSync, setGracefulCleanup } from 'tmp';
import fsExtra from 'fs-extra';
const { ensureDirSync, copySync, readFileSync } = fsExtra;
import { Pool } from 'pg';
import { createServer as createNetServer, type AddressInfo } from 'net';
import type { SynapseInstance } from './synapse/index.ts';
import { MOCK_OAUTH2_HOST_PORT } from '../docker/mock-oauth2.ts';

setGracefulCleanup();

// The isolated realm-server / worker stack matches production:
// HTTPS+HTTP/2 on `https://localhost:4205`. URL maps, realm registry
// entries, and the Playwright `baseURL` all hardcode `https://`, and
// the spawned child processes inherit `REALM_SERVER_TLS_CERT_FILE` /
// `_KEY_FILE` from `mise-tasks/lib/env-vars.sh` so the same mkcert
// leaf the parent dev stack uses on :4201/:4202 also terminates TLS
// on :4205. Keeping the wire protocol identical to prod means the
// matrix suite acts as a regression guard on the h2 framing changes
// elsewhere in this PR (`setContextResponse` h1-only-header filter,
// `fetchRequestFromContext` pseudo-header strip, the HEAD-stream
// `writable` patch, and the hand-rolled `proxyAsset` forwarder).

const testRealmCards = resolve(
  join(import.meta.dirname, '..', '..', 'test-realm-cards', 'contents'),
);
const realmServerDir = resolve(
  join(import.meta.dirname, '..', '..', 'realm-server'),
);
const skillsRealmDir = resolve(
  join(import.meta.dirname, '..', '..', 'skills-realm', 'contents', 'skills'),
);
const baseRealmDir = resolve(join(import.meta.dirname, '..', '..', 'base'));
const realmHistorianDir = resolve(
  join(import.meta.dirname, '..', '..', 'realm-historian'),
);
const matrixDir = resolve(join(import.meta.dirname, '..'));
export const appURL = 'https://localhost:4205/test';
const SECURE_ORIGIN_PORT = 4208;
// Where the secure window's pages are served.
export const secureOriginURL = `https://localhost:${SECURE_ORIGIN_PORT}/secure`;
export const skillsRealmURL = 'https://localhost:4205/skills/';

const DEFAULT_PRERENDER_PORT = 4231;
const DEFAULT_WORKER_MANAGER_READY_TIMEOUT_MS = 120_000;
const DEFAULT_WORKER_START_TIMEOUT_MS = 90_000;
// Absolute backstop for the realm-server-ready wait. `ready` fires once the
// server is listening with its realms mounted — the boot-time from-scratch
// index of every mounted realm (test + skills + base, ~600 files) then runs on
// a single worker. On a loaded CI runner the slowest shard's boot has been
// measured at roughly five minutes, so this is generous rather than tight: it
// is not a performance assertion, and a boot that merely runs long must not
// fail here.
//
// The progress-aware watchdog below is the real guard for the ready wait — it
// fails a boot that goes silent within 90s, independently of this cap — so
// raising this ceiling does not delay detection of a genuine hang. This cap
// only catches a pathological slow-drip that keeps emitting output without ever
// finishing, which is why it sits well clear of any observed healthy boot.
const DEFAULT_REALM_SERVER_START_TIMEOUT_MS = 600_000;
// Fail the boot only when it goes silent: if neither the worker's
// indexing-progress stream nor the realm server's lifecycle output advances
// for this long, treat the boot as stalled. Comfortably larger than the
// worst observed gap between progress signals (~1.3s) so a slow-but-
// progressing cold index never trips it, while a genuine hang surfaces fast.
const DEFAULT_REALM_SERVER_PROGRESS_IDLE_TIMEOUT_MS = 90_000;
const REALM_SERVER_PROGRESS_POLL_MS = 5_000;
// Post-`ready` gate: how long to wait for each mounted realm's boot index to
// settle (probed via _readiness-check) before letting tests run. The boot full
// index legitimately runs ~2 minutes under CI load; this leaves headroom while
// staying under the start cap above.
const DEFAULT_REALM_SERVER_INDEX_READY_TIMEOUT_MS = 240_000;
const STARTUP_LOG_TAIL_LINES = 80;
// realm-historian's health port. The dev stack's realm-historian holds 4214,
// so the stack prefers another and takes any free port when this one is busy.
const DEFAULT_REALM_HISTORIAN_PORT = 4234;
const REALM_HISTORIAN_READY_TIMEOUT_MS = 60_000;

export interface PrerenderServerConfig {
  port?: number;
}

export interface RunningPrerenderServer {
  port: number;
  url: string;
  stop(): Promise<void>;
}

export interface StartRealmServerOptions {
  synapse: SynapseInstance;
  prerenderURL: string;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseTimeoutMs(
  rawValue: string | undefined,
  fallbackMs: number,
): number {
  let parsed = Number.parseInt(rawValue ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

function pushOutputTail(output: string[], prefix: string, data: Buffer): void {
  for (let line of data.toString().split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    output.push(`${prefix}${line}`);
  }
  if (output.length > STARTUP_LOG_TAIL_LINES) {
    output.splice(0, output.length - STARTUP_LOG_TAIL_LINES);
  }
}

function readMetadataFile(filePath: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (_error) {
    return undefined;
  }
}

function describeChildProcess(proc: ChildProcess | undefined) {
  if (!proc) {
    return { started: false };
  }
  return {
    started: true,
    pid: proc.pid ?? null,
    exitCode: proc.exitCode,
    signalCode: proc.signalCode,
    killed: proc.killed,
    connected: 'connected' in proc ? proc.connected : undefined,
  };
}

function describeError(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    value: String(error),
  };
}

function buildStartupFailure(
  reason: unknown,
  diagnostics: Record<string, unknown>,
): Error {
  let message =
    reason instanceof Error
      ? reason.message
      : `Startup failed: ${String(reason)}`;
  let error = new Error(
    `${message}\nStartup diagnostics:\n${JSON.stringify(
      {
        ...diagnostics,
        startupFailure: describeError(reason),
      },
      null,
      2,
    )}`,
  );
  if (reason instanceof Error) {
    (error as Error & { cause?: unknown }).cause = reason;
  }
  return error;
}

async function isPortAvailable(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    let tester = createNetServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(preferred?: number): Promise<number> {
  if (typeof preferred === 'number' && (await isPortAvailable(preferred))) {
    return preferred;
  }
  return await new Promise((resolve, reject) => {
    let server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      let address = server.address() as AddressInfo | null;
      server.close(() => {
        if (address?.port) {
          resolve(address.port);
        } else {
          reject(new Error('Could not determine available port'));
        }
      });
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 60_000) {
  let start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      let response = await fetch(url);
      if (response.ok) {
        return;
      }
    } catch (e) {
      // ignore; server not ready yet
    }
    await delay(200);
  }
  throw new Error(`timed out waiting for ${url} to become ready`);
}

// Wait for a realm's `_readiness-check` to succeed. Unlike waitForHttpReady
// (which only proves a port answers), the probe gates server-side on the
// realm's first from-scratch index and any in-flight index, so a success means
// that realm is fully indexed and safe to create/publish against. The server
// holds each request open while those settle — bounded, but a single `fetch`
// can still outlast the remaining budget and never return to the loop
// condition — so abort it at the remaining budget, keeping the configured
// timeout enforced and letting the caller stop the child processes and emit
// diagnostics instead of leaving global setup to hang.
async function waitForRealmIndexed(url: string, timeoutMs: number) {
  let start = Date.now();
  let lastError: string | undefined;
  while (Date.now() - start < timeoutMs) {
    let remainingMs = timeoutMs - (Date.now() - start);
    let controller = new AbortController();
    let abortTimer = setTimeout(() => controller.abort(), remainingMs);
    try {
      // `_readiness-check` is registered under the JSON:API mime, and the realm
      // router matches routes on the Accept header — a default `*/*` misses it.
      let response = await fetch(url, {
        headers: { Accept: 'application/vnd.api+json' },
        signal: controller.signal,
      });
      if (response.ok) {
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(abortTimer);
    }
    await delay(500);
  }
  throw new Error(
    `timed out after ${timeoutMs}ms waiting for ${url} to report indexed` +
      (lastError ? ` (last: ${lastError})` : ''),
  );
}

function stopChildProcess(
  proc: ChildProcess | undefined,
  signal: NodeJS.Signals = 'SIGINT',
) {
  return new Promise<void>((resolve) => {
    if (!proc) {
      resolve();
      return;
    }
    let child = proc;
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onExit = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    let onError = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    function cleanup() {
      if (timer) {
        clearTimeout(timer);
      }
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
    }
    child.once('exit', onExit);
    child.once('error', onError);
    timer = setTimeout(() => {
      if (!settled) {
        child.kill('SIGTERM');
      }
    }, 5_000);
    child.kill(signal);
  });
}

// The isolated realm is fairly expensive to test with. Please use your best
// judgement to decide if your test really merits an isolated realm for testing
// or if a mock would be more suitable.

export async function startPrerenderServer(
  options?: PrerenderServerConfig,
): Promise<RunningPrerenderServer> {
  let port = await findAvailablePort(options?.port ?? DEFAULT_PRERENDER_PORT);
  let url = `http://localhost:${port}`;
  let env = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV ?? 'development',
    NODE_NO_WARNINGS: '1',
    // The mkcert leaf for the isolated stack covers `*.localhost`, but
    // Node's `tls.checkServerIdentity` hardcodes-disallows wildcard
    // matching against TLDs (it treats `localhost` as a TLD per RFC
    // 6125 strict interpretation), so worker fetches to
    // `https://publish-realm-XXX.localhost:4205/...` fail with
    // ERR_TLS_CERT_ALTNAME_INVALID. Relax cert validation in the
    // harness's spawned Node children — the wire is loopback only and
    // the cert is still being validated end-to-end against the mkcert
    // root via NODE_EXTRA_CA_CERTS, just without strict SAN matching
    // on subdomains.
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    // vite preview always serves HTTPS on :4200 in this harness
    // (vite.config.mjs reads the mkcert leaf, which mise activates via
    // infra:ensure-dev-cert before boot). Hardcode the canonical here
    // rather than reading process.env.HOST_URL — a shell that
    // mise-activated before the cert existed leaks a stale http://...
    // value and sends the prerender to a port that doesn't speak HTTP.
    BOXEL_HOST_URL: 'https://localhost:4200',
    LOG_LEVELS:
      process.env.TEST_HARNESS_PRERENDER_LOG_LEVELS ?? process.env.LOG_LEVELS,
    // One prerender server is shared by both Playwright workers
    // (fullyParallel) for the whole shard. With the pool size unset it
    // collapses to a fixed 4 tabs, which the shard's concurrent publish +
    // index work can exhaust — the pool thrashes (`standby refill failed
    // to produce a fresh tab`, cross-affinity steals) and realm-server
    // requests stall, surfacing as 60s page.goto / _publish-realm
    // timeouts. Enable the dynamic envelope: keep a 4-tab idle floor (no
    // extra baseline memory) but let it burst to 8 under load.
    PRERENDER_PAGE_POOL_MIN: process.env.PRERENDER_PAGE_POOL_MIN ?? '4',
    PRERENDER_PAGE_POOL_MAX: process.env.PRERENDER_PAGE_POOL_MAX ?? '8',
  };
  let prerenderArgs = ['prerender/prerender-server.ts', `--port=${port}`];

  let child = spawn('node', prerenderArgs, {
    cwd: realmServerDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  child.stdout?.on('data', (data: Buffer) =>
    console.log(`prerender: ${data.toString()}`),
  );
  child.stderr?.on('data', (data: Buffer) =>
    console.error(`prerender: ${data.toString()}`),
  );

  let exitListener:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  let errorListener: ((err: Error) => void) | undefined;

  const exitPromise = new Promise<never>((_, reject) => {
    exitListener = (code: number | null, signal: NodeJS.Signals | null) => {
      reject(
        new Error(
          `prerender server exited before it became ready (code: ${code}, signal: ${signal})`,
        ),
      );
    };
    errorListener = (err: Error) => {
      reject(err);
    };
    child.once('exit', exitListener);
    child.once('error', errorListener);
  });

  try {
    await Promise.race([waitForHttpReady(url, 60_000), exitPromise]);
  } finally {
    if (exitListener) {
      child.removeListener('exit', exitListener);
    }
    if (errorListener) {
      child.removeListener('error', errorListener);
    }
  }

  return {
    port,
    url,
    async stop() {
      await stopChildProcess(child);
    },
  };
}

export interface RunningRealmHistorian {
  // Stops realm-historian, and throws when it exited on its own during the
  // run or failed to stop cleanly.
  stop(): Promise<void>;
}

// realm-historian records the history of the realms the specs create, as it
// does beside a deployed realm server. Nothing restarts it here: an exit
// during the run is logged at once and fails the run's teardown, so a spec
// waiting on a revision is never left to time out against a recorder that is
// gone while the run reports green.
async function startRealmHistorian({
  db,
  historyRoot,
  realmsRoot,
}: {
  db: string;
  historyRoot: string;
  realmsRoot: string;
}): Promise<RunningRealmHistorian> {
  let port = await findAvailablePort(DEFAULT_REALM_HISTORIAN_PORT);
  let url = `http://localhost:${port}`;
  let output: string[] = [];
  let started = false;
  let stopping = false;
  let failure: string | undefined;
  // The node running this process, not `node` from PATH: a version manager's
  // shim there would take the signals that stop realm-historian and leave
  // the real process running.
  let child = spawn(
    process.execPath,
    [
      'main.ts',
      `--historyRoot=${historyRoot}`,
      `--realmsRoot=${realmsRoot}`,
      `--port=${port}`,
    ],
    {
      cwd: realmHistorianDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PGPORT: '5435',
        PGDATABASE: db,
        LOG_LEVELS:
          process.env.TEST_HARNESS_REALM_HISTORIAN_LOG_LEVELS ?? '*=info',
      },
    },
  );
  child.unref();
  child.stdout?.on('data', (data: Buffer) => {
    pushOutputTail(output, 'stdout: ', data);
    console.log(`realm-historian: ${data.toString()}`);
  });
  child.stderr?.on('data', (data: Buffer) => {
    pushOutputTail(output, 'stderr: ', data);
    console.error(`realm-historian: ${data.toString()}`);
  });
  let exited = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      failure ??= `realm-historian failed to run: ${error.message}`;
      resolve();
    });
    child.once('exit', (code, signal) => {
      if (!stopping || code !== 0) {
        failure ??= `realm-historian exited ${
          stopping ? 'uncleanly when stopped' : 'during the run'
        } (code: ${code}, signal: ${signal})`;
        if (started && !stopping) {
          console.error(
            `\n*** ${failure}. Nothing restarts it, so no realm is recorded ` +
              `from here on. Its last output:\n${output.join('\n')}\n`,
          );
        }
      }
      resolve();
    });
  });

  // SIGTERM finishes the commit in progress and releases the lease. One that
  // hasn't exited after that is killed, so no run leaves it behind.
  let terminate = async () => {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            failure ??= 'realm-historian did not exit within 15s of SIGTERM';
            child.kill('SIGKILL');
            resolve();
          }, 15_000);
        }),
      ]);
      clearTimeout(timer);
    }
    await exited;
  };

  try {
    await Promise.race([
      waitForHttpReady(`${url}/health`, REALM_HISTORIAN_READY_TIMEOUT_MS),
      exited.then(() => {
        throw new Error(failure);
      }),
    ]);
  } catch (error) {
    await terminate();
    throw buildStartupFailure(error, {
      realmHistorianURL: url,
      historyRoot,
      realmHistorianOutputTail: output,
    });
  }
  started = true;
  console.log(`realm-historian: recording into ${historyRoot}, health ${url}`);

  return {
    async stop() {
      await terminate();
      if (failure) {
        throw new Error(`${failure}. Its last output:\n${output.join('\n')}`);
      }
    },
  };
}

export async function startServer({
  synapse,
  prerenderURL,
}: StartRealmServerOptions) {
  let dir = dirSync();
  // Outside every realm directory, as the history root is when deployed.
  let historyRoot = dirSync({ prefix: 'realm-history-' }).name;
  let testRealmDir = join(dir.name, 'test');
  ensureDirSync(testRealmDir);
  copySync(testRealmCards, testRealmDir);

  let testDBName = `test_db_${Math.floor(10000000 * Math.random())}`;
  let workerManagerPort = await findAvailablePort(4232);
  let workerManagerReadyTimeoutMs = parseTimeoutMs(
    process.env.TEST_HARNESS_WORKER_MANAGER_READY_TIMEOUT_MS,
    DEFAULT_WORKER_MANAGER_READY_TIMEOUT_MS,
  );
  let workerStartTimeoutMs = parseTimeoutMs(
    process.env.TEST_HARNESS_WORKER_START_TIMEOUT_MS,
    DEFAULT_WORKER_START_TIMEOUT_MS,
  );
  let realmServerStartTimeoutMs = parseTimeoutMs(
    process.env.TEST_HARNESS_REALM_SERVER_START_TIMEOUT_MS,
    DEFAULT_REALM_SERVER_START_TIMEOUT_MS,
  );
  let realmServerProgressIdleTimeoutMs = parseTimeoutMs(
    process.env.TEST_HARNESS_REALM_SERVER_PROGRESS_IDLE_TIMEOUT_MS,
    DEFAULT_REALM_SERVER_PROGRESS_IDLE_TIMEOUT_MS,
  );
  let realmServerIndexReadyTimeoutMs = parseTimeoutMs(
    process.env.TEST_HARNESS_REALM_SERVER_INDEX_READY_TIMEOUT_MS,
    DEFAULT_REALM_SERVER_INDEX_READY_TIMEOUT_MS,
  );
  let workerManagerMetadataFile = join(
    dir.name,
    'worker-manager-metadata.json',
  );
  let realmServerMetadataFile = join(dir.name, 'realm-server-metadata.json');
  let workerManagerOutput: string[] = [];
  let realmServerOutput: string[] = [];
  let realmServer: ReturnType<typeof spawn> | undefined;

  // Liveness signal for the boot-stall watchdog in the realm-server-ready
  // wait below. Bumped by the worker's per-file indexing-progress events and
  // by realm-server lifecycle output (boot, request log during indexing,
  // post-index "serving realms"), which together cover every boot phase.
  let lastBootProgressAt = Date.now();
  let noteBootProgress = () => {
    lastBootProgressAt = Date.now();
  };

  process.env.PGPORT = '5435';
  process.env.PGDATABASE = testDBName;
  process.env.NODE_NO_WARNINGS = '1';
  process.env.REALM_SERVER_SECRET_SEED = "mum's the word";
  process.env.REALM_SECRET_SEED = "shhh! it's a secret";
  process.env.GRAFANA_SECRET = "shhh! it's a secret";
  // The value the Synapse templates give the invite module.
  process.env.MATRIX_MODULE_SECRET = "shhh! it's a secret";
  let matrixURL = `http://localhost:${synapse.port}`;
  process.env.MATRIX_URL = matrixURL;
  process.env.REALM_SERVER_MATRIX_USERNAME = 'realm_server';
  process.env.NODE_ENV = 'test';
  process.env.LOW_CREDIT_THRESHOLD = '2000';
  // Every user a spec signs in is a first-time account set up from the one
  // loopback address, so the default limit on account setup (20 an address,
  // 100 a network, 2000 in all, per 20 minutes) would refuse the later ones.
  process.env.BOXEL_ACCOUNT_SETUP_LIMIT ??=
    'address=100000/60,network=100000/60,all=100000/60,alert=99999';

  let workerArgs = [
    'worker-manager.ts',
    `--port=${workerManagerPort}`,
    `--matrixURL='${matrixURL}'`,
    `--prerendererUrl='${prerenderURL}'`,
    `--migrateDB`,
    // Worker tiers for this shared, contended stack. Both Playwright
    // workers (fullyParallel) funnel their realm provisioning into one
    // worker manager, and each new workspace enqueues a from-scratch index
    // plus a prerender-html job whose realm-wide module pre-warm sweep runs
    // for tens of seconds. Prerender-html sits one tier below indexing (see
    // runtime-common/queue.ts), so the user-index worker — flooring at the
    // indexing tier and further restricted to indexing job types — can never
    // be held by a render sweep. That matters here because test assertions
    // feel the queue wait: createRealm blocks on the from-scratch index, and
    // read-your-writes endpoints (card GET, _publishability) drain in-flight
    // incremental indexing before responding. The two high-priority workers
    // carry the prerender-html sweeps alongside any other user-initiated
    // work.
    `--userIndexCount=1`,
    `--highPriorityCount=2`,

    // The skills realm's boot index would otherwise spawn a prerender_html job
    // covering ~900 files, which takes longer than the test run it is meant to
    // precede. Nothing waits for it: the readiness gate below asks whether the
    // realm's `indexing:<realm>` lane family is clear, and this work lives in
    // the `prerender-html:<realm>` family, so the gate releases while the render is still
    // going. It then holds an all-priority worker for the length of the suite,
    // competing with the realms the specs themselves create — which is felt as
    // timeouts in specs that wait on a publish or an index.
    //
    // Skipping it is what makes the absence legible. A render that overruns the
    // suite leaves the HTML partly written, by an amount that depends on how
    // the run was scheduled, so a spec needing a rendered skill card passes or
    // fails on timing. With no render at all it fails every time, which is a
    // result worth acting on. The realm is still fully indexed before any spec
    // runs; only its prerendered HTML is absent.
    //
    // Not applied to base: base's boot render is far smaller, and its cards are
    // what most rendered surfaces here are built from.
    `--skipPrerenderHtmlRealm=https://localhost:4205/skills/`,

    `--fromUrl='https://localhost:4205/test/'`,
    `--toUrl='https://localhost:4205/test/'`,
  ];
  workerArgs = workerArgs.concat([
    `--fromUrl='@cardstack/skills/'`,
    `--toUrl='https://localhost:4205/skills/'`,
  ]);
  workerArgs = workerArgs.concat([
    `--fromUrl='https://cardstack.com/base/'`,
    `--toUrl='https://localhost:4205/base/'`,
  ]);

  let workerManager = spawn('node', workerArgs, {
    cwd: realmServerDir,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      // See the prerender spawn above for why this is needed (Node's
      // `tls.checkServerIdentity` doesn't honor `*.localhost` wildcard
      // SANs, so publish-realm subdomain fetches from the spawned
      // worker fail with ERR_TLS_CERT_ALTNAME_INVALID).
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      TEST_HARNESS_WORKER_START_TIMEOUT_MS: String(workerStartTimeoutMs),
      TEST_HARNESS_WORKER_MANAGER_METADATA_FILE: workerManagerMetadataFile,
    },
  });
  if (workerManager.stdout) {
    workerManager.stdout.on('data', (data: Buffer) => {
      let text = data.toString();
      pushOutputTail(workerManagerOutput, 'stdout: ', data);
      console.log(`worker: ${text}`);
      // Each indexed file emits an `[indexing-progress]` line — the forward-
      // progress heartbeat the boot-stall watchdog keys on.
      if (text.includes('[indexing-progress]')) {
        noteBootProgress();
      }
    });
  }
  if (workerManager.stderr) {
    workerManager.stderr.on('data', (data: Buffer) => {
      pushOutputTail(workerManagerOutput, 'stderr: ', data);
      console.error(`worker: ${data.toString()}`);
    });
  }

  let workerManagerExitListener:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  let workerManagerErrorListener: ((err: Error) => void) | undefined;
  let workerManagerExitPromise = new Promise<never>((_, reject) => {
    workerManagerExitListener = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      reject(
        new Error(
          `worker manager exited before it became ready (code: ${code}, signal: ${signal})`,
        ),
      );
    };
    workerManagerErrorListener = (err: Error) => reject(err);
    workerManager.once('exit', workerManagerExitListener);
    workerManager.once('error', workerManagerErrorListener);
  });

  let startupDiagnostics = () => ({
    realmPath: testRealmDir,
    database: testDBName,
    workerManagerPort,
    workerManagerReadyTimeoutMs,
    workerStartTimeoutMs,
    realmServerStartTimeoutMs,
    realmServerProgressIdleTimeoutMs,
    lastBootProgressMsAgo: Date.now() - lastBootProgressAt,
    workerManagerState: describeChildProcess(workerManager),
    realmServerState: describeChildProcess(realmServer),
    workerManagerMetadata: readMetadataFile(workerManagerMetadataFile),
    realmServerMetadata: readMetadataFile(realmServerMetadataFile),
    workerManagerOutputTail: workerManagerOutput,
    realmServerOutputTail: realmServerOutput,
  });

  try {
    await Promise.race([
      waitForHttpReady(
        `http://localhost:${workerManagerPort}`,
        workerManagerReadyTimeoutMs,
      ),
      workerManagerExitPromise,
    ]);
  } catch (error) {
    await stopChildProcess(workerManager);
    throw buildStartupFailure(error, startupDiagnostics());
  } finally {
    if (workerManagerExitListener) {
      workerManager.removeListener('exit', workerManagerExitListener);
    }
    if (workerManagerErrorListener) {
      workerManager.removeListener('error', workerManagerErrorListener);
    }
  }

  let serverArgs = [
    'main.ts',
    `--port=4205`,
    `--matrixURL='${matrixURL}'`,
    `--realmsRootPath='${dir.name}'`,
    `--workerManagerPort=${workerManagerPort}`,
    `--prerendererUrl="${prerenderURL}"`,
    `--useRegistrationSecretFunction`,
    // The secure origin, which serves the credential fields the app's
    // sign-in, registration and password forms are typed into. The host build
    // the harness serves expects it where the dev stack puts it.
    `--securePort=${SECURE_ORIGIN_PORT}`,
    `--secureOriginURL='${secureOriginURL}'`,
    // A host app on the developer's own machine, as every deployment lists
    // it, so a sign-in handed to a loopback page can be tested.
    `--secureOriginAppOrigin='http://localhost:*'`,

    `--path='${testRealmDir}'`,
    `--username='test_realm'`,
    `--fromUrl='https://localhost:4205/test/'`,
    `--toUrl='https://localhost:4205/test/'`,
  ];
  serverArgs = serverArgs.concat([
    `--username='skills_realm'`,
    `--path='${skillsRealmDir}'`,
    `--fromUrl='@cardstack/skills/'`,
    `--toUrl='https://localhost:4205/skills/'`,
  ]);
  serverArgs = serverArgs.concat([
    `--username='base_realm'`,
    `--path='${baseRealmDir}'`,
    `--fromUrl='https://cardstack.com/base/'`,
    `--toUrl='https://localhost:4205/base/'`,
  ]);

  console.log(`realm server database: ${testDBName}`);

  realmServer = spawn('node', serverArgs, {
    cwd: realmServerDir,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env,
      // See the prerender spawn for why this is needed (Node's
      // `tls.checkServerIdentity` doesn't honor `*.localhost` wildcard
      // SANs, so publish-realm subdomain fetches from the spawned
      // realm-server fail with ERR_TLS_CERT_ALTNAME_INVALID).
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
      // Override HOST_URL explicitly: main.ts reads it as `distURL` (the
      // URL the realm-server fetches index.html from at boot). A stale
      // HOST_URL=http leaking in from a shell that mise-activated before
      // the cert existed would land the boot fetch on a port that doesn't
      // speak HTTP, and the realm-server would exit -2 before any test
      // can run. The harness boots vite preview as HTTPS on :4200.
      HOST_URL: 'https://localhost:4200',
      // The history operations read the repos the stack's realm-historian
      // writes here.
      REALM_HISTORY_ROOT: historyRoot,
      PUBLISHED_REALM_BOXEL_SPACE_DOMAIN: 'localhost:4205',
      PUBLISHED_REALM_BOXEL_SITE_DOMAIN: 'localhost:4205',
      TEST_HARNESS_REALM_SERVER_METADATA_FILE: realmServerMetadataFile,
      // The admin global.setup.ts registers. Signing in on the secure origin
      // drives Synapse's admin API with it.
      MATRIX_ADMIN_USERNAME: 'admin',
      MATRIX_ADMIN_PASSWORD: 'adminpass',
      // The secure origin signs in with Google through the mock OIDC
      // provider global.setup.ts starts, on its host port, which the realm
      // server and the browser both reach.
      GOOGLE_OAUTH_CLIENT_ID: 'boxel-secure-window-test',
      GOOGLE_OAUTH_CLIENT_SECRET: 'boxel-secure-window-test-secret',
      GOOGLE_OAUTH_ISSUER: `http://localhost:${MOCK_OAUTH2_HOST_PORT}/default`,
    },
  });
  realmServer.unref();
  if (realmServer.stdout) {
    realmServer.stdout.on('data', (data: Buffer) => {
      pushOutputTail(realmServerOutput, 'stdout: ', data);
      console.log(`realm server: ${data.toString()}`);
      // Covers the boot phases the worker's indexing-progress stream doesn't:
      // pre-index startup and post-index listener setup before `ready`.
      noteBootProgress();
    });
  }
  if (realmServer.stderr) {
    realmServer.stderr.on('data', (data: Buffer) => {
      pushOutputTail(realmServerOutput, 'stderr: ', data);
      console.error(`realm server: ${data.toString()}`);
    });
  }
  realmServer.on('message', (message) => {
    if (message === 'get-registration-secret' && realmServer.send) {
      let secret = readFileSync(
        join(matrixDir, 'registration_secret.txt'),
        'utf8',
      );
      realmServer.send(`registration-secret:${secret}`);
    }
  });

  let realmServerExitListener:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined;
  let realmServerErrorListener: ((err: Error) => void) | undefined;
  let realmServerReadyListener: ((message: unknown) => void) | undefined;
  let realmServerStartTimeout: NodeJS.Timeout | undefined;

  // Measure the idle window from the moment the wait begins, regardless of
  // any time the worker-manager-ready wait above consumed.
  noteBootProgress();
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        let onRealmServerReady = (message: unknown) => {
          if (message === 'ready') {
            realmServer.off('message', onRealmServerReady);
            resolve();
          }
        };
        realmServerReadyListener = onRealmServerReady;
        realmServer.on('message', onRealmServerReady);
      }),
      new Promise<never>((_, reject) => {
        realmServerExitListener = (
          code: number | null,
          signal: NodeJS.Signals | null,
        ) => {
          reject(
            new Error(
              `realm server exited before it became ready (code: ${code}, signal: ${signal})`,
            ),
          );
        };
        realmServerErrorListener = (err: Error) => reject(err);
        realmServer.once('exit', realmServerExitListener);
        realmServer.once('error', realmServerErrorListener);
      }),
      new Promise<never>((_, reject) => {
        let startedAt = Date.now();
        realmServerStartTimeout = setInterval(() => {
          let now = Date.now();
          let sinceProgressMs = now - lastBootProgressAt;
          let sinceStartMs = now - startedAt;
          if (sinceProgressMs >= realmServerProgressIdleTimeoutMs) {
            reject(
              new Error(
                `realm server boot stalled: no startup progress for ` +
                  `${sinceProgressMs}ms (idle timeout ` +
                  `${realmServerProgressIdleTimeoutMs}ms). Stopping server`,
              ),
            );
          } else if (sinceStartMs >= realmServerStartTimeoutMs) {
            reject(
              new Error(
                `timed-out waiting for realm server to start after ` +
                  `${realmServerStartTimeoutMs}ms (absolute cap; last ` +
                  `progress ${sinceProgressMs}ms ago). Stopping server`,
              ),
            );
          }
        }, REALM_SERVER_PROGRESS_POLL_MS);
        realmServerStartTimeout.unref();
      }),
    ]);
  } catch (error) {
    await Promise.all([
      stopChildProcess(realmServer),
      stopChildProcess(workerManager),
    ]);
    throw buildStartupFailure(error, startupDiagnostics());
  } finally {
    if (realmServerExitListener) {
      realmServer.removeListener('exit', realmServerExitListener);
    }
    if (realmServerErrorListener) {
      realmServer.removeListener('error', realmServerErrorListener);
    }
    if (realmServerReadyListener) {
      realmServer.removeListener('message', realmServerReadyListener);
    }
    if (realmServerStartTimeout) {
      clearInterval(realmServerStartTimeout);
    }
  }

  // `ready` above only means the realm server is listening with its realms
  // mounted — the boot-time from-scratch index of those realms (test + skills +
  // base, ~600 files) is still running on the single indexing worker.
  //
  // Scope, because the log line below reads as a stronger claim than it is:
  // `_readiness-check` gates on the realm's `indexing:<realm>` lane family. The
  // separate `prerender-html:<realm>` family is invisible to it, so this waits
  // for a realm to be indexed, never for its HTML to be rendered. Any realm
  // a test creates while that boot index is in flight queues behind it, so its
  // `_create-realm` can take 30-100s to return and blows the per-test
  // create-workspace waits (and cascades into publish/registration test
  // timeouts). Gate the harness on each mounted realm's `_readiness-check` — a
  // public probe that resolves only once the realm's indexing settles — so no
  // test starts until the boot index is actually done. base is last (largest),
  // so it dominates the wait; the others return promptly.
  let bootIndexStart = Date.now();
  try {
    for (let realmURL of [
      'https://localhost:4205/test/',
      'https://localhost:4205/skills/',
      'https://localhost:4205/base/',
    ]) {
      await waitForRealmIndexed(
        `${realmURL}_readiness-check`,
        realmServerIndexReadyTimeoutMs,
      );
    }
  } catch (error) {
    await Promise.all([
      stopChildProcess(realmServer),
      stopChildProcess(workerManager),
    ]);
    throw buildStartupFailure(error, startupDiagnostics());
  }
  console.log(
    `realm server: boot index settled ${Date.now() - bootIndexStart}ms after ` +
      `ready (gated on _readiness-check before starting tests; ` +
      `covers indexing, not prerender-html)`,
  );

  // Recording is on for every realm the specs create, and off for the
  // bootstrap realms mounted above. The trigger turns it on in the
  // transaction that registers a new realm, which is where create-realm
  // appends the realm's `scan` event, so a realm's first revision is its
  // creator's `Initial snapshot`.
  let sql = new BasicSQLExecutor(testDBName);
  let realmHistorian: RunningRealmHistorian;
  try {
    await sql.executeSQL(`
      CREATE FUNCTION record_new_realm() RETURNS trigger AS $$
      BEGIN
        INSERT INTO realm_history_state (realm_id, enabled)
        VALUES (NEW.id, true);
        RETURN NEW;
      END
      $$ LANGUAGE plpgsql`);
    await sql.executeSQL(`
      CREATE TRIGGER record_new_realm AFTER INSERT ON realm_registry
      FOR EACH ROW WHEN (NEW.kind = 'source')
      EXECUTE FUNCTION record_new_realm()`);
  } catch (error) {
    await Promise.all([
      stopChildProcess(realmServer),
      stopChildProcess(workerManager),
    ]);
    throw buildStartupFailure(error, startupDiagnostics());
  } finally {
    await sql.pool.end();
  }
  try {
    realmHistorian = await startRealmHistorian({
      db: testDBName,
      historyRoot,
      realmsRoot: dir.name,
    });
  } catch (error) {
    // The error already carries realm-historian's own diagnostics.
    await Promise.all([
      stopChildProcess(realmServer),
      stopChildProcess(workerManager),
    ]);
    throw error;
  }

  let server = new IsolatedRealmServer(
    realmServer,
    workerManager,
    realmHistorian,
    testRealmDir,
    testDBName,
  );

  // /_catalog-realms only surfaces realms with show_as_catalog = true.
  // Matrix tests treat the test fixture realm and the skills realm as
  // catalogs (workspace chooser, card-chooser modal); opt them in here
  // so the harness doesn't depend on a sidecar value that the
  // metadata backfill trims on first boot.
  await server.executeSQL(
    `INSERT INTO realm_metadata (url, show_as_catalog) VALUES
       ('https://localhost:4205/test/', true),
       ('https://localhost:4205/skills/', true)
     ON CONFLICT (url) DO UPDATE SET show_as_catalog = true`,
  );

  return server;
}

export interface SQLExecutor {
  executeSQL(sql: string): Promise<Record<string, any>[]>;
}

export class BasicSQLExecutor implements SQLExecutor {
  pool: Pool;
  readonly db: string;
  constructor(db: string) {
    this.db = db;
    this.pool = new Pool({
      host: 'localhost',
      port: 5435,
      user: 'postgres',
      password: '', // trust auth, so no password needed
      database: db, // default database to connect to
    });
    // The databases this pool connects to are dropped by the harness's own
    // teardown, which terminates every backend on a database first. `pg`
    // reports a connection dying as an `error` event, and an `error` event
    // with no listener is an uncaught exception — which the runner attributes
    // to whatever test happened to be in flight rather than to the teardown
    // that caused it.
    this.pool.on('error', (err: Error) => {
      console.warn(`error on idle client of the ${this.db} pool: ${err}`);
    });
  }
  async executeSQL(sql: string) {
    const client = await this.pool.connect();
    // A pool removes its own idle listener for the duration of a checkout, so
    // the listener above does not cover a client dying mid-query: that query
    // rejects into the caller, and the socket's closing event then arrives
    // with nobody left to hear it.
    let onError = (err: Error) =>
      console.warn(
        `error on checked-out client of the ${this.db} pool: ${err}`,
      );
    client.on('error', onError);
    try {
      let { rows } = await client.query(sql);
      return rows;
    } finally {
      client.removeListener('error', onError);
      client.release();
    }
  }
}

export class IsolatedRealmServer implements SQLExecutor {
  private realmServerStopped: (() => void) | undefined;
  private workerManagerStopped: (() => void) | undefined;
  private sqlResults: ((results: string) => void) | undefined;
  private sqlError: ((error: string) => void) | undefined;
  private realmServerProcess: ReturnType<typeof spawn>;
  private workerManagerProcess: ReturnType<typeof spawn>;
  private realmHistorian: RunningRealmHistorian;
  readonly realmPath: string; // useful for debugging
  readonly db: string;

  constructor(
    realmServerProcess: ReturnType<typeof spawn>,
    workerManagerProcess: ReturnType<typeof spawn>,
    realmHistorian: RunningRealmHistorian,
    realmPath: string,
    db: string,
  ) {
    this.realmServerProcess = realmServerProcess;
    this.workerManagerProcess = workerManagerProcess;
    this.realmHistorian = realmHistorian;
    this.realmPath = realmPath;
    this.db = db;
    workerManagerProcess.on('message', (message) => {
      if (message === 'stopped') {
        if (!this.workerManagerStopped) {
          console.error(`received unprompted worker manager stop`);
          return;
        }
        this.workerManagerStopped();
      }
    });
    realmServerProcess.on('message', (message) => {
      if (message === 'stopped') {
        if (!this.realmServerStopped) {
          console.error(`received unprompted server stop`);
          return;
        }
        this.realmServerStopped();
      } else if (
        typeof message === 'string' &&
        message.startsWith('sql-results:')
      ) {
        let results = message.substring('sql-results:'.length);
        if (!this.sqlResults) {
          console.error(`received unprompted SQL: ${results}`);
          return;
        }
        this.sqlResults(results);
      } else if (
        typeof message === 'string' &&
        message.startsWith('sql-error:')
      ) {
        let error = message.substring('sql-error:'.length);
        if (!this.sqlError) {
          console.error(`received unprompted SQL error: ${error}`);
          return;
        }
        this.sqlError(error);
      }
    });
  }

  async executeSQL(sql: string): Promise<Record<string, any>[]> {
    let execute = new Promise<string>(
      (resolve, reject: (reason: string) => void) => {
        this.sqlResults = resolve;
        this.sqlError = reject;
      },
    );
    this.realmServerProcess.send(`execute-sql:${sql}`);
    let resultsStr = await execute;
    this.sqlResults = undefined;
    this.sqlError = undefined;
    return JSON.parse(resultsStr);
  }

  // Stops realm-historian first, while the database it reads is still served,
  // then the realm server and its workers. A realm-historian that exited
  // during the run fails the stop once the rest has stopped.
  async stop() {
    let realmHistorianFailure: unknown;
    try {
      await this.realmHistorian.stop();
    } catch (error) {
      realmHistorianFailure = error;
    }

    let realmServerStop = new Promise<void>(
      (r) => (this.realmServerStopped = r),
    );
    this.realmServerProcess.send('stop');
    await realmServerStop;
    this.realmServerStopped = undefined;
    this.realmServerProcess.send('kill');

    let workerManagerStop = new Promise<void>(
      (r) => (this.workerManagerStopped = r),
    );
    this.workerManagerProcess.send('stop');
    await workerManagerStop;
    this.workerManagerStopped = undefined;
    this.workerManagerProcess.send('kill');

    if (realmHistorianFailure) {
      throw realmHistorianFailure;
    }
  }
}
