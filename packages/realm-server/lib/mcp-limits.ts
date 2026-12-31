// The rate buckets of a call through `/mcp`, keyed by the caller's OAuth
// grant and counted in the database, so one connection can't call faster
// than its buckets refill, whichever replica answers.
//
// Each tool call takes one token from the connection's `call` bucket before
// its tool runs: the handler takes it through the `takeCall` the realm
// server mounts it with (`mcpCallTaker`), so a call is counted once however
// many procedures it runs, and whether or not Clear admits them. Each
// procedure a tool runs is then held to the Limits step (ADR 055 §1.5) once
// Clear admits it and before its input is decoded, on the realm server's
// procedures and a realm's alike: it takes the bucket its descriptor names
// for the prerender pool (`limits.bucket`), and sheds a search under load,
// as the route's adapter does (`realm-procedures/limits.ts`).
//
// The bucket sizes are the handler's `Limits.rate`, one configuration with
// its size and time limits (`@cardstack/mcp-server/src/limits`). Each
// refusal, and each call that takes from a bucket for the prerender pool, is
// logged on `boxel:mcp` (`mcp-telemetry.ts`).

import {
  counterKey,
  isRateLimitUnavailable,
  type RateLimitStore,
} from '@cardstack/runtime-common';
import type {
  BaseClearance,
  BaseDescriptor,
  LimitsStep,
  RateBucket,
  WorkBucket,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { Limits } from '@cardstack/mcp-server/src/types';
import { overloadedRefusal } from '../realm-procedures/limits.ts';
import {
  admitSearch,
  beginSearchRequest,
  type SearchRequest,
} from '../search-inflight.ts';
import {
  logPrerenderPoolUse,
  logRateLimitRefusal,
  type RealmServerMcpCaller,
} from './mcp-telemetry.ts';

// What `/mcp`'s calls are limited by, from the handler's `Limits`: each
// bucket's size, and the store the buckets are counted in, shared by every
// replica through the database; and the size of a result, which bounds how
// much of a file a read takes when it names no `maxBytes`.
export interface McpLimits {
  rate: Limits['rate'];
  resultBytes: Limits['resultBytes'];
  store: RateLimitStore;
}

// The limits of one `RealmAccess` call: `step`, which its runner hands
// `execute` for each procedure the call runs (with `take`, for a bucket the
// work learns it needs), and what the step holds for the call. A search
// holds its slot of the admission gate, and is counted as
// a search in flight, until the call ends: a search computes after
// `execute` answers, so the call ends it with `release`, once, whatever
// happened. `attribute` names the realms a search reads, for the link-shape
// policy, as the route's search does.
export interface McpCallLimits {
  step: LimitsStep<BaseClearance, BaseDescriptor>;
  attribute(realms: Iterable<string>): void;
  release(): void;
}

export function mcpCallLimits(
  caller: RealmServerMcpCaller,
  limits: McpLimits,
): McpCallLimits {
  let releaseSlot: (() => void) | undefined;
  let searchRequest: SearchRequest | undefined;
  let step: LimitsStep<BaseClearance, BaseDescriptor> = Object.assign(
    async (clearance: BaseClearance, descriptor: BaseDescriptor) => {
      let bucket = descriptor.limits?.bucket;
      if (bucket) {
        let refused = await takeMcpBucket(caller, limits, clearance, bucket);
        if (refused) {
          return refused;
        }
      }
      if (descriptor.limits?.shed !== 'search') {
        return undefined;
      }
      let admitted = await admitSearch();
      if (!admitted) {
        return overloadedRefusal(clearance);
      }
      releaseSlot?.();
      releaseSlot = admitted;
      searchRequest?.end();
      searchRequest = beginSearchRequest();
      return undefined;
    },
    {
      take: (bucket: WorkBucket, clearance: BaseClearance) =>
        takeMcpBucket(caller, limits, clearance, bucket),
    },
  );
  return {
    step,
    attribute(realms) {
      searchRequest?.attribute(realms);
    },
    release() {
      releaseSlot?.();
      releaseSlot = undefined;
      searchRequest?.end();
      searchRequest = undefined;
    },
  };
}

// Takes one token from the caller's bucket: refused `rate-limited` when the
// bucket is empty, saying when it may call again, or `count-unavailable` when
// the store can't be read, so a call is never made uncounted. A token taken
// for the prerender pool is logged as its use. The handler takes `call`
// before any procedure runs, with no clearance yet, so its refusal names the
// caller's requester; the step takes the bucket a procedure's descriptor
// names, and the work a bucket only it can tell it needs (`definition-miss`,
// once it finds the definition isn't cached) through the step's `take`, each
// under the call's clearance.
export async function takeMcpBucket(
  caller: RealmServerMcpCaller,
  { rate, store }: McpLimits,
  clearance: BaseClearance | undefined,
  bucket: RateBucket,
): Promise<Refusal | undefined> {
  let taken = await store.take(
    counterKey('mcp-rate', caller.oauthCaller.grantId, bucket),
    rate[bucket],
  );
  if (taken.admitted) {
    if (bucket !== 'call' && bucket !== 'create-workspace') {
      logPrerenderPoolUse(caller, bucket);
    }
    return undefined;
  }
  let refusal = {
    refusal: true as const,
    kind: 'final' as const,
    requester: clearance?.requester ?? caller.requester,
    ...(clearance?.effectiveUser
      ? { effectiveUser: clearance.effectiveUser }
      : {}),
  };
  if (isRateLimitUnavailable(taken)) {
    logRateLimitRefusal(caller, bucket, { unavailable: true });
    return {
      ...refusal,
      reason: { code: 'count-unavailable' },
      message: `This connection's ${BUCKET_WORDING[bucket]} could not be counted, so this one was not made.`,
    };
  }
  let { retryAfterSeconds } = taken;
  logRateLimitRefusal(caller, bucket, { retryAfterSeconds });
  return {
    ...refusal,
    reason: { code: 'rate-limited', retryAfterSeconds },
    message: `This connection has made more ${BUCKET_WORDING[bucket]} than its limit allows for now.`,
  };
}

// What a bucket counts, in the words a refusal uses.
const BUCKET_WORDING: Record<RateBucket, string> = {
  call: 'calls',
  capture: 'renders of cards and files',
  'prerender-module': 'module renders',
  'definition-miss': 'definition loads',
  'create-workspace': 'new workspaces',
};
