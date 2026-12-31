import {
  type Prerenderer,
  type AffinityType,
  type DefinitionIconRenderResponse,
  type ModuleRenderResponse,
  type PrerenderVisitArgs,
  type RenderVisitResponse,
  type RenderRouteOptions,
  type RunCommandResponse,
  type CapturePrerenderResponse,
  logger,
  markVisitRequestFailure,
} from '@cardstack/runtime-common';
import {
  isUndeliveredRequestError,
  PRERENDER_DISPATCH_HEADER,
  PRERENDER_DISPATCH_NONE,
  PRERENDER_JOB_ID_HEADER,
  PRERENDER_JOB_PRIORITY_HEADER,
  PRERENDER_REQUEST_ID_HEADER,
  PRERENDER_SERVER_DRAINING_STATUS_CODE,
  PRERENDER_SERVER_STATUS_DRAINING,
  PRERENDER_SERVER_STATUS_HEADER,
  commandRequestTimeoutMs,
  resolvePrerenderManagerRequestTimeoutMs,
  retryPolicyForPath,
  sanitizePrerenderJobId,
  type PrerenderEndpoint,
} from './prerender-constants.ts';
import { randomUUID } from 'crypto';
import { dispatcherForRequestTimeout } from './command-request-dispatcher.ts';

const log = logger('remote-prerenderer');
const jsonApiHeaders = {
  'Content-Type': 'application/vnd.api+json',
  Accept: 'application/vnd.api+json',
} as const;

class RetryablePrerenderError extends Error {
  status?: number;
  // Whether the manager answered without any prerender server having received
  // the request. Only such a failure is safe to retry under
  // `only-when-undelivered`.
  undelivered: boolean;
  constructor(
    message: string,
    status?: number,
    opts?: { undelivered?: boolean },
  ) {
    super(message);
    this.status = status;
    this.undelivered = opts?.undelivered ?? false;
  }
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createRemotePrerenderer(
  prerenderServerURL: string,
): Prerenderer {
  let prerenderURL = new URL(prerenderServerURL);
  const maxAttempts = Math.max(
    1,
    Number(process.env.PRERENDER_MANAGER_RETRY_ATTEMPTS ?? 12),
  );
  const baseDelayMs = Math.max(
    50,
    Number(process.env.PRERENDER_MANAGER_RETRY_DELAY_MS ?? 200),
  );
  const maxDelayMs = Math.max(
    1000,
    Number(process.env.PRERENDER_MANAGER_MAX_DELAY_MS ?? 180_000),
  );
  const requestTimeoutMs = resolvePrerenderManagerRequestTimeoutMs();

  async function requestWithRetry<T>(
    path: PrerenderEndpoint,
    type: string,
    attributes: {
      affinityType: AffinityType;
      affinityValue: string;
      realm?: string;
      url?: string;
      auth: string;
      renderOptions?: RenderRouteOptions;
      [key: string]: any;
    },
  ): Promise<T> {
    validatePrerenderAttributes(type, attributes);
    let retryPolicy = retryPolicyForPath(path);

    let endpoint = new URL(path, prerenderURL);
    // jobId is request metadata, not part of the validated body — strip
    // it out before sending so the prerender-server's payload schema
    // doesn't need to know about it. `priority` IS part of the validated
    // body (existing PagePool plumbing), so we read it without stripping
    // and additionally forward it as a header so the host's
    // `_federated-search` fetch wrapper can re-stamp it on sub-prerender
    // requests fired during render.
    let { jobId, ...attributesWithoutJobId } = attributes as Record<
      string,
      any
    >;
    let body = {
      data: {
        type,
        attributes: attributesWithoutJobId,
      },
    };
    let sanitizedJobId =
      typeof jobId === 'string' ? sanitizePrerenderJobId(jobId) : null;
    let priorityHeaderValue =
      typeof attributes.priority === 'number' &&
      Number.isSafeInteger(attributes.priority) &&
      attributes.priority >= 0
        ? String(attributes.priority)
        : null;
    // CS-10872: one correlation ID per logical client call, reused on
    // retries so operators can follow the full manager/prerender-server
    // log story for the same intent rather than hunting through N
    // disconnected attempts.
    let requestId = randomUUID();
    let affinityTag = `${attributes.affinityType}:${attributes.affinityValue}`;

    // A command given its own time limit (an automation run's) is waited on
    // that long, plus the request overhead.
    let attemptTimeoutMs = commandRequestTimeoutMs(
      requestTimeoutMs,
      attributes.timeoutMs,
    );
    let dispatcher = dispatcherForRequestTimeout(attemptTimeoutMs);
    let attempts = 0;
    let lastError: Error | undefined;
    while (attempts < maxAttempts) {
      attempts++;
      let attemptStart = Date.now();
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), attemptTimeoutMs);
        let response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            ...jsonApiHeaders,
            [PRERENDER_REQUEST_ID_HEADER]: requestId,
            ...(sanitizedJobId
              ? { [PRERENDER_JOB_ID_HEADER]: sanitizedJobId }
              : {}),
            ...(priorityHeaderValue
              ? { [PRERENDER_JOB_PRIORITY_HEADER]: priorityHeaderValue }
              : {}),
          },
          body: JSON.stringify(body),
          signal: ac.signal,
          ...(dispatcher ? { dispatcher } : {}),
        }).finally(() => {
          clearTimeout(timer);
        });

        let draining =
          response.status === PRERENDER_SERVER_DRAINING_STATUS_CODE ||
          response.headers.get(PRERENDER_SERVER_STATUS_HEADER) ===
            PRERENDER_SERVER_STATUS_DRAINING;

        let serverError =
          response.status >= 500 && response.status < 600 && !draining;
        if (!response.ok || draining) {
          let message = `Prerender request to ${endpoint.href} failed with status ${response.status}`;
          let text: string | undefined;
          try {
            text = await response.text();
          } catch (err) {
            log.error('Error reading prerender response body:', err);
          }
          if (text) {
            message += `: ${text}`;
          }
          if (response.status === 503 || draining || serverError) {
            throw new RetryablePrerenderError(message, response.status, {
              undelivered:
                response.headers.get(PRERENDER_DISPATCH_HEADER) ===
                PRERENDER_DISPATCH_NONE,
            });
          }
          throw new Error(message);
        }

        let json: any;
        try {
          json = await response.json();
        } catch (e) {
          throw new Error('Failed to parse prerender response as JSON', {
            cause: e,
          });
        }

        let attributesPayload: T | undefined = json?.data?.attributes;
        if (!attributesPayload) {
          throw new Error('Prerender response did not contain data.attributes');
        }

        return attributesPayload;
      } catch (e: any) {
        lastError = e;
        if (e?.name === 'AbortError') {
          // AbortError from request timeout—consider this a hard timeout, not a retryable deployment blip.
          // CS-10872: include the correlation ID, attempt, affinity, and
          // elapsed so operators can grep the manager/prerender-server
          // logs for the same requestId to see where the time went
          // (queue wait vs slow render).
          let elapsedMs = Date.now() - attemptStart;
          // The subject is what identifies a stall: an affinity tag names only
          // the realm, or only the user for a command, so without it every
          // request under that tag reads the same and there is no way to tell
          // which one never came back. A command request carries no url; its
          // name is the subject, and it is the command name rather than
          // `commandInput`, which is the part that would carry data.
          let subject = attributes.url
            ? ` url=${attributes.url}`
            : typeof attributes.command === 'string' && attributes.command
              ? ` command=${attributes.command}`
              : '';
          // Marked a transient request failure: the render never answered,
          // which says nothing about what it was rendering.
          throw markVisitRequestFailure(
            new Error(
              `Prerender request to ${endpoint.href} aborted after ${attemptTimeoutMs}ms ` +
                `(requestId=${requestId}, attempt=${attempts}/${maxAttempts}, ` +
                `affinity=${affinityTag}${subject}, elapsed=${elapsedMs}ms; ` +
                `grep manager/prerender-server logs for requestId=${requestId} to locate the stall)`,
            ),
          );
        }
        // Node.js fetch() wraps network errors in TypeError with the
        // underlying error (ECONNREFUSED, ECONNRESET, etc.) in e.cause.
        // Check both e.code and e.cause.code to catch these.
        let code = e?.code ?? e?.cause?.code;
        let retryableUnderAnyFailure =
          e instanceof RetryablePrerenderError ||
          code === 'ECONNREFUSED' ||
          code === 'ETIMEDOUT' ||
          code === 'ECONNRESET' ||
          (e instanceof TypeError && e.message === 'fetch failed');
        // A request that must not run twice is retried only when the failure
        // proves no prerender server received it: the manager saying it never
        // dispatched, or a connection that was never established. A timeout, a
        // reset, or a 5xx from a server that may have run the request is a
        // completed side effect whose response was lost, and repeating it
        // would perform that side effect a second time.
        let undelivered =
          e instanceof RetryablePrerenderError
            ? e.undelivered
            : isUndeliveredRequestError(e);
        let retryable =
          retryPolicy === 'only-when-undelivered'
            ? undelivered
            : retryableUnderAnyFailure;
        if (!retryable || attempts >= maxAttempts) {
          if (
            retryableUnderAnyFailure &&
            !retryable &&
            attempts < maxAttempts
          ) {
            log.warn(
              `Prerender request to ${endpoint.href} failed and is not retryable ` +
                `(requestId=${requestId}, affinity=${affinityTag}): the request may ` +
                `already have been carried out, so a retry could repeat its side ` +
                `effects: ${e.message}`,
            );
          }
          // A failure of the prerender path itself (a 5xx, a draining server,
          // a lost connection) is marked a transient request failure, so the
          // visit loops keep the row's last good content and retry it. A
          // request the path refused (a 4xx) or a response it could not read
          // is a deterministic failure and goes unmarked: recorded as the
          // row's error, it stays visible.
          throw retryableUnderAnyFailure ? markVisitRequestFailure(e) : e;
        }
        let delayMs = Math.min(
          baseDelayMs * Math.pow(2, attempts - 1),
          maxDelayMs,
        );
        log.warn(
          `Prerender request to ${endpoint.href} failed (attempt ${attempts}/${maxAttempts}), retrying in ${delayMs}ms: ${e.message}`,
        );
        await delay(delayMs);
      }
    }
    throw lastError ?? new Error('Prerender request failed');
  }

  return {
    async prerenderModule({
      realm,
      url,
      auth,
      renderOptions,
      separateTab,
      priority,
    }) {
      return await requestWithRetry<ModuleRenderResponse>(
        'prerender-module',
        'prerender-module-request',
        {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url,
          auth,
          renderOptions: renderOptions ?? {},
          ...(separateTab ? { separateTab } : {}),
          ...(priority !== undefined ? { priority } : {}),
        },
      );
    },
    async prerenderDefinitionIcon({
      realm,
      url,
      name,
      auth,
      renderOptions,
      separateTab,
      priority,
    }) {
      return await requestWithRetry<DefinitionIconRenderResponse>(
        'prerender-definition-icon',
        'prerender-definition-icon-request',
        {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url,
          name,
          auth,
          renderOptions: renderOptions ?? {},
          ...(separateTab ? { separateTab } : {}),
          ...(priority !== undefined ? { priority } : {}),
        },
      );
    },
    async prerenderVisit({
      realm,
      url,
      auth,
      visitType,
      renderOptions,
      fileData,
      types,
      cardTypes,
      batchId,
      priority,
      jobId,
      captures,
      renderScope,
      cardSource,
    }: PrerenderVisitArgs): Promise<RenderVisitResponse> {
      return await requestWithRetry<RenderVisitResponse>(
        'prerender-visit',
        'prerender-visit-request',
        {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url,
          auth,
          ...(visitType ? { visitType } : {}),
          renderOptions: renderOptions ?? {},
          ...(fileData ? { fileData } : {}),
          ...(types ? { types } : {}),
          ...(cardTypes ? { cardTypes } : {}),
          ...(batchId ? { batchId } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(jobId ? { jobId } : {}),
          ...(captures ? { captures } : {}),
          ...(renderScope ? { renderScope } : {}),
          ...(cardSource ? { cardSource } : {}),
        },
      );
    },
    async runCommand({
      userId,
      auth,
      command,
      commandInput,
      priority,
      runRealm,
      timeoutMs,
      tabWaitMs,
    }) {
      return await requestWithRetry<RunCommandResponse>(
        'run-command',
        'run-command-request',
        {
          // An automation run is routed and pooled by its realm; the
          // prerender server keys its tab by the realm and the run token's
          // identity.
          ...(runRealm
            ? { affinityType: 'realm' as const, affinityValue: runRealm }
            : { affinityType: 'user' as const, affinityValue: userId }),
          auth,
          command,
          commandInput,
          ...(priority !== undefined ? { priority } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(tabWaitMs !== undefined ? { tabWaitMs } : {}),
        },
      );
    },
    async prerenderCapture({
      realm,
      url,
      auth,
      format,
      captureSpec,
      renderOptions,
      priority,
      jobId,
    }) {
      return await requestWithRetry<CapturePrerenderResponse>(
        'prerender-capture',
        'capture-request',
        {
          affinityType: 'realm',
          affinityValue: realm,
          realm,
          url,
          auth,
          format,
          ...(captureSpec ? { captureSpec } : {}),
          ...(renderOptions ? { renderOptions } : {}),
          ...(priority !== undefined ? { priority } : {}),
          // Stripped into the x-boxel-job-id header by requestWithRetry, so
          // manager and prerender-server logs join back to the worker job.
          ...(jobId !== undefined ? { jobId } : {}),
        },
      );
    },
    // Release this batch's ownership of an affinity (CS-10758 step 3).
    // Routed through the manager so the release fans out to every server
    // currently assigned this affinity (any of which could hold local
    // ownership from a prior visit). Best-effort: a network-level failure
    // is logged but not rethrown — the owner expires implicitly on
    // successor replacement or affinity disposal. Bounded by an abort
    // timer so a hung manager can't block IndexRunner's `finally` and
    // stall queue progress after useful indexing work is done.
    async releaseBatch({ batchId, affinityType, affinityValue }) {
      let endpoint = new URL('release-batch', prerenderURL);
      let ac = new AbortController();
      let timer = setTimeout(() => ac.abort(), requestTimeoutMs);
      (timer as any).unref?.();
      try {
        let response = await fetch(endpoint, {
          method: 'POST',
          headers: jsonApiHeaders,
          body: JSON.stringify({
            data: {
              type: 'release-batch-request',
              attributes: { batchId, affinityType, affinityValue },
            },
          }),
          signal: ac.signal,
        });
        if (!response.ok) {
          log.warn(
            `releaseBatch for ${affinityType}:${affinityValue} (batch ${batchId}) returned ${response.status}`,
          );
        }
      } catch (e) {
        if ((e as { name?: string })?.name === 'AbortError') {
          log.warn(
            `releaseBatch for ${affinityType}:${affinityValue} (batch ${batchId}) timed out after ${requestTimeoutMs}ms`,
          );
        } else {
          log.warn(
            `releaseBatch for ${affinityType}:${affinityValue} (batch ${batchId}) network error:`,
            e,
          );
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function validatePrerenderAttributes(
  requestType: string,
  attrs: {
    affinityType?: unknown;
    affinityValue?: string;
    realm?: string;
    url?: string;
    auth?: string;
    command?: unknown;
  },
) {
  let missing = new Set<string>();

  if (
    typeof attrs.affinityValue !== 'string' ||
    attrs.affinityValue.trim().length === 0
  ) {
    missing.add('affinityValue');
  }
  if (
    requestType !== 'run-command-request' &&
    (typeof attrs.realm !== 'string' || attrs.realm.trim().length === 0)
  ) {
    missing.add('realm');
  }
  if (
    requestType !== 'run-command-request' &&
    (typeof attrs.url !== 'string' || attrs.url.trim().length === 0)
  ) {
    missing.add('url');
  }
  if (typeof attrs.auth !== 'string' || attrs.auth.trim().length === 0) {
    missing.add('auth');
  }
  // A command runs on its user's affinity, or an automation run on its
  // realm's; the prerender server checks a realm one carries a run token.
  if (
    requestType === 'run-command-request' &&
    attrs.affinityType !== 'user' &&
    attrs.affinityType !== 'realm'
  ) {
    missing.add('affinityType');
  }
  if (requestType !== 'run-command-request' && attrs.affinityType !== 'realm') {
    missing.add('affinityType');
  }
  if (
    requestType === 'run-command-request' &&
    (typeof attrs.command !== 'string' || attrs.command.trim().length === 0)
  ) {
    missing.add('command');
  }

  if (missing.size > 0) {
    throw new Error(
      `Missing prerender ${requestType} attributes: ${[...missing].join(', ')}`,
    );
  }
}
