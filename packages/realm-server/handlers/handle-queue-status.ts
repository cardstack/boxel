import type Koa from 'koa';
import { param, query, SupportedMimeType } from '@cardstack/runtime-common';
import { SHADOW_INDEX_JOB_TYPE } from '@cardstack/runtime-common/worker';
import { setContextResponse } from '../middleware/index.ts';
import type { CreateRoutesArgs } from '../routes.ts';
import { isAuthorizedToViewMonitoring } from '../utils/monitoring.ts';

export default function handleQueueStatusRequest({
  dbAdapter,
  realmServerSecretSeed,
}: CreateRoutesArgs): (ctxt: Koa.Context, next: Koa.Next) => Promise<void> {
  return async function (ctxt: Koa.Context, _next: Koa.Next) {
    if (
      !(await isAuthorizedToViewMonitoring(ctxt.request, realmServerSecretSeed))
    ) {
      return setContextResponse(
        ctxt,
        new Response('Unauthorized', {
          status: 401,
        }),
      );
    }
    // Shadow jobs are left out: only the shadow-index lane claims them, so a
    // backlog of them, or the shadow turned on with no shadow lane, is no
    // work waiting on the workers this count sizes.
    let [{ pending_job_count }] = (await query(dbAdapter, [
      `SELECT COUNT(*) as pending_job_count FROM jobs WHERE status='unfulfilled' AND job_type <>`,
      param(SHADOW_INDEX_JOB_TYPE),
    ])) as {
      pending_job_count: string;
    }[];
    return setContextResponse(
      ctxt,
      new Response(
        JSON.stringify({
          data: {
            type: 'queue-status',
            id: 'queue-status',
            attributes: {
              pending: parseInt(pending_job_count, 10),
            },
          },
        }),
        {
          headers: { 'content-type': SupportedMimeType.JSONAPI },
        },
      ),
    );
  };
}
