import {
  logger,
  type RealmFileRewrite,
  type RealmRewriteOptions,
} from '@cardstack/runtime-common';
import {
  BROADCAST_REALM_EVENT,
  postWorkerRequest,
  REWRITE_REALM_FILES,
  type RewriteRealmFilesAnswer,
  type RewriteRealmFilesPayload,
  type WorkerRequestBody,
} from '@cardstack/runtime-common/worker-request';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import { normalizeRealmURL } from '../utils/realm-url.ts';

const log = logger('worker-manager');

// The worker child and the worker manager exchange worker requests over the
// Node IPC channel as a prefixed string, alongside the existing `ready:` /
// `status|` / `progress|` messages. The prefix constant and the encode/decode
// pair are shared so the two sides can't drift on the wire shape.
export const WORKER_REQUEST_IPC_PREFIX = 'worker-request|';

export function encodeWorkerRequestIpc(type: string, payload: unknown): string {
  return `${WORKER_REQUEST_IPC_PREFIX}${JSON.stringify({
    type,
    payload,
  } satisfies WorkerRequestBody)}`;
}

// Decode an IPC message into a worker request, or undefined if it isn't one /
// is malformed. A fixed-length slice (not split) keeps the JSON payload free to
// contain the `|` delimiter.
export function decodeWorkerRequestIpc(
  message: string,
): WorkerRequestBody | undefined {
  if (!message.startsWith(WORKER_REQUEST_IPC_PREFIX)) {
    return undefined;
  }
  try {
    return JSON.parse(
      message.slice(WORKER_REQUEST_IPC_PREFIX.length),
    ) as WorkerRequestBody;
  } catch {
    return undefined;
  }
}

export interface WorkerRealmEventTarget {
  // The realm-server origin to POST to (reachable — the `--toUrl` origin).
  origin: string;
  // The canonical realm url the realm server is keyed by. This is `Realm.url`
  // (`main.ts` backfills it from `hrefs[i][0]`): the `--fromUrl` for URL-form
  // mappings, the `--toUrl` for realm-prefix mappings (where `main.ts` pushes
  // `[to, to]`). The realm registry and the endpoint's
  // `reconciler.lookupOrMount` are keyed by this, and hosts subscribe to it, so
  // the forwarded event must carry it — never the `--toUrl` when they differ
  // (e.g. base maps `cardstack.com/base/` → `app.boxel.ai/base/`).
  realmURL: string;
}

// Resolve the reachable realm-server origin and the canonical realm url for a
// worker-originated event from the manager's realm→server (`--fromUrl/--toUrl`)
// mappings. The configured `--toUrl` origins are an allow-list: the manager
// only ever POSTs to a realm-server origin it was configured with — never to
// an origin derived from worker input.
//
// A realm named by a mapping resolves to that mapping's canonical url. Any
// other realm is its own canonical url, since the realm server registers it
// under the url it was created or published at: the realms users create at
// runtime, and the realms they publish to the published-realm domains, which
// no mapping names. Such a realm goes to the configured realm-server origin it
// is hosted on, or — for a published-domain realm, whose host is no configured
// origin — to the one realm-server origin the mappings configure. When the
// mappings configure several origins and none is the realm's own, there is no
// way to tell which server hosts it, so the event is dropped. The endpoint
// resolves the url through the realm registry, so a url that names no realm on
// that server is refused there rather than here.
export function resolveWorkerRealmEventTarget(
  urlMappings: [URL | string, URL][],
  realmURL: string,
): WorkerRealmEventTarget | undefined {
  // Registry keys are canonicalized (one trailing slash, no search/hash), so
  // canonicalize the incoming url before comparing to avoid a silent drop on a
  // trivially-different spelling.
  let normalizedURL = normalizeRealmURL(realmURL);
  let normalized = normalizedURL?.href ?? realmURL;
  for (let [from, to] of urlMappings) {
    let canonicalHref = from instanceof URL ? from.href : to.href;
    if (normalized === canonicalHref || normalized === to.href) {
      return { origin: to.origin, realmURL: canonicalHref };
    }
  }
  if (!normalizedURL) {
    return undefined;
  }
  let origins = new Set(urlMappings.map(([, to]) => to.origin));
  if (origins.has(normalizedURL.origin)) {
    return { origin: normalizedURL.origin, realmURL: normalizedURL.href };
  }
  if (origins.size === 1) {
    let [origin] = origins;
    return { origin, realmURL: normalizedURL.href };
  }
  return undefined;
}

// The keys every forwarder log line carries, so a delivery, a drop and a
// failure for one event can be matched up.
function describeEvent(realmURL: string, event: RealmEventContent): string {
  let generation =
    'generation' in event && event.generation !== undefined
      ? ` generation=${event.generation}`
      : '';
  return `${realmURL} (eventName=${event.eventName}${generation})`;
}

const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 250;

const defaultSleep = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms).unref());

// Forward a worker-originated realm event to the realm server over the
// authenticated /_worker-request endpoint. Best-effort with a short retry on
// transport / 5xx errors: a dropped event degrades to the same staleness the
// periodic re-index / catch-up sweep already tolerates, so a final failure is
// logged, not fatal. A 4xx (bad request / auth) won't improve on retry, so we
// stop early. Delivery is at-least-once — a lost HTTP response after a
// successful broadcast triggers a re-send, which consumers tolerate because
// realm events drive idempotent re-invalidation. Returns true on delivery.
export async function forwardWorkerRealmEvent({
  event,
  urlMappings,
  secret,
  fetch = globalThis.fetch,
  now = () => Date.now(),
  sleep = defaultSleep,
}: {
  event: RealmEventContent;
  urlMappings: [URL | string, URL][];
  secret: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  if (!event || typeof event.realmURL !== 'string' || !event.realmURL) {
    log.warn('dropping worker realm event with no realmURL');
    return false;
  }
  let target = resolveWorkerRealmEventTarget(urlMappings, event.realmURL);
  if (!target) {
    log.warn(
      `dropping worker realm event for unmanaged realm ${describeEvent(event.realmURL, event)}`,
    );
    return false;
  }
  // Carry the canonical realm url the endpoint resolves by (Realm.url),
  // regardless of which alias the caller used. The realm-server adapter stamps
  // the resolved realm's url on the broadcast anyway, but the endpoint's
  // registry lookup needs the canonical form to resolve at all.
  let outgoing: RealmEventContent =
    event.realmURL === target.realmURL
      ? event
      : { ...event, realmURL: target.realmURL };

  let lastErr: unknown;
  let attempts = 0;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    attempts = attempt;
    try {
      let response = await postWorkerRequest({
        realmServerURL: target.origin,
        secret,
        type: BROADCAST_REALM_EVENT,
        payload: outgoing,
        fetch,
        now: now(),
      });
      if (response.ok) {
        // Drain the body so undici returns the socket to the keep-alive pool
        // rather than pinning it until the Response is GC'd.
        await response.text().catch(() => {});
        log.info(
          `forwarded worker realm event for ${describeEvent(target.realmURL, event)} after ${attempts} attempt(s)`,
        );
        return true;
      }
      let detail = await response.text().catch(() => '');
      lastErr = `${response.status} ${response.statusText}${
        detail ? `: ${detail}` : ''
      }`;
      // 4xx won't succeed on retry (malformed body / rejected signature).
      if (response.status >= 400 && response.status < 500) {
        break;
      }
    } catch (e) {
      lastErr = e;
    }
    if (attempt < MAX_ATTEMPTS) {
      await sleep(RETRY_BACKOFF_MS * attempt);
    }
  }
  log.error(
    `failed to forward worker realm event for ${describeEvent(target.realmURL, event)} after ${attempts} attempt(s): ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
  return false;
}

// Dispatch a worker request received over the IPC channel to its handler,
// keyed on the request `type`. This is the generic manager-side seam: a new
// worker-originated request adds a `case` here (and a matching handler on the
// realm server's /_worker-request endpoint) without changing the transport.
export function dispatchWorkerRequest(
  request: WorkerRequestBody,
  ctx: {
    urlMappings: [URL | string, URL][];
    secret: string;
    workerName?: string;
    fetch?: typeof globalThis.fetch;
  },
): Promise<boolean> {
  switch (request.type) {
    case BROADCAST_REALM_EVENT:
      return forwardWorkerRealmEvent({
        event: request.payload as RealmEventContent,
        urlMappings: ctx.urlMappings,
        secret: ctx.secret,
        fetch: ctx.fetch,
      });
    default:
      log.warn(
        `ignoring unknown worker request type '${request.type}'${
          ctx.workerName ? ` from worker ${ctx.workerName}` : ''
        }`,
      );
      return Promise.resolve(false);
  }
}

// Asks the realm server to rewrite files of a realm on the platform's behalf,
// for a job, which gets the answer: what was done with each file, or why the
// rewrite was refused. It runs in the worker itself, since the manager's
// bridge carries nothing back. Anything short of an answer throws, and the job
// decides whether to send the rewrite again, which is safe: a file an earlier
// attempt wrote comes back as already applied.
export async function requestRealmRewrite({
  realmURL,
  files,
  correlationId,
  reliesOn,
  urlMappings,
  secret,
  fetch = globalThis.fetch,
}: RealmRewriteOptions & {
  realmURL: string;
  files: RealmFileRewrite[];
  urlMappings: [URL | string, URL][];
  secret: string;
  fetch?: typeof globalThis.fetch;
}): Promise<RewriteRealmFilesAnswer> {
  let target = resolveWorkerRealmEventTarget(urlMappings, realmURL);
  if (!target) {
    throw new Error(`no realm server is configured for realm ${realmURL}`);
  }
  let response = await postWorkerRequest({
    realmServerURL: target.origin,
    secret,
    type: REWRITE_REALM_FILES,
    payload: {
      realmURL: target.realmURL,
      files,
      ...(correlationId ? { correlationId } : {}),
      ...(reliesOn ? { reliesOn } : {}),
    } satisfies RewriteRealmFilesPayload,
    fetch,
  });
  let body = await response.text();
  let answer: Partial<RewriteRealmFilesAnswer> | undefined;
  try {
    answer = JSON.parse(body);
  } catch {
    // Not the realm server's answer: a proxy's error page, say.
  }
  if (answer?.kind === 'rewritten' || answer?.kind === 'refused') {
    return answer as RewriteRealmFilesAnswer;
  }
  throw new Error(
    `the realm server answered a rewrite of ${target.realmURL} with ${response.status}: ${body.slice(0, 500)}`,
  );
}
