import type Koa from 'koa';
import {
  acceptedDiagnosticClaim,
  DIAGNOSTIC_SESSION_LOG_CHANNEL,
  logger,
  parseRealmsFromPayload,
  parseSearchRequestPayload,
  registeredRealmURL,
  sanitizeConsumingRealmHeader,
  SearchRequestError,
  X_BOXEL_CONSUMING_REALM_HEADER,
} from '@cardstack/runtime-common';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import { realmsNotFound } from '../lib/realm-routing.ts';
import { diagnosticSessionOf } from '../middleware/identify-federated-caller.ts';
import { fetchRequestFromContext } from '../middleware/index.ts';
import type { ClearHost } from '../realm-procedures/clear.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import { targetRefusal } from '../realm-procedures/http.ts';
import type { FederatedReadInput } from '../realm-procedures/procedures/federated-reads.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';

// What the federated routes' codecs share (`handle-search.ts`,
// `handle-realm-info.ts`, `handle-realm-index-counts.ts`,
// `handle-federated-types.ts`).

const diagnosticLog = logger(DIAGNOSTIC_SESSION_LOG_CHANNEL);
const FEDERATED_REQUEST_STATE = 'federatedRequest';

// What a federated codec's target reads: Clear's deps, and the realms this
// server serves, to find the ones the request names.
export type FederatedTargetDeps = ClearHost &
  Pick<RealmServerDeps, 'federatedRealms'>;

// What reading the target found, for the codec's input.
interface FederatedRequest {
  payload: unknown;
  realms: string[];
}

// The realms the request's payload names, each in the URL it is registered
// under, in the order named: a payload that won't parse is refused
// `invalid-input` (400), and a realm no realm of this server is registered
// under `not-found` (404), before Clear runs (ADR 056 §1.5). The payload is
// kept for the codec's input. A diagnostic session's use is logged here,
// with its mint, wherever its scope covers the realms named; which realms it
// may read is Clear's to judge, and Clear refuses the others.
export async function federatedRealmsTarget(
  ctxt: Koa.Context,
  { virtualNetwork, federatedRealms }: FederatedTargetDeps,
): Promise<Target | Refusal> {
  let payload: unknown;
  let realms: string[];
  try {
    payload = await parseSearchRequestPayload(
      await fetchRequestFromContext(ctxt),
    );
    // A realm may be named by its registered prefix or by the URL it is
    // served from; Clear and the work ask in the URL it is registered under.
    realms = parseRealmsFromPayload(payload, (realm) =>
      registeredRealmURL(virtualNetwork, realm),
    );
  } catch (e: unknown) {
    if (e instanceof SearchRequestError) {
      return targetRefusal(ctxt, { code: 'invalid-input' }, e.message);
    }
    throw e;
  }
  let unknown = await federatedRealms.unregistered(realms);
  if (unknown.length > 0) {
    return targetRefusal(ctxt, { code: 'not-found' }, realmsNotFound(unknown));
  }
  let diagnostic = diagnosticSessionOf(ctxt);
  let claim = diagnostic
    ? acceptedDiagnosticClaim(diagnostic.claims, realms)
    : undefined;
  if (diagnostic && claim) {
    diagnosticLog.info(
      `diagnostic session ${claim.id} read ${ctxt.method} ${ctxt.path} for realms ${realms.join(', ')} as ${diagnostic.user}; minted for card ${claim.card}, operator note: ${JSON.stringify(claim.note)}`,
    );
  }
  let found: FederatedRequest = { payload, realms };
  (ctxt.state as Record<string, unknown>)[FEDERATED_REQUEST_STATE] = found;
  return { kind: 'realms', realms };
}

// The payload `federatedRealmsTarget` read.
export function federatedPayloadOf(ctxt: Koa.Context): unknown {
  return federatedRequestOf(ctxt).payload;
}

// What every federated read reads of the request beside its realms.
export function federatedReadInput(ctxt: Koa.Context): FederatedReadInput {
  return {
    consumingRealm: sanitizeConsumingRealmHeader(
      ctxt.get(X_BOXEL_CONSUMING_REALM_HEADER),
    ),
  };
}

// A federated read's headers: its content type, and the realms in its answer
// anyone may read, where there are any.
export function publicReadableHeaders(
  contentType: string,
  publicReadableRealms: string[],
): Record<string, string> {
  let headers: Record<string, string> = { 'content-type': contentType };
  if (publicReadableRealms.length > 0) {
    headers['x-boxel-realms-public-readable'] = publicReadableRealms.join(',');
  }
  return headers;
}

function federatedRequestOf(ctxt: Koa.Context): FederatedRequest {
  let found = (ctxt.state as Record<string, unknown>)[
    FEDERATED_REQUEST_STATE
  ] as FederatedRequest | undefined;
  if (!found) {
    throw new Error(
      'the federated request was not read: the codec has no federatedRealmsTarget',
    );
  }
  return found;
}
