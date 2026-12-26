// Identify for the realm server's service routes: each service verifies its
// own credential here, answers one that fails to verify as the route always
// has (ADR 056 §1.5 lets the middleware that verifies a credential answer
// it), and otherwise identifies the caller as the service it is
// (`ServiceRequester`), which the realm server's Clear admits only on a
// route that names that service. The operator token's Identify is
// `operatorAuthorization` (`middleware/index.ts`).
//
// Two services sign the body of their request, so their Identify reads the
// body with `readRequestText`, which keeps it on the context whatever its
// content type, to check the signature; the codec's `fetchRequestFromContext`
// then reads that kept body rather than the consumed stream.

import type Koa from 'koa';
import { logger, type DBAdapter } from '@cardstack/runtime-common';
import { AuthenticationError } from '@cardstack/runtime-common/router';
import {
  verifyWorkerRequest,
  WORKER_REQUEST_SIGNATURE_HEADER,
  WORKER_REQUEST_TIMESTAMP_HEADER,
} from '@cardstack/runtime-common/worker-request';
import { refusedStripeDelivery } from '@cardstack/billing/stripe-webhook-handlers';
import type { ServiceRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { tagGuard } from '../lib/route-guards.ts';
import { requesterFromSessionClaim } from '../realm-procedures/requester.ts';
import { retrieveUserSessionClaim } from '../utils/jwt.ts';
import { isAuthorizedToViewMonitoring } from '../utils/monitoring.ts';
import {
  fetchRequestFromContext,
  readRequestText,
  sendResponseForError,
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
