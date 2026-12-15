import type Koa from 'koa';
import { SupportedMimeType } from '@cardstack/runtime-common';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { CreateRoutesArgs } from '../routes.ts';
import { CONNECT_REFUSAL_TITLES } from '../lib/connect-sessions.ts';
import { readConnectEnabled } from '../lib/boxel-connect.ts';
import { requesterOfRequest, setContextResponse } from '../middleware/index.ts';
import { callerTarget, type ServeCodec } from '../realm-procedures/http.ts';
import type {
  ConnectPreviewInput,
  ConnectPreviewOutcome,
} from '../realm-procedures/procedures/connect-preview.ts';
import type {
  ConnectCodeInput,
  ConnectCodeOutcome,
} from '../realm-procedures/procedures/connect-code.ts';

const MAX_BODY_LENGTH = 16 * 1024;

class ConnectError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, title: string) {
    super(title);
    this.status = status;
    this.code = code;
  }
}

async function sendJSON(ctxt: Koa.Context, status: number, body: unknown) {
  await setContextResponse(
    ctxt,
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': SupportedMimeType.JSON },
    }),
  );
}

async function readBody(ctxt: Koa.Context): Promise<Record<string, unknown>> {
  let chunks: Buffer[] = [];
  let received = 0;
  for await (let chunk of ctxt.req) {
    let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buffer.length;
    if (received > MAX_BODY_LENGTH) {
      throw new ConnectError(400, 'bad-request', 'the body is too large');
    }
    chunks.push(buffer);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ConnectError(400, 'bad-request', 'the body is not JSON');
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new ConnectError(400, 'bad-request', 'the body is a JSON object');
  }
  return json as Record<string, unknown>;
}

function textOf(
  body: Record<string, unknown>,
  name: string,
  { optional = false }: { optional?: boolean } = {},
): string | undefined {
  let value = body[name];
  if (optional && (value === undefined || value === null || value === '')) {
    return undefined;
  }
  if (typeof value !== 'string' || !value || value.length > 2048) {
    throw new ConnectError(400, 'bad-request', `${name} is required text`);
  }
  return value;
}

function siteOf(body: Record<string, unknown>): URL {
  try {
    return new URL(textOf(body, 'site')!);
  } catch (e) {
    if (e instanceof ConnectError) {
      throw e;
    }
    throw new ConnectError(400, 'bad-request', 'site is an absolute URL');
  }
}

function notConnectable(refused: keyof typeof CONNECT_REFUSAL_TITLES) {
  return new ConnectError(403, refused, CONNECT_REFUSAL_TITLES[refused]);
}

function connectErrorResponse(e: ConnectError): Response {
  return new Response(
    JSON.stringify({
      errors: [{ status: String(e.status), code: e.code, title: e.message }],
    }),
    {
      status: e.status,
      headers: { 'content-type': SupportedMimeType.JSON },
    },
  );
}

// The input of both routes, once the realm server's Clear has admitted the
// caller by the descriptor: the secure window's own live session, which is
// all these routes take. This answers 404 while Connect is off for the
// server, refuses a request that doesn't come from the secure origin, and
// decodes the body. What it refuses is answered as the realm server answers
// a refusal: 404, 403, or 400 for a body it can't read.
async function connectInput<I>(
  args: CreateRoutesArgs,
  ctxt: Koa.Context,
  decode: (body: Record<string, unknown>) => I,
): Promise<I | Refusal> {
  try {
    if (!readConnectEnabled()) {
      throw new ConnectError(404, 'not-found', 'Not Found');
    }
    if (
      !args.secureOriginURL ||
      ctxt.get('Origin') !== args.secureOriginURL.origin
    ) {
      throw new ConnectError(
        403,
        'forbidden',
        'this request can’t be made here',
      );
    }
    return decode(await readBody(ctxt));
  } catch (e) {
    if (e instanceof ConnectError) {
      return connectRefusal(ctxt, e);
    }
    throw e;
  }
}

// A refusal worded as one of these routes' own errors.
function connectRefusal(ctxt: Koa.Context, e: ConnectError): Refusal {
  let requester = requesterOfRequest(ctxt) as UserRequester;
  return {
    refusal: true,
    kind: 'final',
    reason:
      e.status === 404
        ? { code: 'not-found' }
        : e.status === 403
          ? { code: 'forbidden' }
          : { code: 'invalid-input' },
    requester,
    effectiveUser: requester.bearer,
    message: e.message,
  };
}

// A failure the route words as its own error: a site that can't be connected
// on, a visitor over the rate limit, a rate limit that can't be read.
async function answerConnectError(ctxt: Koa.Context, e: ConnectError) {
  await setContextResponse(ctxt, connectErrorResponse(e));
}

// `POST /_connect-preview` `{ site }`: the codec `serve` runs `connectPreview`
// with, what the consent page shows before the visitor allows a site to
// connect (ADR 052): the site's origin, and the one workspace it would reach,
// with what the visitor may do there, and whether their consent for it already
// stands.
export function connectPreviewCodec(
  args: CreateRoutesArgs,
): ServeCodec<ConnectPreviewInput, ConnectPreviewOutcome, UserRequester> {
  return {
    target: callerTarget,
    input: (ctxt) =>
      connectInput(args, ctxt, (body) => ({ site: siteOf(body) })),
    async encode(ctxt, outcome) {
      if ('notConnectable' in outcome) {
        await answerConnectError(ctxt, notConnectable(outcome.notConnectable));
        return;
      }
      await sendJSON(ctxt, 200, outcome);
    },
    failure: {
      answer: 'The Connect preview could not be read. Try again.',
      log: 'read the Connect preview',
    },
  };
}

// `POST /_connect-code` `{ site, deviceId, deviceLabel?, nonceHash, allowed? }`:
// the codec `serve` runs `connectCode` with. The visitor allowed the site just
// now (`allowed`), or their consent for it stands: answers the single-use
// code, in the URL the secure origin sends the visitor back to. Neither is a
// 403 `consent-required`.
export function connectCodeCodec(
  args: CreateRoutesArgs,
): ServeCodec<ConnectCodeInput, ConnectCodeOutcome, UserRequester> {
  return {
    target: callerTarget,
    input: (ctxt) =>
      connectInput(args, ctxt, (body) => ({
        site: siteOf(body),
        deviceId: textOf(body, 'deviceId')!,
        deviceLabel: textOf(body, 'deviceLabel', { optional: true }),
        nonceHash: textOf(body, 'nonceHash')!,
        allowed: body.allowed === true,
      })),
    async encode(ctxt, outcome) {
      if ('notConnectable' in outcome) {
        await answerConnectError(ctxt, notConnectable(outcome.notConnectable));
        return;
      }
      if ('consentRequired' in outcome) {
        await answerConnectError(
          ctxt,
          new ConnectError(
            403,
            'consent-required',
            'the visitor has not allowed this site',
          ),
        );
        return;
      }
      if ('unavailable' in outcome) {
        await answerConnectError(
          ctxt,
          new ConnectError(503, 'unavailable', 'try again shortly'),
        );
        return;
      }
      if ('tooManyRequests' in outcome) {
        ctxt.set(
          'Retry-After',
          String(outcome.tooManyRequests.retryAfterSeconds),
        );
        await answerConnectError(
          ctxt,
          new ConnectError(429, 'too-many-requests', 'too many requests'),
        );
        return;
      }
      await sendJSON(ctxt, 200, outcome);
    },
    failure: {
      answer: 'Your connection could not be recorded. Try again.',
      log: 'issue a Connect code',
    },
  };
}
