// `createWorkspace`: a new workspace for the caller, as a procedure. The work
// of `POST /_create-realm`, which the route's adapter (`handlers/
// handle-create-realm.ts`) and the connector's `RealmAccess` call alike, so both
// give one answer for one caller.
//
// The workspace is a source realm at the endpoint the call names, under the
// caller's own prefix on this server, owned by the caller (`createRealm`).
// An endpoint that already holds a realm is refused `already-exists`, so a
// retry whose first attempt landed makes no second workspace. A realm at this
// server's origin, or an endpoint a realm URL can't hold, is refused
// `invalid-input`.
//
// For an OAuth caller the new workspace joins its owner's workspace list here,
// before the answer, so that the workspace and the list edit succeed or fail
// together: a workspace the list can't take is deleted again, and the call
// fails. A caller with a session token edits the list itself after the
// answer, as the app and every boxel-cli signed in to Matrix do. An OAuth
// call refused because the caller's own workspace is already there puts that
// workspace back on the list, since an earlier create may have left it off.
//
// The procedure admits nobody itself: the realm server's Clear does, at
// `write`, as the descriptor below asks (`clear.ts`), so an OAuth token whose
// scopes only read is refused there, before the procedure runs.

import * as Sentry from '@sentry/node';
import {
  fetchRealmPermissions,
  logger,
  param,
  query,
  type RealmInfo,
} from '@cardstack/runtime-common';
import { REALMS_LIST_UPDATED_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';
import {
  defineProcedure,
  ProcedureFailure,
} from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import {
  createRealm,
  RealmCreationRefused,
} from '../../handlers/create-realm.ts';
import { deleteSourceRealm } from '../../handlers/handle-delete-realm.ts';
import {
  addToWorkspaceList,
  removeFromWorkspaceList,
  WorkspaceListEditError,
} from '../../lib/workspace-list.ts';
import type { ServerClearance } from '../clearance.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import type { RealmServerDeps } from '../server.ts';
import { alreadyExists, invalidInput } from '../work-refusals.ts';
import { pseudonym } from '../../lib/oauth-provider/events.ts';

const log = logger('realm-server');

// The route's `data.attributes`: the workspace's endpoint (its path segment
// under the caller's prefix) and name, with its optional appearance. Any
// other attribute the route's body carries is echoed in the answer, as the
// route echoes it.
export interface CreateWorkspaceInput {
  endpoint: string;
  name: string;
  backgroundURL?: string;
  iconURL?: string;
}

// The workspace made: its URL, and the attributes the answer gives it (what
// the call sent, what the realm's info records, and that sibling instances
// mount it on their first request).
export interface CreatedWorkspace {
  url: string;
  attributes: Record<string, unknown>;
}

// How a failure to create the workspace that the work didn't word (the
// database or the disk didn't answer) is worded to a connector caller and
// named in the log line. The route answers its own `500`.
export const CREATE_WORKSPACE_FAILURE = {
  answer: 'The workspace could not be created. Try again.',
  log: 'create a workspace',
};

export const createWorkspaceDescriptor = {
  name: 'createWorkspace',
  level: 'write',
  target: 'caller',
  posture: { callers: 'user' },
  // Through `/mcp`, each create also takes a token from the connection's
  // `create-workspace` bucket. The route's adapter takes no bucket.
  limits: { bucket: 'create-workspace' },
} as const satisfies ServerDescriptor<'user'>;

// What the procedure reads and writes: what `createRealm` makes a realm with,
// the caller's workspace list, what deleting a realm again takes, and the
// event that tells the owner's other sessions their list changed.
type Host = Pick<
  RealmServerDeps,
  | 'serverURL'
  | 'realms'
  | 'dbAdapter'
  | 'virtualNetwork'
  | 'realmsRootPath'
  | 'reconciler'
  | 'changeJournal'
  | 'matrixClient'
  | 'matrixAdminUsername'
  | 'matrixAdminPassword'
  | 'hostURLResolver'
  | 'sendEvent'
>;

export const createWorkspace: ServerProcedure<
  CreateWorkspaceInput,
  CreatedWorkspace,
  'user',
  Host
> = defineProcedure(createWorkspaceDescriptor, createWorkspaceRun);

// The JSON:API document a created workspace is answered with, by the route
// (`202`) and by the connector alike.
export function createdWorkspaceDocument({
  url,
  attributes,
}: CreatedWorkspace) {
  return { data: { type: 'realm' as const, id: url, attributes } };
}

async function createWorkspaceRun(
  input: CreateWorkspaceInput,
  clearance: ServerClearance<UserRequester>,
  host: Host,
): Promise<CreatedWorkspace | Refusal> {
  let { requester } = clearance;
  // The caller owns what it creates: nothing in the input names an owner.
  let ownerUserId = requester.bearer;
  let oauth = requester.oauth !== undefined;
  let names = logNamesFor(clearance.transport, ownerUserId);
  let overHTTP = names.overHTTP;
  let { endpoint, name, backgroundURL, iconURL } = input;
  let url: string;
  let info: Partial<RealmInfo>;
  let start = Date.now();
  try {
    ({ url, info } = await createRealm(
      { ...host, serverURL: new URL(host.serverURL) },
      { ownerUserId, endpoint, name, backgroundURL, iconURL },
    ));
    log.debug(`created ${names.realm(url)} in ${Date.now() - start} ms`);
  } catch (e: any) {
    if (e instanceof RealmCreationRefused) {
      if (e.existingRealmURL === undefined) {
        return invalidInput(requester, e.message);
      }
      if (oauth) {
        await addOwnRealmToList(host, ownerUserId, e.existingRealmURL, names);
      }
      return alreadyExists(requester, e.existingRealmURL, e.message);
    }
    // Over `/mcp` the failure is reported where `/mcp` answers it.
    if (overHTTP) {
      log.error(`Error creating realm '${name}' for user ${ownerUserId}`, e);
    }
    throw e;
  } finally {
    let creationTimeMs = Date.now() - start;
    if (creationTimeMs > 30_000) {
      let msg = overHTTP
        ? `it took a long time, ${creationTimeMs} ms, to create realm for ${ownerUserId}, ${JSON.stringify(
            input,
          )}`
        : `it took a long time, ${creationTimeMs} ms, to create a realm for ${names.user} over /mcp`;
      console.error(msg);
      Sentry.captureMessage(msg);
    }
  }

  if (oauth) {
    await addToOwnersList(host, ownerUserId, url, names);
  }

  // Tell the owner's other sessions their realm list changed so a session
  // viewing the workspace chooser refreshes without a reload. Best-effort:
  // the realm is already created, so a failed notify must not turn a
  // successful creation into an error.
  try {
    await host.sendEvent(ownerUserId, REALMS_LIST_UPDATED_EVENT_TYPE);
  } catch (e: any) {
    if (names.overHTTP) {
      log.error(
        `Failed to send ${REALMS_LIST_UPDATED_EVENT_TYPE} event after creating ${names.realm(url)} for ${names.user}`,
        e,
      );
    } else {
      log.error(
        `Failed to send ${REALMS_LIST_UPDATED_EVENT_TYPE} event after creating ${names.realm(url)} for ${names.user}: ${names.error(e)}`,
      );
      Sentry.captureException(e);
    }
  }

  // `createRealm` wrote the realm's directory and its `realm_registry` row,
  // then mounted and started it on this instance, so it is indexed here.
  // `pending` is for sibling instances, which pick the realm up via NOTIFY
  // realm_registry and mount it on its first request there. Clients should
  // poll `<url>/_readiness-check` before treating it as ready everywhere.
  return { url, attributes: { ...input, ...info, status: 'pending' } };
}

// How the work's log lines name the caller, a realm and an error. Over HTTP
// they are the route's lines, naming all three as it always did. A `/mcp`
// call's lines name the caller only by pseudonym, as the connector's own
// lines do, and name no realm URL, which holds the owner's username and the
// endpoint the call chose, and no error text, which a Matrix error fills with
// the user's id: the line says the error is in Sentry, and each line that
// ends that way sends it there.
interface LogNames {
  overHTTP: boolean;
  user: string;
  realm(url: string): string;
  error(e: unknown): string;
}

function logNamesFor(transport: string, ownerUserId: string): LogNames {
  return transport === 'http'
    ? {
        overHTTP: true,
        user: ownerUserId,
        realm: (url) => `realm ${url}`,
        error: (e) => `${(e as any)?.message ?? e}`,
      }
    : {
        overHTTP: false,
        user: `user ${pseudonym(ownerUserId)}`,
        realm: () => 'a workspace over /mcp',
        error: () => 'the error is in Sentry',
      };
}

// Puts a workspace an OAuth caller just made on its owner's list, or, where
// the list can't take it, deletes it again and fails the call.
async function addToOwnersList(
  host: Host,
  ownerUserId: string,
  url: string,
  names: LogNames,
): Promise<void> {
  try {
    await addToWorkspaceList(host, ownerUserId, url);
  } catch (e: any) {
    log.error(
      `could not add ${names.realm(url)} to the workspace list of ${names.user}, so it is deleted again: ${names.error(e)}`,
    );
    Sentry.captureException(e);
    let deleted = await deleteUnlistedRealm(host, url, ownerUserId, names);
    // The add may have reached the list before Matrix stopped answering,
    // and the realm is gone, so it comes off the list again.
    if (deleted && e instanceof WorkspaceListEditError && e.mayHaveChanged) {
      try {
        await removeFromWorkspaceList(host, ownerUserId, url);
      } catch (removeError: any) {
        log.error(
          `${names.realm(url)} was deleted, and could not be taken off the workspace list of ${names.user}: ${names.error(removeError)}`,
        );
        Sentry.captureException(removeError);
      }
    }
    // Reported above, where it was decided.
    throw new ProcedureFailure(
      503,
      deleted
        ? 'The workspace was not created, because your workspace list could not be updated. Try again.'
        : `The workspace was created, but your workspace list could not be updated. Create it again to add it to your list: ${url}`,
    );
  }
}

// An OAuth create that finds the caller's own realm already there may be one
// an earlier create left off the list (its list edit failed, and deleting it
// again failed too), so the list gets it now. The call is still refused as
// existing. Best-effort: the answer is the same either way.
async function addOwnRealmToList(
  host: Host,
  user: string,
  realmURL: string,
  names: LogNames,
) {
  try {
    let permissions = await fetchRealmPermissions(
      host.dbAdapter,
      new URL(realmURL),
    );
    if (!permissions[user]?.includes('realm-owner')) {
      return;
    }
    await addToWorkspaceList(host, user, realmURL);
  } catch (e: any) {
    log.warn(
      `could not add the existing ${names.realm(realmURL)} to the workspace list of ${names.user}: ${names.error(e)}`,
    );
    if (!names.overHTTP) {
      Sentry.captureException(e);
    }
  }
}

// Deletes a realm this call created but couldn't add to its owner's list,
// and says whether it is gone. A deletion that fails leaves the realm off the
// list; a later create at the same endpoint adds it (`addOwnRealmToList`).
async function deleteUnlistedRealm(
  host: Host,
  url: string,
  ownerUserId: string,
  names: LogNames,
): Promise<boolean> {
  try {
    let [row] = (await query(host.dbAdapter, [
      `SELECT id, disk_id FROM realm_registry WHERE url =`,
      param(url),
    ])) as { id: string; disk_id: string }[];
    if (row) {
      await deleteSourceRealm(host, {
        realmURL: url,
        registryId: row.id,
        diskId: row.disk_id,
        deletedBy: ownerUserId,
      });
    }
    return true;
  } catch (e: any) {
    log.error(
      `could not delete ${names.realm(url)} after its workspace list edit failed, so it exists off the list of ${names.user}: ${names.error(e)}`,
    );
    Sentry.captureException(e);
    return false;
  }
}
