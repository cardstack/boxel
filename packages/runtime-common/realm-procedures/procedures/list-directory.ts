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
import { join, type LocalPath } from '../../paths.ts';
import type { Kind } from '../../realm.ts';
import type { Clearance } from '../clearance.ts';
import { defineProcedure } from '../contract.ts';
import { PERMISSIONS_PATH_READ } from '../permissions-path.ts';
import type {
  RealmDescriptor,
  RealmProcedure,
  RealmProcedureHost,
} from '../procedure.ts';

export interface ListDirectoryInput {
  // The directory's URL, in the realm the clearance is for.
  url: string;
  // One page of the sorted listing: `size` entries from entry
  // `number * size`. A paged listing answers how many entries the whole
  // listing holds (`meta.total`), and reads dates only for the page's files.
  page?: { number: number; size: number };
  // Leaves out each file's dates, which cost two reads per file.
  omitDates?: boolean;
  // Entry names to leave out, of a file or a folder alike (a folder's without
  // its trailing `/`). They are left out before the listing is counted and
  // paged, so a page stays full and `total` doesn't count them.
  omitNames?: readonly string[];
}

export interface DirectoryListing {
  data: ResourceObjectWithId;
  // Only on a paged listing.
  meta?: { total: number };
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

// The same listing, at the level an HTTP read of the realm's permissions path
// asks for (ADR 055 §1.2: a level that depends on what the call names is a
// second procedure value). Route choice serves it for that path; `/mcp` names
// a directory, never the endpoint's URL, and runs `listDirectory`.
export const listPermissionsPathDirectory: RealmProcedure<
  ListDirectoryInput,
  DirectoryListing | undefined,
  Reads
> = defineProcedure(PERMISSIONS_PATH_READ, list);

async function list(
  { url: directory, page, omitDates, omitNames }: ListDirectoryInput,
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
  if (omitNames?.length) {
    let omitted = new Set(omitNames);
    entries = entries.filter((e) => !omitted.has(e.name));
  }
  // the entries are sorted such that the parent directory always
  // appears before the children
  entries.sort((a, b) =>
    `/${join(dir, a.name)}`.localeCompare(`/${join(dir, b.name)}`),
  );
  let total = entries.length;
  if (page) {
    let start = page.number * page.size;
    entries = entries.slice(start, start + page.size);
  }
  for (let entry of entries) {
    let meta: FileMeta | DirectoryMeta;
    if (entry.kind === 'file' && omitDates) {
      meta = { kind: 'file' } as FileMeta;
    } else if (entry.kind === 'file' && stagedFiles.has(entry.name)) {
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
  return page ? { data, meta: { total } } : { data };
}
