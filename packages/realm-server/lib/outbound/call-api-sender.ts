import {
  logger,
  RealmPaths,
  sameResourceIn,
  type CallApiResponse,
  type RealmResourceIdentifier,
  type DBAdapter,
} from '@cardstack/runtime-common';
import {
  OperationFailure,
  type CallApiCredential,
  type CallApiGrantUse,
  type CallApiReadinessLookup,
  type CallApiRequest,
  type CallApiSender,
  type CallApiSendOptions,
  type CallApiSlotLookup,
  type KeyReadiness,
} from '@cardstack/runtime-common/card-operations';
import type { PublishedFrom } from '../published-realm.ts';
import { automationAdmission, fillSlots } from '../key-bindings.ts';
import { checkAutomationKeyApprovals } from '../automation-key-approvals.ts';
import { automationCredentialNotices } from '../automation-credential-notices.ts';
import {
  tellKeyApprovalNoticesChanged,
  writeKeyApprovalNoticesIn,
} from '../automation-key-approval-notices.ts';
import {
  clearGrantRejection,
  credentialRejected,
  DEFAULT_PROBE_INTERVAL_MS,
  emitKeyGrantEvent,
  hostOf,
  markGrantRejected,
  recordVendorForbidden,
} from '../key-grant-rejection.ts';
import { keyReadiness } from '../key-readiness.ts';
import { recordKeyUses } from '../key-uses.ts';
import { secretsKeyring } from '../secrets-at-rest/index.ts';
import {
  OutboundRefusedError,
  OutboundResponseTooLargeError,
  OutboundTimeoutError,
  describeOutboundError,
  outboundFetch,
  recordedURL,
  sendContext,
} from './client.ts';
import { CredentialScrubber } from './scrubber.ts';
import { tokenEndpointAt } from './token-endpoints.ts';
import { isOpenRouterBatchURL } from '../openrouter-batches.ts';
import { scrubError } from './scrub-error.ts';
import {
  CdpAuthError,
  isCdpAllowedDestination,
  mintCdpApiJwt,
  mintCdpWalletAuthJwt,
} from './cdp-auth.ts';

const log = logger('call-api');

// The response headers a `callApi` hands back to the card. Each describes the
// body, how long it may be kept, or how the vendor asks to be called again;
// none describes the vendor's infrastructure or carries a session. Anything
// else — `set-cookie` above all — stays on the server.
const SAFE_RESPONSE_HEADERS = new Set([
  'cache-control',
  'content-disposition',
  'content-language',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'link',
  'location',
  'retry-after',
  'www-authenticate',
]);

// The rate-limit headers vendors send, under both the standard names and the
// `x-` spellings most of them still use.
const RATE_LIMIT_HEADER = /^(x-)?ratelimit(-|$)/;

export function safeResponseHeaders(headers: Headers): Record<string, string> {
  let safe: Record<string, string> = {};
  for (let [name, value] of headers) {
    let lower = name.toLowerCase();
    if (SAFE_RESPONSE_HEADERS.has(lower) || RATE_LIMIT_HEADER.test(lower)) {
      safe[lower] = value;
    }
  }
  return safe;
}

// Fills a `callApi` request's slots from the bindings approved for it, and
// sends it through the guarded outbound client. Answers, too, whether those
// bindings would fill it for a card's caller (`key-readiness.ts`).
//
// Each slot is filled from its binding's grant (`lib/key-bindings.ts`), and
// nothing is filled for a slot no binding serves. The request arrives as declared, every credential slot still a token, and
// that is the request the guard checks and every record describes. The
// credentials are filled in by the client after its destination check, are
// registered with the scrubber first so the vendor cannot echo them back, and
// are never carried across a redirect to another origin.
//
// Whatever the vendor answers is the answer: a 404 or a 500 is a response the
// card reads. Only a refusal by the guard, a timeout, or a send that broke
// before any response arrived is a refusal of the operation — and a 401 to a
// request that carried a credential, which rejects the grants it was sent
// under and is refused `credential-rejected` (see `key-grant-rejection.ts`).
//
// A request addressed to one of the platform's token endpoints is refused
// before anything is sent, key or no key (see `tokenEndpointAt`). So is one
// addressed to OpenRouter's batch API: a batch submit answers with no cost
// and a batch can't be canceled, so a batch sent from here would be paid for
// by whichever key it carried and recorded nowhere, and the settle job, which
// lists every batch in the platform's OpenRouter workspace, would report it
// as unbilled. A script batches its AI requests through batched AI
// (`/_ai-batches`), which records and bills each batch.
//
// Each use of a share or key is recorded against it (`lib/key-uses.ts`): a
// refusal raised while filling by `fill`, everything after by `recordUse`.
//
// A published realm's sender (`publishedFrom`) reads the bindings of the realm
// it was published from: see `onSource`.
export function createCallApiSender(
  dbAdapter: DBAdapter,
  {
    // How long a grant the vendor rejected waits between probes.
    probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS,
    publishedFrom,
  }: { probeIntervalMs?: number; publishedFrom?: PublishedFrom } = {},
): CallApiSender {
  let source = publishedFrom ? onSource(publishedFrom) : undefined;
  return {
    fill: (lookup) =>
      fillSlots(dbAdapter, secretsKeyring, source?.lookup(lookup) ?? lookup, {
        probeIntervalMs,
        ...(publishedFrom ? { publishedRealmURL: publishedFrom.realmURL } : {}),
      }),
    readiness: async (lookup) => {
      let answer = await keyReadiness(
        dbAdapter,
        source?.lookup(lookup) ?? lookup,
        { probeIntervalMs },
      );
      return source ? fixableOnPublishedRealm(answer) : answer;
    },
    recordUse: (use) => recordKeyUses(dbAdapter, use),
    // A published realm runs no automation, so only a realm's own sender
    // admits one.
    ...(publishedFrom
      ? {}
      : {
          admitAutomation: (args) =>
            automationAdmission(dbAdapter, { ...args, probeIntervalMs }),
          checkAutomationKeyApprovals: (args) =>
            checkAutomationKeyApprovals(dbAdapter, {
              ...args,
              probeIntervalMs,
            }),
          automationCredentialNotices: (run) =>
            automationCredentialNotices(dbAdapter, run),
          writeKeyApprovalNoticesIn,
          tellKeyApprovalNoticesChanged,
        }),
    send: async (request, credentials, options) => {
      if (isOpenRouterBatchURL(request.url)) {
        log.warn(
          `callApi refused: ${recordedURL(request.url)} is OpenRouter's batch API, which only batched AI calls`,
        );
        throw new OperationFailure({
          status: 502,
          code: 'guard-refused',
          title: 'Destination refused',
          detail: `the request is addressed to OpenRouter's batch API, which a script reaches only through batched AI`,
          meta: { reason: 'platform-only' },
        });
      }
      if (await tokenEndpointAt(dbAdapter, request.url)) {
        log.warn(
          `callApi refused: ${recordedURL(request.url)} is one of the platform's token endpoints`,
        );
        throw new OperationFailure({
          status: 502,
          code: 'guard-refused',
          title: 'Destination refused',
          detail: `the request is addressed to a token endpoint that only the platform calls`,
          meta: { reason: 'platform-only' },
        });
      }
      let grants = grantsOf(credentials);
      let response: CallApiResponse;
      try {
        response = await sendCallApiRequest(request, credentials, options);
      } catch (error) {
        for (let grant of grants.filter(({ probe }) => probe)) {
          emitKeyGrantEvent({
            event: 'probe',
            grant: grant.id,
            host: hostOf(request.url),
            status: null,
          });
        }
        throw error;
      }
      await actOnVendorAnswer(dbAdapter, request, grants, response.status);
      return response;
    },
  };
}

// A published realm holds no share or binding of its own: its owner shares a
// key into the realm it was published from, and approves that realm's
// operations there. The copy serves the source's cards and modules at other
// URLs, so a lookup the published realm makes names its own realm, the type's
// module and the card under its own URL. Each is read at the same path in the
// source, where the bindings were approved; a module in any other realm is
// read as it is. Everything a caller is told, and every use recorded, names
// the published realm (`publishedRealmURL`), so a visitor to the site never
// learns the source's URL, and the share's usage says where it was used.
function onSource({ realmURL, sourceRealmURL }: PublishedFrom) {
  let published = new RealmPaths(new URL(realmURL));
  let source = new RealmPaths(new URL(sourceRealmURL));
  let rebase = (id: string) =>
    sameResourceIn(published, source, id as RealmResourceIdentifier) ?? id;
  return {
    lookup<T extends CallApiSlotLookup | CallApiReadinessLookup>(lookup: T): T {
      return {
        ...lookup,
        realmURL: rebase(lookup.realmURL),
        type: { ...lookup.type, module: rebase(lookup.type.module) },
        ...(lookup.instance !== undefined
          ? { instance: rebase(lookup.instance) }
          : {}),
      };
    },
  };
}

// What a card on a published realm is told. Nobody shares or approves into a
// published realm, and its copy of the source's code changes only when it is
// published again, so an answer whose fix is to connect, approve or approve
// again is one only the source's writers can act on, which a card reads as
// `needs-admin`. Every other answer is the source's.
function fixableOnPublishedRealm(
  answer: KeyReadiness | undefined,
): KeyReadiness | undefined {
  return answer === 'needs-connect' ||
    answer === 'needs-approval' ||
    answer === 'needs-reapproval'
    ? 'needs-admin'
    : answer;
}

// The grants a request's credentials were opened under, each once.
function grantsOf(credentials: CallApiCredential[]): CallApiGrantUse[] {
  let grants = new Map<string, CallApiGrantUse>();
  for (let { grant } of credentials) {
    if (grant && !grants.has(grant.id)) {
      grants.set(grant.id, grant);
    }
  }
  return [...grants.values()];
}

// What the vendor's status means for the grants the request was sent under.
// A 401 rejects every one of them: the vendor doesn't say which credential it
// refused, and each was sent to the destination it answered for. A 403 is
// recorded and changes nothing. A probe the vendor answers below 400 clears its
// grant; any other answer leaves it as it was.
async function actOnVendorAnswer(
  dbAdapter: DBAdapter,
  request: CallApiRequest,
  grants: CallApiGrantUse[],
  status: number,
): Promise<void> {
  let host = hostOf(request.url);
  emitKeyGrantEvent({ event: 'vendor-outcome', host, status });
  for (let grant of grants.filter(({ probe }) => probe)) {
    emitKeyGrantEvent({ event: 'probe', grant: grant.id, host, status });
  }
  if (grants.length === 0) {
    return;
  }
  if (status === 401) {
    // The card is told the key was rejected whether or not recording it
    // succeeds; a failure to record only means the next call reaches the
    // vendor and is refused again.
    try {
      for (let grant of grants) {
        await markGrantRejected(dbAdapter, {
          grantId: grant.id,
          realmURL: grant.realmURL,
          ...(grant.shareId ? { shareId: grant.shareId } : {}),
          copy: grant.copy,
        });
      }
    } catch (error) {
      log.error(
        `could not record the vendor's 401 for grants ${grants.map(({ id }) => id).join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw credentialRejected(undefined, grants[0].slot, grants[0].destination);
  }
  // Neither of these may cost the card the answer it already has.
  try {
    if (status === 403) {
      for (let grant of grants) {
        await recordVendorForbidden(dbAdapter, grant.id, host);
      }
    } else if (status < 400) {
      for (let grant of grants.filter(({ probe }) => probe)) {
        await clearGrantRejection(dbAdapter, grant.id);
      }
    }
  } catch (error) {
    log.error(
      `could not record the vendor's ${status} for grants ${grants.map(({ id }) => id).join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// An automation run's call reads at most `options.responseByteBudget` of
// the response, and reports what it read to `options.onResponseBytes`.
export async function sendCallApiRequest(
  request: CallApiRequest,
  credentials: CallApiCredential[],
  options: CallApiSendOptions = {},
): Promise<CallApiResponse> {
  let scrubber = new CredentialScrubber();
  for (let { value, raw } of credentials) {
    scrubber.register(value);
    if (raw !== undefined) {
      scrubber.register(raw);
    }
  }
  let slotByToken = new Map(request.slots.map((slot) => [slot.token, slot]));
  let hasCdpJwtTransform = credentials.some((cred) => {
    let t = slotByToken.get(cred.token)?.transform;
    return t === 'cdpJwt' || t === 'cdpWalletAuth';
  });

  // Resolve any non-CDP-JWT static substitutions inside a copy of the body so
  // `X-Wallet-Auth`'s `reqHash` matches the exact wire body (for example, when
  // `paymasterUrl` inside the JSON body carries a `{{apiKey:cdpRpc}}` slot).
  let effectiveBodyForHash = request.body;
  if (hasCdpJwtTransform && effectiveBodyForHash !== undefined) {
    for (let cred of credentials) {
      let t = slotByToken.get(cred.token)?.transform;
      if (t !== 'cdpJwt' && t !== 'cdpWalletAuth') {
        let escaped = JSON.stringify(cred.value).slice(1, -1);
        effectiveBodyForHash = effectiveBodyForHash.replaceAll(
          cred.token,
          escaped,
        );
      }
    }
  }

  let resolvedSubstitutions: { token: string; value: string }[] = [];
  try {
    for (let cred of credentials) {
      let transform = slotByToken.get(cred.token)?.transform;
      if (transform === 'cdpJwt' || transform === 'cdpWalletAuth') {
        if (!isCdpAllowedDestination(request.url)) {
          throw new OperationFailure({
            status: 502,
            code: 'guard-refused',
            title: 'Destination refused',
            detail: `the \`|${transform}\` credential transform is only permitted for Coinbase CDP destinations`,
            meta: { reason: 'destination' },
          });
        }
        let minted =
          transform === 'cdpJwt'
            ? mintCdpApiJwt(cred.value, {
                method: request.method,
                url: request.url,
              })
            : mintCdpWalletAuthJwt(cred.value, {
                method: request.method,
                url: request.url,
                body: effectiveBodyForHash,
              });
        scrubber.register(minted);
        resolvedSubstitutions.push({ token: cred.token, value: minted });
      } else {
        resolvedSubstitutions.push({ token: cred.token, value: cred.value });
      }
    }
  } catch (error) {
    if (error instanceof OperationFailure) {
      throw error;
    }
    scrubError(error, scrubber);
    if (error instanceof CdpAuthError) {
      throw new OperationFailure({
        status: 422,
        code: 'invalid-operation',
        title: 'Invalid CDP credential',
        detail: error.message,
      });
    }
    throw error;
  }

  let context = sendContext(undefined, request.url);
  try {
    let response = await outboundFetch({
      url: request.url,
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined
        ? {
            body: request.body,
            ...(request.bodyEncoding
              ? { bodyEncoding: request.bodyEncoding }
              : {}),
          }
        : {}),
      sizePath: 'call-api',
      ...(options.responseByteBudget !== undefined
        ? { responseByteBudget: options.responseByteBudget }
        : {}),
      destinationSetBy: 'user',
      scrubber,
      ...(resolvedSubstitutions.length > 0
        ? { substitutions: resolvedSubstitutions }
        : {}),
    });
    let text = await readCounted(response, (bytes, budgetReached) =>
      options.onResponseBytes?.(bytes, budgetReached),
    );
    return {
      status: response.status,
      headers: safeResponseHeaders(response.headers),
      body: bodyOf(text, response.headers.get('content-type')),
    };
  } catch (error) {
    if (
      error instanceof OutboundResponseTooLargeError &&
      error.measured === 'declared-length'
    ) {
      // Refused on its declared length, before any of the body was read.
      options.onResponseBytes?.(0, error.byBudget);
    }
    scrubError(error, scrubber);
    throw refusalFor(error, describeOutboundError(error, context));
  }
}

// Reads the body as text, telling `report` once how many bytes were read:
// all of them, or as many as arrived before the stream failed, whether it
// failed for its size or otherwise. A size refusal says whether it was the
// call's byte budget that refused it.
async function readCounted(
  response: Response,
  report: (bytes: number, budgetReached: boolean) => void,
): Promise<string> {
  let reader = response.body?.getReader();
  if (!reader) {
    report(0, false);
    return '';
  }
  let chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      let { done, value } = await reader.read();
      if (done || !value) {
        break;
      }
      chunks.push(value);
      bytes += value.byteLength;
    }
  } catch (error) {
    if (error instanceof OutboundResponseTooLargeError) {
      report(error.bytesRead, error.byBudget);
    } else {
      report(bytes, false);
    }
    throw error;
  }
  report(bytes, false);
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function bodyOf(text: string, contentType: string | null) {
  if (text.length === 0) {
    return null;
  }
  if (contentType && /[/+]json\b/i.test(contentType)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function refusalFor(error: unknown, described: string): OperationFailure {
  if (error instanceof OutboundRefusedError) {
    log.warn(
      `callApi stopped by the outbound guard: ${error.message} (${described})`,
    );
    return new OperationFailure({
      status: error.reason === 'forbidden-header' ? 400 : 502,
      code: 'guard-refused',
      title: 'Destination refused',
      detail: error.message,
      meta: { reason: error.reason },
    });
  }
  if (error instanceof OutboundResponseTooLargeError) {
    log.warn(
      `callApi response refused for size: ${error.message} (${described})`,
    );
    return new OperationFailure({
      status: 502,
      code: 'response-too-large',
      title: 'Response too large',
      detail: error.message,
      meta: { cap: error.cap, measured: error.measured },
    });
  }
  if (error instanceof OutboundTimeoutError) {
    log.warn(`callApi timed out: ${error.message} (${described})`);
    return new OperationFailure({
      status: 504,
      code: 'upstream-timeout',
      title: 'Upstream timeout',
      detail: error.message,
      meta: { phase: error.phase },
    });
  }
  log.error(
    `callApi send failed (${described}): ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  return new OperationFailure({
    status: 502,
    code: 'internal-error',
    title: 'Upstream failed',
    detail: `the request could not be completed: the connection to the destination failed before it answered`,
  });
}
