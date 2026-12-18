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
  stageSeenReindexRequests,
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

    // Requests wait for a later deploy when the hook can't read them, or can't
    // read or write the record of seen requests: requests queued but never
    // recorded would be queued again on every deploy. Either way the
    // checksum's reindex is still queued. The error goes to Sentry and into the
    // response body, but the hook still answers 200: a failed hook fails the
    // whole release, which in production skips the jobs that wait on it
    // (ADR 063 §1.6).
    let newReindexRequests: string[] = [];
    let recordNewReindexRequests: (() => void) | undefined;
    let reindexRequestsError: string | undefined;
    try {
      let seen = readSeenReindexRequests();
      let unseen = listReindexRequests().filter((name) => !seen.has(name));
      if (unseen.length > 0) {
        recordNewReindexRequests = stageSeenReindexRequests([
          ...seen,
          ...unseen,
        ]);
      }
      newReindexRequests = unseen;
    } catch (error) {
      Sentry.captureException(error);
      reindexRequestsError = `Reindex requests wait for a later deploy: ${error}`;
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
      if (recordNewReindexRequests) {
        try {
          recordNewReindexRequests();
        } catch (error) {
          Sentry.captureException(error);
          reindexRequestsError = `Reindex requests were queued but not recorded, so the next deploy queues them again: ${error}`;
        }
      }
      if (checksumChanged) {
        boxelUIChecker.writeCurrentBoxelUIChecksum(
          boxelUiChangeCheckerResult.currentChecksum,
        );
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
