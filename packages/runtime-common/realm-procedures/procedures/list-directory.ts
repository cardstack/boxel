// `listDirectory`: a directory of a realm, as a procedure (ADR 055 §1.1,
// §1.3). The work of the directory listing route (`GET <dir>/` with
// `application/vnd.api+json` for a directory). The route serves it through
// `Realm.serve`, and `/mcp`'s in-process access runs it through
// `Realm.execute`, each under the clearance the realm's Clear granted the
// call, so both give one answer for one requester (ADR 057 §1.1).
//
// The pattern each realm procedure follows: the module exports the
// procedure as one value (`defineProcedure`), its descriptor beside its
// work, so the route's registration and every other caller ask Clear for the
// same level under the same posture. Its work takes typed input, the
// clearance and a host holding what it reads of the realm, a `Pick` of
// `RealmProcedureHost`. It reads no credential and builds no response. What
// isn't there is `undefined`, which each adapter words as it words a missing
// target; a refusal would be a value too.
//
// A run lists its own staged writes beside the realm's entries: each file it
// staged under the directory, and each directory a staged file makes. A
// directory only the run's files make is listed for it. A file the run staged
// the removal of isn't listed.

import type {
  DirectoryEntryRelationship,
  DirectoryMeta,
  FileMeta,
  ResourceObjectWithId,
} from '../../index.ts';
import { join, type LocalPath, type RealmPaths } from '../../paths.ts';
import type { Kind } from '../../realm.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import {
  PERMISSIONS_PATH,
  PERMISSIONS_PATH_READ,
} from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
  RealmTarget,
} from '../procedure.ts';

export interface ListDirectoryInput {
  // The directory's URL, in the realm the clearance is for.
  url: string;
}

export interface DirectoryListing {
  data: ResourceObjectWithId;
}

// The file tree is no policy grant's to open, so the listing is coarse read
// only (`RouteOptions.coarseReadOnly`): a caller the realm ACL does not let
// read the realm is refused, worded as a not-found in a realm with a policy.
export const LIST_DIRECTORY: RealmDescriptor = {
  name: 'directory.list',
  level: 'read',
  posture: { coarseReadOnly: true },
};

// What the procedure reads of the realm.
type Reads = Pick<
  RealmProcedureHost,
  | 'paths'
  | 'directoryEntries'
  | 'stagedPathsUnder'
  | 'stagedRemovalsUnder'
  | 'lastModified'
  | 'createdAt'
  | 'warn'
>;

export const listDirectory: RealmProcedure<
  ListDirectoryInput,
  DirectoryListing | undefined,
  Reads
> = defineProcedure(LIST_DIRECTORY, list);

// The same listing of the permissions path, which asks for administer as
// every request to that path does (ADR 055 §1.2: a level that depends on what
// the call names is a second procedure value).
export const listPermissionsPathDirectory: RealmProcedure<
  ListDirectoryInput,
  DirectoryListing | undefined,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, list);

// Which listing a call runs, from the directory it names. Every transport
// chooses through this, so a directory asks Clear for one level whichever way
// the call comes in.
export function listDirectoryFor(
  paths: RealmPaths,
  target: RealmTarget,
): typeof listDirectory {
  let url = new URL(target.url);
  return paths.inRealm(url) && paths.local(url) === PERMISSIONS_PATH
    ? listPermissionsPathDirectory
    : listDirectory;
}

async function list(
  { url: directory }: ListDirectoryInput,
  clearance: Clearance,
  host: Reads,
): Promise<DirectoryListing | undefined> {
  // a LocalPath has no leading nor trailing slash
  let localPath: LocalPath = host.paths.local(new URL(directory));
  let url = host.paths.directoryURL(localPath);
  let entries = await host.directoryEntries(url);
  let stagedFiles = new Set<string>();
  let { run } = clearance;
  if (run) {
    let dir = host.paths.local(url);
    let prefix = dir ? `${dir}/` : '';
    let removed = new Set(await host.stagedRemovalsUnder(run, dir));
    entries = entries?.filter(
      (e) => e.kind !== 'file' || !removed.has(join(dir, e.name)),
    );
    let named = new Set((entries ?? []).map((e) => `${e.kind}:${e.name}`));
    for (let path of await host.stagedPathsUnder(run, dir)) {
      let [name, ...rest] = path.slice(prefix.length).split('/');
      let kind: Kind = rest.length ? 'directory' : 'file';
      if (kind === 'file') {
        stagedFiles.add(name);
      }
      if (!named.has(`${kind}:${name}`)) {
        named.add(`${kind}:${name}`);
        (entries ??= []).push({ name, kind, path: join(dir, name) });
      }
    }
  }
  if (!entries) {
    host.warn(`can't find directory ${url.href}`);
    return undefined;
  }

  let data: ResourceObjectWithId = {
    id: url.href,
    type: 'directory',
    relationships: {},
  };

  let dir = host.paths.local(url);
  // the entries are sorted such that the parent directory always
  // appears before the children
  entries.sort((a, b) =>
    `/${join(dir, a.name)}`.localeCompare(`/${join(dir, b.name)}`),
  );
  for (let entry of entries) {
    let meta: FileMeta | DirectoryMeta;
    if (entry.kind === 'file' && stagedFiles.has(entry.name)) {
      meta = { kind: 'file', lastModified: null } as FileMeta;
    } else if (entry.kind === 'file') {
      let innerPath = host.paths.local(
        new URL(`${host.paths.directoryURL(dir).href}${entry.name}`),
      );
      let createdFromDb = await host.createdAt(innerPath);
      meta = {
        kind: 'file',
        lastModified: (await host.lastModified(innerPath)) ?? null,
        ...(createdFromDb != null ? { resourceCreatedAt: createdFromDb } : {}),
      } as FileMeta;
    } else {
      meta = { kind: 'directory' };
    }
    let relationship: DirectoryEntryRelationship = {
      links: {
        related:
          entry.kind === 'directory'
            ? host.paths.directoryURL(join(dir, entry.name)).href
            : host.paths.fileURL(join(dir, entry.name)).href,
      },
      meta,
    };

    data.relationships![entry.name + (entry.kind === 'directory' ? '/' : '')] =
      relationship;
  }
  return { data };
}
