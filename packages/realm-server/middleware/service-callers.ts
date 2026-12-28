// Identify for the realm server's service routes: each service verifies its
// own credential here, answers one that fails to verify as the route always
// has (ADR 056 §1.5 lets the middleware that verifies a credential answer
// it), and otherwise identifies the caller as the service it is
// (`ServiceRequester`), which the realm server's Clear admits only on a
// route that names that service. The operator token's Identify is
// `operatorAuthorization` (`middleware/index.ts`).
//
// Three services sign the body of their request, so their Identify reads the
// body with `readRequestText`, which keeps it on the context whatever its
// content type, to check the signature; the codec's `fetchRequestFromContext`
// then reads that kept body rather than the consumed stream.

import type Koa from 'koa';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  logger,
  param,
  query,
  type DBAdapter,
} from '@cardstack/runtime-common';
import { AuthenticationError } from '@cardstack/runtime-common/router';
import {
  verifyWorkerRequest,
  WORKER_REQUEST_SIGNATURE_HEADER,
  WORKER_REQUEST_TIMESTAMP_HEADER,
} from '@cardstack/runtime-common/worker-request';
import { refusedStripeDelivery } from '@cardstack/billing/stripe-webhook-handlers';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  INCOMING_WEBHOOK_SECRET_COLUMNS,
  readIncomingWebhookSecret,
  type IncomingWebhookSecretRow,
} from '../lib/incoming-webhook-secrets.ts';
import { tagGuard } from '../lib/route-guards.ts';
import { requesterFromSessionClaim } from '../realm-procedures/requester.ts';
import { retrieveUserSessionClaim } from '../utils/jwt.ts';
import { isAuthorizedToViewMonitoring } from '../utils/monitoring.ts';
import {
  fetchRequestFromContext,
  readRequestText,
  sendResponseForError,
  sendResponseForNotFound,
  sendResponseForSystemError,
  sendResponseForUnauthorizedRequest,
  setContextResponse,
  setRequester,
  sharedSecretAuthorization,
} from './index.ts';

type Middleware = (ctxt: Koa.Context, next: Koa.Next) => Promise<void>;

// The monitor, with the monitoring token derived from the realm server's
// secret seed (`utils/monitoring.ts`). Any other request is refused with a
// plain-text 401.
export function monitoringAuthorization(
  realmServerSecretSeed: string,
): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    if (
      !(await isAuthorizedToViewMonitoring(ctxt.request, realmServerSecretSeed))
    ) {
      await setContextResponse(
        ctxt,
        new Response('Unauthorized', { status: 401 }),
      );
      return;
    }
    setRequester(ctxt, { kind: 'service', service: 'monitoring' });
    await next();
  };
  return tagGuard(guard, { guard: 'monitoringAuthorization' });
}

// The deploy, which sends the realm server's secret seed as the whole
// `Authorization` header once the service is stable.
export function deployAuthorization(realmServerSecretSeed: string): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    if (ctxt.request.headers.authorization !== realmServerSecretSeed) {
      await sendResponseForUnauthorizedRequest(ctxt, 'Unauthorized');
      return;
    }
    setRequester(ctxt, { kind: 'service', service: 'deploy' });
    await next();
  };
  return tagGuard(guard, { guard: 'deployAuthorization' });
}

// The homeserver's Boxel modules, as Identify names them.
export const HOMESERVER: ServiceRequester = {
  kind: 'service',
  service: 'homeserver',
};

// The homeserver's Boxel modules, with the Matrix module secret as
// `Authorization: Bearer <secret>` (ADR 011 §1.6). Any other request is
// refused as `sharedSecretAuthorization` refuses it. Without a configured
// secret nothing can authenticate as the homeserver, so the route is off and
// answers 503 with `unconfigured`, which the modules read as a denial.
export function homeserverAuthorization(
  secret: string | undefined,
  unconfigured: string,
): Middleware {
  let authorization = secret ? sharedSecretAuthorization(secret) : undefined;
  let guard: Middleware = async (ctxt, next) => {
    if (!authorization) {
      await sendResponseForError(
        ctxt,
        503,
        'Service Unavailable',
        unconfigured,
      );
      return;
    }
    await authorization(ctxt, async () => {
      setRequester(ctxt, HOMESERVER);
      await next();
    });
  };
  return tagGuard(guard, { guard: 'homeserverAuthorization' });
}

const workerRequestLog = logger('realm:worker-request');

// A worker container, which signs with the secret it shares with the realm
// server: an HMAC over the body and a timestamp, under the realm secret seed
// (`runtime-common/worker-request.ts`). It may send its request through the
// worker manager or itself.
export function workerRequestAuthorization(
  realmSecretSeed: string,
): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    let auth = verifyWorkerRequest({
      secret: realmSecretSeed,
      timestamp: ctxt.get(WORKER_REQUEST_TIMESTAMP_HEADER),
      signature: ctxt.get(WORKER_REQUEST_SIGNATURE_HEADER),
      rawBody: await readRequestText(ctxt),
      now: Date.now(),
    });
    if (!auth.ok) {
      workerRequestLog.warn(`worker-request rejected: ${auth.reason}`);
      await sendResponseForUnauthorizedRequest(ctxt, auth.reason);
      return;
    }
    setRequester(ctxt, { kind: 'worker' });
    await next();
  };
  return tagGuard(guard, { guard: 'workerRequestAuthorization' });
}

// Stripe, delivering a webhook event: its signature over the body, under the
// webhook secret (`@cardstack/billing`). A delivery it refuses is answered
// with the billing package's own 400.
export function stripeAuthorization(): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    await readRequestText(ctxt);
    let refused = await refusedStripeDelivery(
      await fetchRequestFromContext(ctxt),
    );
    if (refused) {
      await setContextResponse(ctxt, refused);
      return;
    }
    setRequester(ctxt, { kind: 'service', service: 'stripe' });
    await next();
  };
  return tagGuard(guard, { guard: 'stripeAuthorization' });
}

// The sender of a delivery to an incoming webhook: its signature over the
// body, by the signing secret of the webhook the path names, in the way the
// webhook's verification config says. An unknown path is refused 404, a
// signature that doesn't verify 401, and a webhook that can't be read or
// checked 500.
export function incomingWebhookAuthorization(dbAdapter: DBAdapter): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    let webhookPath = ctxt.params?.webhookPath as string | undefined;
    if (!webhookPath) {
      await sendResponseForNotFound(ctxt, 'webhook not found');
      return;
    }
    let rows;
    try {
      rows = await query(dbAdapter, [
        `SELECT id, username, webhook_path, verification_type, verification_config, ${INCOMING_WEBHOOK_SECRET_COLUMNS}`,
        `FROM incoming_webhooks WHERE webhook_path = `,
        param(webhookPath),
        ` LIMIT 1`,
      ]);
    } catch (_error) {
      await sendResponseForSystemError(ctxt, 'failed to lookup webhook');
      return;
    }
    if (rows.length === 0) {
      await sendResponseForNotFound(ctxt, 'webhook not found');
      return;
    }
    let webhook = rows[0];
    // Both reads are needed. `readRequestText` keeps the body on the context
    // whatever its content type, so the codec reads the same body later;
    // without it an `application/octet-stream` delivery's body is the live
    // stream, which this read consumes and leaves the codec empty. Reading it
    // back as `Request.text()` strips a leading byte-order mark, which the
    // signature is checked without.
    await readRequestText(ctxt);
    let body = await (await fetchRequestFromContext(ctxt)).text();
    let verified: boolean;
    try {
      verified = verifyWebhookSignature(
        webhook.verification_type as string,
        webhook.verification_config as Record<string, string>,
        readIncomingWebhookSecret(
          webhook as unknown as IncomingWebhookSecretRow,
        ),
        body,
        ctxt.req.headers,
      );
    } catch (_error) {
      await sendResponseForSystemError(ctxt, 'signature verification failed');
      return;
    }
    if (!verified) {
      await setContextResponse(
        ctxt,
        new Response(
          JSON.stringify({ errors: [{ detail: 'Invalid webhook signature' }] }),
          {
            status: 401,
            headers: { 'content-type': 'application/vnd.api+json' },
          },
        ),
      );
      return;
    }
    setRequester(ctxt, {
      kind: 'service',
      service: 'webhook',
      webhook: {
        id: webhook.id as string,
        path: webhook.webhook_path as string,
        owner: webhook.username as string,
      },
    });
    await next();
  };
  return tagGuard(guard, { guard: 'incomingWebhookAuthorization' });
}

function verifyWebhookSignature(
  verificationType: string,
  verificationConfig: Record<string, string>,
  signingSecret: string,
  body: string,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  switch (verificationType) {
    case 'HMAC_SHA256_HEADER':
      return verifyHmacSha256Header(
        verificationConfig,
        signingSecret,
        body,
        headers,
      );
    default:
      throw new Error(`Unsupported verification type: ${verificationType}`);
  }
}

function verifyHmacSha256Header(
  config: Record<string, string>,
  signingSecret: string,
  body: string,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  let headerName = config.header; // e.g. 'X-Hub-Signature-256'
  let providedSignature = headers[headerName.toLowerCase()]; // Node.js normalizes incoming header names to lowercase
  if (typeof providedSignature !== 'string') {
    return false;
  }

  // GitHub sends "sha256=<hex>", so strip prefix if present
  let signatureValue = providedSignature;
  if (signatureValue.startsWith('sha256=')) {
    signatureValue = signatureValue.slice('sha256='.length);
  }

  let encoding = config.encoding as 'hex' | 'base64';
  let computedHmac = createHmac('sha256', signingSecret)
    .update(body, 'utf8')
    .digest(encoding);

  // Use timing-safe comparison to prevent timing attacks
  try {
    let providedBuffer = Buffer.from(signatureValue, encoding);
    let computedBuffer = Buffer.from(computedHmac, encoding);
    if (providedBuffer.length !== computedBuffer.length) {
      return false;
    }
    return timingSafeEqual(providedBuffer, computedBuffer);
  } catch {
    return false;
  }
}

const telemetryLog = logger('realm-server');

// Identify for a client telemetry beacon, which anyone may send: a beacon
// with a realm-server session the server honours is its user's, and any
// other beacon is from nobody, never refused for its credential. A session
// that can't be checked (the database can't be read) drops the
// beacon, as every failure of the route does: telemetry is never answered
// with an error the client would retry.
export function identifiesTelemetrySender({
  realmSecretSeed,
  dbAdapter,
}: {
  realmSecretSeed: string;
  dbAdapter: DBAdapter;
}): Middleware {
  let guard: Middleware = async (ctxt, next) => {
    let authorization = ctxt.req.headers['authorization'];
    let user;
    if (authorization) {
      try {
        let claim = await retrieveUserSessionClaim(
          authorization,
          realmSecretSeed,
          dbAdapter,
        );
        user = requesterFromSessionClaim(claim);
      } catch (e) {
        if (!(e instanceof AuthenticationError)) {
          telemetryLog.error(
            `Error handling client telemetry: ${(e as Error).message}`,
          );
          await setContextResponse(ctxt, new Response(null, { status: 204 }));
          return;
        }
      }
    }
    setRequester(ctxt, user ?? { kind: 'anonymous' });
    await next();
  };
  return tagGuard(guard, { guard: 'identifiesTelemetrySender' });
}
