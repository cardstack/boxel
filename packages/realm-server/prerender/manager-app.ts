import Koa from 'koa';
import Router from '@koa/router';
import { logger } from '@cardstack/runtime-common';
import {
  fetchRequestFromContext,
  fullRequestURL,
} from '../middleware/index.ts';
import { format } from 'date-fns';
import {
  isUndeliveredRequestError,
  PRERENDER_DISPATCH_DELIVERED,
  PRERENDER_DISPATCH_HEADER,
  PRERENDER_DISPATCH_NONE,
  PRERENDER_JOB_ID_HEADER,
  PRERENDER_HOST_SHELL_GENERATION_HEADER,
  PRERENDER_HOST_SHELL_HASH_HEADER,
  parseHostShellGeneration,
  PRERENDER_REQUEST_ID_HEADER,
  PRERENDER_SERVER_DRAINING_STATUS_CODE,
  PRERENDER_SERVER_STATUS_DRAINING,
  PRERENDER_SERVER_STATUS_HEALTHY,
  PRERENDER_SERVER_STATUS_HEADER,
  commandRequestTimeoutMs,
  resolvePrerenderServerProxyTimeoutMs,
  retryPolicyForPath,
  sanitizePrerenderJobId,
  sanitizePrerenderRequestId,
  type PrerenderEndpoint,
} from './prerender-constants.ts';
import { randomUUID } from 'crypto';
import { dispatcherForRequestTimeout } from './command-request-dispatcher.ts';
import {
  fromAffinityKey,
  isRunAffinityKey,
  routingAffinityKeyOf,
  toAffinityKey,
} from './affinity.ts';
import type { AffinityType } from '@cardstack/runtime-common';
import { withCredentialHeadersMasked } from '../lib/request-telemetry.ts';
import { raceNodeTimeout, TIMED_OUT } from './node-race.ts';

// Per-affinity vacancy reported by a prerender server in its heartbeat.
// Consumed by warm-vacancy-first routing (CS-10758): `idle: true` means
// every tab for this affinity has an empty render queue; `tabCount`
// tracks the affinity's claimed tabs.
//
// `maxPendingPriority` is the priority of the highest-priority queued
// waiter for this affinity (across both the per-tab queues and the
// per-affinity file-admission semaphore). Two distinct absent cases,
// both safe to treat as "no priority bar to clear":
//   - undefined / omitted: the server reported no queued waiters, OR
//     the server is older and predates this field.
//   - `0`: there are queued waiters but the highest is priority 0
//     (background work) — an incoming priority-10 request will jump
//     ahead of them.
// Used by `scoreCandidate` to route an incoming high-priority request
// away from servers whose existing queued work would otherwise
// leapfrog it. When absent, routing falls back to the warmth-only
// vacancy logic.
export type AffinityVacancy = {
  idle: boolean;
  tabCount: number;
  maxPendingPriority?: number;
};

type ServerInfo = {
  url: string;
  capacity: number;
  activeAffinities: Set<string>;
  warmedAffinities: Set<string>;
  // Populated from the `affinityVacancy` field of the server's heartbeat.
  // Older servers that predate CS-10758 won't include this field; in that
  // case the Map stays empty and callers should fall back to inferring
  // warmth from `warmedAffinities` without vacancy information.
  affinityVacancy: Map<string, AffinityVacancy>;
  status: 'active' | 'draining';
  // The server's own report that its browser is failing to make pages. Such
  // a server gets new work only when no other usable server can take it.
  pageCreationFailing: boolean;
  registeredAt: number;
  lastSeenAt: number;
  lastAssignedAt: number;
};

type Registry = {
  servers: Map<string, ServerInfo>; // key: serverUrl
  affinities: Map<string, string[]>; // affinityKey (<type>:<value>) -> assigned serverUrls (deque semantics)
  lastAccessByAffinity: Map<string, number>;
  // Latest host-shell token reported by a realm server (POST /host-shell).
  // Echoed to prerender servers on every heartbeat response so they recycle
  // when it differs from the shell they warmed against. Undefined until first
  // reported; reset on manager restart, re-learned from the next realm-server
  // boot report. The reset is not load-bearing: a prerender server compares
  // the echoed token against its own baseline, and a token it has not warmed
  // against is a recycle whether or not this manager saw an earlier one.
  hostShellHash?: string;
  // The ordering position of `hostShellHash`, when the reporting realm server
  // could claim one. Set and cleared with the token in one assignment so the
  // pair a prerender server records always describes a single shell: a
  // generation left over from a previous token would be stamped onto rows as
  // the bundle that rendered them, which is worse than stamping nothing.
  hostShellGeneration?: number;
};

const log = logger('prerender-manager');

function now() {
  return Date.now();
}

function normalizeURL(u: string): string {
  // ensure no trailing slash
  try {
    let url = new URL(u);
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/$/, '');
  } catch (e) {
    return u.replace(/\/$/, '');
  }
}

function formatTimestampWithTimezone(timestamp: number): string {
  const date = new Date(timestamp);
  // Get timezone offset in hours and minutes
  const offset = -date.getTimezoneOffset();
  const offsetHours = Math.floor(Math.abs(offset) / 60);
  const offsetMinutes = Math.abs(offset) % 60;
  const offsetSign = offset >= 0 ? '+' : '-';
  const timezone = `UTC${offsetSign}${String(offsetHours).padStart(2, '0')}:${String(offsetMinutes).padStart(2, '0')}`;

  // Format: YYYY-MM-DD HH:mm:ss (Timezone)
  const formattedDate = format(date, 'yyyy-MM-dd HH:mm:ss');

  return `${formattedDate} (${timezone})`;
}

// Answer that this manager task has no prerender server to give the request,
// and close the connection the request came on. The manager sits behind a load
// balancer that picks a task per connection, and keeps a deregistered task's
// open connections alive while it drains. During a manager deploy the
// prerender servers' heartbeats move to the new task, so the draining task's
// registry empties while callers' pooled connections still reach it. A caller
// that retries on the same connection would reach the same empty task every
// time; closed, its retry opens a new connection, which the load balancer
// never gives to a draining task. Connections to a task that has servers stay
// pooled.
function respondNoServersHere(ctxt: Koa.Context) {
  ctxt.status = 503;
  ctxt.set('Connection', 'close');
  ctxt.body = { errors: [{ status: 503, message: 'No servers' }] };
}

// The longest stretch of a prerender server's error text carried into the
// manager's own answer. Enough for an error message and its first frames; a
// server answering with a page of HTML doesn't flood the caller's error.
const TARGET_FAILURE_DETAIL_MAX_CHARS = 500;
// How much of a failed server's answer the manager reads, and for how long,
// to find that error text. The proxy's own timeout has stopped by then, so
// these bound a server that answers a status and then stalls or streams.
const TARGET_FAILURE_BODY_MAX_CHARS = 64 * 1024;
const TARGET_FAILURE_BODY_READ_MS = 2000;

async function readFailureBody(res: Response): Promise<string> {
  let reader = res.body?.getReader();
  if (!reader) {
    return '';
  }
  let decoder = new TextDecoder();
  let text = '';
  let deadline = Date.now() + TARGET_FAILURE_BODY_READ_MS;
  try {
    while (text.length < TARGET_FAILURE_BODY_MAX_CHARS) {
      let chunk = await raceNodeTimeout(reader.read(), deadline - Date.now());
      if (chunk === TIMED_OUT || chunk.done) {
        break;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return text;
}

// Says which prerender server failed a request the manager won't send to
// another server, and how: the status and error it answered with, or the
// error that ended the attempt before it answered.
async function describeTargetFailure(
  target: string,
  res: Response | null | undefined,
  upstreamError: unknown,
): Promise<string> {
  let suffix =
    'the request may already have run there, so it was not sent to another server';
  if (!res) {
    // Node's fetch reports every network failure as "fetch failed" and keeps
    // what actually happened in `cause`.
    let err = upstreamError as
      | { message?: string; cause?: { message?: string; code?: string } }
      | undefined;
    let reason =
      [err?.message, err?.cause?.message ?? err?.cause?.code]
        .filter(Boolean)
        .join(': ') || 'no response';
    return `Prerender server ${target} failed before answering (${reason}); ${suffix}`;
  }
  let detail = '';
  try {
    let text = await readFailureBody(res);
    try {
      let message = JSON.parse(text)?.errors?.[0]?.message;
      detail = typeof message === 'string' ? message : text;
    } catch {
      detail = text;
    }
  } catch {
    // The status alone still says what failed.
  }
  detail = detail.trim().slice(0, TARGET_FAILURE_DETAIL_MAX_CHARS);
  return `Prerender server ${target} answered ${res.status}${detail ? `: ${detail}` : ''}; ${suffix}`;
}

export function buildPrerenderManagerApp(options?: {
  isDraining?: () => boolean;
}): {
  app: Koa<Koa.DefaultState, Koa.Context>;
  registry: Registry;
  sweepServers: () => Promise<void>;
  chooseServerForAffinity: (
    affinityType: AffinityType,
    affinityValue: string,
    options?: {
      exclude?: Iterable<string>;
      priority?: number;
      auth?: string;
    },
  ) => string | null;
} {
  const app = new Koa<Koa.DefaultState, Koa.Context>();
  const router = new Router();
  const registry: Registry = {
    servers: new Map(),
    affinities: new Map(),
    lastAccessByAffinity: new Map(),
  };
  let lastRegistrySnapshot: string | undefined;
  // The automation runs this manager has sent to each server and not yet
  // seen answered, by run affinity and then server. A server reports its run
  // tab busy only on its next heartbeat, and runs of one realm and identity
  // are often started together (several automations on one schedule), so
  // routing counts the runs it has sent as well as the tab the server last
  // reported.
  const runsInFlight = new Map<string, Map<string, number>>();
  function runsInFlightOn(affinityKey: string, url: string): number {
    return runsInFlight.get(affinityKey)?.get(url) ?? 0;
  }
  function trackRunInFlight(affinityKey: string, url: string): () => void {
    let byServer = runsInFlight.get(affinityKey);
    if (!byServer) {
      byServer = new Map();
      runsInFlight.set(affinityKey, byServer);
    }
    byServer.set(url, (byServer.get(url) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      let servers = runsInFlight.get(affinityKey);
      let count = (servers?.get(url) ?? 0) - 1;
      if (count > 0) {
        servers!.set(url, count);
        return;
      }
      servers?.delete(url);
      if (servers?.size === 0) {
        runsInFlight.delete(affinityKey);
      }
    };
  }

  const multiplex = Math.max(1, Number(process.env.PRERENDER_MULTIPLEX ?? 1));
  const proxyTimeoutMs = resolvePrerenderServerProxyTimeoutMs();
  const heartbeatTimeoutMs = Math.max(
    1000,
    Number(
      process.env.PRERENDER_HEARTBEAT_TIMEOUT_MS ??
        process.env.PRERENDER_HEALTHCHECK_TIMEOUT_MS ??
        30000,
    ),
  );
  const heartbeatSweepIntervalMs = Math.max(
    0,
    Number(
      process.env.PRERENDER_HEARTBEAT_SWEEP_INTERVAL_MS ??
        process.env.PRERENDER_HEALTHCHECK_INTERVAL_MS ??
        5000,
    ),
  );
  const discoveryWaitMs = Math.max(
    0,
    Number(process.env.PRERENDER_SERVER_DISCOVERY_WAIT_MS ?? 10000),
  );
  const discoveryPollMs = Math.max(
    50,
    Number(process.env.PRERENDER_SERVER_DISCOVERY_POLL_MS ?? 100),
  );

  function delay(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function urlFromQuery(ctxt: Koa.Context): string | undefined {
    let raw = (ctxt.query as Record<string, unknown>)?.['url'];
    if (typeof raw === 'string') {
      return raw;
    }
    if (Array.isArray(raw)) {
      return raw[0];
    }
    return undefined;
  }

  function hasCapacity(info: ServerInfo) {
    return info.activeAffinities.size < info.capacity;
  }

  function isServerUsable(info: ServerInfo) {
    let stale = now() - info.lastSeenAt > heartbeatTimeoutMs;
    return !stale && info.status !== 'draining';
  }

  // A usable server whose browser is making pages. Routing tries these first
  // and falls back to any usable server, so a server that reports failing
  // page creation is passed over rather than shut out: when every server
  // reports it, routing behaves as if none did.
  function isServerPreferred(info: ServerInfo) {
    return isServerUsable(info) && !info.pageCreationFailing;
  }

  function normalizeServersForLog(): string {
    return JSON.stringify(
      [...registry.servers.values()].map((s) => ({
        url: s.url,
        status: s.status,
        pageCreationFailing: s.pageCreationFailing,
        capacity: s.capacity,
        activeAffinities: Array.from(s.activeAffinities),
        warmedAffinities: Array.from(s.warmedAffinities),
        lastSeenAt: s.lastSeenAt,
      })),
    );
  }

  function logRegistryIfChanged(reason: string) {
    let snapshot = JSON.stringify({
      servers: [...registry.servers.values()].map((s) => ({
        url: s.url,
        status: s.status,
        pageCreationFailing: s.pageCreationFailing,
        capacity: s.capacity,
        activeAffinities: Array.from(s.activeAffinities),
        warmedAffinities: Array.from(s.warmedAffinities),
      })),
      affinities: [...registry.affinities.entries()],
    });
    if (snapshot !== lastRegistrySnapshot) {
      lastRegistrySnapshot = snapshot;
      log.debug('Registry changed (%s): %s', reason, snapshot);
    }
  }

  function cleanupAssignments(): void {
    for (let [affinityKey, list] of registry.affinities) {
      let filtered: string[] = [];
      for (let url of list) {
        let info = registry.servers.get(url);
        if (info && isServerUsable(info)) {
          filtered.push(url);
        } else {
          registry.servers.get(url)?.activeAffinities.delete(affinityKey);
        }
      }
      if (filtered.length === 0) {
        forgetAffinity(affinityKey);
        logRegistryIfChanged('cleanup removed affinity');
        continue;
      }
      if (filtered.length !== list.length) {
        registry.affinities.set(affinityKey, filtered);
        logRegistryIfChanged('cleanup pruned assignments');
      }
    }
  }

  // An affinity's access time exists only to rank assigned affinities for
  // eviction, so it goes away with the affinity's last assignment. An access
  // entry left behind for an unassigned affinity names nothing pressure-mode
  // eviction can free.
  function forgetAffinity(affinityKey: string) {
    registry.affinities.delete(affinityKey);
    registry.lastAccessByAffinity.delete(affinityKey);
  }

  function removeServerFromAffinities(url: string) {
    for (let [affinityKey, list] of registry.affinities) {
      let idx;
      while ((idx = list.indexOf(url)) !== -1) {
        list.splice(idx, 1);
      }
      if (list.length === 0) forgetAffinity(affinityKey);
    }
  }

  function pruneServer(url: string) {
    registry.servers.delete(url);
    logRegistryIfChanged('prune server');
    removeServerFromAffinities(url);
  }

  function recordHeartbeat({
    url,
    capacity,
    status,
    warmedAffinities,
    affinityVacancy,
    pageCreationFailing = false,
  }: {
    url: string;
    capacity?: number;
    status?: 'active' | 'draining';
    warmedAffinities?: string[];
    affinityVacancy?: Record<string, AffinityVacancy>;
    pageCreationFailing?: boolean;
  }) {
    log.debug(
      `received heartbeat from ${url} status=${status} capacity=${capacity} warmedAffinities=${warmedAffinities ? warmedAffinities.join() : 'none'}`,
    );
    let existing = registry.servers.get(url);
    let changed = false;
    let vacancyMap = affinityVacancy
      ? new Map<string, AffinityVacancy>(Object.entries(affinityVacancy))
      : undefined;
    if (existing) {
      let warmSet = new Set(warmedAffinities ?? []);
      existing.lastSeenAt = now();
      if (capacity && capacity !== existing.capacity) {
        existing.capacity = capacity;
        changed = true;
      }
      if (status && status !== existing.status) {
        existing.status = status;
        changed = true;
      }
      if (pageCreationFailing !== existing.pageCreationFailing) {
        existing.pageCreationFailing = pageCreationFailing;
        changed = true;
        logPageCreationChange(url, pageCreationFailing);
      }
      if (
        warmedAffinities &&
        (warmedAffinities.some((r) => !existing.warmedAffinities.has(r)) ||
          existing.warmedAffinities.size !== warmSet.size)
      ) {
        existing.warmedAffinities = warmSet;
        changed = true;
      }
      // Always refresh vacancy — treat a missing `affinityVacancy` attribute
      // on this heartbeat as an explicit empty snapshot so a rollback to a
      // legacy server (or a server that temporarily stops reporting) can't
      // leave stale data cached in the registry.
      existing.affinityVacancy = vacancyMap ?? new Map();
      if (warmSet.size === 0) {
        // server restarted; clear tracked active affinities and mappings
        for (let affinityKey of [...existing.activeAffinities]) {
          existing.activeAffinities.delete(affinityKey);
          let arr = registry.affinities.get(affinityKey) || [];
          let idx;
          while ((idx = arr.indexOf(url)) !== -1) {
            arr.splice(idx, 1);
          }
          if (arr.length === 0) {
            forgetAffinity(affinityKey);
          } else {
            registry.affinities.set(affinityKey, arr);
          }
        }
      } else {
        // drop active affinities that are not warmed to free capacity
        for (let affinityKey of [...existing.activeAffinities]) {
          if (!warmSet.has(affinityKey)) {
            existing.activeAffinities.delete(affinityKey);
            let arr = registry.affinities.get(affinityKey) || [];
            let idx;
            while ((idx = arr.indexOf(url)) !== -1) {
              arr.splice(idx, 1);
            }
            if (arr.length === 0) {
              forgetAffinity(affinityKey);
            } else {
              registry.affinities.set(affinityKey, arr);
            }
          }
        }
      }
      if (changed) {
        logRegistryIfChanged('heartbeat update');
      }
      return existing;
    }

    let info: ServerInfo = {
      url,
      capacity: capacity || 4,
      activeAffinities: new Set(),
      warmedAffinities: new Set(warmedAffinities ?? []),
      affinityVacancy: vacancyMap ?? new Map(),
      status: status ?? 'active',
      pageCreationFailing,
      registeredAt: now(),
      lastSeenAt: now(),
      lastAssignedAt: 0,
    };
    registry.servers.set(url, info);
    logRegistryIfChanged('heartbeat add');
    if (pageCreationFailing) {
      logPageCreationChange(url, pageCreationFailing);
    }
    return info;
  }

  function logPageCreationChange(url: string, failing: boolean) {
    if (failing) {
      log.warn(
        'prerender server %s reports page creation failing; routing new work to other servers while any can take it',
        url,
      );
    } else {
      log.info('prerender server %s reports page creation recovered', url);
    }
  }

  function markDraining(url: string) {
    let info = registry.servers.get(url);
    if (info) {
      info.status = 'draining';
    }
  }

  // health
  router.head('/', async (ctxt) => {
    if (options?.isDraining?.()) {
      ctxt.status = PRERENDER_SERVER_DRAINING_STATUS_CODE;
      ctxt.set(
        PRERENDER_SERVER_STATUS_HEADER,
        PRERENDER_SERVER_STATUS_DRAINING,
      );
      return;
    }
    ctxt.status = 200;
  });
  router.get('/', async (ctxt) => {
    if (options?.isDraining?.()) {
      ctxt.status = PRERENDER_SERVER_DRAINING_STATUS_CODE;
      ctxt.set(
        PRERENDER_SERVER_STATUS_HEADER,
        PRERENDER_SERVER_STATUS_DRAINING,
      );
    }
    ctxt.set('Content-Type', 'application/vnd.api+json');

    // Build the list of active servers with their affinities
    let servers = [];
    for (let [serverUrl, serverInfo] of registry.servers) {
      let affinities = [];
      for (let affinityKey of serverInfo.activeAffinities) {
        let parsed = fromAffinityKey(affinityKey);
        affinities.push({
          key: affinityKey,
          affinityType: parsed?.affinityType ?? 'realm',
          affinityValue: parsed?.affinityValue ?? affinityKey,
          // Use the last access time if available, otherwise fall back to server registration time.
          lastUsed: formatTimestampWithTimezone(
            registry.lastAccessByAffinity.get(affinityKey) ||
              serverInfo.registeredAt,
          ),
        });
      }

      servers.push({
        type: 'prerender-server',
        id: serverUrl,
        attributes: {
          url: serverUrl,
          capacity: serverInfo.capacity,
          registeredAt: formatTimestampWithTimezone(serverInfo.registeredAt),
          lastSeenAt: formatTimestampWithTimezone(serverInfo.lastSeenAt),
          status: serverInfo.status,
          pageCreationFailing: serverInfo.pageCreationFailing,
          warmedAffinities: Array.from(serverInfo.warmedAffinities.values()),
          affinityVacancy: Object.fromEntries(serverInfo.affinityVacancy),
          affinities,
        },
      });
    }

    ctxt.body = JSON.stringify({
      data: {
        type: 'prerender-manager-health',
        id: 'health',
        attributes: {
          ready: registry.servers.size > 0,
        },
      },
      included: servers,
    });
    ctxt.status = 200;
  });

  // register server
  router.post('/prerender-servers', async (ctxt) => {
    try {
      let req = await fetchRequestFromContext(ctxt);
      let raw = await req.text();
      let requestBody: any = {};
      if (raw) {
        try {
          requestBody = JSON.parse(raw);
        } catch (e) {
          log.debug('Invalid JSON body on registration; treating as empty:', e);
        }
      }

      let attrs = requestBody?.data?.attributes || {};
      let capacity: number = Number(attrs.capacity ?? 4);
      let url: string | undefined = attrs.url;
      let status: 'active' | 'draining' =
        attrs.status === 'draining' ? 'draining' : 'active';
      let warmedAffinities: string[] | undefined;
      if (Array.isArray(attrs.warmedAffinities)) {
        warmedAffinities = attrs.warmedAffinities.filter(
          (v: unknown): v is string => Boolean(v && typeof v === 'string'),
        );
      }
      let pageCreationFailing = attrs.pageCreationFailing === true;
      let affinityVacancy: Record<string, AffinityVacancy> | undefined;
      if (
        attrs.affinityVacancy &&
        typeof attrs.affinityVacancy === 'object' &&
        !Array.isArray(attrs.affinityVacancy)
      ) {
        // Null-prototype target + explicit forbidden-key guard so an
        // untrusted heartbeat payload can't pollute Object.prototype via
        // keys like `__proto__` / `constructor` / `prototype`.
        let parsed: Record<string, AffinityVacancy> = Object.create(null);
        for (let [key, value] of Object.entries(attrs.affinityVacancy)) {
          if (
            key === '__proto__' ||
            key === 'constructor' ||
            key === 'prototype'
          ) {
            continue;
          }
          if (
            value &&
            typeof value === 'object' &&
            typeof (value as AffinityVacancy).idle === 'boolean' &&
            Number.isInteger((value as AffinityVacancy).tabCount) &&
            (value as AffinityVacancy).tabCount >= 0
          ) {
            let entry: AffinityVacancy = {
              idle: (value as AffinityVacancy).idle,
              tabCount: (value as AffinityVacancy).tabCount,
            };
            // Surface the highest queued priority so routing can avoid
            // servers whose existing waiters would leapfrog the
            // incoming request. Tolerate older heartbeats by leaving
            // the field unset when missing or malformed —
            // scoreCandidate falls back to the warmth-only logic.
            // Only accept non-negative safe integers: priority buckets
            // are integer-keyed (`pendingByPriority()`), and floats /
            // negatives / Numbers larger than 2^53 would all produce
            // misleading routing comparisons.
            let mpp = (value as AffinityVacancy).maxPendingPriority;
            if (
              typeof mpp === 'number' &&
              Number.isSafeInteger(mpp) &&
              mpp >= 0
            ) {
              entry.maxPendingPriority = mpp;
            }
            parsed[key] = entry;
          }
        }
        affinityVacancy = parsed;
      }
      if (!url) {
        log.warn('Heartbeat rejected: prerender server URL not provided');
        ctxt.status = 400;
        ctxt.body = {
          errors: [{ status: 400, message: 'URL is required' }],
        };
        return;
      }
      url = normalizeURL(url);

      recordHeartbeat({
        url,
        capacity,
        status,
        warmedAffinities,
        affinityVacancy,
        pageCreationFailing,
      });
      // Echo the current host-shell token so the server can recycle its
      // browser when the host is redeployed (see PRERENDER_HOST_SHELL_HASH_HEADER).
      if (registry.hostShellHash) {
        ctxt.set(PRERENDER_HOST_SHELL_HASH_HEADER, registry.hostShellHash);
        // Only ever beside the token, never alone: a generation with no token
        // to attach it to describes nothing a prerender server can act on.
        if (registry.hostShellGeneration !== undefined) {
          ctxt.set(
            PRERENDER_HOST_SHELL_GENERATION_HEADER,
            String(registry.hostShellGeneration),
          );
        }
      }
      ctxt.status = 204;
      ctxt.set('X-Prerender-Server-Id', url);
    } catch (e) {
      log.error('Error in heartbeat:', e);
      ctxt.status = 500;
      ctxt.body = { errors: [{ status: 500, message: 'Heartbeat error' }] };
    }
  });

  // The realm server reports the host-shell token it is currently serving
  // (POST at boot, after it has fetched the new shell). A change means the
  // host was redeployed; prerender servers pick it up on their next heartbeat
  // and recycle. Storing the latest token (rather than counting) keeps this
  // robust across the manager's own restart in the deploy train — the next
  // realm-server boot re-reports the current token.
  router.post('/host-shell', async (ctxt) => {
    try {
      let req = await fetchRequestFromContext(ctxt);
      let raw = await req.text();
      let requestBody: any = {};
      if (raw) {
        try {
          requestBody = JSON.parse(raw);
        } catch (e) {
          log.debug('Invalid JSON body on /host-shell; treating as empty:', e);
        }
      }
      let hash = requestBody?.data?.attributes?.hash;
      if (typeof hash !== 'string' || hash.trim().length === 0) {
        ctxt.status = 400;
        ctxt.body = { errors: [{ status: 400, message: 'hash is required' }] };
        return;
      }
      // Normalize and bound the token before storing it: it is echoed into a
      // response header on every heartbeat, so a stray-whitespace variant would
      // spuriously read as a change, and an oversized value would bloat every
      // heartbeat response. The real token is a short hex digest, so anything
      // longer is malformed — reject rather than silently truncate (a truncated
      // token would never match and would recycle forever).
      hash = hash.trim();
      if (hash.length > 64) {
        ctxt.status = 400;
        ctxt.body = { errors: [{ status: 400, message: 'hash too long' }] };
        return;
      }
      // Optional: a realm server whose database could not answer reports the
      // token alone, and the fleet still recycles on it.
      let generation = parseHostShellGeneration(
        requestBody?.data?.attributes?.generation,
      );
      if (registry.hostShellHash !== hash) {
        // Two distinct events, kept distinct in the log. A manager holding no
        // token has usually just restarted in the same deploy train as the
        // realm server reporting to it, so it cannot tell a new host bundle
        // from the one already deployed — and it is the prerender servers,
        // comparing against their own baselines, that decide to recycle. Only
        // a token succeeding a different token is evidence of a host change
        // this manager actually observed.
        log.info(
          registry.hostShellHash === undefined
            ? `host shell token learned (${hash}); no earlier token on this manager, so prerender servers reconcile it against their own baselines`
            : `host shell token changed (${registry.hostShellHash} -> ${hash}); prerender servers will recycle on next heartbeat`,
        );
        registry.hostShellHash = hash;
        registry.hostShellGeneration = generation;
      } else if (generation !== undefined) {
        // The same token reported again, this time carrying a number. Both
        // report sites run against the same token, so the second one is how a
        // generation arrives after the first could not claim it. Filling the
        // gap is safe; the reverse is not, which is why a later report with no
        // number leaves an existing one alone rather than erasing it.
        registry.hostShellGeneration = generation;
      }
      ctxt.status = 204;
    } catch (e) {
      log.error('Error in /host-shell:', e);
      ctxt.status = 500;
      ctxt.body = { errors: [{ status: 500, message: 'host-shell error' }] };
    }
  });

  // maintenance: clear affinity assignments and capacity tracking
  router.post('/prerender-maintenance/reset', async (ctxt) => {
    for (let [, info] of registry.servers) {
      info.activeAffinities.clear();
    }
    registry.affinities.clear();
    registry.lastAccessByAffinity.clear();
    log.warn(
      'Maintenance reset: cleared affinity assignments and activeAffinities',
    );
    ctxt.status = 204;
  });

  // unregister server
  router.delete('/prerender-servers', async (ctxt) => {
    let url = urlFromQuery(ctxt);
    if (!url) {
      log.warn('Cannot unregister server: missing url query parameter');
      ctxt.status = 400;
      ctxt.body = {
        errors: [
          {
            status: 400,
            message: 'Missing required query parameter: url',
          },
        ],
      };
      return;
    }
    url = normalizeURL(url);
    registry.servers.delete(url);
    removeServerFromAffinities(url);
    ctxt.status = 204;
  });

  // affinity disposal
  router.delete(
    '/prerender-servers/affinities/:encodedAffinity',
    async (ctxt) => {
      let affinityKey = decodeURIComponent(ctxt.params.encodedAffinity);
      let url = urlFromQuery(ctxt);
      if (!url) {
        log.warn(
          'Cannot dispose affinity %s: missing url query parameter',
          affinityKey,
        );
        ctxt.status = 400;
        ctxt.body = {
          errors: [
            {
              status: 400,
              message: 'Missing required query parameter: url',
            },
          ],
        };
        return;
      }
      url = normalizeURL(url);
      let list = registry.affinities.get(affinityKey) || [];
      let idx = list.indexOf(url);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) forgetAffinity(affinityKey);
      // free capacity marker
      registry.servers.get(url)?.activeAffinities.delete(affinityKey);
      ctxt.status = 204;
    },
  );

  // Score a usable, non-excluded server for the requested affinity. Lower
  // score wins.
  //
  // CS-10758 priority chart — the primary scoring dimension is the
  // warm-vacancy bucket, evaluated per requested affinity:
  //
  //   ┌────────┬────────────────┬──────────────────────────────────────────┐
  //   │ bucket │ state          │ meaning                                  │
  //   ├────────┼────────────────┼──────────────────────────────────────────┤
  //   │   0    │ warm + idle    │ ideal — a warm tab ready to serve now    │
  //   │   1    │ cold + idle    │ pay a cold load once; subsequent reuse   │
  //   │   2    │ warm + busy    │ queue behind existing tab — last resort  │
  //   │   —    │ cold + busy    │ dropped; caller falls through to         │
  //   │        │                │ pressure-mode eviction below             │
  //   └────────┴────────────────┴──────────────────────────────────────────┘
  //
  // A lower bucket always wins over a higher one, regardless of other
  // signals: warm+idle beats cold+idle, cold+idle beats warm+busy. So a
  // warm+idle server *elsewhere* wins over a warm+busy server that's
  // currently assigned — stickiness does not override bucket priority.
  //
  // Ties *within* a bucket break by, in order:
  //   1. assignedPref — server already in the affinity's assigned list
  //      wins (soft stickiness; keeps continuity when all else is equal)
  //   2. load         — fewer active affinities wins (spread load)
  //   3. age          — oldest lastAssignedAt wins (coarse round-robin
  //                     across equally-loaded servers)
  //
  // Warmth is read from the per-server `affinityVacancy` map that the
  // prerender heartbeat populates (added in CS-10758 step 1). Servers that
  // predate that change send no `affinityVacancy`, so their map stays empty
  // and every affinity on them registers as cold — safe during a rolling
  // deploy: worst case the first visit to a legacy server re-warms its tab.
  type Candidate = {
    url: string;
    info: ServerInfo;
    bucket: 0 | 1 | 2;
    assignedPref: 0 | 1;
    // 0 when the incoming priority strictly beats this server's queued
    // waiters for the affinity (i.e. our request would jump to the
    // head of the queue), 1 otherwise. Tie-break ahead of `load` and
    // `age`, behind `bucket` and `assignedPref`. Always 0 when the
    // server has no pending entries, so the priority signal never
    // demotes a strictly-idle server.
    priorityPref: 0 | 1;
    load: number;
    age: number;
  };

  function scoreCandidate(
    url: string,
    info: ServerInfo,
    affinityKey: string,
    assignedSet: Set<string>,
    incomingPriority: number,
  ): Candidate | undefined {
    let vacancy = info.affinityVacancy.get(affinityKey);
    // A run this manager sent the server and hasn't seen answered holds, or
    // waits for, the run affinity's one tab there, whatever the server's last
    // heartbeat said.
    let runsSent = isRunAffinityKey(affinityKey)
      ? runsInFlightOn(affinityKey, url)
      : 0;
    let warm = (!!vacancy && vacancy.tabCount >= 1) || runsSent > 0;
    let idle = vacancy?.idle === true && runsSent === 0;
    let bucket: 0 | 1 | 2;
    // Order matters: a warm-but-busy tab for the requested affinity must
    // classify as bucket 2 even when the server still has overall capacity
    // for other affinities. Checking `hasCapacity` first would collapse
    // warm+busy-with-capacity into bucket 1 alongside cold+idle and break
    // the cold+idle > warm+busy invariant that keeps us from queueing behind
    // a busy warm tab when an idle cold one is available elsewhere.
    if (warm && idle) {
      bucket = 0;
    } else if (warm && !idle) {
      bucket = 2;
    } else if (hasCapacity(info)) {
      bucket = 1;
    } else {
      return undefined; // cold + busy
    }
    // Priority preference: prefer servers where our request would not
    // sit behind higher- or equal-priority queued work. `mpp` undefined
    // means no waiters → preferred. Strictly greater incoming priority
    // beats whatever's queued (we'd land at the head). Otherwise we'd
    // queue behind existing work, so deprioritise. Older servers that
    // don't report `maxPendingPriority` map to undefined → treated as
    // preferred, matching the warmth-only routing fallback.
    let mpp = vacancy?.maxPendingPriority;
    let priorityPref: 0 | 1 =
      mpp === undefined || incomingPriority > mpp ? 0 : 1;
    return {
      url,
      info,
      bucket,
      assignedPref: assignedSet.has(url) ? 0 : 1,
      priorityPref,
      load: info.activeAffinities.size,
      age: info.lastAssignedAt,
    };
  }

  function pickByVacancy(
    affinityKey: string,
    excludeSet: Set<string>,
    assigned: readonly string[],
    incomingPriority: number,
    usable: (info: ServerInfo) => boolean,
  ): string | undefined {
    let assignedSet = new Set(assigned);
    let best: Candidate | undefined;
    for (let [url, info] of registry.servers) {
      if (excludeSet.has(url)) continue;
      if (!usable(info)) continue;
      let candidate = scoreCandidate(
        url,
        info,
        affinityKey,
        assignedSet,
        incomingPriority,
      );
      if (!candidate) continue;
      if (!best || isBetter(candidate, best)) {
        best = candidate;
      }
    }
    return best?.url;
  }

  function isBetter(a: Candidate, b: Candidate): boolean {
    if (a.bucket !== b.bucket) return a.bucket < b.bucket;
    if (a.assignedPref !== b.assignedPref)
      return a.assignedPref < b.assignedPref;
    // Priority preference is a soft tie-break ranked AFTER the bucket
    // and stickiness comparisons above. The invariant order (warm+idle
    // > cold+idle > warm+busy, defined in scoreCandidate) is preserved
    // because `bucket` is checked first — a `cold+idle` candidate
    // always beats a `warm+busy` one regardless of `priorityPref`,
    // even when the warm+busy server has a queue full of low-priority
    // work the incoming request would jump ahead of. Where priority
    // preference does kick in: among multiple candidates in the SAME
    // bucket (e.g. several warm+busy servers all serving the affinity),
    // it routes a priority-10 request to the one whose queued work is
    // all lower priority, so the incoming request lands at the head of
    // that server's queue instead of behind same-priority work
    // somewhere else.
    if (a.priorityPref !== b.priorityPref)
      return a.priorityPref < b.priorityPref;
    if (a.load !== b.load) return a.load < b.load;
    return a.age < b.age;
  }

  function isBetterFallback(a: ServerInfo, b: ServerInfo): boolean {
    let aRoom = hasCapacity(a) ? 0 : 1;
    let bRoom = hasCapacity(b) ? 0 : 1;
    if (aRoom !== bRoom) return aRoom < bRoom;
    if (a.activeAffinities.size !== b.activeAffinities.size) {
      return a.activeAffinities.size < b.activeAffinities.size;
    }
    return a.lastAssignedAt < b.lastAssignedAt;
  }

  // Assigns `affinityKey` to `url` on top of `base` (the affinity's current
  // assignment unless the caller narrowed it), keeping at most `multiplex`
  // servers. A server that drops out of the assignment also stops counting
  // the affinity against its capacity.
  function assignAffinityToServer(
    affinityKey: string,
    url: string,
    info: ServerInfo,
    base: readonly string[] = registry.affinities.get(affinityKey) ?? [],
  ) {
    let previous = registry.affinities.get(affinityKey) ?? [];
    let list = [...base];
    if (!list.includes(url)) list.push(url);
    if (list.length > multiplex) list = list.slice(-multiplex);
    registry.affinities.set(affinityKey, list);
    for (let dropped of previous) {
      if (!list.includes(dropped)) {
        registry.servers.get(dropped)?.activeAffinities.delete(affinityKey);
      }
    }
    info.activeAffinities.add(affinityKey);
    info.lastAssignedAt = now();
  }

  // helper: choose server for affinity
  function chooseServerForAffinity(
    affinityType: AffinityType,
    affinityValue: string,
    options?: { exclude?: Iterable<string>; priority?: number; auth?: string },
  ): string | null {
    let affinityKey = routingAffinityKeyOf(
      toAffinityKey({ affinityType, affinityValue, auth: options?.auth }),
    );
    cleanupAssignments();
    let exclude = new Set(options?.exclude ? [...options.exclude] : []);
    let incomingPriority =
      typeof options?.priority === 'number' && Number.isFinite(options.priority)
        ? options.priority
        : 0;
    let assigned = (registry.affinities.get(affinityKey) || []).filter(
      (url) => !exclude.has(url),
    );
    return (
      chooseAmong(isServerPreferred) ?? chooseAmong(isServerUsable) ?? null
    );

    // Picks among the servers `usable` admits. Changes the registry only when
    // it returns a server, so a pass that finds none leaves the registry as
    // it found it for the next pass.
    function chooseAmong(
      usable: (info: ServerInfo) => boolean,
    ): string | undefined {
      // Full-fleet scan by vacancy priority. Stickiness to already-assigned
      // servers is a tie-breaker within a priority bucket, not a hard gate —
      // a warm+idle server elsewhere still beats a warm+busy assigned server,
      // even at multiplex=1. The multiplex cap is enforced by trimming the
      // assigned list after the pick, which may quietly shift assignment to
      // the better-scoring server.
      let candidate = pickByVacancy(
        affinityKey,
        exclude,
        assigned,
        incomingPriority,
        usable,
      );
      if (candidate) {
        let info = registry.servers.get(candidate);
        if (info) {
          assignAffinityToServer(affinityKey, candidate, info, assigned);
        }
        return candidate;
      }
      // Every server is full and none reports a warm tab for this affinity yet.
      // An affinity that already holds a slot on a usable server keeps it:
      // evicting to make room would free nothing it doesn't already have.
      let held = assigned.find((url) => {
        let info = registry.servers.get(url);
        return (
          info !== undefined &&
          usable(info) &&
          info.activeAffinities.has(affinityKey)
        );
      });
      if (held) {
        registry.servers.get(held)!.lastAssignedAt = now();
        return held;
      }
      // Pressure mode: free a slot by evicting the least recently used affinity
      // that is still assigned to a usable server, so successive evictions
      // follow LRU order across the whole fleet. An access entry whose affinity
      // has no usable assignment can't free anything; it's dropped and the
      // walk moves on to the next-oldest, so one such entry can't disable
      // pressure mode.
      let byAge = [...registry.lastAccessByAffinity].sort(
        (a, b) => a[1] - b[1],
      );
      for (let [lruAffinity] of byAge) {
        if (lruAffinity === affinityKey) continue;
        let assigned = registry.affinities.get(lruAffinity) ?? [];
        let url = assigned.find((u) => {
          let info = registry.servers.get(u);
          return info !== undefined && usable(info);
        });
        if (url === undefined) {
          // Held by a server this pass passes over but routing still uses:
          // nothing this pass can free, and nothing to drop either.
          if (
            assigned.some((u) => {
              let info = registry.servers.get(u);
              return info !== undefined && isServerUsable(info);
            })
          ) {
            continue;
          }
          for (let u of assigned) {
            registry.servers.get(u)?.activeAffinities.delete(lruAffinity);
          }
          forgetAffinity(lruAffinity);
          continue;
        }
        let info = registry.servers.get(url)!;
        info.activeAffinities.delete(lruAffinity);
        let remaining = assigned.filter((u) => u !== url);
        if (remaining.length === 0) {
          forgetAffinity(lruAffinity);
        } else {
          registry.affinities.set(lruAffinity, remaining);
        }
        assignAffinityToServer(affinityKey, url, info);
        log.warn(
          'Pressure-mode: evicted affinity %s from %s to assign %s',
          lruAffinity,
          url,
          affinityKey,
        );
        return url;
      }
      // Fallback: no usable server holds an affinity with a recorded access.
      // Take the usable server most able to absorb the affinity — one with
      // capacity, then the fewest affinities, then the one assigned to longest
      // ago — evicting its oldest affinity if it's full. Ranking rather than
      // taking the first registered server keeps repeated fallbacks spread
      // across the fleet.
      let fallback: { url: string; info: ServerInfo } | undefined;
      for (let [url, info] of registry.servers) {
        if (!usable(info)) continue;
        if (!fallback || isBetterFallback(info, fallback.info)) {
          fallback = { url, info };
        }
      }
      if (fallback) {
        let { url, info } = fallback;
        if (!hasCapacity(info) && info.activeAffinities.size > 0) {
          let evictAffinity: string | undefined;
          let oldest = Infinity;
          for (let r of info.activeAffinities) {
            let t = registry.lastAccessByAffinity.get(r) ?? 0;
            if (t < oldest) {
              oldest = t;
              evictAffinity = r;
            }
          }
          if (!evictAffinity) evictAffinity = [...info.activeAffinities][0];
          if (evictAffinity) {
            info.activeAffinities.delete(evictAffinity);
            let existing = registry.affinities.get(evictAffinity) || [];
            let idx = existing.indexOf(url);
            if (idx > -1) existing.splice(idx, 1);
            if (existing.length === 0) {
              forgetAffinity(evictAffinity);
            } else {
              registry.affinities.set(evictAffinity, existing);
            }
            log.warn(
              'Fallback eviction: evicted affinity %s from %s to assign %s',
              evictAffinity,
              url,
              affinityKey,
            );
          }
        }
        assignAffinityToServer(affinityKey, url, info);
        return url;
      }
      return undefined;
    }
  }

  // health sweep: remove servers that have stopped heartbeating
  async function sweepServers() {
    let expired: string[] = [];
    for (let [url, info] of registry.servers) {
      let stale = now() - info.lastSeenAt > heartbeatTimeoutMs;
      if (stale) {
        log.warn(
          'Heartbeat sweep: prerender server %s is stale; removing',
          url,
        );
        expired.push(url);
      }
    }
    expired.forEach((url) => {
      pruneServer(url);
      log.debug('Pruned prerender server due to missed heartbeat: %s', url);
    });
  }

  // Schedule periodic heartbeat sweeps if configured. Use unref so this interval
  // won't keep the Node.js process alive on shutdown.
  if (heartbeatSweepIntervalMs > 0) {
    const timer = setInterval(() => {
      sweepServers().catch((e) => log.warn('Heartbeat sweep error:', e));
    }, heartbeatSweepIntervalMs);
    (timer as any).unref?.();
  }

  async function proxyPrerenderRequest(
    ctxt: Koa.Context,
    pathSuffix: PrerenderEndpoint,
    label: string,
  ) {
    // Same source as the client's own retry loop: the two enforce different
    // halves of one guarantee and must not disagree about an endpoint.
    let retryPolicy = retryPolicyForPath(pathSuffix);
    // CS-10872: honor caller-supplied correlation ID; mint one if
    // absent (direct curl, test harnesses). Echo on every subsequent
    // log line so a single grep surfaces the full proxy story.
    // CS-10872: sanitize the inbound id so it can't carry
    // arbitrarily long / unusual payloads into log lines or
    // response headers. Fall back to a fresh UUID when invalid.
    let requestId =
      sanitizePrerenderRequestId(ctxt.get(PRERENDER_REQUEST_ID_HEADER)) ??
      randomUUID();
    ctxt.set(PRERENDER_REQUEST_ID_HEADER, requestId);
    // Tells the caller whether any prerender server received this request, so
    // that a caller retrying a request which must not run twice can tell a
    // failure that landed before dispatch from one that may have lost the
    // response to work already done. Starts at `none` and is upgraded the
    // moment an upstream fetch could have been read by a server.
    ctxt.set(PRERENDER_DISPATCH_HEADER, PRERENDER_DISPATCH_NONE);
    // Optional indexing-job correlator threaded from the worker. When
    // present, gets stamped onto every proxying/proxied log line as
    // `[job: J.R]` and forwarded upstream so the prerender-server can
    // do the same — letting `|= "[job: J.R]"` filters return all four
    // services' lines for an indexing job.
    let jobId = sanitizePrerenderJobId(ctxt.get(PRERENDER_JOB_ID_HEADER));
    let jobTag = jobId ? ` [job: ${jobId}]` : '';
    let proxyStart = now();
    // Propagate client-disconnect into the upstream fetch so the
    // prerender server can cancel whatever it was doing and free
    // the tab for another request. Without this, a worker that
    // aborts at 150 s leaves the prerender server rendering for
    // another ~15-20 s and discards the result — ~2x render budget
    // per timeout under saturation. `currentAc` is the attempt's
    // live AbortController, set at the top of each retry iteration
    // so the close listener aborts the right one.
    let clientAborted = false;
    let currentAc: AbortController | undefined;
    let clientAbortAffinity: string | undefined;
    let clientAbortTarget: string | undefined;
    const onClientClose = () => {
      // ServerResponse 'close' fires after the response is flushed on
      // normal completion (writableEnded=true) OR when the connection
      // is torn down prematurely (writableEnded=false). We want the
      // latter. Note: we listen on `ctxt.res`, NOT `ctxt.req` — Node
      // 17+ auto-destroys IncomingMessage after the body is consumed,
      // firing `req.close` long before the response is sent, which
      // would false-trigger this handler on every normal request.
      if (ctxt.res.writableEnded) return;
      if (clientAborted) return;
      clientAborted = true;
      log.info(
        `client-aborted after ${now() - proxyStart}ms requestId=${requestId} ` +
          `affinity=${clientAbortAffinity ?? '<unknown>'} ` +
          `target=${clientAbortTarget ?? '<unassigned>'}`,
      );
      currentAc?.abort();
    };
    ctxt.res.on('close', onClientClose);
    try {
      if (options?.isDraining?.()) {
        ctxt.status = PRERENDER_SERVER_DRAINING_STATUS_CODE;
        ctxt.set(
          PRERENDER_SERVER_STATUS_HEADER,
          PRERENDER_SERVER_STATUS_DRAINING,
        );
        ctxt.body = {
          errors: [
            {
              status: PRERENDER_SERVER_DRAINING_STATUS_CODE,
              message: 'Prerender manager draining',
            },
          ],
        };
        return;
      }
      // read body once
      const req = await fetchRequestFromContext(ctxt);
      const raw = await req.text().catch(() => '');
      let body: any = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch (e) {
          ctxt.status = 400;
          ctxt.body = {
            errors: [{ status: 400, message: 'Invalid JSON body' }],
          };
          return;
        }
      }
      let attrs = body?.data?.attributes || {};
      let affinityType: AffinityType | undefined =
        attrs.affinityType === 'realm' || attrs.affinityType === 'user'
          ? attrs.affinityType
          : undefined;
      let affinityValue: string | undefined =
        typeof attrs.affinityValue === 'string' &&
        attrs.affinityValue.length > 0
          ? attrs.affinityValue
          : undefined;
      // Priority comes from the worker job (stamped onto the request
      // attributes by the wire-format threading). Pass through to
      // scoreCandidate so a high-priority request prefers servers
      // without higher-priority pending work. Defaults to the lowest
      // tier (0) when absent for back-compat with older callers /
      // direct curl. Only accept non-negative safe integers — priority
      // buckets are integer-keyed, and floats / negatives / values
      // beyond 2^53 would produce misleading routing comparisons.
      let incomingPriority =
        typeof attrs.priority === 'number' &&
        Number.isSafeInteger(attrs.priority) &&
        attrs.priority >= 0
          ? attrs.priority
          : 0;
      // A command given its own time limit (an automation run's) is proxied
      // for that long, plus the request overhead.
      let attemptProxyTimeoutMs = commandRequestTimeoutMs(
        proxyTimeoutMs,
        attrs.timeoutMs,
      );
      let proxyDispatcher = dispatcherForRequestTimeout(attemptProxyTimeoutMs);
      if (!affinityType) {
        ctxt.status = 400;
        ctxt.body = {
          errors: [
            {
              status: 400,
              message: 'Missing required attribute: affinityType',
            },
          ],
        };
        return;
      }
      if (!affinityValue) {
        ctxt.status = 400;
        ctxt.body = {
          errors: [
            {
              status: 400,
              message: 'Missing required attribute: affinityValue',
            },
          ],
        };
        return;
      }
      // The request's auth decides its routing key only for an automation
      // run, which routes by its run affinity (`routingAffinityKeyOf`).
      let auth = typeof attrs.auth === 'string' ? attrs.auth : undefined;
      let affinityKey = routingAffinityKeyOf(
        toAffinityKey({ affinityType, affinityValue, auth }),
      );
      clientAbortAffinity = affinityKey;
      if (registry.servers.size === 0 && discoveryWaitMs > 0) {
        let start = now();
        while (registry.servers.size === 0 && now() - start < discoveryWaitMs) {
          if (clientAborted) return;
          await delay(discoveryPollMs);
        }
      }
      if (registry.servers.size === 0) {
        log.debug('503 No servers: registry empty');
        respondNoServersHere(ctxt);
        return;
      }
      let attempts = new Set<string>();
      while (attempts.size < registry.servers.size) {
        // Short-circuit the retry loop on client abort — the
        // caller gave up, so don't waste another server's render
        // budget on a retry no one is waiting for.
        if (clientAborted) return;
        let target = chooseServerForAffinity(affinityType, affinityValue, {
          exclude: attempts,
          priority: incomingPriority,
          auth,
        });
        if (!target) {
          log.debug(
            '503 No servers: no usable target for affinity=%s (registered=%d): %s',
            affinityKey,
            registry.servers.size,
            normalizeServersForLog(),
          );
          respondNoServersHere(ctxt);
          return;
        }
        attempts.add(target);

        const targetURL = `${normalizeURL(target)}/${pathSuffix}`;
        clientAbortTarget = target;
        let logTarget = attrs.url ?? attrs.command ?? '<unknown>';
        let queueMs = now() - proxyStart;
        log.info(
          `proxying ${label} prerender request for ${logTarget} to ${targetURL} requestId=${requestId} affinity=${affinityKey} attempt=${attempts.size} queueMs=${queueMs}${jobTag}`,
        );
        let abortedDueToDrain = false;
        let upstreamError: unknown;
        const ac = new AbortController();
        // Expose this attempt's controller so the ctxt.res 'close'
        // listener can abort the current upstream fetch
        // immediately when the client disconnects. If the client
        // already disconnected before we got here, abort pre-flight
        // so the upstream server can drop the request as cheaply
        // as possible.
        currentAc = ac;
        if (clientAborted) {
          ac.abort();
          return;
        }
        // Answer a drain that began since the check at the top of the handler
        // before dispatching rather than by aborting mid-flight. Both produce
        // the same status, but only this one can still say no prerender server
        // received the request: once the fetch is out, an abort cannot
        // distinguish a connection that was never made from one whose server
        // had already read the request.
        if (options?.isDraining?.()) {
          ctxt.status = PRERENDER_SERVER_DRAINING_STATUS_CODE;
          ctxt.set(
            PRERENDER_SERVER_STATUS_HEADER,
            PRERENDER_SERVER_STATUS_DRAINING,
          );
          ctxt.body = {
            errors: [
              {
                status: PRERENDER_SERVER_DRAINING_STATUS_CODE,
                message: 'Prerender manager draining',
              },
            ],
          };
          return;
        }
        const timer = setTimeout(
          () => ac.abort(),
          attemptProxyTimeoutMs,
        ).unref?.();
        // Only a request that can still be retried somewhere is worth
        // abandoning to shorten a drain. A dispatched command has no retry
        // left on either layer, so aborting it here would not defer the work —
        // it would cancel a command that may already be creating cards and
        // hand the caller a failure nothing will pick up. The proxy timeout
        // still bounds how long this can hold the drain open, and the manager
        // keeps its listener alive after the signal rather than racing to
        // close (see `shutdown` in manager-server.ts).
        const drainPoll =
          retryPolicy === 'any-failure' &&
          options?.isDraining &&
          proxyTimeoutMs > 50
            ? setInterval(
                () => {
                  if (options.isDraining!()) {
                    ac.abort();
                  }
                },
                Math.min(100, proxyTimeoutMs / 2),
              )
            : null;
        (drainPoll as any)?.unref?.();
        // A server answers a command once it has run, so the run counts as
        // in flight on its target until the response arrives or the attempt
        // fails.
        let runAnswered = isRunAffinityKey(affinityKey)
          ? trackRunInFlight(affinityKey, target)
          : undefined;
        const res = await fetch(targetURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/vnd.api+json',
            Accept: ctxt.get('Accept') || 'application/vnd.api+json',
            [PRERENDER_REQUEST_ID_HEADER]: requestId,
            ...(jobId ? { [PRERENDER_JOB_ID_HEADER]: jobId } : {}),
          },
          body: raw,
          signal: ac.signal,
          ...(proxyDispatcher ? { dispatcher: proxyDispatcher } : {}),
        }).catch((e) => {
          upstreamError = e;
          if (e?.name === 'AbortError' && clientAborted) {
            // Client gave up — not our fault, not the upstream's
            // fault. Don't prune, don't mark drain. The outer
            // `if (clientAborted) return;` below will short-circuit
            // and the client's HTTP connection is already dead so
            // nothing we write here matters.
            return null as any;
          }
          if (e?.name === 'AbortError' && options?.isDraining?.()) {
            abortedDueToDrain = true;
          } else {
            log.warn(
              `Upstream error requestId=${requestId} target=${targetURL}:`,
              e,
            );
          }
          return null as any;
        });
        runAnswered?.();
        clearTimeout(timer as any);
        if (drainPoll) clearInterval(drainPoll as any);
        // Whether this target can be ruled out as having acted on the request.
        // Only an error code confined to connection setup rules it out. A
        // response of any status leaves the server free to have read the
        // request and run it, and so does an abort — it carries no code, and
        // nothing here can tell one raised before the connect from one raised
        // with the request already in the server's hands.
        let undeliveredToTarget =
          !res && isUndeliveredRequestError(upstreamError);
        if (!undeliveredToTarget) {
          ctxt.set(PRERENDER_DISPATCH_HEADER, PRERENDER_DISPATCH_DELIVERED);
        }
        // If the client aborted at any point during this attempt,
        // stop here — we've already told the upstream to bail via
        // `currentAc.abort()` and the response socket is already
        // closed.
        if (clientAborted) return;

        let draining =
          abortedDueToDrain ||
          res?.status === PRERENDER_SERVER_DRAINING_STATUS_CODE ||
          res?.headers.get(PRERENDER_SERVER_STATUS_HEADER) ===
            PRERENDER_SERVER_STATUS_DRAINING;
        let upstreamFailure = !res && !draining;
        // A server that reports itself healthy alongside a 5xx failed this
        // one request, not as a whole, so the response goes back to the
        // caller as it is and the server stays in rotation.
        let reportsHealthy =
          res?.headers.get(PRERENDER_SERVER_STATUS_HEADER) ===
          PRERENDER_SERVER_STATUS_HEALTHY;
        let serverError =
          res &&
          res.status >= 500 &&
          res.status < 600 &&
          !draining &&
          !reportsHealthy;
        if (!res || draining || serverError) {
          if (upstreamFailure || serverError) {
            pruneServer(target);
            attempts.delete(target);
            log.warn(
              'Pruned prerender server %s due to %s; registry now has %d servers',
              target,
              upstreamFailure ? 'upstream failure' : `status ${res?.status}`,
              registry.servers.size,
            );
          }
          if (draining) {
            markDraining(target);
          }
          // Move on to the next server, unless this request must not run
          // twice and the failed target may already have carried it out —
          // failing over then is a second execution the caller never asked
          // for, and it sees only one call.
          let mayTryAnotherServer =
            retryPolicy === 'any-failure' || undeliveredToTarget;
          if (mayTryAnotherServer && attempts.size < registry.servers.size) {
            continue;
          }
          if (!mayTryAnotherServer && attempts.size < registry.servers.size) {
            log.warn(
              `not failing over ${label} requestId=${requestId} affinity=${affinityKey} target=${target}: ` +
                `the request may already have been carried out there${jobTag}`,
            );
          }
          if (draining) {
            ctxt.status = PRERENDER_SERVER_DRAINING_STATUS_CODE;
            ctxt.set(
              PRERENDER_SERVER_STATUS_HEADER,
              PRERENDER_SERVER_STATUS_DRAINING,
            );
            ctxt.body = {
              errors: [
                {
                  status: PRERENDER_SERVER_DRAINING_STATUS_CODE,
                  message: 'All prerender servers draining',
                },
              ],
            };
          } else if (!mayTryAnotherServer) {
            // The request stops at this target's failure, not for want of
            // servers, so the answer names the target and what it said. The
            // status stays 503: the caller's retry decision reads it, and the
            // dispatch header already tells it the request was delivered.
            ctxt.status = 503;
            ctxt.body = {
              errors: [
                {
                  status: 503,
                  message: await describeTargetFailure(
                    target,
                    res,
                    upstreamError,
                  ),
                },
              ],
            };
          } else if (upstreamFailure || serverError) {
            ctxt.status = 503;
            ctxt.body = { errors: [{ status: 503, message: 'No servers' }] };
          } else {
            ctxt.status = 502;
            ctxt.body = {
              errors: [{ status: 502, message: 'Upstream error' }],
            };
          }
          return;
        }

        // on success, mark last access and active affinity
        // Only an affinity still assigned to the server that answered gets an
        // access time: one evicted while this request was in flight has no
        // slot left to rank for eviction.
        if (res.ok) {
          let assigned = registry.affinities.get(affinityKey) || [];
          if (assigned.includes(target)) {
            registry.lastAccessByAffinity.set(affinityKey, now());
            registry.servers.get(target)?.activeAffinities.add(affinityKey);
          }
        }
        ctxt.status = res.status;
        // pass through response
        for (let [k, v] of res.headers) {
          // avoid setting hop-by-hop headers
          if (/^transfer-encoding|connection$/i.test(k)) continue;
          ctxt.set(k, v);
        }
        ctxt.set('x-boxel-prerender-target', target);
        ctxt.set('x-boxel-prerender-affinity', affinityKey);
        // Re-echo after res.headers iteration so the manager's ID
        // wins over any header passthrough from the prerender-server.
        ctxt.set(PRERENDER_REQUEST_ID_HEADER, requestId);
        ctxt.set(PRERENDER_DISPATCH_HEADER, PRERENDER_DISPATCH_DELIVERED);
        const buf = Buffer.from(await res.arrayBuffer());
        ctxt.body = buf;
        let proxyMs = now() - proxyStart;
        log.info(
          `proxied ${label} requestId=${requestId} affinity=${affinityKey} target=${target} status=${res.status} proxyMs=${proxyMs}${jobTag}`,
        );
        return;
      }
    } catch (e) {
      log.error(`Error in /${pathSuffix} proxy requestId=${requestId}:`, e);
      ctxt.status = 500;
      ctxt.body = { errors: [{ status: 500, message: 'Proxy error' }] };
    } finally {
      // Always detach the close listener; otherwise a later route
      // on this same socket (keep-alive) would dispatch stale
      // aborts.
      ctxt.res.off('close', onClientClose);
    }
  }

  // proxy prerender endpoints
  router.post('/prerender-module', (ctxt) =>
    proxyPrerenderRequest(ctxt, 'prerender-module', 'module'),
  );
  router.post('/prerender-definition-icon', (ctxt) =>
    proxyPrerenderRequest(ctxt, 'prerender-definition-icon', 'definition icon'),
  );
  router.post('/prerender-visit', (ctxt) =>
    proxyPrerenderRequest(ctxt, 'prerender-visit', 'visit'),
  );
  router.post('/run-command', (ctxt) =>
    proxyPrerenderRequest(ctxt, 'run-command', 'command'),
  );
  // Both names proxy to the capture route; the manager is deployed ahead of
  // the callers that were renamed with it.
  router.post(['/prerender-capture', '/prerender-screenshot'], (ctxt) =>
    proxyPrerenderRequest(ctxt, 'prerender-capture', 'capture'),
  );

  // Broadcast a release-batch to every server currently assigned to the
  // requested affinity (CS-10758 step 3). Any assigned server could hold
  // local ownership from an earlier visit; the indexer doesn't track
  // which server owned what, so fanout is the robust choice. A server
  // that doesn't own the batch no-ops the request. Non-assigned servers
  // are skipped — they can't possibly have ownership for this affinity.
  router.post('/release-batch', async (ctxt) => {
    try {
      let request = await fetchRequestFromContext(ctxt);
      let raw = await request.text();
      let body: any;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch (e) {
        ctxt.status = 400;
        ctxt.body = {
          errors: [{ status: 400, message: 'Invalid JSON body' }],
        };
        return;
      }
      let attrs = body?.data?.attributes ?? {};
      let batchId = attrs.batchId;
      let affinityType = attrs.affinityType;
      let affinityValue = attrs.affinityValue;
      if (
        typeof batchId !== 'string' ||
        batchId.trim().length === 0 ||
        (affinityType !== 'realm' && affinityType !== 'user') ||
        typeof affinityValue !== 'string' ||
        affinityValue.trim().length === 0
      ) {
        ctxt.status = 400;
        ctxt.body = {
          errors: [
            {
              status: 400,
              message:
                'Missing or invalid attributes: batchId, affinityType, affinityValue',
            },
          ],
        };
        return;
      }
      let affinityKey = toAffinityKey({
        affinityType: affinityType as AffinityType,
        affinityValue,
      });
      let targets = [...(registry.affinities.get(affinityKey) ?? [])];
      log.info(
        `broadcasting release-batch for ${affinityKey} (batch ${batchId}) to ${targets.length} assigned server(s)`,
      );
      // Fire the releases in parallel; don't fail the response on any
      // single server's error — the ownership either clears or it
      // doesn't, either outcome is safe.
      await Promise.all(
        targets.map(async (target) => {
          let targetURL = `${normalizeURL(target)}/release-batch`;
          // Each target gets its own abort — a single stuck upstream
          // must not block the broadcast from resolving. The indexer's
          // IndexRunner.finally awaits this broadcast, so an unbounded
          // fetch here would leave indexing jobs hung after useful work
          // is done. Use the same timeout family the proxy route uses
          // (resolvePrerenderServerProxyTimeoutMs, default 150s) so the
          // upper bound on a release-batch matches the upper bound on a
          // regular prerender request.
          let ac = new AbortController();
          let timer = setTimeout(() => ac.abort(), proxyTimeoutMs);
          (timer as any).unref?.();
          try {
            let res = await fetch(targetURL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/vnd.api+json',
                Accept: 'application/vnd.api+json',
              },
              body: raw,
              signal: ac.signal,
            });
            if (!res.ok) {
              log.warn(
                `release-batch on ${target} for ${affinityKey} returned ${res.status}`,
              );
            }
          } catch (err) {
            if ((err as { name?: string })?.name === 'AbortError') {
              log.warn(
                `release-batch on ${target} for ${affinityKey} timed out after ${proxyTimeoutMs}ms`,
              );
            } else {
              log.warn(
                `release-batch on ${target} for ${affinityKey} network error:`,
                err,
              );
            }
          } finally {
            clearTimeout(timer);
          }
        }),
      );
      ctxt.status = 204;
    } catch (err: any) {
      log.error('Unhandled error in /release-batch broadcast:', err);
      ctxt.status = 500;
      ctxt.body = {
        errors: [{ status: 500, message: err?.message ?? 'Unknown error' }],
      };
    }
  });

  let verboseManagerLogs =
    process.env.PRERENDER_MANAGER_VERBOSE_LOGS === 'true';
  app
    .use((ctxt: Koa.Context, next: Koa.Next) => {
      let jobId = sanitizePrerenderJobId(ctxt.get(PRERENDER_JOB_ID_HEADER));
      let jobTag = jobId ? ` [job: ${jobId}]` : '';
      if (verboseManagerLogs) {
        log.info(
          `<-- ${ctxt.method} ${ctxt.req.headers.accept} ${fullRequestURL(ctxt).href}${jobTag}`,
        );
      }
      ctxt.res.on('finish', () => {
        if (verboseManagerLogs) {
          log.info(
            `--> ${ctxt.method} ${ctxt.req.headers.accept} ${fullRequestURL(ctxt).href}: ${ctxt.status}${jobTag}`,
          );
          log.debug(
            JSON.stringify(withCredentialHeadersMasked(ctxt.req.headers)),
          );
        }
      });
      return next();
    })
    .use(router.routes());
  return { app, registry, sweepServers, chooseServerForAffinity };
}
