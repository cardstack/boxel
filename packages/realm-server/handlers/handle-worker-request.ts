import type Koa from 'koa';
import {
  logger,
  SupportedMimeType,
  type RealmFileRewrite,
} from '@cardstack/runtime-common';
import {
  ClearFailed,
  noLimits,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { WorkerRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import type { CreateRoutesArgs } from '../routes.ts';
import { registeredRealm } from '../realm-procedures/http.ts';
import { rewriteRealmFiles } from '../realm-procedures/procedures/rewrite-realm-files.ts';
import { execute, type RealmServerDeps } from '../realm-procedures/server.ts';
import { invalidInput } from '../realm-procedures/work-refusals.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';
import {
  fetchRequestFromContext,
  sendResponseForBadRequest,
  sendResponseForError,
  sendResponseForSystemError,
  sendResponseForUnauthorizedRequest,
  setContextResponse,
} from '../middleware/index.ts';
import {
  BROADCAST_REALM_EVENT,
  REWRITE_REALM_FILES,
  WORKER_REQUEST_SIGNATURE_HEADER,
  WORKER_REQUEST_TIMESTAMP_HEADER,
  verifyWorkerRequest,
  type RewriteRealmFilesAnswer,
  type WorkerRequestBody,
} from '@cardstack/runtime-common/worker-request';

const log = logger('realm:worker-request');

// Handles a request from a worker container, authenticated by an HMAC over its
// body under the secret the container shares with the realm server. It is
// dispatched on its `type`, so another worker-originated request adds a
// handler here without changing the transport. See `worker-request.ts` for the
// types and who sends each.
export default function handleWorkerRequest(
  server: RealmServerDeps,
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  let { realmSecretSeed, reconciler } = server;
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let request = await fetchRequestFromContext(ctxt);
    let rawBody = await request.text();

    let auth = verifyWorkerRequest({
      secret: realmSecretSeed,
      timestamp: ctxt.get(WORKER_REQUEST_TIMESTAMP_HEADER),
      signature: ctxt.get(WORKER_REQUEST_SIGNATURE_HEADER),
      rawBody,
      now: Date.now(),
    });
    if (!auth.ok) {
      log.warn(`worker-request rejected: ${auth.reason}`);
      await sendResponseForUnauthorizedRequest(ctxt, auth.reason);
      return;
    }

    let body: WorkerRequestBody;
    try {
      body = JSON.parse(rawBody);
    } catch {
      await sendResponseForBadRequest(ctxt, 'Request body is not valid JSON');
      return;
    }

    switch (body?.type) {
      case BROADCAST_REALM_EVENT:
        await broadcastRealmEvent(ctxt, body.payload, reconciler);
        return;
      case REWRITE_REALM_FILES:
        await answerRewrite(ctxt, body.payload, server);
        return;
      default:
        await sendResponseForBadRequest(
          ctxt,
          `Unknown worker request type: ${JSON.stringify(body?.type)}`,
        );
        return;
    }
  };
}

// Resolves the target realm from the event's realmURL — the job's realm context
// — and broadcasts through the realm's existing matrix session-room plumbing, so
// the event reaches subscribed hosts exactly as a web-tier-originated event
// does. Routing every request through the single worker manager avoids the
// per-replica fan-out a Postgres NOTIFY re-broadcast would cause.
async function broadcastRealmEvent(
  ctxt: Koa.Context,
  payload: unknown,
  reconciler: CreateRoutesArgs['reconciler'],
): Promise<void> {
  let event = payload as RealmEventContent | undefined;
  if (
    !event ||
    typeof event !== 'object' ||
    typeof event.realmURL !== 'string' ||
    event.realmURL.length === 0
  ) {
    await sendResponseForBadRequest(
      ctxt,
      'broadcast-realm-event payload must be a realm event with a non-empty "realmURL"',
    );
    return;
  }

  // Registry keys are canonicalized; canonicalize before the exact-match lookup.
  let normalized = normalizeRealmURL(event.realmURL);
  if (!normalized) {
    await sendResponseForBadRequest(
      ctxt,
      `event realmURL is not a valid URL: ${event.realmURL}`,
    );
    return;
  }

  // Route through the reconciler so a realm not touched on this process since
  // the last restart still mounts on demand — the request may land on any
  // replica behind the load balancer, not necessarily one that already has the
  // realm mounted.
  let realm;
  try {
    realm = await reconciler.lookupOrMount(normalized.href);
  } catch (e: any) {
    await sendResponseForSystemError(ctxt, e.message);
    return;
  }
  if (!realm) {
    await sendResponseForError(
      ctxt,
      404,
      'Not Found',
      `realm ${normalized.href} does not exist on this server`,
    );
    return;
  }

  try {
    await realm.broadcastEvent(event);
  } catch (e: any) {
    log.error(
      `failed to broadcast worker realm event for ${normalized.href}:`,
      e,
    );
    await sendResponseForSystemError(ctxt, e.message);
    return;
  }

  await setContextResponse(
    ctxt,
    new Response(JSON.stringify({ ok: true }), {
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}

const WORKER: WorkerRequester = { kind: 'worker' };

// Runs a job's rewrite through the realm server's Clear and answers with what
// it did, or with why it was refused, for the job to record.
async function answerRewrite(
  ctxt: Koa.Context,
  payload: unknown,
  server: RealmServerDeps,
): Promise<void> {
  let { realmURL, files } = (payload ?? {}) as Record<string, unknown>;
  try {
    let target = await registeredRealm(server.dbAdapter, realmURL);
    if ('refused' in target) {
      await sendRefusal(ctxt, target.refused.code, target.message);
      return;
    }
    let executed = await execute(
      server,
      rewriteRealmFiles,
      {
        requester: WORKER,
        target,
        input: async () => rewritesIn(files),
        transport: 'http',
      },
      noLimits,
    );
    if (isRefusal(executed)) {
      await sendRefusal(ctxt, executed.reason.code, executed.message);
      return;
    }
    await sendAnswer(ctxt, 200, { kind: 'rewritten', ...executed.result });
  } catch (e: unknown) {
    let cause = (e instanceof ClearFailed ? e.cause : e) as Error;
    log.error(`failed to rewrite files of ${String(realmURL)}:`, cause);
    await sendResponseForSystemError(ctxt, cause.message, cause);
  }
}

function rewritesIn(files: unknown): RealmFileRewrite[] | Refusal {
  let wellFormed =
    Array.isArray(files) &&
    files.every(
      (file) =>
        typeof file?.path === 'string' &&
        file.path !== '' &&
        typeof file.content === 'string' &&
        typeof file.baseContentHash === 'string',
    );
  return wellFormed
    ? (files as RealmFileRewrite[])
    : invalidInput(
        WORKER,
        `${REWRITE_REALM_FILES} payload must list "files", each with a "path", its "content" and its "baseContentHash"`,
      );
}

const REFUSAL_STATUS = {
  archived: 403,
  'not-found': 404,
  'invalid-input': 400,
  unprocessable: 422,
} as const;

async function sendRefusal(
  ctxt: Koa.Context,
  code: string,
  message: string,
): Promise<void> {
  if (!(code in REFUSAL_STATUS)) {
    throw new Error(`a rewrite has no answer for a refusal of reason ${code}`);
  }
  let known = code as keyof typeof REFUSAL_STATUS;
  await sendAnswer(ctxt, REFUSAL_STATUS[known], {
    kind: 'refused',
    code: known,
    message,
  });
}

async function sendAnswer(
  ctxt: Koa.Context,
  status: number,
  answer: RewriteRealmFilesAnswer,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(answer), {
      status,
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}
