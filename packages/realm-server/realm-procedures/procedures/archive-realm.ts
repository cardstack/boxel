// `archiveRealm` and `unarchiveRealm`: archiving a source realm and
// restoring it, as procedures. The work of `POST /_archive-realm` and `POST
// /_unarchive-realm`, whose codecs (`handlers/handle-archive-realm.ts`) read
// the realm from the body.
//
// Only a source realm is archived, and only by its administrators: the
// adapters refuse any other kind of realm before Clear, and Clear refuses a
// caller who doesn't administer the realm. A world-readable realm is a
// shared resource, so the work refuses to archive or restore one. An OAuth
// caller reaches either route only with a write scope, which the descriptor's
// level holds it to.

import {
  archiveRealm as markRealmArchived,
  cancelAllJobsInLaneFamily,
  isRealmArchived,
  logger,
  namedRealmUsers,
  ri,
  systemInitiatedPriority,
  unarchiveRealm as markRealmUnarchived,
  type RealmPermissions,
} from '@cardstack/runtime-common';
import { indexingConcurrencyGroup } from '@cardstack/runtime-common/jobs/indexing';
import {
  pauseReadersOfRealm,
  pauseRealmAutomations,
} from '@cardstack/runtime-common/automations';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import { FULL_REINDEX_JOB_TIMEOUT_SEC } from '@cardstack/runtime-common/tasks/full-reindex';
import * as Sentry from '@sentry/node';
import { notifyRealmsListUpdated } from '../../handlers/archive-realm-utils.ts';
import {
  realmServerAutomationChangeReporter,
  realmServerRunChangeReporter,
} from '../../lib/run-change-reporter.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { unprocessable } from '../work-refusals.ts';

const archiveLog = logger('handle-archive');
const unarchiveLog = logger('handle-unarchive');

// What an archive or a restore answers: the realm, archived or not, and the
// permission rows the answer discloses the realm with.
export interface ArchiveOutcome {
  realm: string;
  archived: boolean;
  permissions: RealmPermissions;
}

type ArchiveAction = 'archive' | 'unarchive';

function archiveDescriptor<N extends string>(
  name: N,
  action: ArchiveAction,
): ServerDescriptor<'user'> & { name: N } {
  return {
    name,
    level: 'write',
    target: 'realm',
    posture: {
      callers: 'user',
      asAdministrator: true,
      messages: {
        forbidden: (caller, realm) =>
          `${caller} does not have enough permission to ${action} realm ${realm}`,
      },
    },
  };
}

// The call names one source realm, whose administrators alone may archive it.
export const archiveRealmDescriptor = archiveDescriptor(
  'archiveRealm',
  'archive',
);

// The call names one source realm, whose administrators alone may restore it.
export const unarchiveRealmDescriptor = archiveDescriptor(
  'unarchiveRealm',
  'unarchive',
);

type ArchiveReads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'sendEvent' | 'virtualNetwork' | 'reconciler'
>;
type UnarchiveReads = Pick<
  RealmServerDeps,
  'dbAdapter' | 'queue' | 'sendEvent'
>;

export const archiveRealm: ServerProcedure<
  Record<string, never>,
  ArchiveOutcome,
  'user',
  ArchiveReads
> = defineProcedure(archiveRealmDescriptor, archiveRealmRun);

export const unarchiveRealm: ServerProcedure<
  Record<string, never>,
  ArchiveOutcome,
  'user',
  UnarchiveReads
> = defineProcedure(unarchiveRealmDescriptor, unarchiveRealmRun);

// The realm and its permission rows, as Clear judged them, or the refusal
// of a world-readable realm, which is neither archived nor restored.
function archivable(
  clearance: ServerClearance<UserRequester>,
  action: ArchiveAction,
): { realm: string; permissions: RealmPermissions } | Refusal {
  let { subject } = clearance;
  if (subject.kind !== 'realm') {
    throw new Error(`${action} was cleared for something other than a realm`);
  }
  if (subject.rows['*']?.includes('read')) {
    return unprocessable(
      clearance.requester,
      `Realm ${subject.realm} is public and cannot be ${action}d`,
    );
  }
  return { realm: subject.realm, permissions: subject.rows };
}

// Tells everyone the realm names that their realm list changed. Best-effort:
// the realm is already changed, so a failed notify must not turn a success
// into an error.
async function notifyListChanged(
  sendEvent: RealmServerDeps['sendEvent'],
  permissions: RealmPermissions,
): Promise<void> {
  try {
    await notifyRealmsListUpdated(sendEvent, namedRealmUsers(permissions));
  } catch (error) {
    Sentry.captureException(error);
  }
}

async function archiveRealmRun(
  _input: Record<string, never>,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter, sendEvent, virtualNetwork, reconciler }: ArchiveReads,
): Promise<ArchiveOutcome | Refusal> {
  let target = archivable(clearance, 'archive');
  if ('refusal' in target) {
    return target;
  }
  let { realm: realmURL, permissions } = target;
  try {
    // An archived realm's automations stop with it: each is paused, and its
    // pending and running runs canceled, until a direct writer resumes it.
    // They pause before the realm is marked archived, so a failure in
    // between leaves the realm visible with its automations stopped, never
    // archived with them running, and a retry archives it. They pause once
    // more after it: a switch-on or resume that read the realm as not yet
    // archived commits before that second pause reads the realm's
    // automations (see `lockRealmAutomations`), and one that starts later
    // finds the realm archived and is refused.
    //
    // The automations in other realms whose runs read this realm stop the
    // same way, paused with `read-realm-archived`, since an archived realm
    // answers none of their reads.
    let reporters = {
      reportRunChange: realmServerRunChangeReporter({
        dbAdapter,
        virtualNetwork,
        reconciler,
      }),
      reportAutomationChange: realmServerAutomationChangeReporter({
        virtualNetwork,
        reconciler,
      }),
    };
    let realm = ri(virtualNetwork.unresolveURL(realmURL));
    let pauseAutomations = async () => {
      await pauseRealmAutomations(dbAdapter, realm, reporters);
      await pauseReadersOfRealm(
        dbAdapter,
        realm,
        { reason: 'read-realm-archived' },
        reporters,
      );
    };
    await pauseAutomations();
    await markRealmArchived(dbAdapter, new URL(realmURL));
    await pauseAutomations();
    // Stop the realm's indexer: cancel any in-flight from-scratch /
    // incremental-index job and drop the pending queue in every lane of this
    // realm's index lane family. Mirrors the realm-level cancel-jobs endpoint
    // (Realm.handleCancelJobsRequest). `cancelAllJobsInLaneFamily` marks jobs
    // rejected and emits NOTIFY jobs_finished so peer replicas evict
    // job-scoped search-cache rows. The unarchive flow rebuilds boxel_index
    // from disk via the full-reindex enqueue, so any partial work left behind
    // by an in-flight cancellation is discarded on restore.
    await cancelAllJobsInLaneFamily(
      dbAdapter,
      indexingConcurrencyGroup(realmURL),
    );
  } catch (error: any) {
    archiveLog.error(`Error archiving realm ${realmURL}:`, error);
    Sentry.captureException(error);
    throw new ProcedureFailure(500, error.message);
  }
  // A session viewing the workspace chooser drops the realm from Your
  // Workspaces, and moves it into Archived if that session already has the
  // Archived section open, without a reload.
  await notifyListChanged(sendEvent, permissions);
  return { realm: realmURL, archived: true, permissions };
}

async function unarchiveRealmRun(
  _input: Record<string, never>,
  clearance: ServerClearance<UserRequester>,
  { dbAdapter, queue, sendEvent }: UnarchiveReads,
): Promise<ArchiveOutcome | Refusal> {
  let target = archivable(clearance, 'unarchive');
  if ('refusal' in target) {
    return target;
  }
  let { realm: realmURL, permissions } = target;
  try {
    // Only a realm that was archived needs its index rebuilt: restoring an
    // active realm changes nothing and must not start an expensive full
    // reindex.
    let wasArchived = await isRealmArchived(dbAdapter, new URL(realmURL));

    await markRealmUnarchived(dbAdapter, new URL(realmURL));

    if (wasArchived) {
      // A realm's index is left to rot while it is archived, so restoring it
      // requires a full reindex to rebuild boxel_index from disk. Enqueued
      // rather than awaited so the answer returns promptly; the indexer owns
      // how a restored realm is brought back into the index sweep.
      await queue.publish<void>({
        jobType: `full-reindex`,
        concurrencyGroup: `full-reindex-group`,
        timeout: FULL_REINDEX_JOB_TIMEOUT_SEC,
        priority: systemInitiatedPriority,
        args: { realmUrls: [realmURL] },
      });
    }
  } catch (error: any) {
    unarchiveLog.error(`Error unarchiving realm ${realmURL}:`, error);
    Sentry.captureException(error);
    throw new ProcedureFailure(500, error.message);
  }
  // A session viewing the workspace chooser restores the realm to Your
  // Workspaces, and drops it from the Archived section if that session
  // already has it open, without a reload.
  await notifyListChanged(sendEvent, permissions);
  return { realm: realmURL, archived: false, permissions };
}
