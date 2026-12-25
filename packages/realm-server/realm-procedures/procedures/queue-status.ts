// `readQueueStatus`: how many jobs wait for the workers, as a procedure. The
// work of `GET /_queue-status`, which the monitor reads to size the workers;
// only the monitor, with the monitoring token, calls it.

import { param, query } from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import { SHADOW_INDEX_JOB_TYPE } from '@cardstack/runtime-common/worker';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

type Reads = Pick<RealmServerDeps, 'dbAdapter'>;

export interface QueueStatus {
  pending: number;
}

// The call is about the server, and only the monitor makes it.
export const readQueueStatusDescriptor: ServerDescriptor<'service'> = {
  name: 'readQueueStatus',
  level: 'read',
  target: 'server',
  posture: { callers: 'service', service: { name: 'monitoring' } },
};

export const readQueueStatus: ServerProcedure<
  Record<string, never>,
  QueueStatus,
  'service',
  Reads
> = defineProcedure(readQueueStatusDescriptor, readQueueStatusRun);

async function readQueueStatusRun(
  _input: Record<string, never>,
  _clearance: ServerClearance<AdmittedRequester<'service'>>,
  { dbAdapter }: Reads,
): Promise<QueueStatus> {
  // Shadow jobs are left out: only the shadow-index lane claims them, so a
  // backlog of them, or the shadow turned on with no shadow lane, is no
  // work waiting on the workers this count sizes.
  let [{ pending_job_count }] = (await query(dbAdapter, [
    `SELECT COUNT(*) as pending_job_count FROM jobs WHERE status='unfulfilled' AND job_type <>`,
    param(SHADOW_INDEX_JOB_TYPE),
  ])) as {
    pending_job_count: string;
  }[];
  return { pending: parseInt(pending_job_count, 10) };
}
