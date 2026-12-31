// Keeps the files of a published copy as a workspace, for a copy that is about
// to be removed because its source takes over its address (ADR 033 §1.10).

import { join } from 'path';
import { writeFileSync } from 'fs';
import * as Sentry from '@sentry/node';
import {
  deriveRealmName,
  fetchRealmPermissions,
  legacyWorkspaceName,
  logger,
  param,
  PUBLISHED_DIRECTORY_NAME,
  query,
} from '@cardstack/runtime-common';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import { notifyRealmsListUpdated } from '../handlers/archive-realm-utils.ts';
import {
  mountCreatedRealm,
  realmURLFor,
  registerRealm,
} from '../handlers/create-realm.ts';
import type { RealmServerDeps } from '../realm-procedures/server.ts';
import { copyDirectory, readFile, remove, stat } from './limited-fs.ts';
import { addToWorkspaceList } from './workspace-list.ts';

const log = logger('realm-server:keep-published-copy');

export type KeepPublishedCopyDeps = Pick<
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
  | 'sendEvent'
>;

// Makes a workspace with the copy's files that `owner` alone can open, named
// after the workspace the copy was published from. Returns once the files and
// the registry row are in place, so the copy may be removed. Indexing the
// workspace goes on after that, since a large one takes minutes.
//
// Removing the copy can fail partway, with some of its files gone already, and
// the takeover is then run again. The workspace made the first time holds
// every file, so its URL is noted beside the copy's files and no second one is
// made while it exists. `forgetKeptCopy` deletes the note. The URL holds the
// copy's own id: a note can name a workspace that was never made, and if
// another copy's workspace could take that URL, the next run would take that
// workspace for this copy's and the copy's files would be deleted unkept.
//
// Answers the user the workspace belongs to. That is `owner`, or whoever ran
// the takeover the first time. Undefined when there were no files to keep.
export async function keepPublishedCopy(
  copy: { url: string; disk_id: string; source_url: string },
  { owner, sourceName }: { owner: string; sourceName: string },
  deps: KeepPublishedCopyDeps,
): Promise<string | undefined> {
  let { dbAdapter, realmsRootPath, reconciler } = deps;
  let copyPath = join(realmsRootPath, PUBLISHED_DIRECTORY_NAME, copy.disk_id);
  let keptAs = await readKeptAs(realmsRootPath, copy);
  if (keptAs && (await isRegistered(dbAdapter, keptAs))) {
    let permissions = await fetchRealmPermissions(dbAdapter, new URL(keptAs));
    return Object.keys(permissions).find((user) =>
      permissions[user]?.includes('realm-owner'),
    );
  }
  if (!(await exists(copyPath))) {
    log.warn(`${copy.url} has no files on disk, so there is nothing to keep`);
    return undefined;
  }
  let stagedPath = `${copyPath}.kept`;
  let url: string;
  try {
    // A publish or an edit that began before the address moved may still be
    // writing the copy's files. Both hold this lock while they do.
    await dbAdapter.withWriteLock(copy.url, async () => {
      await remove(stagedPath);
      await copyDirectory(copyPath, stagedPath);
    });
    let endpoint = await freeEndpoint(
      `${deriveRealmName(copy.source_url)}-legacy-published-site-${copy.disk_id}`,
      owner,
      deps,
    );
    // Noted before the workspace is made: a process that stops in between
    // leaves a note of a workspace that isn't registered, which the next run
    // ignores, and never a workspace without a note.
    writeFileSync(
      keptAsPath(realmsRootPath, copy),
      realmURLFor(new URL(deps.serverURL), owner, endpoint),
    );
    ({ url } = await registerRealm(
      { ...deps, serverURL: new URL(deps.serverURL) },
      {
        ownerUserId: owner,
        endpoint,
        name: legacyWorkspaceName(sourceName),
        filesFrom: stagedPath,
      },
    ));
  } finally {
    await remove(stagedPath);
  }

  void mountCreatedRealm({ reconciler }, url).catch((error: unknown) => {
    log.error(`could not mount ${url}, which keeps ${copy.url}:`, error);
    Sentry.captureException(error);
  });

  // The workspace is made and is its owner's either way, so a list that can't
  // be updated doesn't fail the call.
  try {
    await addToWorkspaceList(deps, owner, url);
    await notifyRealmsListUpdated(deps.sendEvent, [owner]);
  } catch (error) {
    log.error(`could not add ${url} to the workspace list of ${owner}:`, error);
    Sentry.captureException(error);
  }
  return owner;
}

// Deletes the note of where a copy's files were kept, once the copy is gone.
export async function forgetKeptCopy(
  copy: { disk_id: string },
  { realmsRootPath }: Pick<KeepPublishedCopyDeps, 'realmsRootPath'>,
): Promise<void> {
  await remove(keptAsPath(realmsRootPath, copy));
}

function keptAsPath(realmsRootPath: string, copy: { disk_id: string }): string {
  return join(
    realmsRootPath,
    PUBLISHED_DIRECTORY_NAME,
    `${copy.disk_id}.kept-as`,
  );
}

async function readKeptAs(
  realmsRootPath: string,
  copy: { disk_id: string },
): Promise<string | undefined> {
  try {
    return await readFile(keptAsPath(realmsRootPath, copy));
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function isRegistered(
  dbAdapter: KeepPublishedCopyDeps['dbAdapter'],
  url: string,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM realm_registry WHERE url =`,
    param(url),
  ]);
  return rows.length > 0;
}

// The first of `endpoint`, `endpoint-2`, `endpoint-3` and so on that holds no
// realm of the owner's, on disk or in the registry.
async function freeEndpoint(
  endpoint: string,
  owner: string,
  {
    serverURL,
    dbAdapter,
    realmsRootPath,
  }: Pick<KeepPublishedCopyDeps, 'serverURL' | 'dbAdapter' | 'realmsRootPath'>,
): Promise<string> {
  for (let n = 1; ; n++) {
    let candidate = n === 1 ? endpoint : `${endpoint}-${n}`;
    if (
      !(await isRegistered(
        dbAdapter,
        realmURLFor(new URL(serverURL), owner, candidate),
      )) &&
      !(await exists(join(realmsRootPath, getMatrixUsername(owner), candidate)))
    ) {
      return candidate;
    }
  }
}
