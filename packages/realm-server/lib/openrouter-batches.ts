// OpenRouter's Batch API: one request carries many AI requests, which a
// provider may answer any time within 24 hours, at about half the per-token
// price. A submit answers with no cost, so batches are submitted and read only
// through the batch path (`handle-ai-batches.ts`), which records each batch
// for billing, and by the settle job (`ai-batch-settle.ts`), which bills each
// one when it ends; `_request-forward` and `callApi` refuse these URLs.

import { createHash, createHmac, timingSafeEqual } from 'crypto';
import type { DBAdapter } from '@cardstack/runtime-common';
import { AllowedProxyDestinations } from './allowed-proxy-destinations.ts';
import {
  outboundFailureResponse,
  systemKeyCredential,
} from './proxy-forward.ts';
import {
  OutboundRefusedError,
  isDeployedServerURL,
  outboundFetch,
  sendContext,
  type OutboundErrorContext,
} from './outbound/client.ts';
import { scrubError } from './outbound/scrub-error.ts';
import { CredentialScrubber } from './outbound/scrubber.ts';

// The realm server's route for an automation run's batch calls.
export const AI_BATCHES_PATH = '/_ai-batches';

export const OPENROUTER_BATCHES_URL = 'https://openrouter.ai/api/v1/batches';

// The realm server's route for OpenRouter's completion webhook: one `POST`
// when a batch submitted with this server's `callback_url` reaches a final
// status (`handle-ai-batch-callback.ts`).
export const AI_BATCH_CALLBACK_PATH = '/_ai-batch-callback';

// The platform secret holding the OpenRouter workspace's webhook signing
// secret, which signs every completion webhook delivery.
export const AI_BATCH_WEBHOOK_SECRET_NAME = 'openrouter-batch-webhook-signing';

// How far a delivery's signed time may be from the receiver's clock, in
// seconds. A delivery outside it is refused, so a captured one can't be
// replayed later.
export const AI_BATCH_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

// The `callback_url` a server submits its batches with, or undefined for a
// server OpenRouter can't reach. OpenRouter refuses a submit whose
// `callback_url` isn't public HTTPS, so a server on a local hostname
// (development, tests) submits with none and its runs go on when the minute
// tick reads their batches' status.
export function aiBatchCallbackURL(serverURL: string): string | undefined {
  let url: URL;
  try {
    url = new URL(serverURL);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !isDeployedServerURL(url.href)) {
    return undefined;
  }
  return new URL(AI_BATCH_CALLBACK_PATH, url).href;
}

// The query parameter on a submit's `callback_url` that names the signing
// secret stored when the batch was submitted. OpenRouter signs the deliveries
// to a callback URL with the workspace secret it held when it first saw that
// URL, and goes on signing that URL's deliveries with it after the workspace's
// secret is regenerated. A URL that names the stored secret is a new URL
// whenever the stored secret changes, so OpenRouter signs its deliveries with
// the secret the route verifies them with.
export const AI_BATCH_CALLBACK_SIGNING_KEY_PARAM = 'signing-key';

// How a callback URL names a signing secret: the first 8 hex digits of its
// SHA-256. It tells secrets apart and gives away nothing usable about them.
export function signingSecretFingerprint(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 8);
}

// The `callback_url` a submit carries: `callbackURL` naming `secret`, the
// stored signing secret, or `callbackURL` alone when none is stored or it
// can't be read. A delivery to the bare URL is answered 503 or 401, and the
// minute tick reads the batch's status instead.
export function callbackURLNamingSecret(
  callbackURL: string,
  secret: string | undefined,
): string {
  if (!secret) {
    return callbackURL;
  }
  let url = new URL(callbackURL);
  url.searchParams.set(
    AI_BATCH_CALLBACK_SIGNING_KEY_PARAM,
    signingSecretFingerprint(secret),
  );
  return url.href;
}

// The query parameter on the callback URL of a probe batch from
// `scripts/check-ai-batch-webhook.ts`: a URL OpenRouter has never seen, so it
// signs the probe with the workspace's current secret.
export const AI_BATCH_CALLBACK_PROBE_PARAM = 'probe';

// What a refused delivery's callback URL says about the secret it was signed
// with, given the URL's query:
// - a signing key other than the stored secret's: the batch was submitted
//   while another secret was stored, and OpenRouter signs its deliveries with
//   that one;
// - no signing key, and not a probe's URL: the batch was submitted to the
//   bare URL, before callback URLs named a key or while the stored secret
//   couldn't be read, and OpenRouter signs its deliveries with whatever secret
//   it first saw the bare URL under.
// Nothing when the URL names the stored secret, or is a probe's.
export function describeCallbackSigningKey(
  query: Record<string, unknown>,
  secret: string,
): string {
  let named = query[AI_BATCH_CALLBACK_SIGNING_KEY_PARAM];
  if (named === undefined) {
    return query[AI_BATCH_CALLBACK_PROBE_PARAM] === undefined
      ? '; its callback URL names no signing key, so its batch was submitted to the bare URL, which OpenRouter signs with the secret it first saw that URL under'
      : '';
  }
  if (typeof named !== 'string' || !/^[0-9a-f]{8}$/.test(named)) {
    return '';
  }
  let stored = signingSecretFingerprint(secret);
  return named === stored
    ? ''
    : `; its callback URL names signing key ${named}, and the stored secret's is ${stored}, so its batch was submitted while another secret was stored`;
}

// The start of each log line the completion webhook's route writes about a
// delivery's signature. `scripts/check-ai-batch-webhook.ts` reads a probe's
// outcome from the realm server's log by these.
export const AI_BATCH_WEBHOOK_LOG = {
  verified: "a batch webhook's signature verified",
  refused: "refused a batch webhook whose signature doesn't verify",
  noSecret: `a batch webhook arrived and the platform secret ${AI_BATCH_WEBHOOK_SECRET_NAME} isn't set`,
  // The end of the line for a delivery whose signature verified and whose
  // batch has no `ai_batches` row, such as a probe's. The route looks the
  // batch up only after the signature verifies.
  noRecord: ', which has no record',
} as const;

// Why a delivery's signature doesn't verify. A refusal names the check that
// failed, so an operator can tell a wrong secret (`mismatch`) from a sender
// that doesn't sign (`no-header`), a garbled header (`malformed-header`), a
// clock or replay problem (`stale`) and a body that never arrived
// (`empty-body`).
export type OpenRouterSignatureCheck =
  | { verified: true }
  | { verified: false; reason: 'empty-body' }
  | { verified: false; reason: 'no-header' }
  | { verified: false; reason: 'malformed-header' }
  // `skewSeconds` is the receiver's clock minus the signed time: positive for
  // a delivery signed in the past, negative for one signed in the future.
  | { verified: false; reason: 'stale'; skewSeconds: number }
  | { verified: false; reason: 'mismatch' };

// Checks `header`, an `X-OpenRouter-Signature` of the form
// `t=<unix seconds>,v1=<hex HMAC-SHA256>`, against `rawBody` and `secret`:
// the HMAC is over the timestamp, a comma and the raw body, and the
// timestamp is within `AI_BATCH_WEBHOOK_TOLERANCE_SECONDS` of `now`. A header
// may carry more than one `v1`; any one that matches is enough. The checks
// run in the order the reasons are listed, so a refusal names the first one
// that failed.
export function verifyOpenRouterSignature({
  header,
  rawBody,
  secret,
  now = Date.now(),
}: {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  // Unix milliseconds.
  now?: number;
}): OpenRouterSignatureCheck {
  if (rawBody.length === 0) {
    return { verified: false, reason: 'empty-body' };
  }
  if (!header) {
    return { verified: false, reason: 'no-header' };
  }
  let timestamp: string | undefined;
  let signatures: string[] = [];
  for (let part of header.split(',')) {
    let separator = part.indexOf('=');
    if (separator < 0) {
      continue;
    }
    let key = part.slice(0, separator).trim();
    let value = part.slice(separator + 1).trim();
    if (key === 't') {
      timestamp = value;
    } else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) {
      signatures.push(value);
    }
  }
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) {
    return { verified: false, reason: 'malformed-header' };
  }
  let skewSeconds = Math.round(now / 1000 - Number(timestamp));
  if (Math.abs(skewSeconds) > AI_BATCH_WEBHOOK_TOLERANCE_SECONDS) {
    return { verified: false, reason: 'stale', skewSeconds };
  }
  let expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp},`, 'utf8'), rawBody]))
    .digest();
  let matched = signatures.some((signature) =>
    timingSafeEqual(Buffer.from(signature, 'hex'), expected),
  );
  return matched ? { verified: true } : { verified: false, reason: 'mismatch' };
}

// A log line's account of a refused signature. It names the check that
// failed and never the secret or an HMAC.
export function describeSignatureRefusal(
  check: Exclude<OpenRouterSignatureCheck, { verified: true }>,
): string {
  switch (check.reason) {
    case 'empty-body':
      return 'the delivery has an empty body';
    case 'no-header':
      return 'the delivery has no X-OpenRouter-Signature header';
    case 'malformed-header':
      return 'its X-OpenRouter-Signature header lacks a numeric t= or a 64-hex-digit v1=';
    case 'stale':
      return check.skewSeconds >= 0
        ? `it was signed ${check.skewSeconds} s ago, past the ${AI_BATCH_WEBHOOK_TOLERANCE_SECONDS} s tolerance`
        : `it was signed ${-check.skewSeconds} s in the future, past the ${AI_BATCH_WEBHOOK_TOLERANCE_SECONDS} s tolerance`;
    case 'mismatch':
      return 'no v1 signature matches the HMAC of the body under the stored signing secret, so the secret is not the one OpenRouter signs with, or the body changed on its way here';
  }
}

// The endpoint every request in a batch is sent to. The batch path accepts
// chat completion requests only, since only their worst case can be priced
// before they are sent.
export const OPENROUTER_BATCH_ENDPOINT = '/v1/chat/completions';

// The only completion window OpenRouter accepts.
export const OPENROUTER_BATCH_COMPLETION_WINDOW = '24h';

// The longest a script may wait for a batch's results.
export const MAX_AI_BATCH_DEADLINE_SECONDS = 24 * 60 * 60;

// Whether `url` is OpenRouter's batch API or under it, on any scheme or port
// of OpenRouter's host (the outbound guard judges those on its own).
// OpenRouter decodes a path before routing it, so `/api/v1/%62atches` reaches
// the batch API too: the path is compared decoded, and one that can't be
// decoded counts as a batch URL rather than slipping past.
export function isOpenRouterBatchURL(url: string): boolean {
  let parsed: URL;
  let batches = new URL(OPENROUTER_BATCHES_URL);
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // A hostname with a trailing dot (`openrouter.ai.`) names the same host and
  // is served the same API, so it is compared without one.
  if (parsed.hostname.replace(/\.+$/, '') !== batches.hostname) {
    return false;
  }
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return true;
  }
  return path === batches.pathname || path.startsWith(`${batches.pathname}/`);
}

export function openRouterBatchURL(batchId: string): string {
  return `${OPENROUTER_BATCHES_URL}/${encodeURIComponent(batchId)}`;
}

// The body OpenRouter's submit takes. OpenRouter refuses a body whose
// `requests` comes before the batch's other fields, so it is built last.
// With a `callbackURL`, OpenRouter posts to it once the batch reaches a
// final status.
export function openRouterBatchSubmitBody({
  model,
  requests,
  callbackURL,
}: {
  model: string;
  requests: { customId: string; body: Record<string, unknown> }[];
  callbackURL?: string;
}): string {
  return JSON.stringify({
    endpoint: OPENROUTER_BATCH_ENDPOINT,
    model,
    completion_window: OPENROUTER_BATCH_COMPLETION_WINDOW,
    ...(callbackURL ? { callback_url: callbackURL } : {}),
    requests: requests.map(({ customId, body }) => ({
      custom_id: customId,
      body,
    })),
  });
}

// What the platform reads from a batch OpenRouter returns: its id and
// status, when its provider stops working on it (`expiresAt`), how many
// requests it accepted (`total`), when it reached a final status
// (`finalizedAt`), and what it cost in USD (`costUsd`), which OpenRouter
// reports once the batch ends, and says it reports for a completed one.
export interface OpenRouterBatch {
  id: string;
  status: string;
  model: string | null;
  createdAt: Date | null;
  expiresAt: Date | null;
  finalizedAt: Date | null;
  total: number | null;
  costUsd: number | null;
}

// Reads a batch from OpenRouter's answer, or undefined when the answer isn't
// a batch.
export function readOpenRouterBatch(
  json: unknown,
): OpenRouterBatch | undefined {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return undefined;
  }
  let batch = json as Record<string, unknown>;
  if (typeof batch.id !== 'string' || typeof batch.status !== 'string') {
    return undefined;
  }
  let counts = batch.request_counts as Record<string, unknown> | undefined;
  let total = counts && typeof counts.total === 'number' ? counts.total : null;
  let usage = batch.usage as Record<string, unknown> | null | undefined;
  let cost =
    usage && typeof usage === 'object' && typeof usage.cost === 'number'
      ? usage.cost
      : null;
  return {
    id: batch.id,
    status: batch.status,
    model: typeof batch.model === 'string' ? batch.model : null,
    createdAt: unixTime(batch.created_at),
    expiresAt: unixTime(batch.expires_at),
    finalizedAt: unixTime(batch.finalized_at),
    total,
    costUsd: cost !== null && Number.isFinite(cost) && cost >= 0 ? cost : null,
  };
}

// The most batches one page of OpenRouter's batch list holds.
export const OPENROUTER_BATCH_LIST_PAGE_SIZE = 100;

// A page of OpenRouter's batch list, newest first, for the batches created
// after `createdAfter`, continuing after the batch `after` names.
export function openRouterBatchListURL({
  createdAfter,
  after,
}: {
  createdAfter: Date;
  after?: string;
}): string {
  let url = new URL(OPENROUTER_BATCHES_URL);
  url.searchParams.set('limit', String(OPENROUTER_BATCH_LIST_PAGE_SIZE));
  url.searchParams.set(
    'created_after',
    String(Math.floor(createdAfter.getTime() / 1000)),
  );
  if (after) {
    url.searchParams.set('after', after);
  }
  return url.href;
}

// The Sentry message the settle job reports each listed batch with no
// `ai_batches` row under. The batch's id is the event's `ai-batch-id` tag.
export const UNRECORDED_AI_BATCH_MESSAGE =
  'An OpenRouter batch has no ai_batches row, so nothing bills it';

// Reads a page of OpenRouter's batch list, or undefined when the answer isn't
// one. `lastId` is what the next page continues after, while `hasMore`.
export function readOpenRouterBatchList(
  json: unknown,
):
  | { batches: OpenRouterBatch[]; lastId: string | null; hasMore: boolean }
  | undefined {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return undefined;
  }
  let list = json as Record<string, unknown>;
  if (!Array.isArray(list.data)) {
    return undefined;
  }
  let batches = list.data
    .map((item) => readOpenRouterBatch(item))
    .filter((batch): batch is OpenRouterBatch => batch !== undefined);
  return {
    batches,
    lastId: typeof list.last_id === 'string' ? list.last_id : null,
    hasMore: list.has_more === true,
  };
}

function unixTime(value: unknown): Date | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value * 1000)
    : null;
}

// What a call to OpenRouter's Batch API with the platform's OpenRouter key
// came to:
// - `answered`: OpenRouter answered, with any status; its whole body is read.
// - `no-key`: no system key covers the URL, so nothing was sent.
// - `failed`: the call failed before its answer was read. When `sent` is
//   false the outbound guard refused it before sending; otherwise it went
//   out, and OpenRouter may have acted on it. `failure` is how the guard
//   would answer a caller for it, when the guard stopped it.
export type OpenRouterBatchCall =
  | { kind: 'answered'; status: number; json: unknown; text: string }
  | { kind: 'no-key' }
  | {
      kind: 'failed';
      sent: boolean;
      error: unknown;
      failure:
        | { status: number; statusText: string; message: string }
        | undefined;
      call: OutboundErrorContext;
    };

// Sends one call to OpenRouter's Batch API with the platform's OpenRouter
// key: the system key whose destination covers the URL in `proxy_endpoints`.
// The error a failed call carries is scrubbed of the key.
export async function callOpenRouterBatchAPI(
  dbAdapter: DBAdapter,
  {
    url,
    method,
    body,
    signal,
  }: { url: string; method: string; body?: string; signal?: AbortSignal },
): Promise<OpenRouterBatchCall> {
  let destination =
    await AllowedProxyDestinations.getInstance(dbAdapter).getDestinationConfig(
      url,
    );
  if (!destination) {
    return { kind: 'no-key' };
  }
  let scrubber = new CredentialScrubber();
  let credential = systemKeyCredential(destination);
  let call = sendContext(credential.name, url);
  try {
    let response = await outboundFetch({
      url,
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body,
      sizePath: 'system-key',
      responseSizeCap: destination.responseSizeCap,
      destinationSetBy: 'platform',
      credential,
      scrubber,
      signal,
    });
    let text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { kind: 'answered', status: response.status, json, text };
  } catch (error) {
    scrubError(error, scrubber);
    return {
      kind: 'failed',
      sent: !(error instanceof OutboundRefusedError),
      error,
      failure: outboundFailureResponse(error),
      call,
    };
  }
}
