// The limit on new OAuth clients, which open registration needs because it
// requires no sign-in (ADR 021 §1.4). Dynamic registration and client ID
// metadata document downloads share it, since each makes a new client: every
// registration attempt counts, and every document downloaded for a client ID
// the process hasn't accepted before (`client-metadata-document.ts`). A refused
// attempt counts too, so the checks can't be probed for free.
//
// It is a caller limit (`caller-limit.ts`): per address, per network and
// overall. The overall bucket is a ceiling on how many clients can be stored,
// sized from storage rather than traffic, so only registration takes from it.
// A document client is never stored, and a flood of downloads from many
// networks would otherwise empty it, refusing every registration and every
// first connection of a document client, for everyone. Downloads share each
// caller's address and network buckets with registration.

import {
  CallerLimitAlert,
  parseCallerLimit,
  takeFromCallerLimit,
  type CallerLimit,
  type CallerLimitOutcome,
  type OperatorAlertOptions,
} from './caller-limit.ts';
import type { RateLimitStore } from '@cardstack/runtime-common';

export const OAUTH_CLIENT_RATE_LIMIT_VAR = 'BOXEL_OAUTH_CLIENT_RATE_LIMIT';

export type NewClientLimit = CallerLimit;

export const DEFAULT_NEW_CLIENT_LIMIT: NewClientLimit = Object.freeze({
  perAddress: Object.freeze({ requests: 20, windowSeconds: 3600 }),
  perNetwork: Object.freeze({ requests: 100, windowSeconds: 3600 }),
  overall: Object.freeze({ requests: 2000, windowSeconds: 3600 }),
  alertAfter: 500,
});

// `parseCallerLimit`, with this limit's defaults for any part left out.
export function parseNewClientLimit(spec: string): NewClientLimit | undefined {
  return parseCallerLimit(spec, DEFAULT_NEW_CLIENT_LIMIT);
}

export type NewClientOutcome = CallerLimitOutcome;

// Takes one new client from the caller's address, network and overall
// buckets, in that order. `address` is the `CLIENT_IP_HEADER` value.
export function takeNewClient(
  store: RateLimitStore,
  address: string | undefined,
  limit: NewClientLimit,
): Promise<NewClientOutcome> {
  return takeFromCallerLimit(store, 'oauth-new-client', address, limit);
}

// Takes one document download from the caller's address and network buckets,
// the ones registration takes from too, and none from the overall bucket.
export function takeNewClientDownload(
  store: RateLimitStore,
  address: string | undefined,
  limit: NewClientLimit,
): Promise<NewClientOutcome> {
  return takeFromCallerLimit(store, 'oauth-new-client', address, limit, {
    overall: false,
  });
}

export class NewClientAlert extends CallerLimitAlert {
  constructor(limit: NewClientLimit, options: OperatorAlertOptions = {}) {
    super(
      limit,
      'new-clients',
      ({ overall, alertAfter }) =>
        `more than ${alertAfter} new OAuth clients within ${overall.windowSeconds} seconds; ` +
        `registration is refused for everyone at ${overall.requests}`,
      options,
    );
  }
}
