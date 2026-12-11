// `listDirectory`: a directory of a realm, as a procedure (ADR 055 §1.1,
// §1.3). The work of the directory listing route (`GET <dir>/` with
// `application/vnd.api+json` for a directory). The route serves it through
// `Realm.serve`, and `/mcp`'s in-process access runs it through
// `executeProcedure`, each under the clearance the realm's Clear granted the
// call, so both give one answer for one requester (ADR 057 §1.1).
//
// The pattern each realm procedure follows: the module exports the
// procedure as one value, its descriptor beside its work, so the route's
// registration and every other caller ask Clear for the same level under the
// same posture. Its work takes typed input, the clearance and a host holding
// what it reads of the realm. It reads no credential and builds no response.
// What isn't there is `undefined`, which each adapter words as it words a
// missing target; a refusal would be a value too.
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
import type { AutomationRunCall, Kind } from '../../realm.ts';
import type { Clearance } from '../clearance.ts';
import type { RealmDescriptor, RealmProcedure } from '../procedure.ts';

export interface ListDirectoryInput {
  // The directory's URL, in the realm the clearance is for.
  url: string;
}

export interface DirectoryListing {
  data: ResourceObjectWithId;
}

// What the procedure reads of the realm.
export interface ListDirectoryHost {
  paths: RealmPaths;
  // The realm's entries directly under the directory, or undefined where it
  // holds no such directory (or ignores it).
  directoryEntries(
    url: URL,
  ): Promise<{ name: string; kind: Kind; path: LocalPath }[] | undefined>;
  // The paths a run staged under the directory in this realm, none for a run
  // that may only read it.
  stagedPathsUnder(run: AutomationRunCall, dir: LocalPath): Promise<string[]>;
  // The paths a run staged the removal of under the directory in this realm,
  // none for a run that may only read it.
  stagedRemovalsUnder(
    run: AutomationRunCall,
    dir: LocalPath,
  ): Promise<string[]>;
  lastModified(path: LocalPath): Promise<number | undefined>;
  createdAt(path: LocalPath): Promise<number | undefined>;
  warn(message: string): void;
}

// The file tree is no policy grant's to open, so the listing is coarse read
// only (`RouteOptions.coarseReadOnly`): a caller the realm ACL does not let
// read the realm is refused, worded as a not-found in a realm with a policy.
export const LIST_DIRECTORY: RealmDescriptor = {
  name: 'directory.list',
  level: 'read',
  posture: { coarseReadOnly: true },
};

export const listDirectory: RealmProcedure<
  ListDirectoryInput,
  ListDirectoryInput,
  DirectoryListing | undefined,
  ListDirectoryHost
> = {
  descriptor: LIST_DIRECTORY,
  // Clear judges the directory the call names, under the descriptor's own
  // posture, and an OAuth token's route map is matched against the
  // procedure's name. The HTTP adapter puts the route its router chose in
  // that name's place.
  callOf: ({ url }) => ({
    url,
    posture: LIST_DIRECTORY.posture,
    route: { mcp: LIST_DIRECTORY.name },
  }),
  run: list,
};

async function list(
  { url: directory }: ListDirectoryInput,
  clearance: Clearance,
  host: ListDirectoryHost,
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
