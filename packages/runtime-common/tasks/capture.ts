import type * as JSONTypes from 'json-typescript';

import type { Task } from './index.ts';

import {
  ANONYMOUS_RENDER,
  oauthCaptureReader,
  captureLedgerSourceURL,
  captureSpecHash,
  fetchEffectiveRealmPermissions,
  fetchRealmPermissions,
  fetchRealmsNamingPolicy,
  fetchUserPermissions,
  isCanonicalCaptureFormat,
  jobIdentity,
  putMedia,
  readRealmLoaderEpoch,
  resolveFileDefCodeRef,
  updateMediaCacheDiagnostics,
  emitCapturePerf,
  type MediaCacheLane,
  type CaptureRequestSpec,
  type CaptureRunPerfEvent,
  type CapturePersistOutcome,
  type OnDemandCaptureFormat,
  type CapturePrerenderResponse,
  type CaptureRequestSurface,
  type RenderRouteOptions,
  ensureFullMatrixUserId,
  ensureTrailingSlash,
} from '../index.ts';

// The capture a job persists (see `CaptureArgs.persist`). Its ledger row
// is keyed by this and by the authority the job rendered with, which the task
// takes from `runAs` rather than from the producer.
export interface CapturePersistArgs extends JSONTypes.Object {
  realmURL: string;
  sourceURL: string;
  captureSpecHash: string;
  sourceGeneration: number;
  lane: MediaCacheLane;
}

// The OAuth app a capture is drawn for (see `CaptureArgs.oauth`).
export interface CaptureOAuthArgs extends JSONTypes.Object {
  // The Matrix user id of the grant's user.
  user: string;
  grantId: string;
  // The OAuth resource the grant was checked against, which its tab tokens
  // name. `null`, or absent from the job, means the Boxel API: only its
  // controllers queue a capture without naming one, and a token naming no
  // resource reads as the Boxel API. `| null` for the JSONTypes
  // index-signature reason below.
  resource: string | null;
  // The access token's scopes when the capture was asked for.
  scopes: string[];
}

export interface CaptureArgs extends JSONTypes.Object {
  realmURL: string;
  realmUsername: string;
  // The reader the capture renders as: the user who asked for it,
  // `ANONYMOUS_RENDER` for a reader who authenticated nobody, or
  // `oauthCaptureReader(user)` for an OAuth app the user connected.
  runAs: string;
  // Set for an OAuth app's capture, which is published as
  // `OAUTH_CAPTURE_JOB_TYPE` and renders with tab tokens the app's grant
  // bounds (`oauth-tab-token.ts`), never the user's sessions (ADR 021 §1.5).
  // `| null` for the JSONTypes index-signature reason below.
  oauth: CaptureOAuthArgs | null;
  // The URL of what is captured: a card instance, or — when `sourceKind` is
  // 'file' — a file in the realm, captured through its FileDef rendering.
  cardId: string;
  // Which rendering captures `cardId`. A card renders through the card
  // branch; a file is extracted and rendered through its FileDef, the way
  // indexing renders it. `null` means a card, so a job that carries no kind
  // renders through the card branch.
  sourceKind: CaptureSourceKind | null;
  format: OnDemandCaptureFormat;
  // Optional per-capture overrides (viewport, scale, fullPage, clip). Typed as
  // `| null` rather than `?:` because `JSONTypes.Object`'s index signature
  // rejects `undefined`; the handler always sets it (to the parsed spec or
  // null).
  captureSpec: CaptureRequestSpec | null;
  // When non-null, a successful capture is persisted to the MediaCache under
  // this ledger identity before the job resolves. This is what makes a
  // bounded-wait caller (the GET `_capture/` route's sync wait) safe to
  // give up on: the capture still lands durably, and the caller's retry is
  // a pure ledger hit instead of a second render. The identity's
  // `captureSpecHash` covers the full spec — format and captureSpec
  // overrides alike — so the producer must hash the same spec it threads
  // into `captureSpec`; the task re-derives the hash from the rendered spec
  // before persisting and refuses a mismatch. Non-optional `| null` rather
  // than `?:` because the args are a `JSONTypes.Object`, whose index
  // signature rejects `undefined`.
  persist: CapturePersistArgs | null;
  // Which serving surface enqueued this job, carried onto the capture's
  // telemetry record so captures slice by surface.
  surface: CaptureRequestSurface;
  // The enqueuing HTTP request's `x-boxel-logging-correlation-id` (already
  // sanitized by the surface), joining this job's telemetry back to the
  // realm-server's request logs. `| null` for the JSONTypes index-signature
  // reason above. Deliberately not part of the coalesce identity: a joined
  // request hands its waiter the twin's result, and each surface still emits
  // its own request record under its own correlation id.
  loggingCorrelationId: string | null;
}

export type CaptureSourceKind = 'card' | 'file';

export { capture };

const capture: Task<CaptureArgs, CapturePrerenderResponse> = ({
  reportStatus,
  log,
  dbAdapter,
  prerenderer,
  createPrerenderAuth,
  createOAuthTabAuth,
  matrixServerName,
  mediaCacheAdapter,
}) =>
  async function (args) {
    let {
      jobInfo,
      realmURL,
      runAs,
      cardId,
      sourceKind,
      format,
      captureSpec,
      persist,
      surface,
      loggingCorrelationId,
    } = args;
    let kind: CaptureSourceKind = sourceKind ?? 'card';
    let taskStart = Date.now();
    log.debug(
      `${jobIdentity(jobInfo)} starting capture for job: ${JSON.stringify({
        realmURL,
        runAs,
        cardId,
        kind,
        format,
        captureSpec,
      })}`,
    );
    reportStatus(jobInfo, 'start');

    let normalizedRealmURL = ensureTrailingSlash(realmURL);
    // One capture, one telemetry record: every exit path below finishes by
    // emitting this event, and the persisting path also writes it onto the
    // capture's ledger row so the breakdown is readable by SQL after the
    // logs age out.
    let perfEvent = (
      fields: Partial<CaptureRunPerfEvent> & {
        status: CaptureRunPerfEvent['status'];
        persistOutcome: CapturePersistOutcome;
      },
    ): CaptureRunPerfEvent => ({
      eventType: 'capture',
      surface: surface ?? 'post',
      realmURL: normalizedRealmURL,
      sourceURL:
        persist?.sourceURL ??
        captureLedgerSourceURL(cardId, kind === 'file' ? 'file' : 'instance'),
      captureSpecHash: persist?.captureSpecHash ?? null,
      sourceGeneration: persist?.sourceGeneration ?? null,
      lane: persist?.lane ?? null,
      correlationId: loggingCorrelationId ?? null,
      jobId: jobInfo?.jobId ?? null,
      reservationId: jobInfo?.reservationId ?? null,
      runAs,
      format,
      prerenderRequestId: null,
      // What the render actually produced; the completion emit overrides
      // this, so null means the render never got that far.
      contentType: null,
      ...(jobInfo?.queueWaitMs != null
        ? { queueWaitMs: jobInfo.queueWaitMs }
        : {}),
      totalMs: Date.now() - taskStart,
      ...fields,
    });

    if (!prerenderer.prerenderCapture) {
      let message = `${jobIdentity(jobInfo)} prerenderer does not support capture`;
      log.error(message);
      reportStatus(jobInfo, 'finish');
      emitCapturePerf(
        perfEvent({ status: 'error', persistOutcome: 'skipped' }),
      );
      return {
        status: 'error',
        error: message,
      };
    }

    let permissionsStart = Date.now();
    let permissionsMs: number | undefined;
    let prerenderStart: number | undefined;
    let prerenderMs: number | undefined;
    let response!: CapturePrerenderResponse;
    // A capture is something a reader asks for, so it renders with that
    // reader's authority: their reach across realms, on an ordinary session a
    // realm's policy scopes as them. A reader who authenticated nobody renders
    // with no session, reaching only what anyone may read. The authority it
    // renders with also keys it in the ledger, so it is served back only to
    // the reader it was drawn as.
    //
    // An OAuth app's capture renders as the grant's user, with tab tokens the
    // grant bounds in place of the user's sessions (ADR 021 §1.5), and is
    // kept under the app's own reader. A capture that names one without the
    // other, or that this worker can't mint tab tokens for, is refused rather
    // than rendered with the user's sessions.
    let oauth = args.oauth ?? null;
    if (
      oauth
        ? runAs !== oauthCaptureReader(oauth.user) || !createOAuthTabAuth
        : runAs.startsWith(oauthCaptureReader(''))
    ) {
      let message = `${jobIdentity(jobInfo)} an OAuth app's capture needs its grant, its own reader and tab tokens`;
      log.error(message);
      reportStatus(jobInfo, 'finish');
      return { status: 'error', error: message };
    }
    let anonymous = !oauth && runAs === ANONYMOUS_RENDER;
    // Whose permissions the capture renders with.
    let renderUser = oauth
      ? oauth.user
      : anonymous
        ? ANONYMOUS_RENDER
        : ensureFullMatrixUserId(runAs, matrixServerName);
    // Who the capture is kept and served under.
    let renderedAs = oauth ? runAs : renderUser;
    try {
      // The effective set the realm itself enforces: its `users` and `*`
      // grants unioned with the runner's own row. A session token is rejected
      // when its permissions claim differs from that union in either
      // direction, so on a realm that carries a shared grant the runner's row
      // alone is not a mintable set.
      let userPermissions = anonymous
        ? ((
            await fetchRealmPermissions(dbAdapter, new URL(normalizedRealmURL))
          )['*'] ?? [])
        : await fetchEffectiveRealmPermissions(
            dbAdapter,
            new URL(normalizedRealmURL),
            renderUser,
            matrixServerName,
          );
      if (userPermissions.length === 0) {
        let message = `${jobIdentity(jobInfo)} ${runAs} does not have permissions in ${normalizedRealmURL}`;
        log.error(message);
        reportStatus(jobInfo, 'finish');
        emitCapturePerf(
          perfEvent({
            status: 'error',
            persistOutcome: 'skipped',
            permissionsMs: Date.now() - permissionsStart,
          }),
        );
        return {
          status: 'error',
          error: message,
        };
      }

      // Include JWTs for all realms the user has access to so cross-realm
      // card references render correctly during the capture. Only the realm
      // being captured carries the effective set: the per-user enumeration
      // behind the sibling entries reads each realm's own row and its `*` row
      // without unioning them, and never consults `users` rows. An anonymous
      // render carries no session at all, and its requests go unauthenticated.
      //
      // A realm that names a policy can answer the user without their having
      // any permission there, and a render tab never signs in to a realm on
      // its own, so each such realm gets a session carrying the user's
      // effective permissions there, possibly none: the session the realm's
      // own sign-in would hand them. The render's requests there are then
      // judged by the realm's ACL and policy as the user's own would be,
      // which is how it is served what a grant admits the user to, such as
      // the rows a search answers with and their stylesheets.
      let auth: string;
      if (anonymous) {
        auth = JSON.stringify({});
      } else {
        let allUserPermissions = await fetchUserPermissions(dbAdapter, {
          userId: renderUser,
          includePublicRealms: true,
        });
        for (let realm of await fetchRealmsNamingPolicy(dbAdapter)) {
          allUserPermissions[realm] = await fetchEffectiveRealmPermissions(
            dbAdapter,
            new URL(realm),
            renderUser,
            matrixServerName,
          );
        }
        allUserPermissions[normalizedRealmURL] = userPermissions;
        auth = oauth
          ? createOAuthTabAuth!({
              userId: renderUser,
              permissions: allUserPermissions,
              grantId: oauth.grantId,
              resource: oauth.resource ?? undefined,
              scopes: oauth.scopes,
              purpose: 'capture',
              permissionCeiling: 'read',
            })
          : createPrerenderAuth(renderUser, allUserPermissions);
      }
      permissionsMs = Date.now() - permissionsStart;

      // A capture reuses a pooled prerender page that may still hold a module
      // graph a later pass superseded, so the render route must be told which
      // module timeline this capture belongs to. Threading the realm's loader
      // epoch makes it reset that tab's loader when the epoch differs from the
      // one the tab last cleared for — the same synchronization indexing
      // renders (index-runner) and the write-path definition render
      // (definition-lookup) already do. Without it a capture taken right after
      // a module edit can render the old module and persist it under the new
      // generation's ledger key, serving the pre-edit layout until the page is
      // recycled.
      let loaderEpoch = await readRealmLoaderEpoch(
        dbAdapter,
        normalizedRealmURL,
      );
      // A file renders the way indexing renders it: the tab extracts the
      // file's resource through its FileDef, then renders that resource. The
      // extract fetches the file in the tab, under the session built above,
      // so the realm judges that read as the requester's own.
      let renderOptions: RenderRouteOptions =
        kind === 'file'
          ? {
              loaderEpoch,
              fileExtract: true,
              fileRender: true,
              fileDefCodeRef: resolveFileDefCodeRef(new URL(cardId)),
            }
          : { loaderEpoch };
      prerenderStart = Date.now();
      let result = await prerenderer.prerenderCapture({
        realm: normalizedRealmURL,
        url: cardId,
        auth,
        format,
        ...(captureSpec ? { captureSpec } : {}),
        priority: jobInfo?.priority,
        renderOptions,
        // Joins the prerender server's and manager's logs for this render
        // back to the worker job (forwarded as the x-boxel-job-id header by
        // the remote prerenderer; in-process prerenderers ignore it).
        jobId: jobInfo
          ? `${jobInfo.jobId}.${jobInfo.reservationId}`
          : undefined,
      });
      prerenderMs = Date.now() - prerenderStart;
      // The local (in-process) prerenderer resolves to `{response, timings,
      // pool}` while the remote one resolves to the bare response; unwrap so
      // the job result is one shape either way.
      response = (result as any)?.response ?? result;
    } catch (e: any) {
      // A throw here (a permission fetch that failed, a prerender request
      // that exhausted its retries or lost its lease) rejects the job — emit
      // the capture record first, with the stages accumulated so far, or the
      // pipeline's hard-failure class leaves no `capture` event at all.
      emitCapturePerf(
        perfEvent({
          status: 'error',
          persistOutcome: 'skipped',
          permissionsMs: permissionsMs ?? Date.now() - permissionsStart,
          ...(prerenderStart != null
            ? { prerenderMs: Date.now() - prerenderStart }
            : {}),
        }),
      );
      throw e;
    }

    let persistOutcome: CapturePersistOutcome = 'skipped';
    let decodeMs: number | undefined;
    let persistMs: number | undefined;
    if (persist && response.status === 'ready' && response.base64) {
      // The persist identity is the producer's claim about which spec this
      // render satisfies; re-derive the hash from the spec the job actually
      // rendered and refuse a mismatch — a wrong-identity persist would
      // serve this render on some other spec's durable URL until the source
      // generation bumps. One sha256 against a Chrome render. A batch,
      // fitted, or `target` render has no canonical identity (a target
      // crops to one element but sits outside the identity pick, so its
      // hash would collapse onto the geometry-only key), so no persist
      // target can legitimately name one; those hash to null and always
      // refuse.
      let renderedSpecHash =
        isCanonicalCaptureFormat(format) &&
        !captureSpec?.captures &&
        !captureSpec?.envelope &&
        !captureSpec?.target
          ? await captureSpecHash({ format, ...(captureSpec ?? {}) })
          : null;
      if (renderedSpecHash !== persist.captureSpecHash) {
        log.error(
          `${jobIdentity(jobInfo)} capture persist identity hash ${persist.captureSpecHash} does not match the rendered captureSpec's hash ${renderedSpecHash}; refusing to persist this render under another spec's identity`,
        );
      } else if (!mediaCacheAdapter) {
        log.warn(
          `${jobIdentity(jobInfo)} capture asked to persist but this worker has no media cache adapter configured; skipping`,
        );
      } else {
        // Persist failure must not fail the capture: the response still
        // carries the bytes, so the caller can serve (or store) them itself.
        try {
          let decodeStart = Date.now();
          let binary = atob(response.base64);
          let bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          decodeMs = Date.now() - decodeStart;
          let persistStart = Date.now();
          let { deduped } = await putMedia(dbAdapter, mediaCacheAdapter, {
            ...persist,
            renderedAs,
            bytes,
            contentType: response.contentType ?? 'image/png',
            width: response.width ?? null,
            height: response.height ?? null,
          });
          persistMs = Date.now() - persistStart;
          persistOutcome = deduped ? 'deduped' : 'uploaded';
        } catch (e: any) {
          persistOutcome = 'failed';
          log.error(
            `${jobIdentity(jobInfo)} capture failed to persist capture to the media cache`,
            e,
          );
        }
      }
    }

    // The prerender breakdown rides on the response's diagnostics block —
    // the one prerender timing surface that survives the remote wire (see
    // `render-runner.runCaptureAttempt`).
    let diagnostics = response.meta?.diagnostics ?? {};
    let event = perfEvent({
      status: response.status,
      persistOutcome,
      prerenderRequestId: response.meta?.requestId ?? null,
      contentType:
        response.status === 'ready'
          ? (response.contentType ?? 'image/png')
          : null,
      permissionsMs,
      prerenderMs,
      ...(diagnostics.launchMs != null
        ? { launchMs: diagnostics.launchMs }
        : {}),
      ...(diagnostics.waits?.semaphoreMs != null
        ? { semaphoreMs: diagnostics.waits.semaphoreMs }
        : {}),
      ...(diagnostics.waits?.admissionMs != null
        ? { admissionMs: diagnostics.waits.admissionMs }
        : {}),
      ...(diagnostics.waits?.tabQueueMs != null
        ? { tabQueueMs: diagnostics.waits.tabQueueMs }
        : {}),
      ...(diagnostics.waits?.tabStartupMs != null
        ? { tabStartupMs: diagnostics.waits.tabStartupMs }
        : {}),
      ...(diagnostics.waits?.tabProbeMs != null
        ? { tabProbeMs: diagnostics.waits.tabProbeMs }
        : {}),
      ...(diagnostics.tabReused != null
        ? { tabReused: diagnostics.tabReused }
        : {}),
      ...(diagnostics.renderElapsedMs != null
        ? { renderMs: diagnostics.renderElapsedMs }
        : {}),
      ...(diagnostics.captureNavMs != null
        ? { navMs: diagnostics.captureNavMs }
        : {}),
      ...(diagnostics.captureSettleMs != null
        ? { settleMs: diagnostics.captureSettleMs }
        : {}),
      ...(diagnostics.captureImagePaintMs != null
        ? { imagePaintMs: diagnostics.captureImagePaintMs }
        : {}),
      ...(diagnostics.cdpCaptureMs != null
        ? { cdpCaptureMs: diagnostics.cdpCaptureMs }
        : {}),
      ...(decodeMs != null ? { decodeMs } : {}),
      ...(persistMs != null ? { persistMs } : {}),
    });
    emitCapturePerf(event);
    if (
      persist &&
      (persistOutcome === 'uploaded' || persistOutcome === 'deduped')
    ) {
      // Best-effort: the ledger copy of the breakdown must never fail the
      // capture.
      try {
        await updateMediaCacheDiagnostics(
          dbAdapter,
          { ...persist, renderedAs },
          { ...event },
        );
      } catch (e: any) {
        log.warn(
          `${jobIdentity(jobInfo)} failed to record capture diagnostics on the ledger row`,
          e,
        );
      }
    }

    reportStatus(jobInfo, 'finish');
    return response;
  };
