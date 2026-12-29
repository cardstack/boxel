// `recordClientTelemetry`: a batch of client performance beacons, re-emitted
// as one structured JSON log line per event, as a procedure. The work of
// `POST /_client-telemetry`. It is schema-agnostic beyond a light envelope
// check: it validates size and shape and does not interpret event types.
//
// Anyone may send a beacon. One sent with a realm-server session (the host's,
// or the secure window's own) is attributed to that session's user
// (`identifiesTelemetrySender`). One without is still accepted, since the
// secure origin's pages report what happens before anyone signs in, but it
// is attributed to nobody: the body's self-reported user is never believed,
// it is always the secure origin's, and its events are rate limited by the
// sender's network.
//
// Telemetry ingestion never fails the client into retrying: what the work
// can't do (a body it can't read, a log it can't write) is logged and the
// beacon acknowledged.

import {
  counterKey,
  isRateLimitUnavailable,
  logger,
  parseIP,
  rateLimitKey,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

// Nothing caps the request body server-side, so the route enforces its own
// small ceiling to reject abusive telemetry beacons.
export const MAX_TELEMETRY_BODY_BYTES = 256 * 1024;
// Upper bound on events accepted in a single beacon batch — headroom above the
// host instrument's 400-event flush chunk, not a contract the client relies on.
const MAX_TELEMETRY_EVENTS = 500;

// The apps that beacon here. Every line names the one its batch came from as
// `client_app`, so a dashboard can tell the host's events from the secure
// origin's. A batch that names none, or one not on this list, is the host's.
const CLIENT_APPS = new Set(['host', 'secure-origin']);
const DEFAULT_CLIENT_APP = 'host';

// The events of beacons without a session are counted against the sender's
// network (an IPv4 address, or an IPv6 /64), so an anonymous caller can't
// flood the log. The secure origin's pages send at most about one event a
// second each while busy: registration polls the Matrix server every second
// while it waits for the email link, and each poll is a `server-request`.
// That is about 60 events a minute a window, so this admits about five busy
// windows behind one network, and a burst of one full batch (the realm
// server takes at most 500 events in one).
const ANONYMOUS_EVENT_LIMIT = { burst: 600, refillPerMinute: 300 };

// Each accepted event is emitted as one line on this channel. alloy scrapes
// stdout into Loki, where Grafana's `| json` parser reads each line.
const perfLog = logger('boxel:client-perf');
const log = logger('realm-server');

type Reads = Pick<RealmServerDeps, 'telemetryRateLimitStore'>;

export interface ClientTelemetryInput {
  // The body's declared length (`Content-Length`), as sent.
  declaredLength: string | undefined;
  // Reads the body's text. The work reads it only once the declared length
  // is within the limit, so an oversized or unbounded body is never
  // buffered.
  readBody: () => Promise<string>;
  // The sender's address, as the client-address middleware worked it out.
  clientAddress: string;
}

// What became of a beacon. Every outcome but `accepted` is refused.
export type ClientTelemetryOutcome =
  | { accepted: true }
  | { refused: 'length-required' | 'too-large' }
  | { refused: 'invalid'; message: string }
  | { refused: 'rate-limited'; retryAfterSeconds: number }
  | { refused: 'rate-limit-unavailable' };

// The call names nothing but its caller, who may be anyone.
export const recordClientTelemetryDescriptor: ServerDescriptor<'user-or-anonymous'> =
  {
    name: 'recordClientTelemetry',
    level: 'write',
    target: 'caller',
    posture: { callers: 'user-or-anonymous' },
  };

export const recordClientTelemetry: ServerProcedure<
  ClientTelemetryInput,
  ClientTelemetryOutcome,
  'user-or-anonymous',
  Reads
> = defineProcedure(
  recordClientTelemetryDescriptor,
  async (input, clearance, deps) => {
    try {
      return await recordClientTelemetryRun(input, clearance, deps);
    } catch (e) {
      log.error(`Error handling client telemetry: ${(e as Error).message}`);
      return { accepted: true };
    }
  },
);

async function recordClientTelemetryRun(
  input: ClientTelemetryInput,
  clearance: ServerClearance<AdmittedRequester<'user-or-anonymous'>>,
  { telemetryRateLimitStore }: Reads,
): Promise<ClientTelemetryOutcome> {
  // The body is read fully into memory below, so bound it by the declared
  // Content-Length before reading. A telemetry beacon is always a
  // materialized JSON string, so a well-formed client always declares a
  // length; require one (rather than buffer an unbounded or chunked body)
  // and reject an oversized declaration up front.
  let declaredLength = Number(input.declaredLength ?? '');
  if (!Number.isFinite(declaredLength) || declaredLength <= 0) {
    return { refused: 'length-required' };
  }
  if (declaredLength > MAX_TELEMETRY_BODY_BYTES) {
    return { refused: 'too-large' };
  }

  let body = await input.readBody();

  // Defense in depth against a Content-Length that under-reports the actual
  // body (multi-byte UTF-8, a lying header).
  if (new TextEncoder().encode(body).byteLength > MAX_TELEMETRY_BODY_BYTES) {
    return { refused: 'too-large' };
  }

  let json: Record<string, any>;
  try {
    json = JSON.parse(body);
  } catch (e) {
    return {
      refused: 'invalid',
      message: 'Telemetry payload is not valid JSON',
    };
  }

  let events = json?.events;
  if (!Array.isArray(events)) {
    return {
      refused: 'invalid',
      message: 'Telemetry payload must include an "events" array',
    };
  }
  if (events.length > MAX_TELEMETRY_EVENTS) {
    return {
      refused: 'invalid',
      message: `Telemetry payload exceeds maximum allowed event count (${MAX_TELEMETRY_EVENTS})`,
    };
  }

  let { requester } = clearance;
  let user = requester.kind === 'user' ? requester.bearer : undefined;
  if (!user) {
    let address = parseIP(input.clientAddress);
    if (!address) {
      // No session and no address to count it against: nothing to admit it
      // under.
      return { accepted: true };
    }
    // Charged per event, not per beacon, since an event is what becomes a
    // log line.
    let outcome = await telemetryRateLimitStore.take(
      counterKey('client-telemetry', rateLimitKey(address)),
      ANONYMOUS_EVENT_LIMIT,
      Math.max(1, events.length),
    );
    if (!outcome.admitted) {
      return isRateLimitUnavailable(outcome)
        ? { refused: 'rate-limit-unavailable' }
        : {
            refused: 'rate-limited',
            retryAfterSeconds: outcome.retryAfterSeconds,
          };
    }
  }

  // The user is the session's, never the body's self-reported value, which
  // is client-supplied and untrusted. Only the secure origin beacons without
  // a session, so a beacon without one is the secure origin's whatever it
  // names, and unauthenticated input never reaches the host's lines.
  let clientApp = !user
    ? 'secure-origin'
    : CLIENT_APPS.has(json.client_app)
      ? json.client_app
      : DEFAULT_CLIENT_APP;
  let sessionId = json.session_id;
  // The host tab's agent id (the one its Matrix events carry) and browser
  // family. Self-reported like the session id, so kept only when shaped like
  // what the host sends, and only from a beacon with a session: only the host
  // sends them, and a caller who isn't signed in must not be able to put lines
  // under a tab's agent id.
  let agentId = user ? envelopeLabel(json.agent_id) : null;
  let browser = user ? envelopeLabel(json.browser) : null;
  let env = json.env;
  let appVersion = json.app_version;

  for (let event of events) {
    if (event == null || typeof event !== 'object') {
      continue;
    }
    // One event = one JSON line. The whole line must be the JSON object so
    // Grafana's `| json` parser reads it directly, hence no prefix/format.
    // The trusted envelope fields are spread last so a per-event field can
    // never spoof the channel discriminator or the authenticated user id.
    perfLog.info(
      JSON.stringify({
        ...event,
        channel: 'boxel:client-perf',
        client_app: clientApp,
        session_id: sessionId,
        agent_id: agentId,
        browser,
        matrix_user_id: user ?? null,
        env,
        app_version: appVersion,
      }),
    );
  }

  return { accepted: true };
}

// A short id or label from the envelope, or null.
function envelopeLabel(value: unknown): string | null {
  return typeof value === 'string' && /^[\w.:-]{1,64}$/.test(value)
    ? value
    : null;
}
