import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  fetchRequestFromContext,
  setContextResponse,
} from '../middleware/index.ts';
import type { RequestDocument } from '../realm-procedures/procedures/bot-and-webhook-checks.ts';

// What the bot and webhook routes' codecs share: reading a request body for
// the work to validate, and writing a JSON-API answer.

// The request body as JSON, or that it is no JSON. The work refuses the
// latter, after it has checked the caller's account.
export async function readRequestDocument(
  ctxt: Koa.Context,
): Promise<RequestDocument> {
  let request = await fetchRequestFromContext(ctxt);
  let rawBody = await request.text();
  try {
    return { json: JSON.parse(rawBody) };
  } catch (_error) {
    return { invalidJSON: true };
  }
}

// A JSON-API document with `data`, pretty-printed as these routes always
// answered.
export async function sendJSONAPIData(
  ctxt: Koa.Context,
  status: number,
  data: unknown,
): Promise<void> {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify({ data }, null, 2), {
      status,
      headers: {
        'content-type': SupportedMimeType.JSONAPI,
      },
    }),
  );
}

export async function sendNoContent(ctxt: Koa.Context): Promise<void> {
  await setContextResponse(ctxt, new Response(null, { status: 204 }));
}
