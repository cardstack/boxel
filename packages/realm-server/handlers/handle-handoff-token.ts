import type Koa from 'koa';
import { logger, SupportedMimeType } from '@cardstack/runtime-common';
import {
  sendResponseForBadRequest,
  sendResponseForError,
  setContextResponse,
  sharedSecretAuthorization,
} from '../middleware/index.ts';
import { redeemHandoffToken } from '../lib/handoff-tokens.ts';
import type { CreateRoutesArgs } from '../routes.ts';

const log = logger('realm:handoff');

// A hand-off token is far shorter than this.
const MAX_BODY_LENGTH = 1024;

// POST /_handoff-redeem: the homeserver's `boxel_handoff` module redeems a
// hand-off token an app logs in with (ADR 061 §1.2), naming the login's user
// and device. Only the module calls it, with the module secret. It answers
// the token's user and device, having marked it used, or 403 for a token that
// can't sign in as them. The body carries a
// credential, so nothing here logs it.
export default function handleHandoffRedeem({
  dbAdapter,
  matrixModuleSecret,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  async function answer(ctxt: Koa.Context) {
    let chunks: Buffer[] = [];
    let received = 0;
    for await (let chunk of ctxt.req) {
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      received += buffer.length;
      if (received > MAX_BODY_LENGTH) {
        await sendResponseForBadRequest(ctxt, 'the body is too large');
        return;
      }
      chunks.push(buffer);
    }
    let body: { token?: unknown; user_id?: unknown; device_id?: unknown } = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
    } catch {
      // Answered below.
    }
    let { token, user_id: userId, device_id: deviceId } = body;
    if (
      typeof token !== 'string' ||
      !token ||
      typeof userId !== 'string' ||
      !userId ||
      typeof deviceId !== 'string' ||
      !deviceId
    ) {
      await sendResponseForBadRequest(
        ctxt,
        'token, user_id and device_id are required',
      );
      return;
    }
    let redeemed = await redeemHandoffToken(dbAdapter, token, {
      userId,
      deviceId,
    });
    if (!redeemed) {
      log.info(
        'a hand-off token was refused: unknown, used, expired, or for another user or device',
      );
      await sendResponseForError(
        ctxt,
        403,
        'Forbidden',
        'this hand-off token can’t sign in',
      );
      return;
    }
    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          user_id: redeemed.userId,
          device_id: redeemed.deviceId,
        }),
        { headers: { 'content-type': SupportedMimeType.JSON } },
      ),
    );
  }

  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    if (!matrixModuleSecret) {
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        'Hand-off redemption is not configured',
      );
      return;
    }
    await sharedSecretAuthorization(matrixModuleSecret)(ctxt, () =>
      answer(ctxt),
    );
  };
}
