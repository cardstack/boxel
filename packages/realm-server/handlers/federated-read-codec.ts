import type Koa from 'koa';
import {
  sanitizeConsumingRealmHeader,
  X_BOXEL_CONSUMING_REALM_HEADER,
} from '@cardstack/runtime-common';
import { federatedRealmsOf } from '../middleware/identify-federated-caller.ts';
import type { Target } from '../realm-procedures/clearance.ts';
import type { FederatedReadInput } from '../realm-procedures/procedures/federated-reads.ts';

// What the federated reads' codecs share (`handle-realm-info.ts`,
// `handle-realm-index-counts.ts`, `handle-federated-types.ts`).

// The realms the request names, each registered, which
// `identifyFederatedCaller` read before it verified the credential.
export function federatedRealmsTarget(ctxt: Koa.Context): Target {
  return { kind: 'realms', realms: federatedRealmsOf(ctxt) };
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
