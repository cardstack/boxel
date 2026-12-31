import type Koa from 'koa';
import { logger, SupportedMimeType } from '@cardstack/runtime-common';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import {
  ClearFailed,
  noLimits,
} from '@cardstack/runtime-common/realm-procedures/contract';
import {
  isRefusal,
  type Refusal,
} from '@cardstack/runtime-common/realm-procedures/refusal';
import type { WorkerRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  BROADCAST_REALM_EVENT,
  REWRITE_REALM_FILES,
  type RewriteRealmFilesAnswer,
  type WorkerRequestBody,
} from '@cardstack/runtime-common/worker-request';
import {
  fetchRequestFromContext,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import {
  registeredRealm,
  serverTarget,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  rewriteRealmFiles,
  type RewriteRealmFilesInput,
} from '../realm-procedures/procedures/rewrite-realm-files.ts';
import type { WorkerRequest } from '../realm-procedures/procedures/worker-request.ts';
import { execute, type RealmServerDeps } from '../realm-procedures/server.ts';
import { invalidInput } from '../realm-procedures/work-refusals.ts';
import { normalizeRealmURL } from '../utils/realm-url.ts';

const log = logger('realm:worker-request');

// `POST /_worker-request`: the codec `serve` runs `runWorkerRequest` with,
// once `workerRequestAuthorization` has checked the body's signature and
// `rewritesRealmFiles` has taken the requests to rewrite a realm's files. It
// decodes the body into a typed request, refusing with 400 a body that isn't
// JSON, a type it doesn't know, and a payload that isn't that type's, and
// answers `{ ok: true }`.
export const workerRequestCodec: ServeCodec<
  WorkerRequest,
  { ok: true },
  WorkerRequester
> = {
  target: serverTarget,
  async input(ctxt) {
    let invalid = (message: string) =>
      targetRefusal(ctxt, { code: 'invalid-input' }, message);
    let rawBody = await (await fetchRequestFromContext(ctxt)).text();
    let body: WorkerRequestBody;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return invalid('Request body is not valid JSON');
    }
    switch (body?.type) {
      case BROADCAST_REALM_EVENT: {
        let event = body.payload as RealmEventContent | undefined;
        if (
          !event ||
          typeof event !== 'object' ||
          typeof event.realmURL !== 'string' ||
          event.realmURL.length === 0
        ) {
          return invalid(
            'broadcast-realm-event payload must be a realm event with a non-empty "realmURL"',
          );
        }
        // Registry keys are canonicalized; canonicalize before the
        // exact-match lookup.
        let realm = normalizeRealmURL(event.realmURL);
        if (!realm) {
          return invalid(
            `event realmURL is not a valid URL: ${event.realmURL}`,
          );
        }
        return { type: BROADCAST_REALM_EVENT, event, realm: realm.href };
      }
      default:
        return invalid(
          `Unknown worker request type: ${JSON.stringify(body?.type)}`,
        );
    }
  },
  async encode(ctxt, result) {
    await setContextResponse(
      ctxt,
      new Response(JSON.stringify(result), {
        headers: { 'content-type': SupportedMimeType.JSON },
      }),
    );
  },
};

// Takes a worker job's request to rewrite a realm's files, which is a call
// about that realm rather than the server, and runs it through the realm
// server's Clear as `rewriteRealmFiles`, answering with what it did or why it
// was refused, for the job to record. Every other request goes on to `serve`.
export function rewritesRealmFiles(server: RealmServerDeps): Koa.Middleware {
  return async function (ctxt: Koa.Context, next: Koa.Next) {
    let rawBody = await (await fetchRequestFromContext(ctxt)).text();
    let body: WorkerRequestBody | undefined;
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = undefined;
    }
    if (body?.type !== REWRITE_REALM_FILES) {
      await next();
      return;
    }
    await answerRewrite(ctxt, body.payload, server);
  };
}

const WORKER: WorkerRequester = { kind: 'worker' };

async function answerRewrite(
  ctxt: Koa.Context,
  payload: unknown,
  server: RealmServerDeps,
): Promise<void> {
  let { realmURL, files, correlationId, reliesOn } = (payload ?? {}) as Record<
    string,
    unknown
  >;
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
        input: async () => rewriteIn(files, correlationId, reliesOn),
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

function rewriteIn(
  files: unknown,
  correlationId: unknown,
  reliesOn: unknown,
): RewriteRealmFilesInput | Refusal {
  let wellFormed =
    Array.isArray(files) &&
    files.every(
      (file) =>
        typeof file?.path === 'string' &&
        file.path !== '' &&
        typeof file.content === 'string' &&
        typeof file.baseContentHash === 'string',
    ) &&
    (correlationId === undefined || typeof correlationId === 'string') &&
    (reliesOn === undefined ||
      (Array.isArray(reliesOn) &&
        reliesOn.every(
          (file) =>
            typeof file?.path === 'string' &&
            file.path !== '' &&
            typeof file.contentHash === 'string',
        )));
  return wellFormed
    ? ({ files, correlationId, reliesOn } as RewriteRealmFilesInput)
    : invalidInput(
        WORKER,
        `${REWRITE_REALM_FILES} payload must list "files", each with a "path", its "content" and its "baseContentHash", any "correlationId" must be a string, and any "reliesOn" must list files, each with a "path" and its "contentHash"`,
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
