import type Koa from 'koa';
import {
  getAIBatch,
  isFinalAIBatchState,
  logger,
  recordAIBatchCallback,
  recordAIBatchState,
  type DBAdapter,
  type QueuePublisher,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { startAnsweredWaitingRun } from '@cardstack/runtime-common/ai-batch-waits';
import type { ReportRunChange } from '@cardstack/runtime-common/automation-run-events';
import { readRequestBytes } from '../middleware/index.ts';
import { readPlatformSecret } from '../lib/platform-secrets.ts';
import {
  AI_BATCH_WEBHOOK_LOG,
  AI_BATCH_WEBHOOK_SECRET_NAME,
  callOpenRouterBatchAPI,
  describeCallbackSigningKey,
  describeSignatureRefusal,
  openRouterBatchURL,
  readOpenRouterBatch,
  verifyOpenRouterSignature,
} from '../lib/openrouter-batches.ts';

const log = logger('ai-batch-callback');

// Anyone can post to this route, so a missing signing secret is reported as
// an error once per process and as a warning after that.
let reportedMissingSecret = false;

// The events OpenRouter sends a batch's `callback_url`, one per final status.
const BATCH_EVENTS = new Set([
  'batch.completed',
  'batch.failed',
  'batch.expired',
  'batch.cancelled',
]);

// How long to wait before each further read of a batch the webhook says has
// ended and whose `GET` doesn't show it yet: OpenRouter may send the webhook
// a few seconds before its `GET` reports the final status.
export const AI_BATCH_CALLBACK_READ_RETRY_MS = [1_000, 3_000];

// The longest delivery body the route reads. An event is a few hundred
// bytes, and the route takes no session, so a longer body is refused before
// anything else is done with it.
const MAX_CALLBACK_BODY_BYTES = 64 * 1024;

export interface AIBatchCallbackArgs {
  dbAdapter: DBAdapter;
  queue: QueuePublisher;
  virtualNetwork: VirtualNetwork;
  // Told when the delivery starts a run's next pass.
  reportRunChange?: ReportRunChange;
  // `AI_BATCH_CALLBACK_READ_RETRY_MS` when absent.
  readRetryMs?: number[];
}

// Receives OpenRouter's completion webhook: one `POST` when a batch submitted
// with this server's `callback_url` reaches a final status (ADR 030 §1.2).
// The delivery must carry an `X-OpenRouter-Signature` that the workspace's
// signing secret, a platform secret, verifies over its raw body. A delivery
// whose event id (or, lacking one, `X-OpenRouter-Idempotency-Key`) the batch
// already recorded is a repeat and is dropped. Otherwise the handler reads the batch from OpenRouter,
// records its status, and starts the next pass of the run waiting on it, so
// the run goes on without waiting for the minute tick.
//
// Any answer but a 2xx makes OpenRouter deliver again, so the handler answers
// 2xx only once the batch's final status is recorded and the run's pass is
// started (or the run had nothing to start). A delivery it can't act on yet
// (no signing secret set, OpenRouter's `GET` not showing a final status, no
// record of the batch yet) is answered 404 or 503 for a redelivery; the
// minute tick reads the batch's status whatever comes of the webhook. A
// signed delivery that no redelivery could act on (not a batch event, or
// neither an event id nor an idempotency key) is answered 200 and ignored.
export function handleAIBatchCallback(args: AIBatchCallbackArgs) {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let { dbAdapter, queue, virtualNetwork, reportRunChange } = args;
    let rawBody = await readRequestBytes(ctxt, MAX_CALLBACK_BODY_BYTES);
    if (!rawBody) {
      send(ctxt, 413, { error: 'The delivery body is too long' });
      return;
    }

    let secret: string | undefined;
    try {
      secret = await readPlatformSecret(
        dbAdapter,
        AI_BATCH_WEBHOOK_SECRET_NAME,
      );
    } catch (error) {
      log.error(`could not read the batch webhook signing secret:`, error);
    }
    // What the delivery says about itself, for the log lines below: its
    // length and the batch its body names. Neither is trusted until the
    // signature verifies.
    let about = `body ${rawBody.length} bytes, naming batch ${namedBatchId(rawBody) ?? '(none)'}`;
    if (!secret) {
      let report = reportedMissingSecret ? log.warn : log.error;
      reportedMissingSecret = true;
      report(
        `${AI_BATCH_WEBHOOK_LOG.noSecret}, so it can't be verified; the minute tick reads the batch's status instead (${about})`,
      );
      send(ctxt, 503, { error: 'The webhook signing secret is not set' });
      return;
    }
    let check = verifyOpenRouterSignature({
      header: ctxt.get('X-OpenRouter-Signature') || undefined,
      rawBody,
      secret,
    });
    if (!check.verified) {
      // Only a mismatch can come of OpenRouter signing with another secret.
      let signingKey =
        check.reason === 'mismatch'
          ? describeCallbackSigningKey(ctxt.query, secret)
          : '';
      log.warn(
        `${AI_BATCH_WEBHOOK_LOG.refused}: ${describeSignatureRefusal(check)}${signingKey} (${about})`,
      );
      send(ctxt, 401, { error: 'Invalid webhook signature' });
      return;
    }
    log.info(`${AI_BATCH_WEBHOOK_LOG.verified} (${about})`);

    let event:
      | { id?: unknown; type?: unknown; data?: { id?: unknown } }
      | undefined;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      event = undefined;
    }
    let batchId = event?.data?.id;
    let type = event?.type;
    // A repeat is recognized by the event's `id`, which every delivery of
    // the event shares and the signature covers, or, for an event without
    // one, by `X-OpenRouter-Idempotency-Key`, which it doesn't. Either way the
    // dedupe only saves a read: a delivery replayed under another key reads
    // the batch again and finds its run already started, since starting a
    // pass holds the automation's row and moves only a run still waiting.
    let key =
      typeof event?.id === 'string' && event.id
        ? event.id
        : ctxt.get('X-OpenRouter-Idempotency-Key');
    if (
      typeof batchId !== 'string' ||
      !batchId ||
      typeof type !== 'string' ||
      !BATCH_EVENTS.has(type) ||
      !key
    ) {
      // The delivery is OpenRouter's, since its signature verified, and no
      // redelivery of it could be acted on, so it is answered 2xx: OpenRouter
      // redelivers any other answer.
      log.warn(
        `ignored a signed webhook that isn't a batch event with a batch id and an event id or idempotency key (type ${String(type)})`,
      );
      send(ctxt, 200, { ignored: true });
      return;
    }

    let batch = await getAIBatch(dbAdapter, batchId);
    if (!batch) {
      // The submit may not have recorded it yet; a redelivery finds it.
      log.warn(
        `a ${type} webhook named batch ${batchId}${AI_BATCH_WEBHOOK_LOG.noRecord}`,
      );
      send(ctxt, 404, { error: `No batch ${batchId}` });
      return;
    }
    if (batch.callbackKey === key) {
      log.info(`dropped a repeat ${type} webhook for batch ${batchId}`);
      send(ctxt, 200, { batchId, repeat: true });
      return;
    }

    let state = await readFinalState(
      dbAdapter,
      batchId,
      args.readRetryMs ?? AI_BATCH_CALLBACK_READ_RETRY_MS,
    );
    if (!state) {
      log.warn(
        `a ${type} webhook arrived for batch ${batchId}, and OpenRouter doesn't show it in a final status yet`,
      );
      send(ctxt, 503, {
        error: `Batch ${batchId} doesn't read as ended yet`,
      });
      return;
    }

    let outcomes = await startAnsweredWaitingRun(dbAdapter, batch.runId, {
      queue,
      virtualNetwork,
    });
    let runStarted = false;
    for (let outcome of outcomes) {
      switch (outcome.kind) {
        case 'started':
          runStarted = true;
          await reportRunChange?.(outcome.runId);
          log.info(
            `batch ${batchId} ended ${state}, so run ${outcome.runId} of automation ${outcome.automationId} goes on (job ${outcome.jobId})`,
          );
          break;
        case 'held':
          log.info(
            `batch ${batchId} ended ${state}, and run ${outcome.runId} wasn't started: its automation is paused or waiting for a key approval, or the tick or another delivery started it first`,
          );
          break;
        case 'failed':
          log.error(
            `batch ${batchId} ended ${state}, and starting the next pass of run ${outcome.runId} failed:`,
            outcome.error,
          );
          send(ctxt, 500, {
            error: `The next pass of run ${outcome.runId} couldn't be started`,
          });
          return;
      }
    }
    await recordAIBatchCallback(dbAdapter, batchId, key);
    send(ctxt, 200, { batchId, state, runStarted });
  };
}

// Reads the batch from OpenRouter until it shows a final status, which it
// records, trying again after each of `retryMs`. Undefined when no read
// shows one.
async function readFinalState(
  dbAdapter: DBAdapter,
  batchId: string,
  retryMs: number[],
): Promise<string | undefined> {
  for (let retry = 0; ; retry++) {
    let answer = await callOpenRouterBatchAPI(dbAdapter, {
      url: openRouterBatchURL(batchId),
      method: 'GET',
    });
    if (answer.kind === 'answered') {
      let read =
        answer.status >= 200 && answer.status < 300
          ? readOpenRouterBatch(answer.json)
          : undefined;
      if (read && read.id === batchId) {
        let recorded = await recordAIBatchState(dbAdapter, batchId, {
          state: read.status,
          expiresAt: read.expiresAt,
          finalizedAt: read.finalizedAt,
        });
        if (recorded && isFinalAIBatchState(recorded.state)) {
          return recorded.state;
        }
      } else {
        log.warn(
          `could not read batch ${batchId} for its webhook: OpenRouter answered ${answer.status}`,
        );
      }
    } else {
      log.warn(
        `could not read batch ${batchId} for its webhook: ${answer.kind === 'no-key' ? 'no OpenRouter key for batches' : String((answer.error as Error)?.message ?? answer.error)}`,
      );
      if (answer.kind === 'no-key') {
        return undefined;
      }
    }
    if (retry >= retryMs.length) {
      return undefined;
    }
    await new Promise((wake) => setTimeout(wake, retryMs[retry]));
  }
}

// The batch id a delivery's body names, when it has one shaped like an id,
// for a log line. The body isn't trusted here, so anything else, including
// text that could forge a log line, gives undefined.
function namedBatchId(rawBody: Buffer): string | undefined {
  let id: unknown;
  try {
    id = JSON.parse(rawBody.toString('utf8'))?.data?.id;
  } catch {
    return undefined;
  }
  return typeof id === 'string' && /^[\w.-]{1,128}$/.test(id) ? id : undefined;
}

function send(ctxt: Koa.Context, status: number, body: unknown) {
  ctxt.status = status;
  ctxt.set('Content-Type', 'application/json');
  ctxt.body = JSON.stringify(body);
}
