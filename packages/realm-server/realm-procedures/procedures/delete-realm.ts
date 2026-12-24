// `deleteRealm`: deleting a source realm and its published copies, as a
// procedure. The work of `DELETE /_delete-realm`, whose codec
// (`handlers/handle-delete-realm.ts`) reads the realm from the body and
// refuses a bootstrap or published realm before Clear. Clear then refuses a
// caller who doesn't administer the realm; an OAuth caller reaches the route
// only with a write scope, which the descriptor's level holds it to.

import {
  logger,
  namedRealmUsers,
  ri,
  type RealmPermissions,
  type RealmResourceIdentifier,
} from '@cardstack/runtime-common';
import { pauseReadersOfRealm } from '@cardstack/runtime-common/automations';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import * as Sentry from '@sentry/node';
import { notifyRealmsListUpdated } from '../../handlers/archive-realm-utils.ts';
import { deleteSourceRealm } from '../../handlers/handle-delete-realm.ts';
import {
  realmServerAutomationChangeReporter,
  realmServerRunChangeReporter,
} from '../../lib/run-change-reporter.ts';
import {
  addToWorkspaceList,
  removeFromWorkspaceList,
  WorkspaceListEditError,
} from '../../lib/workspace-list.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';

const log = logger('realm-server');

// The call names one source realm, whose administrators alone may delete it.
export const deleteRealmDescriptor = {
  name: 'deleteRealm',
  level: 'write',
  target: 'realm',
  posture: {
    callers: 'user',
    asAdministrator: true,
    messages: {
      forbidden: (caller: string) =>
        `${caller} does not have enough permission to delete this realm`,
    },
  },
} as const satisfies ServerDescriptor<'user'>;

type Reads = Pick<
  RealmServerDeps,
  | 'dbAdapter'
  | 'matrixClient'
  | 'matrixAdminUsername'
  | 'matrixAdminPassword'
  | 'realmsRootPath'
  | 'hostURLResolver'
  | 'changeJournal'
  | 'virtualNetwork'
  | 'reconciler'
  | 'sendEvent'
>;

// The deleted realm.
export interface DeletedRealm {
  realm: string;
}

export const deleteRealm: ServerProcedure<
  Record<string, never>,
  DeletedRealm,
  'user',
  Reads
> = defineProcedure(deleteRealmDescriptor, deleteRealmRun);

async function deleteRealmRun(
  _input: Record<string, never>,
  clearance: ServerClearance<UserRequester>,
  host: Reads,
): Promise<DeletedRealm> {
  let { subject, requester } = clearance;
  if (subject.kind !== 'realm') {
    throw new Error('deleteRealm was cleared for something other than a realm');
  }
  let { realm: realmURL, registry, rows: permissions } = subject;
  let ownerUserId = requester.bearer;
  let { dbAdapter } = host;

  // For a caller with an OAuth token the realm leaves the workspace list
  // here, so that the delete and the list edit succeed or fail together.
  // The list edit comes first, since the delete can't be undone and the
  // list edit can: a list that can't be edited deletes nothing, and a
  // delete that fails puts the realm back on the list it was on. A caller
  // with a session token edits the list itself after the delete, as the
  // app and every boxel-cli signed in to Matrix do, and would report a
  // realm it found already gone as a failure.
  let putBack = async () => {
    try {
      await addToWorkspaceList(host, ownerUserId, realmURL);
    } catch (restoreError: any) {
      log.error(
        `${realmURL} was not deleted, and could not be put back on ${ownerUserId}'s workspace list: ${restoreError?.message ?? restoreError}`,
      );
      Sentry.captureException(restoreError);
    }
  };
  let listEdit = { changed: false };
  try {
    if (requester.via === 'oauth') {
      listEdit = await removeFromWorkspaceList(host, ownerUserId, realmURL);
    }
  } catch (error: any) {
    log.error(
      `could not remove ${realmURL} from ${ownerUserId}'s workspace list, so it was not deleted: ${error?.message ?? error}`,
    );
    Sentry.captureException(error);
    // The removal may have reached the list before Matrix stopped
    // answering, and the realm stays, so it goes back on the list.
    if (error instanceof WorkspaceListEditError && error.mayHaveChanged) {
      await putBack();
    }
    throw new ProcedureFailure(
      503,
      'The workspace was not deleted, because your workspace list could not be updated. Try again.',
    );
  }

  let readers: RealmResourceIdentifier[];
  try {
    readers = await deleteSourceRealm(host, {
      realmURL,
      registryId: registry.id,
      diskId: registry.diskId,
      deletedBy: ownerUserId,
    });
  } catch (error) {
    if (listEdit.changed) {
      await putBack();
    }
    throw error;
  }

  // The automations in other realms whose runs read the realm stop, paused
  // with `read-realm-deleted`. The delete already took the realm from what
  // their payers agreed to, so a pause that fails here is reported, and the
  // next run's admission pauses the automation instead.
  try {
    await pauseReadersOfRealm(
      dbAdapter,
      ri(host.virtualNetwork.unresolveURL(realmURL)),
      { reason: 'read-realm-deleted', automationIds: readers },
      {
        reportRunChange: realmServerRunChangeReporter({
          dbAdapter,
          virtualNetwork: host.virtualNetwork,
          reconciler: host.reconciler,
        }),
        reportAutomationChange: realmServerAutomationChangeReporter({
          virtualNetwork: host.virtualNetwork,
          reconciler: host.reconciler,
        }),
      },
    );
  } catch (error: any) {
    log.error(
      `couldn't pause the automations that read ${realmURL} after deleting it: ${error?.message ?? error}`,
    );
    Sentry.captureException(error);
  }

  await notifyDeleted(host.sendEvent, permissions);
  return { realm: realmURL };
}

// Tells everyone the realm named that their realm list changed, so a session
// viewing the workspace chooser drops the deleted realm without a reload.
// Best-effort: the realm is already gone, so a failed notify must not turn a
// successful delete into an error.
async function notifyDeleted(
  sendEvent: Reads['sendEvent'],
  permissions: RealmPermissions,
): Promise<void> {
  try {
    await notifyRealmsListUpdated(sendEvent, namedRealmUsers(permissions));
  } catch (error) {
    Sentry.captureException(error);
  }
}
