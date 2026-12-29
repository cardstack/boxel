// `capture`: one card, or one file, of a realm drawn to an image or a PDF as
// its requester sees it, as a procedure. The work of `POST /_capture` (also
// answered at its former names `/_capture-card` and `/_screenshot-card`),
// which the route's adapter (`handlers/handle-capture.ts`) and the
// connector's `RealmAccess.capture` (`lib/mcp-realm-access.ts`) call alike.
//
// Clear admits the caller at `read` on the realm the call names, by the
// realm's ACL, before any of this runs, so the work admits nobody itself: the
// stored-capture lookup and the render are both for a reader of the realm.
//
// A capture is drawn as its requester, with their reach across realms, and
// persisted to the MediaCache under its canonical identity (the source's
// URL × the canonical capture spec × the source's current index generation)
// and that requester. That is the key the GET `_capture/` route resolves for
// the same reader, so a capture made here serves back to them there at once,
// even on a realm whose `allowArbitraryCaptures` gate is closed (the gate
// blocks new GET-triggered captures, never serving). Another reader is never
// served it: it draws what its requester may see. The route skips that gate
// deliberately: it is an authenticated surface with full captureSpec power
// under realm-read trust.
//
// A call whose canonical identity already has a stored capture answers from
// the store with no render. That is also what lets a slow capture resume: the
// job stores its capture even after the call stops waiting for it (a
// `pending` result, which the route answers 503 with `Retry-After`, bounded
// well under the ALB idle timeout), so the retry answers from the store.
//
// An OAuth caller's capture renders with tab tokens its grant bounds, never
// the user's sessions (ADR 021 §1.5), naming the OAuth resource it was
// admitted through, so it is kept under a reader of its own
// (`oauthCaptureReader`). Its served URL is one the caller's token can't
// fetch (the GET `_capture/` route is no Boxel API route, and signing a
// capture URL never is), so its answer carries the bytes and no URL.
//
// A file capture renders the file's FileDef the way indexing renders it (the
// tab extracts the file's resource, then renders it in the requested format),
// so any file the index knows (HTML, markdown, an image, a PDF) can be
// captured. It persists under the file row's generation as a card capture
// persists under its instance's, and its served URL is the file's own GET
// `_capture/` URL, the file's path with its extension intact. A file whose
// name carries no registered extension is spelled like a card id, and a card
// id can end in a registered extension beside a file of that name; a capture
// whose spelling doesn't name its source alone never persists, and its `url`
// is null.
//
// `captureSpec` is validated by the shared strict parse in `capture-spec.ts`
// (runtime-common), which the prerender server's capture route and the GET
// `_capture/` URL DSL run too, so the worker can treat it as trusted. A field
// the engine can't honour is refused by name, never ignored, and
// default-valued fields are elided so equal capture intents classify alike. A
// singular spec is part of the canonical identity, so a custom capture
// persists and serves on its own GET `_capture/` URL exactly like a
// format-only one. `fitted` renders into a parent-owned box, so it needs an
// `envelope`, and sits outside the canonical identity: a fitted capture is
// never persisted. A batch (`captureSpec.captures`, named entries whose
// overrides win over the singular fields) and a `target` capture are never
// persisted either: the identity names one whole-viewport capture.

import type { MediaCacheAdapter } from '@cardstack/runtime-common/media-cache';
import {
  captureOutputContentType,
  captureSpecHash,
  emitCapturePerf,
  captureLedgerSourceURL,
  resolveOnDemandCaptureSource,
  findMediaCacheEntry,
  isCanonicalCaptureFormat,
  isOnDemandCaptureFormat,
  parseCaptureRequestSpec,
  ON_DEMAND_CAPTURE_FORMATS,
  captureURLFor,
  logger,
  oauthCaptureReader,
  touchMediaCacheEntryOnHit,
  type CaptureIdentity,
  type CaptureRequestSpec,
  type DBAdapter,
  type OnDemandCaptureFormat,
  type MediaCacheEntry,
  type MediaCacheCaptureKey,
  type CapturePrerenderResponse,
  type CaptureRequestPerfEvent,
} from '@cardstack/runtime-common';
import {
  enqueueCaptureJob,
  estimateCaptureQueueWait,
  CAPTURE_SYNC_WAIT_BUDGET_MS,
} from '@cardstack/runtime-common/jobs/capture';
import { userInitiatedPriority } from '@cardstack/runtime-common/queue';
import type { CaptureSourceKind } from '@cardstack/runtime-common/tasks/capture';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import * as Sentry from '@sentry/node';

const log = logger('realm-server:capture');

// What the work reads: the database, the queue it runs the render on, the
// MediaCache it stores and serves captures from, how long a call waits for
// a render, and the OAuth resource an OAuth caller was admitted through.
type Reads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'queue' | 'mediaCacheAdapter' | 'captureSyncWaitMs'
> &
  Partial<Pick<RealmServerDeps, 'oauthResource'>>;

// The call, decoded from the route's `data.attributes` (or the connector's
// input, which mirrors them) once Clear admits it (`decodeCapture`).
export interface CaptureInput {
  kind: CaptureSourceKind;
  // The card's id or the file's URL, resolved.
  target: string;
  // The source as its index row spells it, which keys the stored capture.
  sourceURL: string;
  // That spelling within its realm, which the served URL hangs off.
  servedLocalPath: string;
  format: OnDemandCaptureFormat;
  withBase64: boolean;
  captureSpec: CaptureRequestSpec | null;
  // The canonical identity, where the capture has one (`decodeCapture`).
  spec: CaptureIdentity | undefined;
  correlationId: string | null;
}

// One entry of the answer's `captures`: one shape whether the capture was
// served from the store or just drawn, so a caller reads a field without
// knowing which. `url` is the durable served URL where the capture persisted
// under its identity, null where it didn't (embed the `base64` then). `base64`
// rides along unless the call opts out (`includeBase64: false`). `name` is
// null on a persisted capture and the batch entry's name (or "default")
// otherwise. `deviceScaleFactor` is the effective scale: the engine's report
// where the capture just ran, else the spec's declared override on a serve
// from the store, else null at the default scale. `pageCount` describes a
// paged (pdf) capture, which has no pixel extent.
export interface CaptureEntry {
  name: string | null;
  url: string | null;
  width: number | null;
  height: number | null;
  deviceScaleFactor: number | null;
  pageCount?: number;
  base64?: string;
}

// The route's `data.attributes`: the job's own fields (`status`, `base64`,
// `width`, `height`, `contentType`, `error`), with `captures` in the one
// shape above. A capture served
// from the store carries the stored row's extent and media type.
export type CaptureAttributes = Omit<
  CapturePrerenderResponse,
  'captures' | 'width' | 'height' | 'contentType'
> & {
  width?: number | null;
  height?: number | null;
  contentType?: string;
  captures?: CaptureEntry[];
};

// What a capture answers: the capture, drawn or served from the store, or
// a render still running when the call stopped waiting for it. The job goes
// on, and where it is `kept` it stores its capture, so a retry after
// `retryAfterSeconds` answers from the store. A capture that isn't kept (a
// batch, a crop to one element, a `fitted` one, a source the index doesn't
// hold yet, or a server with no store) is drawn again by a retry. A render
// that failed is a capture whose `status` says so.
export type CaptureOutcome =
  | { kind: 'captured'; attributes: CaptureAttributes }
  | { kind: 'pending'; retryAfterSeconds: number; kept: boolean };

// One realm, at `read`, for a user: a session's or an OAuth caller's. A
// capture renders in the prerender pool, so through `/mcp` it takes the
// connection's `capture` bucket too (ADR 055 §1.5).
export const captureDescriptor = {
  name: 'capture',
  level: 'read',
  target: 'realm',
  posture: { callers: 'user' },
  limits: { bucket: 'capture' },
} as const satisfies ServerDescriptor<'user'>;

export const capture: ServerProcedure<
  CaptureInput,
  CaptureOutcome,
  'user',
  Reads
> = defineProcedure(captureDescriptor, captureRun);

// The call `attributes` names in `realm`, a realm URL as `realm_registry`
// records it, or why it can't be made, worded as the route words its 400.
export function decodeCapture(
  attributes: Record<string, unknown>,
  realm: string,
  correlationId: string | null,
): CaptureInput | { invalid: string } {
  let { cardId, fileURL, format, includeBase64 } = attributes;
  // A JSON `null` reads as absent, the same as an omitted field.
  if (cardId != null && fileURL != null) {
    return { invalid: 'cardId and fileURL are mutually exclusive' };
  }
  let kind: CaptureSourceKind = fileURL != null ? 'file' : 'card';
  let named: unknown = kind === 'file' ? fileURL : cardId;
  if (!named || typeof named !== 'string') {
    return { invalid: 'cardId or fileURL is required' };
  }
  let targetField = kind === 'file' ? 'fileURL' : 'cardId';
  // Shared with the prerender server's capture route so both accept exactly
  // the same formats. Wider than the GET `_capture/` DSL's: fitted is
  // capture-only. The message derives from the roster so the two can't
  // drift.
  if (!isOnDemandCaptureFormat(format)) {
    return {
      invalid: `format must be one of: ${ON_DEMAND_CAPTURE_FORMATS.map((f) => `"${f}"`).join(', ')}`,
    };
  }
  if (includeBase64 !== undefined && typeof includeBase64 !== 'boolean') {
    return { invalid: 'includeBase64 must be a boolean' };
  }
  // The target goes through `new URL` resolution (dot segments,
  // percent-encoding, default ports) before anything derives from it: the
  // containment check below must mean real containment (a dotted target
  // prefixed with the realm URL escapes a plain string-prefix test), and the
  // persist identity must key a source exactly the way the GET route's
  // `paths.fileURL` derivation does.
  let target: string;
  try {
    target = new URL(named).href;
  } catch {
    return {
      invalid: `realmURL and ${targetField} must be valid absolute URLs`,
    };
  }
  if (!target.startsWith(realm)) {
    return { invalid: `${targetField} must be within realmURL` };
  }
  // An instance is keyed by its extensionless id, a file by its own URL: the
  // spellings their index rows carry. The served URL hangs off that spelling
  // within its realm, which is how the GET `_capture/` route tells an
  // instance from a file.
  let sourceURL = captureLedgerSourceURL(
    target,
    kind === 'file' ? 'file' : 'instance',
  );
  let parsed = parseCaptureRequestSpec(attributes.captureSpec, format);
  if (parsed.error) {
    return { invalid: parsed.error };
  }
  let captureSpec = parsed.captureSpec ?? null;
  // The full capture identity: format plus the normalized singular geometry
  // overrides. Its hash keys the store, so a custom singular capture, pdf
  // output included, persists and serves under its own durable URL exactly
  // like a format-only one. A batch has no identity (it names a set), fitted
  // sits outside the canonical serving contract, and a `target` capture
  // crops to one element while sitting outside the identity: hashing it
  // would alias element-cropped bytes onto the geometry-only key, so the
  // whole-viewport URL would serve the crop. All three are capture-only.
  let spec: CaptureIdentity | undefined =
    isCanonicalCaptureFormat(format) &&
    !captureSpec?.captures &&
    !captureSpec?.target
      ? { format, ...(captureSpec ?? {}) }
      : undefined;
  return {
    kind,
    target,
    sourceURL,
    servedLocalPath: sourceURL.slice(realm.length),
    format,
    withBase64: includeBase64 !== false,
    captureSpec,
    spec,
    correlationId,
  };
}

async function captureRun(
  input: CaptureInput,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<CaptureOutcome> {
  let { dbAdapter, queue, mediaCacheAdapter } = host;
  let captureSyncWaitMs = host.captureSyncWaitMs ?? CAPTURE_SYNC_WAIT_BUDGET_MS;
  let { subject, requester } = clearance;
  if (subject.kind !== 'realm') {
    throw new Error(`a capture was cleared for a ${subject.kind} target`);
  }
  let realmURL = subject.realm;
  let user = requester.bearer;
  let { kind, sourceURL, spec, captureSpec } = input;
  let oauth = requester.oauth ? oauthJob(requester, host) : null;
  let reader = oauth ? oauthCaptureReader(user) : user;
  let withBase64 = oauth ? true : input.withBase64;
  let servedLocalPath = oauth ? undefined : input.servedLocalPath;
  let requestStart = Date.now();

  try {
    // The canonical capture identity: resolvable only when the source is
    // indexed (the generation is part of the key) and this server has a
    // store. Without either, the capture still runs; it just isn't persisted
    // and the answer carries no served URL. A capture persists only under
    // the source its spelling names (the rule the GET `_capture/` route
    // serves by), so its served URL always resolves to it.
    let entryKey: MediaCacheCaptureKey | undefined;
    let generationLookupMs: number | undefined;
    let ledgerLookupMs: number | undefined;
    if (mediaCacheAdapter && spec) {
      let generationLookupStart = Date.now();
      let source = await resolveOnDemandCaptureSource(dbAdapter, {
        realmURL,
        url: sourceURL,
      });
      generationLookupMs = Date.now() - generationLookupStart;
      if (source && source.kind === (kind === 'file' ? 'file' : 'instance')) {
        entryKey = {
          realmURL,
          sourceURL,
          captureSpecHash: await captureSpecHash(spec),
          sourceGeneration: source.generation,
        };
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
        realmURL,
        sourceURL,
        captureSpecHash: entryKey?.captureSpecHash ?? null,
        sourceGeneration: entryKey?.sourceGeneration ?? null,
        lane: entryKey ? 'on-demand' : null,
        correlationId: input.correlationId,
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
        let attributes = await servedFromLedger({
          entry,
          withBase64,
          realmURL,
          servedLocalPath,
          spec,
          mediaCacheAdapter: mediaCacheAdapter!,
          dbAdapter,
        });
        if (attributes) {
          emitRequestPerf('hit', {
            serveMs: Date.now() - serveStart,
            // The row's own lane, not this surface's: the GET surface
            // reports hits the same way, and `findMediaCacheEntry` answers
            // with the realm's own declared capture as well as the
            // requester's row, so a `declared`-lane row must read as
            // `declared` from both.
            lane: entry.lane,
          });
          return { kind: 'captured', attributes };
        }
        // The entry's object was reclaimed between the ledger read and the
        // stream open: fall through and capture again.
      }
    }

    // The canonical realm URL keys the per-realm serialization lane (the
    // job's default concurrency group) so this surface and the GET lane,
    // which keys off the realm's own URL, share one lane per realm.
    let enqueueStart = Date.now();
    let job = await enqueueCaptureJob(
      {
        realmURL,
        realmUsername: user,
        runAs: reader,
        oauth,
        cardId: input.target,
        sourceKind: kind,
        format: input.format,
        captureSpec,
        persist: entryKey ? { ...entryKey, lane: 'on-demand' } : null,
        surface: 'post',
        loggingCorrelationId: input.correlationId,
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
      // A rejected job (`job.done` rejects when the task throws: a prerender
      // that exhausted its retries, a reservation-lease timeout) must still
      // emit, or the hard-failure class reads as missing request volume
      // instead of a rise in `error`. The failure below answers it.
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
      // The job keeps running and (when persisting) lands its capture in the
      // MediaCache, so the retry answers from the store with no second
      // render; a capture that doesn't persist is drawn again by the retry.
      // The retry hint is one average capture.
      let estimate = await estimateCaptureQueueWait(
        dbAdapter,
        `capture:${realmURL}`,
      );
      return {
        kind: 'pending',
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(Math.max(estimate.avgCaptureMs, 1000) / 1000),
        ),
        kept: entryKey !== undefined,
      };
    }

    emitRequestPerf(result.status === 'ready' ? 'rendered' : 'error', {
      enqueueMs,
      jobWaitMs: Date.now() - jobWaitStart,
      jobId: job.id,
    });

    let { captures } = result;
    // The job's own fields, in its order, with `captures` replaced below.
    let attributes: CaptureAttributes = { ...result, captures: undefined };
    if (!withBase64) {
      delete attributes.base64;
    }
    if (entryKey && spec && result.status === 'ready') {
      // A canonical capture persisted under its identity: the engine's
      // byte-only entry is replaced by the durable served-URL form, carrying
      // the effective scale the engine reports.
      attributes.captures = [
        captureEntry({
          withBase64,
          base64: result.base64,
          width: result.width ?? null,
          height: result.height ?? null,
          deviceScaleFactor: captures?.[0]?.deviceScaleFactor ?? null,
          pageCount: captures?.[0]?.pageCount,
          realmURL,
          servedLocalPath,
          spec,
        }),
      ];
    } else if (Array.isArray(captures)) {
      // Capture-only: nothing persisted (a batch, a non-canonical format such
      // as fitted, an unindexed source, a server without a store), so the
      // engine's entries have no durable served URL. They take the one
      // `captures` shape, `url: null` marking "embed the base64", and honour
      // the base64 opt-out. A paged capture carries its page count instead of
      // the pixel extent it doesn't have.
      attributes.captures = captures.map(
        (c): CaptureEntry => ({
          name: c.name,
          url: null,
          width: c.width ?? null,
          height: c.height ?? null,
          deviceScaleFactor: c.deviceScaleFactor ?? null,
          ...(c.pageCount !== undefined ? { pageCount: c.pageCount } : {}),
          ...(withBase64 && c.base64 !== undefined ? { base64: c.base64 } : {}),
        }),
      );
    }
    return { kind: 'captured', attributes };
  } catch (error) {
    log.error('Failed to execute capture job:', error);
    Sentry.captureException(error);
    throw new ProcedureFailure(500, 'Capture job failed');
  }
}

// What an OAuth caller's capture job names: the user, the grant its tab
// tokens are bound to, the resource they name (the one this server admitted
// the caller through: the Boxel API on the routes, `/mcp` for the
// connector), and the scopes. The realm server's clearance names the
// requester as Identify built it, grant included (a realm's leaves the grant
// out), which is what lets the work read it.
function oauthJob(requester: UserRequester, host: Reads) {
  let { oauth } = requester;
  if (!oauth?.grant) {
    throw new Error(
      'an OAuth caller reached capture without the grant its requester was built from',
    );
  }
  return {
    user: requester.bearer,
    grantId: oauth.grant.id,
    // Without an OAuth resource wired in, the job names none, which reads as
    // the Boxel API all the same.
    resource: host.oauthResource?.id ?? null,
    scopes: [...oauth.scopes],
  };
}

function captureEntry({
  withBase64,
  base64,
  width,
  height,
  deviceScaleFactor = null,
  pageCount,
  realmURL,
  servedLocalPath,
  spec,
}: {
  withBase64: boolean;
  base64: string | undefined;
  width: number | null;
  height: number | null;
  deviceScaleFactor?: number | null;
  pageCount?: number;
  realmURL: string;
  // The source's spelling within its realm, which its served URL hangs off.
  // Undefined for a caller who can't fetch that URL, whose answer carries no
  // URL.
  servedLocalPath: string | undefined;
  spec: CaptureIdentity;
}): CaptureEntry {
  return {
    name: null,
    url:
      servedLocalPath === undefined
        ? null
        : captureURLFor({ realmURL, localPath: servedLocalPath, spec }),
    width,
    height,
    // The effective scale: the engine-reported factor when the capture just
    // ran, else the spec's declared override (a serve from the store has no
    // engine report), else null at the default scale.
    deviceScaleFactor: deviceScaleFactor ?? spec.deviceScaleFactor ?? null,
    // A paged capture's only extent, carried when the engine just reported
    // it. A serve from the store has no engine report and the row stores no
    // page count, so it is absent there, as it is on a raster capture.
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(withBase64 && base64 !== undefined ? { base64 } : {}),
  };
}

// A stored capture, answered with no render in the shape a fresh capture
// takes. Undefined when the entry's object is gone from the store (reclaimed
// under a live row), so the caller captures again.
async function servedFromLedger({
  entry,
  withBase64,
  realmURL,
  servedLocalPath,
  spec,
  mediaCacheAdapter,
  dbAdapter,
}: {
  entry: MediaCacheEntry;
  withBase64: boolean;
  realmURL: string;
  servedLocalPath: string | undefined;
  spec: CaptureIdentity;
  mediaCacheAdapter: MediaCacheAdapter;
  dbAdapter: DBAdapter;
}): Promise<CaptureAttributes | undefined> {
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
  // A hit consumed here is a use like any GET serve: the same guarded bump
  // (on-demand lane only, hourly-throttled) keeps a capture refreshed only
  // through this route from aging out of the GC's idle TTL while in use.
  await touchMediaCacheEntryOnHit(dbAdapter, entry);
  return {
    status: 'ready',
    width: entry.width,
    height: entry.height,
    contentType: entry.contentType,
    ...(withBase64 ? { base64 } : {}),
    captures: [
      captureEntry({
        withBase64,
        base64,
        width: entry.width,
        height: entry.height,
        realmURL,
        servedLocalPath,
        spec,
      }),
    ],
  };
}
