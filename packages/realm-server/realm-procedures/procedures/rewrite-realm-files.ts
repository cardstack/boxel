// `rewriteRealmFiles`: a platform rewrite of one realm's files, as a
// procedure. A worker job asks for it over the signed worker-request channel
// (`handlers/handle-worker-request.ts`), which is the only way in: no route
// or connector tool serves it, and Clear admits no other caller.
//
// The work is the realm's (`Realm.rewriteFiles`). Clear refuses an archived
// realm before it is mounted.

import {
  isCardError,
  type RealmFileRewrite,
  type RealmRewriteResult,
} from '@cardstack/runtime-common';
import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { WorkerRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { notFound, unprocessable } from '../work-refusals.ts';

type Host = Pick<RealmServerDeps, 'reconciler'>;

export const rewriteRealmFilesDescriptor: ServerDescriptor<'worker'> = {
  name: 'rewriteRealmFiles',
  level: 'write',
  target: 'realm',
  posture: { callers: 'worker', refuseArchived: true },
};

export interface RewriteRealmFilesInput {
  files: RealmFileRewrite[];
  // Put on the rewrite's revision (see `Realm.rewriteFiles`).
  correlationId?: string;
}

export const rewriteRealmFiles: ServerProcedure<
  RewriteRealmFilesInput,
  RealmRewriteResult,
  'worker',
  Host
> = defineProcedure(rewriteRealmFilesDescriptor, rewriteRealmFilesRun);

async function rewriteRealmFilesRun(
  { files, correlationId }: RewriteRealmFilesInput,
  { requester, subject }: ServerClearance<WorkerRequester>,
  { reconciler }: Host,
): Promise<RealmRewriteResult | Refusal> {
  if (subject.kind !== 'realm') {
    throw new Error(`rewriteRealmFiles was cleared for a ${subject.kind}`);
  }
  let realm = await reconciler.lookupOrMount(subject.realm);
  if (!realm) {
    return notFound(
      requester,
      `realm ${subject.realm} does not exist on this server`,
    );
  }
  try {
    return await realm.rewriteFiles(files, { correlationId });
  } catch (e: unknown) {
    if (isCardError(e) && e.status < 500) {
      return unprocessable(requester, e.message);
    }
    throw e;
  }
}
