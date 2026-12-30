// Keeps the files of a published copy as a workspace, for a copy that is about
// to be removed because its source takes over its address (ADR 033 §1.10).

import { join } from 'path';
import fsExtra from 'fs-extra';
import * as Sentry from '@sentry/node';
import {
  deriveRealmName,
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
import { copyDirectory, remove } from './limited-fs.ts';
import { addToWorkspaceList } from './workspace-list.ts';

const { pathExists } = fsExtra;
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
export async function keepPublishedCopy(
  copy: { url: string; disk_id: string; source_url: string },
  { owner, sourceName }: { owner: string; sourceName: string },
  deps: KeepPublishedCopyDeps,
): Promise<void> {
  let { dbAdapter, realmsRootPath, reconciler } = deps;
  let copyPath = join(realmsRootPath, PUBLISHED_DIRECTORY_NAME, copy.disk_id);
  if (!(await pathExists(copyPath))) {
    log.warn(`${copy.url} has no files on disk, so there is nothing to keep`);
    return;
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
    ({ url } = await registerRealm(
      { ...deps, serverURL: new URL(deps.serverURL) },
      {
        ownerUserId: owner,
        endpoint: await freeEndpoint(
          `${deriveRealmName(copy.source_url)}-legacy-published-site`,
          owner,
          deps,
        ),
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
    let rows = await query(dbAdapter, [
      `SELECT 1 FROM realm_registry WHERE url =`,
      param(realmURLFor(new URL(serverURL), owner, candidate)),
    ]);
    if (
      rows.length === 0 &&
      !(await pathExists(
        join(realmsRootPath, getMatrixUsername(owner), candidate),
      ))
    ) {
      return candidate;
    }
  }
}
