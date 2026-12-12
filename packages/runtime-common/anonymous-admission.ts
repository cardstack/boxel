import {
  CLIENT_CLASS_HEADER,
  CLIENT_IP_HEADER,
  INFRA_CLIENT_CLASS,
  formatIP,
  parseIP,
  rangesContain,
  rateLimitKey,
  type AnonymousRateLimit,
} from './anonymous-access.ts';
import type {
  AnonymousRateLimiter,
  AnonymousRateOutcome,
} from './anonymous-rate-limiter.ts';
import { errorsDocument } from './card-operations/envelope.ts';
import {
  emitAnonymousRequest,
  recordSafely,
  type AnonymousRequestEvent,
} from './card-operations/telemetry.ts';
import {
  AnonymousRequest,
  type ActingUserResolver,
  type AdmittingGrant,
} from './card-operations/anonymous-request.ts';
import type { CommitBatchOptions } from './card-operations/coordinator.ts';
import type { OperationScope } from './card-operations/dispatch.ts';
import {
  blocklistCloses,
  settleGrants,
} from './card-operations/grant-expressions.ts';
import type { AnonymousOpenings } from './card-operations/policy.ts';
import {
  OperationFailure,
  type OperationError,
} from './card-operations/types.ts';
import { createResponse } from './create-response.ts';
import type { logger } from './log.ts';
import { X_BOXEL_LOGGING_CORRELATION_ID_HEADER } from './prerender-headers.ts';
import type { RequestContext } from './realm.ts';
import { SupportedMimeType } from './router.ts';
import type { ResponseWithNodeStream } from './virtual-network.ts';

// ============================================================================
// Callers who aren't signed in.
//
// A realm's policy can admit a request that authenticated nobody, through the
// grants whose `where` names such callers (`actor() == "anonymous"`), and each
// of those grants limits and blocks them by address (its `blocklist`,
// `rateLimitRequests` and `rateLimitWindowSeconds`). This is that half of the
// realm: deciding which of those grants may admit such a request to what its
// route would run, before anything about its target is resolved, and counting
// what it costs against the budget its address has through the grant that
// admitted it, once it has run.
//
// The realm hands a request here only once its ACL refused it for want of
// credentials, on a route tagged with what it would run (`AnonymousDispatch`).
// Everything else about the request is the realm's: the gate decides what a
// grant admits, exactly as it does for a signed-in caller.
// ============================================================================

// What a route would run for a caller who isn't signed in: what the realm's
// policy has to open to such callers for it to admit one there, and how it
// counts against the realm's anonymous rate limit.
export interface AnonymousDispatch {
  // The operations the route invokes, any one of which the policy has to open
  // to such callers. `any` is a route that runs whatever its request names,
  // admitted wherever the policy opens anything; `any-write`, wherever it
  // opens something in the write lane: a write, whether a base operation or
  // one a type declares, or a `callApi`, which travels as one.
  operations: readonly string[] | 'any' | 'any-write';
  // - `once-served`: one unit once the request serves what it asked for
  //   (see `AnonymousCaller.served`).
  // - `by-handler`: the handler counts what the request costs, before it does
  //   anything that cost would pay for: a capability check per pair, a write
  //   per entry once the whole batch is admitted.
  // - `never`: counts for nothing on its own.
  // Every request counted at all is turned away at admission once its
  // address has no budget left.
  counted: 'once-served' | 'by-handler' | 'never';
}

// A request the realm's policy admitted though it authenticated nobody.
export interface AnonymousCaller {
  // What the route was admitted to, or `*` for a route that runs whatever its
  // request names.
  operation: string;
  // The caller's address in canonical form, or null where the realm server
  // could not work one out (only a caller of ours can be admitted then).
  clientIP: string | null;
  // What the caller is counted under (see `rateLimitKey`).
  rateLimitKey: string | undefined;
  // The caller is one of the platform's own services: counted in telemetry,
  // never limited or blocked.
  infra: boolean;
  counted: AnonymousDispatch['counted'];
  // The grants that may admit the request (each one opening what the route
  // runs whose blocklist lets the caller's address in, and whether the
  // address has budget left through it), which of those admitted it, and who
  // its writes are made as. Only these grants are asked about it.
  request: AnonymousRequest;
  // How long the caller is told to wait, where the request was refused
  // because it couldn't be counted.
  retryAfterSeconds?: number;
  // Set where the request serves what it asked for: a card's document or
  // headers, or a file's bytes. Only such a request is counted, so a redirect
  // or a refusal costs the caller nothing whatever its status.
  served?: true;
  // What the caller is answered with in place of running the request, when
  // the realm can't count it: its address has used up the realm's limit, or
  // the count couldn't be read. Settled at admission, before anything runs.
  turnedAway?: Exclude<AnonymousCount, { kind: 'counted' }>;
}

export type { AdmittingGrant };

// What a caller's request is recorded under.
type CallerIdentity = Pick<
  AnonymousCaller,
  'operation' | 'clientIP' | 'rateLimitKey'
>;

// What came of counting an anonymous caller's invocation against its
// address's budget: counted, refused for want of budget, or not counted
// because the count couldn't be read or updated.
export type AnonymousCount =
  | { kind: 'counted' }
  | { kind: 'rate-limited'; retryAfterSeconds: number }
  | { kind: 'unavailable' };

// The card+json read: what an anonymous grant on `read` opens.
export const ANONYMOUS_CARD_READ: AnonymousDispatch = {
  operations: ['read'],
  counted: 'once-served',
};
// A search of the realm: what a `query` grant opens. It is counted once its
// grants have scoped it, whatever rows it finds.
export const ANONYMOUS_SEARCH: AnonymousDispatch = {
  operations: ['query'],
  counted: 'once-served',
};
// A file's or a card's stored bytes, module source among them: what a
// `readSource` grant opens.
export const ANONYMOUS_BYTES_READ: AnonymousDispatch = {
  operations: ['readSource'],
  counted: 'once-served',
};
// A stylesheet goes with the markup that references it, so it is served to an
// anonymous caller a policy would serve any card's markup to, and counts for
// nothing on its own: the read or search that drew the markup was counted.
export const ANONYMOUS_STYLESHEET: AnonymousDispatch = {
  operations: ['read', 'query'],
  counted: 'never',
};
// An automation's status and runs, the realm's automations, and the webhooks
// an automation may name. A caller who isn't signed in is admitted wherever
// the policy opens `read` or `query` to such callers, on any type, since a
// grant like that can serve them an automation card, by a read or in a
// search's results, whose view asks these routes. They are told only that
// they aren't a direct writer, a fixed answer that reads nothing, so it
// counts for nothing, and an address the rate limit turns away elsewhere
// gets the same answer here.
export const ANONYMOUS_AUTOMATION_VIEW: AnonymousDispatch = {
  operations: ['read', 'query'],
  counted: 'never',
};
// A capability check asks what the caller could invoke and invokes nothing, so
// it answers an anonymous caller in any realm whose policy opens anything to
// one. It is counted by the handler, one unit for each pair it asks about,
// before any is checked (see `AnonymousAdmission.count`).
export const ANONYMOUS_CAPABILITY_CHECK: AnonymousDispatch = {
  operations: 'any',
  counted: 'by-handler',
};
// A card+json write, made as the user the admitting grant names. Counted one
// unit once the write is admitted and before it is made.
export const ANONYMOUS_CARD_CREATE: AnonymousDispatch = {
  operations: ['create'],
  counted: 'by-handler',
};
export const ANONYMOUS_CARD_UPDATE: AnonymousDispatch = {
  operations: ['update'],
  counted: 'by-handler',
};
export const ANONYMOUS_CARD_DELETE: AnonymousDispatch = {
  operations: ['delete'],
  counted: 'by-handler',
};
// The write lane of a capability check from a caller whose read the realm's
// ACL allowed: the check invokes nothing, so it counts for nothing.
export const ANONYMOUS_WRITE_CHECK: AnonymousDispatch = {
  operations: 'any-write',
  counted: 'never',
};
// The operations envelope runs whatever its entries name, each judged by the
// gate on its own, so it admits a caller wherever the policy opens anything to
// one. A batch that writes is counted one unit per entry once every entry is
// admitted, and one that only reads, one unit per entry once its reads have
// run.
export const ANONYMOUS_OPERATIONS: AnonymousDispatch = {
  operations: 'any',
  counted: 'by-handler',
};

// How long a caller the realm couldn't count is told to wait.
const COUNT_UNAVAILABLE_RETRY_SECONDS = 5;

// What a realm supplies to decide about and count its callers who aren't
// signed in, bound to its own `realm.json` and policy.
export interface AnonymousAdmissionEnvironment {
  realmURL: string;
  log: ReturnType<typeof logger>;
  limiter: AnonymousRateLimiter;
  // Whether the realm names a policy at all.
  hasPolicy(): Promise<boolean>;
  // What the realm's policy opens to such callers, and through which grants.
  openedOperations(): Promise<AnonymousOpenings>;
  // The realm's `realm.json` `config`, which a grant's expressions read as
  // `realmConfig()`.
  realmConfig(): Promise<Record<string, unknown>>;
  // The limit a grant that sets none counts such callers against.
  platformLimit(): AnonymousRateLimit;
  // Who a grant's `actingUser` names for a write, and whether that user may
  // write the realm. The gate, explain and capability checks resolve acting
  // users the same way.
  actingUser: ActingUserResolver;
}

// What anonymous admission reads of a request that authenticated nobody. The
// realm's HTTP side reads it off the request before Clear, so Clear admits
// such a caller from values (ADR 056 §1.1); a handler that admits or counts
// one later reads it off the request then.
export interface AnonymousSource {
  // The request carries an `Authorization` header, so it is not a request
  // that authenticated nobody, whether or not the credential verified.
  authorization: boolean;
  // The caller's address as the realm server set it (`CLIENT_IP_HEADER`),
  // unparsed. Null where the server could not work it out.
  clientIP: string | null;
  // The request comes from the platform's own infrastructure
  // (`CLIENT_CLASS_HEADER`), which is never blocked or counted.
  infra: boolean;
  // How the realm's `anonymous-request` events name the request: its method
  // and path, and the correlation id it was logged under.
  loggedRoute: string;
  correlationId: string | null;
}

export function anonymousSourceOf(request: Request): AnonymousSource {
  return {
    authorization: request.headers.has('Authorization'),
    clientIP: request.headers.get(CLIENT_IP_HEADER),
    infra: request.headers.get(CLIENT_CLASS_HEADER) === INFRA_CLIENT_CLASS,
    loggedRoute: `${request.method} ${new URL(request.url).pathname}`,
    correlationId: request.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
  };
}

export class AnonymousAdmission {
  #env: AnonymousAdmissionEnvironment;

  constructor(env: AnonymousAdmissionEnvironment) {
    this.#env = env;
  }

  // The caller a request that authenticated nobody is, where the realm's
  // policy opens one of `dispatch`'s operations to such callers and the realm
  // doesn't refuse the caller's address: what it is admitted to, the address
  // it is counted under, and whether that address has budget left. Undefined
  // for every other request, which is refused as an unauthenticated request
  // always has been, before anything about its path is resolved: the question
  // reads the compiled policy's summary and the realm's own `realm.json`, and
  // loads no target and evaluates no predicate. A realm whose policy opens
  // nothing to such callers records nothing.
  //
  // The address is read only from the headers the realm server sets (see
  // `CLIENT_IP_HEADER`), which `source` carries. A request without one, which
  // is a request whose address the server could not work out, is refused as
  // a blocked one, unless it is from the platform's own infrastructure, which
  // is never blocked.
  async callerFor(
    source: AnonymousSource,
    dispatch: AnonymousDispatch,
  ): Promise<AnonymousCaller | undefined> {
    if (source.authorization || !(await this.#env.hasPolicy())) {
      return undefined;
    }
    let opened = await this.#env.openedOperations();
    // A route that runs whatever its request names is admitted wherever the
    // policy opens anything of that kind to such callers, and recorded as `*`.
    let wanted = dispatch.operations;
    // The write lane carries a `callApi` as well as a write.
    let inWriteLane = (grant: (typeof opened.grants)[number]) =>
      grant.anonymous!.writes || grant.anonymous!.sendsOutside === true;
    let operation =
      wanted === 'any'
        ? opened.operations.size > 0
          ? '*'
          : undefined
        : wanted === 'any-write'
          ? opened.writes.size > 0 || opened.grants.some(inWriteLane)
            ? '*'
            : undefined
          : wanted.find((name) => opened.operations.has(name));
    if (operation === undefined) {
      return undefined;
    }
    let candidates = opened.grants.filter((grant) =>
      wanted === 'any'
        ? true
        : wanted === 'any-write'
          ? inWriteLane(grant)
          : wanted.includes(grant.operation),
    );
    let address = source.clientIP ? parseIP(source.clientIP) : undefined;
    let identity: CallerIdentity = {
      operation,
      clientIP: address ? formatIP(address) : null,
      rateLimitKey: address ? rateLimitKey(address) : undefined,
    };
    let { infra } = source;
    // Each grant's blocklist and limit are settled for the request before
    // anything about its target is, so what they answer is the address's,
    // never the target's.
    let settled = await settleGrants(
      candidates,
      { realmConfig: await this.#env.realmConfig(), policy: opened.fields },
      this.#env.platformLimit(),
    );
    let grants: AdmittingGrant[] = [];
    let blockReason: AnonymousRequestEvent['blockReason'];
    for (let { grant, traffic } of settled) {
      let refusedBy: AnonymousRequestEvent['blockReason'] = infra
        ? undefined
        : blocklistCloses(traffic)
          ? 'blocklist-invalid'
          : !address
            ? 'ip-undetermined'
            : rangesContain(traffic.blocklist.ranges, address)
              ? 'blocklist'
              : undefined;
      if (refusedBy) {
        if (blockReason === undefined) {
          blockReason = refusedBy;
          if (refusedBy === 'blocklist-invalid') {
            this.#env.log.warn(
              `the blocklist of the grant at ${grant.path} of ${this.#env.realmURL}'s policy isn't a list of IP addresses and CIDR ranges${
                traffic.blocklist.failed
                  ? ` (it threw ${traffic.blocklist.failed})`
                  : ` (${traffic.blocklist.invalid.join(', ')})`
              }, so the grant admits no caller who isn't signed in until it is fixed`,
            );
          }
        }
        continue;
      }
      grants.push({
        id: grant.anonymous.id,
        path: grant.path,
        limit: traffic.limit,
      });
    }
    if (grants.length === 0) {
      this.#record(source, identity, {
        outcome: 'blocked',
        blockReason,
        ...(candidates[0] ? { grant: candidates[0].path } : {}),
      });
      return undefined;
    }
    let budget =
      infra || dispatch.counted === 'never'
        ? undefined
        : await this.#checkBudget(source, identity, grants);
    let spent = budget && 'spent' in budget ? budget.spent : new Set<string>();
    return {
      ...identity,
      infra,
      counted: dispatch.counted,
      request: new AnonymousRequest(
        this.#env.actingUser,
        grants.map((grant) =>
          spent.has(grant.id) ? { ...grant, spent: true } : grant,
        ),
      ),
      ...(budget && 'turnedAway' in budget
        ? { turnedAway: budget.turnedAway }
        : {}),
    };
  }

  // The anonymous admission of a request a caller who isn't signed in sent,
  // one for the request, which every scope it builds shares.
  anonymousRequestFor(
    requestContext: RequestContext,
  ): AnonymousRequest | undefined {
    return requestContext.anonymousCaller?.request;
  }

  // What a batch by a caller the realm admitted without a session commits
  // with: who it is made as, and its count. `cost` units are counted against
  // the caller's budget once every entry is admitted and before anything is
  // written, so a batch the gate refuses costs nothing, and one that doesn't
  // fit is refused whole. Nothing for any other caller.
  commitOptions(
    request: Request,
    requestContext: RequestContext,
    scope: OperationScope,
    cost: () => number,
  ): Pick<CommitBatchOptions, 'actingUser' | 'beforeCommit'> {
    let caller = requestContext.anonymousCaller;
    if (!caller) {
      return {};
    }
    // Counted once for the request, however many times its batch commits: a
    // write the realm commits again to reserialize what it wrote is one write.
    // A batch with nothing in it costs nothing.
    let counting: Promise<void> | undefined;
    let count = async () => {
      let units = cost();
      if (units < 1) {
        return;
      }
      let counted = await this.chargeCaller(request, caller, units, {
        actingUsers: scope.anonymousRequest.admitted,
      });
      if (counted.kind !== 'counted') {
        let refusal = anonymousCountRefusal(counted);
        caller.retryAfterSeconds = refusal.meta!.retryAfterSeconds as number;
        throw new OperationFailure(refusal);
      }
    };
    return {
      actingUser: () => scope.anonymousRequest.admitted[0],
      beforeCommit: () => (counting ??= count()),
    };
  }

  // The answer a caller the realm admitted without a session gets in place of
  // what it asked for, when its admission settled that it is turned away.
  turnedAway(
    requestContext: RequestContext,
  ): ResponseWithNodeStream | undefined {
    let turnedAway = requestContext.anonymousCaller?.turnedAway;
    if (!turnedAway) {
      return undefined;
    }
    return turnedAway.kind === 'rate-limited'
      ? this.#rateLimitedResponse(requestContext, turnedAway.retryAfterSeconds)
      : this.#countUnavailableResponse(requestContext);
  }

  // Counts a request the realm's policy admitted though it authenticated
  // nobody, once it has served what it asked for (see
  // `AnonymousCaller.served`), so a request no grant admits, a redirect, and a
  // target that isn't there cost the caller nothing. An address with no
  // budget left was turned away at admission, before the request ran; one
  // that spends its last unit concurrently with another request is answered
  // here in the served response's place. A caller of ours is recorded and
  // never counted.
  async charge(
    request: Request,
    requestContext: RequestContext,
    response: ResponseWithNodeStream,
  ): Promise<ResponseWithNodeStream> {
    let caller = requestContext.anonymousCaller;
    if (!caller || caller.turnedAway) {
      return response;
    }
    // A refusal raised inside a handler, such as a batch that didn't fit,
    // carries when to try again in its body; the header says the same.
    if (
      caller.retryAfterSeconds !== undefined &&
      (response.status === 429 || response.status === 503)
    ) {
      response.headers.set('Retry-After', String(caller.retryAfterSeconds));
      return response;
    }
    if (!caller.served) {
      if (response.status === 401 || request.method === 'HEAD') {
        let failures = caller.request.failures;
        this.#record(anonymousSourceOf(request), caller, {
          outcome: 'refused',
          ...(failures.length > 0 ? { actingUserFailures: [...failures] } : {}),
        });
      }
      return response;
    }
    if (caller.counted !== 'once-served') {
      return response;
    }
    let answer = await this.count(request, requestContext, 1);
    if (answer) {
      await discardBody(response);
      return answer;
    }
    return response;
  }

  // Counts `cost` invocations by a caller the realm admitted without a
  // session against its address's budget, and answers in their place when
  // they don't fit or can't be counted. A request whose cost is known before
  // it runs, such as a capability check asking about several pairs, is
  // counted here first, so one that doesn't fit runs nothing. A caller of
  // ours is recorded and never counted.
  async count(
    request: Request,
    requestContext: RequestContext,
    cost: number,
  ): Promise<ResponseWithNodeStream | undefined> {
    let caller = requestContext.anonymousCaller;
    if (!caller || cost < 1) {
      return undefined;
    }
    let counted = await this.chargeCaller(request, caller, cost);
    switch (counted.kind) {
      case 'counted':
        return undefined;
      case 'rate-limited':
        return this.#rateLimitedResponse(
          requestContext,
          counted.retryAfterSeconds,
        );
      case 'unavailable':
        return this.#countUnavailableResponse(requestContext);
    }
  }

  // Counts `cost` invocations by `caller` against the budget its address has
  // through the grant that admitted the request
  // (`AnonymousRequest.charged`), and records
  // what came of it. Where no grant has said it admitted anything, such as a
  // stylesheet drawn by markup the realm already served, that is the first
  // that could have. A caller of ours is recorded and never counted.
  async chargeCaller(
    request: Request,
    caller: AnonymousCaller,
    cost: number,
    detail: Pick<AnonymousRequestEvent, 'actingUsers'> = {},
  ): Promise<AnonymousCount> {
    let source = anonymousSourceOf(request);
    let grant = caller.request.charged!;
    if (caller.infra) {
      this.#record(source, caller, {
        outcome: 'infra',
        grant: grant.path,
        ...detail,
      });
      return { kind: 'counted' };
    }
    let outcome: AnonymousRateOutcome;
    try {
      outcome = await this.#env.limiter.charge({
        realmURL: this.#env.realmURL,
        grantId: grant.id,
        clientIP: caller.rateLimitKey!,
        limit: grant.limit,
        cost,
      });
    } catch (e: unknown) {
      this.#recordCountFailure(source, caller, e);
      return { kind: 'unavailable' };
    }
    let costDetail = cost > 1 ? { cost } : {};
    if (outcome.admitted) {
      this.#record(source, caller, {
        outcome: 'admitted',
        grant: grant.path,
        limit: { ...grant.limit },
        count: outcome.count,
        ...costDetail,
        ...detail,
      });
      return { kind: 'counted' };
    }
    this.#record(source, caller, {
      outcome: 'rate-limited',
      grant: grant.path,
      limit: { ...grant.limit },
      retryAfterSeconds: outcome.retryAfterSeconds,
      ...costDetail,
    });
    return {
      kind: 'rate-limited',
      retryAfterSeconds: outcome.retryAfterSeconds,
    };
  }

  // Which of `grants` the caller's address has used up the limit of, asked
  // before the invocation runs so that one over every limit costs the realm
  // nothing more than this question. The answer is the address's, not the
  // target's, so it says nothing about what the request names. A caller over
  // every limit is turned away, and so is one whose count can't be read,
  // rather than letting an invocation through uncounted.
  //
  // A grant whose budget is spent stays eligible while another has budget
  // left, because which grant admits a request isn't known until its target
  // is: a request only that grant would have admitted has to be answered as
  // over the limit rather than as one no grant admits (see
  // `AnonymousRequest.admitting`).
  async #checkBudget(
    source: AnonymousSource,
    caller: CallerIdentity,
    grants: readonly AdmittingGrant[],
  ): Promise<
    | { spent: ReadonlySet<string> }
    | { turnedAway: NonNullable<AnonymousCaller['turnedAway']> }
  > {
    let spent = new Set<string>();
    let retryAfterSeconds: number | undefined;
    for (let grant of grants) {
      let outcome: AnonymousRateOutcome;
      try {
        outcome = await this.#env.limiter.remaining({
          realmURL: this.#env.realmURL,
          grantId: grant.id,
          clientIP: caller.rateLimitKey!,
          limit: grant.limit,
        });
      } catch (e: unknown) {
        this.#recordCountFailure(source, caller, e);
        return { turnedAway: { kind: 'unavailable' } };
      }
      if (!outcome.admitted) {
        spent.add(grant.id);
        retryAfterSeconds = Math.min(
          retryAfterSeconds ?? Infinity,
          outcome.retryAfterSeconds,
        );
      }
    }
    if (spent.size < grants.length) {
      return { spent };
    }
    let first = grants[0];
    this.#record(source, caller, {
      outcome: 'rate-limited',
      grant: first.path,
      limit: { ...first.limit },
      retryAfterSeconds: retryAfterSeconds!,
    });
    return {
      turnedAway: {
        kind: 'rate-limited',
        retryAfterSeconds: retryAfterSeconds!,
      },
    };
  }

  #recordCountFailure(
    source: AnonymousSource,
    caller: CallerIdentity,
    e: unknown,
  ): void {
    this.#env.log.warn(
      `could not count a request to ${this.#env.realmURL} from a caller who isn't signed in, so it was turned away: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    this.#record(source, caller, { outcome: 'unavailable' });
  }

  // The answer to a request whose caller's address has used up the realm's
  // anonymous rate limit: nothing was done, and when to try again.
  #rateLimitedResponse(
    requestContext: RequestContext,
    retryAfterSeconds: number,
  ): ResponseWithNodeStream {
    return countRefusalResponse(
      requestContext,
      anonymousCountRefusal({ kind: 'rate-limited', retryAfterSeconds }),
    );
  }

  // The answer to a request from a caller who isn't signed in that the realm
  // couldn't count: nothing was done, and the caller may try again shortly.
  #countUnavailableResponse(
    requestContext: RequestContext,
  ): ResponseWithNodeStream {
    return countRefusalResponse(
      requestContext,
      anonymousCountRefusal({ kind: 'unavailable' }),
    );
  }

  #record(
    source: AnonymousSource,
    caller: CallerIdentity,
    detail: Pick<
      AnonymousRequestEvent,
      | 'outcome'
      | 'grant'
      | 'blockReason'
      | 'limit'
      | 'count'
      | 'retryAfterSeconds'
      | 'cost'
      | 'actingUsers'
      | 'actingUserFailures'
    >,
  ): void {
    recordSafely('anonymous-request', () =>
      emitAnonymousRequest({
        kind: 'anonymous-request',
        realmURL: this.#env.realmURL,
        operation: caller.operation,
        route: source.loggedRoute,
        clientIP: caller.clientIP,
        ...(caller.rateLimitKey ? { rateLimitKey: caller.rateLimitKey } : {}),
        correlationId: source.correlationId,
        ...detail,
      }),
    );
  }
}

// Marks the request as having served what its caller asked for (see
// `AnonymousCaller.served`).
export function servedAnonymous(requestContext: RequestContext): void {
  if (requestContext.anonymousCaller) {
    requestContext.anonymousCaller.served = true;
  }
}

// The refusal a caller who isn't signed in gets where their request wasn't
// counted: over the realm's limit, or the count couldn't be read. Nothing was
// done either way, and `meta.retryAfterSeconds` says when to try again.
export function anonymousCountRefusal(
  count: Exclude<AnonymousCount, { kind: 'counted' }>,
): OperationError {
  if (count.kind === 'rate-limited') {
    let { retryAfterSeconds } = count;
    return {
      status: 429,
      code: 'rate-limited',
      title: 'Too many requests',
      detail: `This address has made as many requests to this realm without signing in as it allows for now. Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`,
      meta: { retryAfterSeconds },
    };
  }
  return {
    status: 503,
    code: 'rate-limit-unavailable',
    title: 'Service unavailable',
    detail: `This realm couldn't count this request, so it wasn't carried out. Try again in ${COUNT_UNAVAILABLE_RETRY_SECONDS} seconds.`,
    meta: { retryAfterSeconds: COUNT_UNAVAILABLE_RETRY_SECONDS },
  };
}

// The answer to a request whose caller wasn't counted (see
// `anonymousCountRefusal`).
export function countRefusalResponse(
  requestContext: RequestContext,
  error: OperationError,
): ResponseWithNodeStream {
  return createResponse({
    body: JSON.stringify(errorsDocument(error), null, 2),
    init: {
      status: error.status,
      headers: {
        'content-type': SupportedMimeType.JSONAPI,
        'Retry-After': String(error.meta!.retryAfterSeconds),
        'X-Boxel-Realm-Url': requestContext.realm.url,
      },
    },
    requestContext,
  });
}

// Releases a response that is answered in place of, so a file stream it holds
// is closed rather than left open.
async function discardBody(response: ResponseWithNodeStream): Promise<void> {
  response.nodeStream?.destroy();
  await response.body?.cancel().catch(() => {});
}
