import type Koa from 'koa';

import {
  captureOutputContentType,
  captureSpecHash,
  emitCapturePerf,
  captureLedgerSourceURL,
  ensureTrailingSlash,
  fetchRealmPermissions,
  resolveOnDemandCaptureSource,
  findMediaCacheEntry,
  isCanonicalCaptureFormat,
  isOnDemandCaptureFormat,
  parseCaptureRequestSpec,
  sanitizeLoggingCorrelationId,
  ON_DEMAND_CAPTURE_FORMATS,
  captureURLFor,
  oauthCaptureReader,
  touchMediaCacheEntryOnHit,
  X_BOXEL_LOGGING_CORRELATION_ID_HEADER,
  type CaptureIdentity,
  type DBAdapter,
  type MediaCacheEntry,
  type MediaCacheCaptureKey,
  type CapturePrerenderResponse,
  type CaptureRequestPerfEvent,
} from '@cardstack/runtime-common';
import RealmPermissionChecker from '@cardstack/runtime-common/realm-permission-checker';
import {
  enqueueCaptureJob,
  estimateCaptureQueueWait,
  CAPTURE_SYNC_WAIT_BUDGET_MS,
} from '@cardstack/runtime-common/jobs/capture';
import { userInitiatedPriority } from '@cardstack/runtime-common/queue';
import type { CaptureSourceKind } from '@cardstack/runtime-common/tasks/capture';

import {
  fetchRequestFromContext,
  requestUser,
  sendResponseForBadRequest,
  sendResponseForSystemError,
  setContextResponse,
} from '../middleware/index.ts';
import type { OAuthCaller } from '../lib/oauth-provider/lookup.ts';
import type { BoxelApi } from '../lib/oauth-provider/boxel-api.ts';
import type { CreateRoutesArgs } from '../routes.ts';

// One entry of the response's `captures` array — one shape across both paths so
// a caller can read a field without first knowing how the capture was produced.
// `url` is the durable served URL to embed when the capture persisted under its
// ledger identity — which covers custom singular geometry, since the identity's
// captureSpecHash spans the full spec (a re-capture rotates its bytes, never
// the URL); it is null on a capture-only response (every batch), whose bytes
// have no durable reference — embed the `base64` instead. `base64` rides along
// by default until callers migrate to URLs (`includeBase64: false` opts out).
// `name` is null on the persisted capture (the ledger identity carries no
// caller name) and the caller's entry name (or "default") on a capture-only
// response. `deviceScaleFactor` is the effective scale: the engine-reported
// factor when the capture just ran, else the spec's declared override on a
// ledger serve (which has no engine report), else null at the default scale.
// `pageCount` describes a paged (pdf) capture, which has no pixel extent —
// its `width`/`height` are null — and is absent on a raster one.
interface CaptureResult {
  name: string | null;
  url: string | null;
  width: number | null;
  height: number | null;
  deviceScaleFactor: number | null;
  pageCount?: number;
  base64?: string;
}

/**
 * Handler for `POST /_capture`, also answered at its former names
 * `/_capture-card` and `/_screenshot-card`.
 *
 * Captures one card — or one file in the realm, named by `fileURL` in place
 * of `cardId` — as its requester — with their reach across realms, on
 * an ordinary session a realm's policy scopes as them — and persists the
 * capture to the MediaCache under its canonical identity (instance URL ×
 * canonical capture spec × the instance's current index generation) and
 * that requester. That is the key the GET `_capture/` DSL resolves for the
 * same reader, so a capture published here serves back to them on that
 * route immediately, even on realms whose `allowArbitraryCaptures` gate
 * is closed (the gate blocks new GET-triggered captures, never serving).
 * Another reader of the card is never served it: it draws what its
 * requester may see.
 * This endpoint skips that gate deliberately: it is an authenticated
 * surface with full captureSpec power under realm-read trust. Realm read is
 * enforced in two places: the ledger fast path (and the generation probe
 * feeding it) checks it here, since it answers before any job exists; the
 * render path relies on the worker task's permission check.
 *
 * A request whose canonical identity already has a ledger entry answers
 * from the store with zero render work — which is also what lets a
 * timed-out request resume: the job persists its capture even after the
 * HTTP wait gives up (503 + Retry-After, bounded well under the ALB idle
 * timeout), so the retry is a pure ledger hit.
 *
 * Response (201): `data.attributes` carries the raw capture fields —
 * `status`, `base64`, `width`, `height`, `contentType` — for
 * byte-compatibility with current-shape callers, plus `captures:
 * [{name, url, width, height, deviceScaleFactor, base64?}]` on every ready
 * response. `url` is the durable served URL when the capture persisted under
 * its ledger identity — any singular spec on a capture format, custom
 * geometry and pdf output included — and null when nothing persists (a
 * batch, a `target` capture, a non-capture format such as fitted, a card or
 * file the index doesn't know, a server without a MediaCache store, or a
 * caller without realm read) — embed the `base64` in that case.
 *
 * A file capture renders the file's FileDef the way indexing renders it (the
 * tab extracts the file's resource, then renders it in the requested format),
 * so any file the index knows — HTML, markdown, an image, a PDF — can be
 * captured. It persists under the file row's generation like a card capture
 * persists under its instance's, which keeps coalescing and the 503-retry
 * ledger hit, and its `url` is the file's own GET `_capture/` URL — the
 * file's path with its extension intact, which that route resolves to the
 * file row. A file whose name carries no registered extension is spelled
 * like a card id, and a card id can end in a registered extension beside a
 * file of that name; a capture whose spelling doesn't name it alone never
 * persists, and its `url` is null.
 *
 * Request body (JSON:API):
 * ```json
 * {
 *   "data": {
 *     "type": "capture",
 *     "attributes": {
 *       "realmURL": "https://realm.example/user/workspace/",
 *       "cardId": "https://realm.example/user/workspace/Person/fadhlan",
       // or, for a file: "fileURL": "https://realm.example/user/workspace/brand.html"
 *       "format": "isolated",
 *       "includeBase64": true,
 *       "captureSpec": {
 *         "viewport": { "width": 1280, "height": 800 },
 *         "deviceScaleFactor": 2,
 *         "fullPage": true,
 *         "clip": { "x": 0, "y": 0, "width": 400, "height": 300 }
 *       }
 *     }
 *   }
 * }
 * ```
 *
 * `captureSpec` is optional; every field within it is optional. It is
 * validated by the shared strict parse in `capture-spec.ts` (viewport ≤
 * 4096×16384, deviceScaleFactor ≤ 3, clip bounded by the same caps as the
 * viewport and within the viewport when one is given, physical pixels per
 * edge ≤ the Chromium texture cap, `fullPage` and `clip` mutually exclusive
 * — the prerender server's capture route and the GET `_capture/` URL
 * DSL run the identical parse), so the worker downstream can treat it as
 * trusted. The parse is strict: a field the engine cannot honor is refused
 * by name — never ignored — and default-valued fields (`fullPage: false`,
 * `deviceScaleFactor: 1`, the engine's 800×600 viewport) are elided so
 * equal capture intents classify identically. Invalid specs return a 400
 * naming the offending field. The one bound no request-time parse can
 * enforce — a fullPage capture's document extent — is checked against the
 * same physical-pixel cap at capture time.
 * A singular spec is part of the canonical capture identity — its hash keys
 * the MediaCache ledger — so a custom capture persists and serves on its own
 * GET `_capture/` URL (`?viewport=…&dsf=…`) exactly like a format-only
 * one: ledger fast path, coalescing, and `captures[].url` all apply.
 * `format` may be `isolated`, `embedded`, or `fitted`. The `fitted` format
 * renders into a parent-owned box, so it requires an `envelope`
 * (`{ width, height }` in CSS px) on the captureSpec — or on every batch
 * entry; requesting it without one returns a 400. Conversely
 * `isolated`/`embedded` fill the viewport and reject an envelope. `fitted`
 * sits outside the canonical (ledger/GET-DSL) serving contract, so fitted
 * captures are always capture-only.
 *
 * A batch of captures may be requested via `captureSpec.captures`, an array
 * of named `{ name, ...overrides }` entries (bounded by
 * `CAPTURE_MAX_BATCH_ENTRIES`). Each entry's overrides win over the singular
 * `captureSpec` fields, which act as batch-wide defaults; the shared parse
 * normalizes each entry to its fully-merged spec so the capture path iterates
 * them directly — viewport-filling entries against one settled render, while
 * each distinct fitted envelope re-lays-out the same hydrated card (see
 * `CAPTURE_MAX_BATCH_ENTRIES` for the cost contract). The response's `captures`
 * then carries one `{ name, url, width, height, deviceScaleFactor, base64? }`
 * entry per capture — the same shape the canonical path emits, with `url: null`
 * since a batch is never persisted — and the top-level `base64`/`width`/`height`
 * mirror `captures[0]` for byte-compatibility with singular-shape callers.
 *
 * A batch is capture-only: the ledger's capture identity names one capture,
 * not a set, so a batch always renders fresh and returns raw bytes — no
 * ledger fast path, no MediaCache persist, and every `captures` entry's
 * `url` is null.
 *
 * The `runAs` user is derived from the authenticated JWT, or from the grant
 * of the Boxel API OAuth token the request was admitted with. An OAuth
 * caller's capture renders with tab tokens its grant bounds, is kept under a
 * reader of its own, and is answered with its bytes and no `url`.
 */

// The captureSpec bounds and strict parse live in `capture-spec.ts`
// (runtime-common) so this handler and the prerender server's capture
// route validate identically; see the constants and rules there.

export default function handleCapture({
  dbAdapter,
  queue,
  matrixClient,
  mediaCacheAdapter,
  captureSyncWaitMs = CAPTURE_SYNC_WAIT_BUDGET_MS,
  boxelApi,
}: CreateRoutesArgs & {
  // The Boxel API, whose controller admitted any OAuth caller here: its
  // capture's tab tokens name it.
  boxelApi?: BoxelApi;
}): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    let request = await fetchRequestFromContext(ctxt);
    let body: any;
    try {
      body = await request.json();
    } catch {
      return sendResponseForBadRequest(ctxt, 'Invalid JSON body');
    }

    let attrs = body?.data?.attributes;
    if (!attrs) {
      return sendResponseForBadRequest(
        ctxt,
        'Missing data.attributes in request body',
      );
    }

    let { realmURL, cardId, fileURL, format, includeBase64 } = attrs;
    if (!realmURL || typeof realmURL !== 'string') {
      return sendResponseForBadRequest(ctxt, 'realmURL is required');
    }
    // A JSON `null` reads as absent, the same as an omitted field.
    if (cardId != null && fileURL != null) {
      return sendResponseForBadRequest(
        ctxt,
        'cardId and fileURL are mutually exclusive',
      );
    }
    let kind: CaptureSourceKind = fileURL != null ? 'file' : 'card';
    let target: unknown = kind === 'file' ? fileURL : cardId;
    if (!target || typeof target !== 'string') {
      return sendResponseForBadRequest(ctxt, 'cardId or fileURL is required');
    }
    let targetField = kind === 'file' ? 'fileURL' : 'cardId';
    // Shared with the prerender server's capture route so both surfaces
    // accept exactly the same capture formats. Wider than the GET
    // `_capture/` DSL's formats: fitted is capture-only (it always
    // requires an envelope, so it never touches the canonical ledger
    // identity). The message derives from the roster so the two can't drift.
    if (!isOnDemandCaptureFormat(format)) {
      return sendResponseForBadRequest(
        ctxt,
        `format must be one of: ${ON_DEMAND_CAPTURE_FORMATS.map((f) => `"${f}"`).join(', ')}`,
      );
    }
    if (includeBase64 !== undefined && typeof includeBase64 !== 'boolean') {
      return sendResponseForBadRequest(ctxt, 'includeBase64 must be a boolean');
    }
    let withBase64 = includeBase64 !== false;
    // Both URLs go through `new URL` resolution (dot segments,
    // percent-encoding, default ports) before anything derives from them:
    // the containment check below must mean real containment (a dotted
    // target prefixed with the realm URL escapes a plain string-prefix test),
    // and the persist identity must key an instance exactly the way the GET
    // route's `paths.fileURL` derivation does.
    let normalizedRealmURL: string;
    let normalizedTarget: string;
    try {
      normalizedRealmURL = ensureTrailingSlash(new URL(realmURL).href);
      normalizedTarget = new URL(target).href;
    } catch {
      return sendResponseForBadRequest(
        ctxt,
        `realmURL and ${targetField} must be valid absolute URLs`,
      );
    }
    // The persist identity (and the served URL) hang off the target's
    // location within its realm.
    if (!normalizedTarget.startsWith(normalizedRealmURL)) {
      return sendResponseForBadRequest(
        ctxt,
        `${targetField} must be within realmURL`,
      );
    }
    // An instance is keyed by its extensionless id, a file by its own URL —
    // the spellings their index rows carry.
    let sourceURL = captureLedgerSourceURL(
      normalizedTarget,
      kind === 'file' ? 'file' : 'instance',
    );
    // The durable served URL hangs off the source's ledger spelling within
    // its realm, which is how the GET `_capture/` route tells an instance
    // (extensionless id) from a file (extension intact).
    let servedLocalPath = sourceURL.slice(normalizedRealmURL.length);

    let captureSpecParse = parseCaptureRequestSpec(attrs.captureSpec, format);
    if (captureSpecParse.error) {
      return sendResponseForBadRequest(ctxt, captureSpecParse.error);
    }
    let captureSpec = captureSpecParse.captureSpec ?? null;
    // The full capture identity: format plus the normalized singular
    // geometry overrides. Its hash keys the ledger, so a custom singular
    // capture — pdf output included — persists and serves under its own
    // durable URL exactly like a format-only one. A batch has no identity
    // (the identity names one capture, not a set), fitted sits outside the
    // canonical (ledger/GET-DSL) serving contract, and a `target` capture
    // crops to one element while sitting outside the identity pick —
    // hashing it would alias element-cropped bytes onto the geometry-only
    // key, so the whole-viewport URL would serve the crop. All three leave
    // the identity undefined and stay capture-only.
    let spec: CaptureIdentity | undefined =
      isCanonicalCaptureFormat(format) &&
      !captureSpec?.captures &&
      !captureSpec?.target
        ? { format, ...(captureSpec ?? {}) }
        : undefined;

    let userId = requestUser(ctxt);
    if (!userId) {
      return sendResponseForBadRequest(
        ctxt,
        'Authenticated user not found in JWT',
      );
    }
    // An OAuth app's capture renders with tab tokens its grant bounds, never
    // the user's sessions (ADR 021 §1.5), so it is kept and served under a
    // reader of its own. Its served URL is one the app's token can't fetch
    // (the GET `_capture/` route is no Boxel API route, and signing a capture
    // URL never is), so the answer carries the bytes and no URL.
    let oauthCaller = ctxt.state.oauthCaller as OAuthCaller | undefined;
    let reader = oauthCaller ? oauthCaptureReader(userId) : userId;
    if (oauthCaller) {
      withBase64 = true;
    }
    let requestStart = Date.now();
    let correlationId = sanitizeLoggingCorrelationId(
      request.headers.get(X_BOXEL_LOGGING_CORRELATION_ID_HEADER),
    );

    try {
      // The canonical capture identity — resolvable only when the instance
      // is indexed (the generation is part of the key) and this server has
      // a store. Without either, the capture still runs; it just isn't
      // persisted and the response carries no served URL.
      let entryKey: MediaCacheCaptureKey | undefined;
      let generationLookupMs: number | undefined;
      let ledgerLookupMs: number | undefined;
      if (mediaCacheAdapter && spec) {
        // The ledger fast path and the generation probe feeding it answer
        // from the store before any job exists, so the worker task's
        // permission check never covers them — realm read is enforced here
        // instead (ahead of the probe, which alone would leak instance
        // existence on a private realm). Read is checked the way the realm
        // itself checks it — exact rows plus the `*` and `users` grants. A
        // caller without read goes straight to the render path, whose
        // permissions the worker enforces, and never persists.
        let permissions = await fetchRealmPermissions(
          dbAdapter,
          new URL(normalizedRealmURL),
        );
        let mayRead = await new RealmPermissionChecker(
          permissions,
          dbAdapter,
          matrixClient.serverName,
        ).can(userId, 'read');
        if (mayRead) {
          // A capture persists only under the source its spelling names —
          // the rule the GET `_capture/` route serves by — so its served URL
          // always resolves to it. A file without a registered extension is
          // spelled like a card id, and a card id ending in one can be
          // spelled like a file beside it; neither names this capture
          // unambiguously, so either is captured but never persisted.
          let generationLookupStart = Date.now();
          let source = await resolveOnDemandCaptureSource(dbAdapter, {
            realmURL: normalizedRealmURL,
            url: sourceURL,
          });
          generationLookupMs = Date.now() - generationLookupStart;
          if (
            source &&
            source.kind === (kind === 'file' ? 'file' : 'instance')
          ) {
            entryKey = {
              realmURL: normalizedRealmURL,
              sourceURL,
              captureSpecHash: await captureSpecHash(spec),
              sourceGeneration: source.generation,
            };
          }
        }
      }
      let emitRequestPerf = (
        outcome: CaptureRequestPerfEvent['outcome'],
        fields: Partial<CaptureRequestPerfEvent> = {},
      ) =>
        emitCapturePerf({
          eventType: 'request',
          surface: 'post',
          outcome,
          realmURL: normalizedRealmURL,
          sourceURL,
          captureSpecHash: entryKey?.captureSpecHash ?? null,
          sourceGeneration: entryKey?.sourceGeneration ?? null,
          lane: entryKey ? 'on-demand' : null,
          correlationId,
          jobId: null,
          reservationId: null,
          hasTwin: null,
          // Spec-derived (a batch is always raster), known even when the
          // capture never runs.
          contentType: captureOutputContentType(
            captureSpec?.captures ? 'png' : (captureSpec?.type ?? 'png'),
          ),
          ...(generationLookupMs != null ? { generationLookupMs } : {}),
          ...(ledgerLookupMs != null ? { ledgerLookupMs } : {}),
          totalMs: Date.now() - requestStart,
          ...fields,
        });

      if (entryKey && spec) {
        let ledgerLookupStart = Date.now();
        let entry = await findMediaCacheEntry(dbAdapter, {
          ...entryKey,
          servedTo: reader,
        });
        ledgerLookupMs = Date.now() - ledgerLookupStart;
        if (entry) {
          let serveStart = Date.now();
          let response = await respondFromLedger({
            entry,
            withBase64,
            normalizedRealmURL,
            servedLocalPath: oauthCaller ? undefined : servedLocalPath,
            spec,
            mediaCacheAdapter: mediaCacheAdapter!,
            dbAdapter,
          });
          if (response) {
            emitRequestPerf('hit', {
              serveMs: Date.now() - serveStart,
              // The row's own lane, not this surface's: the GET surface
              // reports hits the same way, and `findMediaCacheEntry` answers
              // with the realm's own declared capture as well as the
              // requester's row, so a `declared`-lane row must read as
              // `declared` from both.
              lane: entry.lane,
            });
            return await setContextResponse(ctxt, response);
          }
          // The entry's object was reclaimed between the ledger read and
          // the stream open — fall through and re-capture.
        }
      }

      // The canonical realm URL keys the per-realm serialization lane (the
      // job's default concurrency group) so this surface and the GET lane —
      // which keys off the realm's own URL — share one lane per realm.
      let enqueueStart = Date.now();
      let job = await enqueueCaptureJob(
        {
          realmURL: normalizedRealmURL,
          realmUsername: userId,
          runAs: reader,
          oauth: oauthCaller
            ? {
                user: userId,
                grantId: oauthCaller.grantId,
                // Only the Boxel API's controller admits an OAuth caller
                // here. Without one wired in, the job names no resource,
                // which reads as the Boxel API all the same.
                resource: boxelApi?.resource.id ?? null,
                scopes: [...oauthCaller.scopes],
              }
            : null,
          cardId: normalizedTarget,
          sourceKind: kind,
          format,
          captureSpec,
          persist: entryKey ? { ...entryKey, lane: 'on-demand' } : null,
          surface: 'post',
          loggingCorrelationId: correlationId,
        },
        queue,
        dbAdapter,
        userInitiatedPriority,
      );
      let enqueueMs = Date.now() - enqueueStart;
      let jobWaitStart = Date.now();

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timedOut = Symbol('sync-wait-timeout');
      let result: CapturePrerenderResponse | typeof timedOut;
      try {
        result = await Promise.race([
          job.done,
          new Promise<typeof timedOut>((resolve) => {
            timeoutHandle = setTimeout(
              () => resolve(timedOut),
              captureSyncWaitMs,
            );
            timeoutHandle.unref?.();
          }),
        ]);
      } catch (error) {
        // A rejected job (`job.done` rejects when the task throws: a
        // prerender that exhausted its retries, a reservation-lease timeout)
        // must still emit — otherwise the hard-failure class reads as
        // missing request volume instead of a rise in `error`. The outer
        // catch still answers the 500.
        emitRequestPerf('error', {
          enqueueMs,
          jobWaitMs: Date.now() - jobWaitStart,
          jobId: job.id,
        });
        throw error;
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
      }
      if (result === timedOut) {
        emitRequestPerf('timeout', {
          enqueueMs,
          jobWaitMs: Date.now() - jobWaitStart,
          jobId: job.id,
        });
        // The job keeps running and (when persisting) lands its capture in
        // the MediaCache, so the client's retry answers from the ledger
        // with no second render. The retry hint is one average capture.
        let estimate = await estimateCaptureQueueWait(
          dbAdapter,
          `capture:${normalizedRealmURL}`,
        );
        return await setContextResponse(
          ctxt,
          new Response(null, {
            status: 503,
            headers: {
              'retry-after': String(
                Math.max(
                  1,
                  Math.ceil(Math.max(estimate.avgCaptureMs, 1000) / 1000),
                ),
              ),
            },
          }),
        );
      }

      emitRequestPerf(result.status === 'ready' ? 'rendered' : 'error', {
        enqueueMs,
        jobWaitMs: Date.now() - jobWaitStart,
        jobId: job.id,
      });

      let attributes: Record<string, unknown> = { ...result };
      if (!withBase64) {
        delete attributes.base64;
      }
      if (
        Array.isArray(result.captures) &&
        !(entryKey && result.status === 'ready')
      ) {
        // Capture-only response — reached when nothing persists: a batch, a
        // non-capture format such as fitted, an unindexed instance, a
        // store-less server, or a caller without realm read. The engine's
        // byte-only entries have no durable served URL. Normalize them into the
        // one captures[] shape callers build on — url: null marks "no durable
        // reference, embed the base64" — so captures[i].url is never a
        // silently-undefined read. Honors the base64 opt-out here too. A paged
        // capture carries its page count instead of the pixel extent it does
        // not have — the same count the engine bounds the document against.
        attributes.captures = result.captures.map(
          (c): CaptureResult => ({
            name: c.name,
            url: null,
            width: c.width ?? null,
            height: c.height ?? null,
            deviceScaleFactor: c.deviceScaleFactor ?? null,
            ...(c.pageCount !== undefined ? { pageCount: c.pageCount } : {}),
            ...(withBase64 && c.base64 !== undefined
              ? { base64: c.base64 }
              : {}),
          }),
        );
      }
      if (entryKey && spec && result.status === 'ready') {
        // A canonical capture persisted under its ledger identity: replace
        // the engine's byte-only captures[] entry with the durable served-URL
        // form, carrying through the effective scale the engine reports.
        attributes.captures = [
          captureResult({
            withBase64,
            base64: result.base64,
            width: result.width ?? null,
            height: result.height ?? null,
            deviceScaleFactor: result.captures?.[0]?.deviceScaleFactor ?? null,
            pageCount: result.captures?.[0]?.pageCount,
            normalizedRealmURL,
            servedLocalPath: oauthCaller ? undefined : servedLocalPath,
            spec,
          }),
        ];
      }

      await setContextResponse(
        ctxt,
        new Response(
          JSON.stringify({
            data: {
              type: 'capture-result',
              attributes,
            },
          }),
          {
            status: 201,
            headers: { 'Content-Type': 'application/vnd.api+json' },
          },
        ),
      );
    } catch (error) {
      console.error('Failed to execute capture job:', error);
      return sendResponseForSystemError(ctxt, 'Capture job failed');
    }
  };
}

function captureResult({
  withBase64,
  base64,
  width,
  height,
  deviceScaleFactor = null,
  pageCount,
  normalizedRealmURL,
  servedLocalPath,
  spec,
}: {
  withBase64: boolean;
  base64: string | undefined;
  width: number | null;
  height: number | null;
  deviceScaleFactor?: number | null;
  pageCount?: number;
  normalizedRealmURL: string;
  // The source's ledger spelling within its realm, which its served URL
  // hangs off. Undefined for a caller who can't fetch that URL, whose answer
  // carries no URL.
  servedLocalPath: string | undefined;
  spec: CaptureIdentity;
}): CaptureResult {
  return {
    name: null,
    url:
      servedLocalPath === undefined
        ? null
        : captureURLFor({
            realmURL: normalizedRealmURL,
            localPath: servedLocalPath,
            spec,
          }),
    width,
    height,
    // The effective scale: the engine-reported factor when the capture just
    // ran, else the spec's declared override (a ledger serve has no engine
    // report), else null at the default scale.
    deviceScaleFactor: deviceScaleFactor ?? spec.deviceScaleFactor ?? null,
    // A paged capture's only extent, carried when the engine just reported
    // it. A ledger serve has no engine report and the row stores no page
    // count, so it comes back absent there — the same way it is absent on a
    // raster capture.
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(withBase64 && base64 !== undefined ? { base64 } : {}),
  };
}

// A ledger hit answers with zero render work, in the same envelope a fresh
// capture produces. Returns undefined when the entry's object is gone from
// the store (reclaimed under a live row) so the caller re-captures.
async function respondFromLedger({
  entry,
  withBase64,
  normalizedRealmURL,
  servedLocalPath,
  spec,
  mediaCacheAdapter,
  dbAdapter,
}: {
  entry: MediaCacheEntry;
  withBase64: boolean;
  normalizedRealmURL: string;
  servedLocalPath: string | undefined;
  spec: CaptureIdentity;
  mediaCacheAdapter: NonNullable<CreateRoutesArgs['mediaCacheAdapter']>;
  dbAdapter: DBAdapter;
}): Promise<Response | undefined> {
  let base64: string | undefined;
  if (withBase64) {
    let stream = await mediaCacheAdapter.getStream(entry.objectKey);
    if (!stream) {
      return undefined;
    }
    let chunks: Buffer[] = [];
    for await (let chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    base64 = Buffer.concat(chunks).toString('base64');
  } else if (!(await mediaCacheAdapter.head(entry.objectKey))) {
    return undefined;
  }
  // A hit consumed through this endpoint is a use like any GET serve: the
  // same guarded bump (on-demand lane only, hourly-throttled) keeps a
  // capture refreshed exclusively via POST from aging out of the GC's
  // idle TTL while in active use.
  await touchMediaCacheEntryOnHit(dbAdapter, entry);
  let attributes: Record<string, unknown> = {
    status: 'ready',
    width: entry.width,
    height: entry.height,
    contentType: entry.contentType,
    ...(withBase64 ? { base64 } : {}),
    captures: [
      captureResult({
        withBase64,
        base64,
        width: entry.width,
        height: entry.height,
        normalizedRealmURL,
        servedLocalPath,
        spec,
      }),
    ],
  };
  return new Response(
    JSON.stringify({
      data: { type: 'capture-result', attributes },
    }),
    {
      status: 201,
      headers: { 'Content-Type': 'application/vnd.api+json' },
    },
  );
}
