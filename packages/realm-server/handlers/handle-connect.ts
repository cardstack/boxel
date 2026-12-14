import type Koa from 'koa';
import {
  counterKey,
  DBRateLimitStore,
  isRateLimitUnavailable,
  logger,
  SupportedMimeType,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type { CreateRoutesArgs } from '../routes.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { findRealm } from '../lib/realm-routing.ts';
import { secureSessionClient } from '../lib/secure-session.ts';
import {
  CONNECT_REFUSAL_TITLES,
  connectPermission,
  connectSite,
  issueConnectCode,
  type ConnectSite,
} from '../lib/connect-sessions.ts';
import { readConnectEnabled } from '../lib/boxel-connect.ts';
import { setContextResponse } from '../middleware/index.ts';

const log = logger('realm-server:connect');

const MAX_BODY_LENGTH = 16 * 1024;

// How many codes one visitor may be issued for one site.
const CONNECT_CODE_LIMIT = { burst: 10, refillPerMinute: 5 };

// The path a site's host page answers a connect code on.
export const CONNECT_RETURN_PATH = '/_boxel-connect/return';

type Handler = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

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

// Answered only while Connect is on (404 otherwise), only from the secure
// origin, and only for the secure window's live session: the same credential
// the secure origin calls every other realm-server route with.
function connectHandler(
  args: CreateRoutesArgs,
  fn: (
    ctxt: Koa.Context,
    user: string,
    body: Record<string, unknown>,
  ) => Promise<void>,
): Handler {
  return async function (ctxt: Koa.Context) {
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
      let token = ctxt.state.token as RealmServerTokenClaim | undefined;
      if (
        !token?.user ||
        (await secureSessionClient(args.dbAdapter, token)) !== 'window'
      ) {
        throw new ConnectError(401, 'signed-out', 'this session is signed out');
      }
      await fn(ctxt, token.user, await readBody(ctxt));
    } catch (e: any) {
      if (e instanceof ConnectError) {
        await sendJSON(ctxt, e.status, {
          errors: [
            { status: String(e.status), code: e.code, title: e.message },
          ],
        });
        return;
      }
      log.error(
        `${ctxt.method} ${ctxt.path} failed: ${e?.name ?? 'Error'}: ${e?.message ?? e}`,
      );
      await sendJSON(ctxt, 500, {
        errors: [{ status: '500', title: 'Internal server error' }],
      });
    }
  };
}

async function siteOf(
  args: CreateRoutesArgs,
  body: Record<string, unknown>,
): Promise<ConnectSite> {
  let page: URL;
  try {
    page = new URL(textOf(body, 'site')!);
  } catch (e) {
    if (e instanceof ConnectError) {
      throw e;
    }
    throw new ConnectError(400, 'bad-request', 'site is an absolute URL');
  }
  let site = await connectSite(args.dbAdapter, page);
  if ('refused' in site) {
    throw new ConnectError(
      403,
      site.refused,
      CONNECT_REFUSAL_TITLES[site.refused],
    );
  }
  return site.ok;
}

// POST /_connect-preview `{ site }`: what the consent page shows before the
// visitor allows a site to connect (ADR 052): the site's origin, and the one
// workspace it would reach, with what the visitor may do there.
export function handleConnectPreview(args: CreateRoutesArgs): Handler {
  return connectHandler(args, async (ctxt, user, body) => {
    let site = await siteOf(args, body);
    let { dbAdapter, realms, reconciler } = args;
    let served = await findRealm(new URL(site.realmURL), {
      realms,
      reconciler,
      dbAdapter,
    });
    let realm = await served?.mount();
    let info = realm ? await realm.getRealmInfo() : undefined;
    await sendJSON(ctxt, 200, {
      origin: site.origin,
      workspaces: [
        {
          url: site.realmURL,
          name: info?.name ?? site.realmURL,
          iconURL: info?.iconURL ?? null,
          permission: await connectPermission(
            dbAdapter,
            site.realmURL,
            user,
            args.matrixClient.serverName,
          ),
        },
      ],
    });
  });
}

// POST /_connect-code `{ site, deviceId, deviceLabel?, nonceHash }`: the
// visitor allowed the site. Records the connection and answers the
// single-use code, in the URL the secure origin sends the visitor back to.
export function handleConnectCode(
  args: CreateRoutesArgs,
  rateLimitStore: RateLimitStore = new DBRateLimitStore(args.dbAdapter),
): Handler {
  return connectHandler(args, async (ctxt, user, body) => {
    let site = await siteOf(args, body);
    let deviceId = textOf(body, 'deviceId')!;
    let deviceLabel = textOf(body, 'deviceLabel', { optional: true });
    let nonceHash = textOf(body, 'nonceHash')!;
    let outcome = await rateLimitStore.take(
      counterKey('connect-code', user, site.origin),
      CONNECT_CODE_LIMIT,
    );
    if (!outcome.admitted) {
      if (isRateLimitUnavailable(outcome)) {
        throw new ConnectError(503, 'unavailable', 'try again shortly');
      }
      ctxt.set('Retry-After', String(outcome.retryAfterSeconds));
      throw new ConnectError(429, 'too-many-requests', 'too many requests');
    }
    let code = await issueConnectCode(args.dbAdapter, {
      user,
      site,
      deviceId,
      deviceLabel,
      nonceHash,
    });
    if (!code) {
      throw new ConnectError(
        403,
        'connect-off',
        CONNECT_REFUSAL_TITLES['connect-off'],
      );
    }
    await sendJSON(ctxt, 200, {
      code,
      returnURL: `${site.origin}${CONNECT_RETURN_PATH}#code=${encodeURIComponent(code)}`,
    });
  });
}
