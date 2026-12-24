import type Koa from 'koa';
import { CLIENT_IP_HEADER, SupportedMimeType } from '@cardstack/runtime-common';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { setContextResponse } from '../middleware/index.ts';
import type { SystemKeyCaller } from '../lib/system-keys.ts';
import { serverTarget, type ServeCodec } from '../realm-procedures/http.ts';
import {
  BodyTooLarge,
  jsonObjectOf,
  MAX_SYSTEM_KEY_BODY_BYTES,
  operatorAnswer,
  type OperatorAnswer,
  type OperatorBody,
  type OperatorCall,
  type SystemKeyId,
} from '../realm-procedures/procedures/system-keys.ts';
import type { OperatorTokenClaim } from '../utils/operator-token.ts';

// The operator routes' codecs and helpers. The system key routes are served
// from their procedures (`realm-procedures/procedures/system-keys.ts`) once
// `operatorAuthorization` has identified an operator with a `system-keys`
// token; the platform secrets and platform OAuth client routes still answer
// from their handlers, through `handle`. None of them answers with a value.

// Writes an operator route's answer: its status, and its body as
// pretty-printed JSON.
export async function respondOperatorAnswer(
  ctxt: Koa.Context,
  { status, body }: OperatorAnswer,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body, null, 2), {
      status,
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}

// The body's text, read only as far as the limit: `undefined` as soon as its
// declared length or the bytes received so far exceed it, so an oversized
// body is never buffered whole.
async function readBoundedBody(ctxt: Koa.Context): Promise<string | undefined> {
  let declared = Number(ctxt.req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_SYSTEM_KEY_BODY_BYTES) {
    return undefined;
  }
  let chunks: Buffer[] = [];
  let received = 0;
  for await (let chunk of ctxt.req) {
    received += chunk.length;
    if (received > MAX_SYSTEM_KEY_BODY_BYTES) {
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Reads the JSON body, refusing a body over the limit (`BodyTooLarge`) or one
// that is no JSON object. The platform secrets routes read their bodies so.
export async function readJSONBody(
  ctxt: Koa.Context,
): Promise<Record<string, any>> {
  let text = await readBoundedBody(ctxt);
  if (text === undefined) {
    throw new BodyTooLarge();
  }
  return jsonObjectOf(text);
}

// What the server observed about the caller: the address the client-address
// middleware worked out, and when the operator token that
// `operatorAuthorization` verified was signed. The platform OAuth client
// routes record the same.
export function operatorCaller(ctxt: Koa.Context): SystemKeyCaller {
  let token = ctxt.state.operatorToken as OperatorTokenClaim | undefined;
  return {
    clientAddress: clientAddressOf(ctxt),
    tokenIssuedAt: token?.iat ?? null,
  };
}

function clientAddressOf(ctxt: Koa.Context): string | null {
  let address = ctxt.req.headers[CLIENT_IP_HEADER];
  return typeof address === 'string' && address ? address : null;
}

// A refusal an operator route answers with its own status and message: one
// whose message names no value.
type OperatorRefusal = new (...args: any[]) => Error & { status: number };

// Wraps an operator route not served from a procedure: answers with what
// `fn` returns, a refusal with its status, and an oversized body with 413
// (`operatorAnswer`). The platform secrets routes add their own refusal.
export function handle(
  fn: (ctxt: Koa.Context) => Promise<OperatorAnswer>,
  refusals: OperatorRefusal[] = [],
): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context) {
    await respondOperatorAnswer(
      ctxt,
      await operatorAnswer(() => fn(ctxt), refusals),
    );
  };
}

// The codecs `serve` runs the system key procedures with. Each answers the
// procedure's answer as it is; they differ only in what they read.
type SystemKeysCodec<I> = ServeCodec<I, OperatorAnswer, ServiceRequester>;

function systemKeysCodec<I>(
  input: (ctxt: Koa.Context) => Promise<I>,
): SystemKeysCodec<I> {
  return {
    target: serverTarget,
    input,
    encode: respondOperatorAnswer,
  };
}

const idOf = (ctxt: Koa.Context): SystemKeyId => ({ id: ctxt.params.id });

async function bodyOf(ctxt: Koa.Context): Promise<OperatorBody & OperatorCall> {
  return {
    body: await readBoundedBody(ctxt),
    clientAddress: clientAddressOf(ctxt),
  };
}

// `GET /_system-keys`.
export const listSystemKeysCodec = systemKeysCodec(async () => ({}));

// `GET /_system-keys/:id`.
export const showSystemKeyCodec = systemKeysCodec(async (ctxt) => idOf(ctxt));

// `POST /_system-keys`.
export const addSystemKeyCodec = systemKeysCodec(bodyOf);

// `PATCH /_system-keys/:id`, `DELETE /_system-keys/:id` and
// `PUT /_system-keys/:id/response-size-cap`.
export const systemKeyChangeCodec = systemKeysCodec(async (ctxt) => ({
  ...idOf(ctxt),
  ...(await bodyOf(ctxt)),
}));
