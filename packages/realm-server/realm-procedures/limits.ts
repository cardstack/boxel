// The realm server's Limits steps (ADR 055 §1.5): what a call is held to once
// Clear admits it and before its input is decoded. A route's adapter
// (`serve`, `http.ts`) holds a call to `searchShedding`; `/mcp` holds it to
// its own step (`lib/mcp-limits.ts`), which also sheds searches, through
// `overloadedRefusal`, and takes the prerender pool's bucket a procedure
// names.

import type Koa from 'koa';
import type {
  BaseClearance,
  BaseDescriptor,
  LimitsStep,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import {
  admitSearchRequest,
  isGatedSearchMethod,
  logShedSearch,
  SEARCH_SHED_RETRY_AFTER_SECONDS,
  searchShedMessage,
} from '../middleware/index.ts';

// The step for a route's call: a procedure that declares it is shed under
// load (`limits.shed`) takes a slot of the search admission gate for the
// request, as the search middleware takes one for a realm's search, and
// holds it, and is counted as a search in flight, until the response ends.
// So it writes what the search handlers read of the request's slot
// (`releaseSearchAdmission`, `attributeSearchRequest`,
// `withSearchConnectionTenant`). A request whose method runs no search
// takes none. A request the gate sheds is logged as the middleware logs one
// and refused `overloaded`, answered with the middleware's 429.
export function searchShedding(
  ctxt: Koa.Context,
): LimitsStep<BaseClearance, BaseDescriptor> {
  return async (clearance, descriptor) => {
    if (descriptor.limits?.shed !== 'search' || !isGatedSearchMethod(ctxt)) {
      return undefined;
    }
    let admission = await admitSearchRequest(ctxt);
    if (admission.admitted) {
      return undefined;
    }
    if ('shedAfterMs' in admission) {
      logShedSearch(ctxt, admission.shedAfterMs);
    }
    return overloadedRefusal(clearance);
  };
}

// The refusal of a call the search admission gate shed: the server's load,
// not the caller, so it is final, and says when to try again.
export function overloadedRefusal(clearance: BaseClearance): Refusal {
  return {
    refusal: true,
    kind: 'final',
    reason: {
      code: 'overloaded',
      retryAfterSeconds: SEARCH_SHED_RETRY_AFTER_SECONDS,
    },
    requester: clearance.requester,
    ...(clearance.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
    message: searchShedMessage(),
  };
}
