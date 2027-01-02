// The codecs of `/_live/notifications` and what is under it, served from the
// procedures in `realm-procedures/procedures/notifications.ts`.

import type Router from '@koa/router';
import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { NOTIFICATIONS_PATH } from '@cardstack/runtime-common/notifications';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { koaAnswerSink } from '../lib/answer-sink.ts';
import type { AnswerSink } from '../lib/answer-sink.ts';
import {
  jwtMiddleware,
  readRequestBytes,
  setContextResponse,
} from '../middleware/index.ts';
import {
  callerTarget,
  serve,
  targetRefusal,
  type ServeCodec,
} from '../realm-procedures/http.ts';
import {
  changeNotification,
  clearNotifications,
  followNotifications,
  listNotifications,
  restoreNotifications,
  sendDemoNotifications,
  showNotification,
  type ChangeNotificationInput,
} from '../realm-procedures/procedures/notifications.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

const MAX_BODY_BYTES = 1024;
// Enough for the most threads a clear names.
const MAX_LIST_BYTES = 128 * 1024;

async function sendResult(ctxt: Koa.Context, result: unknown): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(result), {
      status: 200,
      headers: {
        'content-type': SupportedMimeType.JSON,
        'cache-control': 'no-store',
      },
    }),
  );
}

async function bodyOf(
  ctxt: Koa.Context,
  maxBytes: number,
): Promise<Record<string, unknown> | Refusal> {
  let bytes = await readRequestBytes(ctxt, maxBytes);
  try {
    let body = bytes && JSON.parse(bytes.toString('utf8') || '{}');
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body;
    }
  } catch {
    // answered below
  }
  return targetRefusal(
    ctxt,
    { code: 'invalid-input' },
    `The body is a JSON object of at most ${maxBytes} bytes`,
  );
}

const isRefusal = (
  value: Record<string, unknown> | Refusal,
): value is Refusal => value.refusal === true;

const listNotificationsCodec: ServeCodec<
  Record<string, never>,
  unknown,
  UserRequester
> = {
  target: callerTarget,
  input: async () => ({}),
  encode: sendResult,
};

const showNotificationCodec: ServeCodec<
  { id: string },
  unknown,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ id: ctxt.params.id }),
  encode: sendResult,
};

const changeNotificationCodec: ServeCodec<
  ChangeNotificationInput,
  unknown,
  UserRequester
> = {
  target: callerTarget,
  async input(ctxt) {
    let body = await bodyOf(ctxt, MAX_BODY_BYTES);
    if (isRefusal(body)) {
      return body;
    }
    let { id, action } = ctxt.params;
    return { id, action, seq: body.seq, until: body.until };
  },
  encode: sendResult,
};

/** Of a clear, a restore and a demo, whose procedures check the lists they name. */
const manyNotificationsCodec: ServeCodec<
  Record<string, unknown>,
  unknown,
  UserRequester
> = {
  target: callerTarget,
  input: (ctxt) => bodyOf(ctxt, MAX_LIST_BYTES),
  encode: sendResult,
};

const followNotificationsCodec: ServeCodec<
  { sink: AnswerSink },
  undefined,
  UserRequester
> = {
  target: callerTarget,
  input: async (ctxt) => ({ sink: koaAnswerSink(ctxt) }),
  // The procedure has written it.
  encode: async () => {},
};

export function addNotificationRoutes(
  router: Router,
  server: Parameters<typeof serve>[1] &
    Pick<RealmServerDeps, 'realmSecretSeed' | 'dbAdapter' | 'notifications'>,
): void {
  let signedIn = jwtMiddleware(server.realmSecretSeed, server.dbAdapter);
  router.get(
    NOTIFICATIONS_PATH,
    signedIn,
    serve(listNotifications, server, listNotificationsCodec),
  );
  // Ahead of `/:id`, which would take them.
  router.get(
    `${NOTIFICATIONS_PATH}/_events`,
    signedIn,
    serve(followNotifications, server, followNotificationsCodec),
  );
  router.post(
    `${NOTIFICATIONS_PATH}/_clear`,
    signedIn,
    serve(clearNotifications, server, manyNotificationsCodec),
  );
  router.post(
    `${NOTIFICATIONS_PATH}/_restore`,
    signedIn,
    serve(restoreNotifications, server, manyNotificationsCodec),
  );
  if (server.notifications?.sendsDemos) {
    router.post(
      `${NOTIFICATIONS_PATH}/_demo`,
      signedIn,
      serve(sendDemoNotifications, server, manyNotificationsCodec),
    );
  }
  router.get(
    `${NOTIFICATIONS_PATH}/:id`,
    signedIn,
    serve(showNotification, server, showNotificationCodec),
  );
  router.post(
    `${NOTIFICATIONS_PATH}/:id/:action`,
    signedIn,
    serve(changeNotification, server, changeNotificationCodec),
  );
}
