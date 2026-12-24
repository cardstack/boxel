// `runWorkerRequest`: a request a background job made, as a procedure. The
// work of `POST /_worker-request`, which only the worker manager calls,
// forwarding a typed request a worker child handed it with the worker
// request's signature. A worker holds no matrix client, so what needs one
// comes here. The request is dispatched on its `type`, so a
// worker-originated request adds a case here (and a manager-side forwarder)
// without changing the transport; `broadcast-realm-event` is one.

import { logger } from '@cardstack/runtime-common';
import type { RealmEventContent } from '@cardstack/base/matrix-event';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { ServerClearance } from '../clearance.ts';
import type {
  AdmittedRequester,
  ServerDescriptor,
  ServerProcedure,
} from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm:worker-request');

type Reads = Pick<RealmServerDeps, 'reconciler'>;

// A worker request, as the codec decoded it.
export type WorkerRequest = {
  type: 'broadcast-realm-event';
  event: RealmEventContent;
  // The event's realm, in its registered form.
  realm: string;
};

// The call is about the server, and only the worker manager makes it.
export const runWorkerRequestDescriptor: ServerDescriptor<'service'> = {
  name: 'runWorkerRequest',
  level: 'write',
  target: 'server',
  posture: { callers: 'service', service: { name: 'worker' } },
};

export const runWorkerRequest: ServerProcedure<
  WorkerRequest,
  { ok: true },
  'service',
  Reads
> = defineProcedure(runWorkerRequestDescriptor, runWorkerRequestRun);

async function runWorkerRequestRun(
  request: WorkerRequest,
  clearance: ServerClearance<AdmittedRequester<'service'>>,
  { reconciler }: Reads,
): Promise<{ ok: true } | Refusal> {
  switch (request.type) {
    case 'broadcast-realm-event':
      return await broadcastRealmEvent(request, clearance, reconciler);
  }
}

// Broadcasts through the realm's matrix session-room plumbing, so the event
// reaches subscribed hosts exactly as a web-tier-originated event does.
// Routing every request through the single worker manager avoids the
// per-replica fan-out a Postgres NOTIFY re-broadcast would cause. The realm
// is mounted through the reconciler, so a realm not touched on this process
// since the last restart still mounts on demand: the request may land on any
// replica behind the load balancer, not necessarily one that already has the
// realm mounted.
async function broadcastRealmEvent(
  { event, realm: realmURL }: WorkerRequest,
  clearance: ServerClearance<AdmittedRequester<'service'>>,
  reconciler: Reads['reconciler'],
): Promise<{ ok: true } | Refusal> {
  let realm;
  try {
    realm = await reconciler.lookupOrMount(realmURL);
  } catch (e: any) {
    throw new ProcedureFailure(500, e.message);
  }
  if (!realm) {
    return {
      refusal: true,
      kind: 'final',
      reason: { code: 'not-found', id: realmURL },
      requester: clearance.requester,
      message: `realm ${realmURL} does not exist on this server`,
    };
  }

  try {
    await realm.broadcastEvent(event);
  } catch (e: any) {
    log.error(`failed to broadcast worker realm event for ${realmURL}:`, e);
    throw new ProcedureFailure(500, e.message);
  }
  return { ok: true };
}
