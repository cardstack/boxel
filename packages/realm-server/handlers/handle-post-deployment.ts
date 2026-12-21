import type Koa from 'koa';
import * as Sentry from '@sentry/node';
import {
  SupportedMimeType,
  systemInitiatedPriority,
} from '@cardstack/runtime-common';
import { FULL_REINDEX_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/full-reindex';
import {
  sendResponseForUnauthorizedRequest,
  setContextResponse,
} from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import { boxelUIChecker } from '../lib/boxel-ui-change-checker.ts';
import { getFullReindexRealmUrls } from '../lib/full-reindex-realm-urls.ts';
import {
  listReindexRequests,
  readSeenReindexRequests,
  recordSeenReindexRequests,
} from '../lib/reindex-requests.ts';

export default function handlePostDeployment({
  assetsURL,
  dbAdapter,
  definitionLookup,
  queue,
  realmServerSecretSeed,
  reportHostShell,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    if (ctxt.request.headers.authorization !== realmServerSecretSeed) {
      sendResponseForUnauthorizedRequest(ctxt, 'Unauthorized');
      return;
    }

    // This hook fires after the deploy reports the service stable, so the new
    // host shell is live and load-balancer-routable. Re-report the host-shell
    // token to the prerender manager from here so the fleet's recycle signal
    // reflects the now-serving shell, closing the rolling-deploy window where
    // the boot-time report could precede the new task receiving traffic.
    // Fire-and-forget — best-effort, must not affect the hook's response.
    void reportHostShell?.();

    await definitionLookup.clearAllDefinitions();

    let boxelUiChangeCheckerResult =
      await boxelUIChecker.compareCurrentBoxelUIChecksum(assetsURL);

    let checksumChanged =
      boxelUiChangeCheckerResult.currentChecksum !==
      boxelUiChangeCheckerResult.previousChecksum;

    // Requests that can't be read wait for a later deploy rather than keep the
    // checksum's reindex from being queued. The error goes to Sentry and into
    // the response body, but the hook still answers 200: a failed hook fails
    // the whole release, which in production skips the jobs that wait on it
    // (ADR 063 §1.6).
    let seenReindexRequests = new Set<string>();
    let newReindexRequests: string[] = [];
    let reindexRequestsError: string | undefined;
    try {
      seenReindexRequests = readSeenReindexRequests();
      newReindexRequests = listReindexRequests().filter(
        (name) => !seenReindexRequests.has(name),
      );
    } catch (error) {
      Sentry.captureException(error);
      reindexRequestsError = String(error);
    }

    if (checksumChanged || newReindexRequests.length > 0) {
      let realmUrls = await getFullReindexRealmUrls(dbAdapter);

      // A deploy's reindex: no realm's users asked for it, so no realm's pass
      // announces anything to its subscribers (see
      // `fromScratchAnnounces`).
      await queue.publish<void>({
        jobType: `full-reindex`,
        concurrencyGroup: `full-reindex-group`,
        timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
        priority: systemInitiatedPriority,
        args: {
          realmUrls,
          realmEvents: false,
        },
      });

      // Recorded only once the queue has the job, so a failed publish leaves
      // both triggers to fire on the next deploy.
      if (checksumChanged) {
        boxelUIChecker.writeCurrentBoxelUIChecksum(
          boxelUiChangeCheckerResult.currentChecksum,
        );
      }
      if (newReindexRequests.length > 0) {
        recordSeenReindexRequests([
          ...seenReindexRequests,
          ...newReindexRequests,
        ]);
      }
    }

    await setContextResponse(
      ctxt,
      new Response(
        JSON.stringify(
          {
            ...boxelUiChangeCheckerResult,
            newReindexRequests,
            ...(reindexRequestsError ? { reindexRequestsError } : {}),
          },
          null,
          2,
        ),
        {
          headers: { 'content-type': SupportedMimeType.JSON },
        },
      ),
    );
  };
}
