// A sweep's walk over a realm directory. It finds where the files on disk
// differ from the path state realm-historian has recorded, and writes the
// objects a revision of the differences needs. The recorder decides what of
// that to record (`recorder.ts`): a sweep leaves out every path a later
// event changes.
//
// Each regular file is fingerprinted with `content-hash.ts` and compared with
// its path state:
//
// * A file at or under `CONTENT_HASH_WHOLE_LIMIT_BYTES` is read whole, once.
//   When it differs, the same bytes are written as its blob.
// * A larger file is fingerprinted from bounded reads of its head and tail,
//   and read whole only when it differs.
// * A file that differs becomes a size-only entry, without a whole read,
//   when HEAD holds it as one, or when it is larger than
//   `sizeOnlyAboveBytes`.
// * A path in the path state with no regular file on disk is a deletion.
//
// The walk skips what capture can't record: symlinks, which it doesn't
// follow, anything else that isn't a regular file or a directory, and paths
// history can't hold (`unrecordableReason`). It also skips the staging files
// of partial writes, which the realm treats as no part of itself.
//
// A file that changes size while it is fingerprinted, or that another write
// replaces during every attempt to read it (`readRealmPath`), is left as it
// is recorded, for the next sweep. A realm directory that can't be read fails
// the walk, rather than reading as a realm whose files were all deleted.
//
// `sweepKind` is the background work that sweeps each realm with a HEAD
// daily, and any realm a sweep is asked for by setting
// `realm_history_state.sweep_requested_at`. Its schedule is kept in the
// realm's state row, so it survives a restart: a sweep records when its walk
// started in `last_swept_at`, and a scan's sweep counts.

import { constants } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import {
  CONTENT_HASH_WHOLE_LIMIT_BYTES,
  computeContentHash,
  computeContentHashFromRanges,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  PARTIAL_WRITE_SUFFIX,
  type DBAdapter,
} from '@cardstack/runtime-common';
import type { BackgroundKind } from './background.ts';
import { BLOB_MODE, TREE_MODE, type ObjectStore } from './git-objects.ts';
import type { FileEntry } from './head-tree.ts';
import {
  runGit,
  unrecordableReason,
  writeSizeOnlyEntry,
} from './repo-format.ts';

// What realm-historian has recorded for a path: a row of
// `realm_history_path_state`.
export interface RecordedPath {
  contentHash: string;
  size: number;
  // A blob, or a size-only entry's tree.
  objectId: string;
}

// A path whose file differs from what is recorded: the blob or size-only
// entry written for it, or null when it has no regular file on disk.
export interface SweptChange {
  path: string;
  entry: FileEntry | null;
  // The `content-hash.ts` fingerprint and size of `entry`.
  fingerprint?: string;
  size?: number;
}

export interface WalkResult {
  changes: Map<string, SweptChange>;
  // How many regular files were fingerprinted, and how many bytes were read.
  files: number;
  bytesRead: number;
}

export interface WalkOptions {
  directory: string;
  store: ObjectStore;
  // The path state, by path.
  recorded: ReadonlyMap<string, RecordedPath>;
  // A file larger than this that differs becomes a size-only entry.
  sizeOnlyAboveBytes?: number;
  // A recorded path larger than this may be a size-only entry, which is
  // checked in the repo when its file differs: the recorder writes one only
  // for a file above this size.
  sizeOnlyThresholdBytes?: number;
  signal?: AbortSignal;
}

// How long after a realm's last sweep the next is due.
export const DEFAULT_SWEEP_EVERY_MS = 24 * 60 * 60_000;

// How long a sweep whose walk failed waits before it is tried again.
export const SWEEP_RETRY_AFTER_MS = 10 * 60_000;

export interface SweepKindOptions {
  db: DBAdapter;
  everyMs?: number;
  // How often the realms' state rows are read for the sweeps due.
  pollEveryMs?: number;
}

// The daily sweep, and the sweeps asked for. It runs outside the realm's
// queue, so a busy realm is swept as readily as a quiet one: the walk is the
// job, and the revision commits in the queue once the clock has passed it.
export function sweepKind({
  db,
  everyMs = DEFAULT_SWEEP_EVERY_MS,
  pollEveryMs,
}: SweepKindOptions): BackgroundKind {
  return {
    name: 'sweep',
    outsideQueue: true,
    retryAfterMs: SWEEP_RETRY_AFTER_MS,
    pollEveryMs,
    poll: (realmIds) => sweepsDue(db, realmIds, everyMs),
    isDue: async (realm) =>
      (await sweepsDue(db, [realm.id], everyMs)).length > 0,
    run: (_realm, { sweep }) => sweep(),
  };
}

// The realms among `realmIds` due a sweep: a realm with a HEAD whose last
// sweep is `everyMs` old, or that has never been swept, and any realm a
// sweep has been asked for since its last, once the time it was asked for
// has come. A realm with no HEAD is the
// backfill's (`backfill.ts`) unless a sweep is asked for.
async function sweepsDue(
  db: DBAdapter,
  realmIds: string[],
  everyMs: number,
): Promise<string[]> {
  let rows = await db.execute(
    `SELECT realm_id FROM realm_history_state
     WHERE realm_id = ANY($1::uuid[]) AND enabled AND status = 'ok'
       AND ((head IS NOT NULL
             AND (last_swept_at IS NULL
                  OR last_swept_at <= now() - $2::float8 * interval '1 millisecond'))
            OR (sweep_requested_at > COALESCE(last_swept_at, '-infinity')
                AND sweep_requested_at <= now()))`,
    { bind: [realmIds, everyMs] },
  );
  return rows.map((row) => row.realm_id as string);
}

// A file whose size changed while it was fingerprinted.
class ShortReadError extends Error {
  constructor(path: string) {
    super(`${path} changed size while it was read`);
    this.name = 'ShortReadError';
  }
}

export async function walkRealm({
  directory,
  store,
  recorded,
  sizeOnlyAboveBytes = DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  sizeOnlyThresholdBytes = CONTENT_HASH_WHOLE_LIMIT_BYTES,
  signal,
}: WalkOptions): Promise<WalkResult> {
  let changes = new Map<string, SweptChange>();
  // The paths with a regular file on disk, or left as recorded.
  let present = new Set<string>();
  let files = 0;
  let bytesRead = 0;

  let sweepFile = async (path: string): Promise<void> => {
    let swept = await sweepPath({
      directory,
      path,
      store,
      known: recorded.get(path),
      sizeOnlyAboveBytes,
      sizeOnlyThresholdBytes,
    });
    if (swept.fingerprinted) {
      files++;
    }
    bytesRead += swept.bytesRead;
    if (swept.present) {
      present.add(path);
    }
    if (swept.change) {
      changes.set(path, swept.change);
    }
  };

  let directories = [''];
  while (directories.length > 0) {
    signal?.throwIfAborted();
    let relative = directories.pop()!;
    let entries;
    try {
      entries = await readDirectory(join(directory, relative));
    } catch (error: any) {
      // A directory removed during the walk takes its files with it. The
      // realm directory itself has to be there.
      if (relative !== '' && ['ENOENT', 'ENOTDIR'].includes(error?.code)) {
        continue;
      }
      throw error;
    }
    for (let entry of entries) {
      let path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (!isSweptPath(path)) {
        continue;
      }
      if (entry.isDirectory()) {
        directories.push(path);
      } else if (entry.isFile()) {
        signal?.throwIfAborted();
        await sweepFile(path);
      }
    }
  }
  for (let path of recorded.keys()) {
    if (!present.has(path)) {
      changes.set(path, { path, entry: null });
    }
  }
  return { changes, files, bytesRead };
}

export interface SweepPathOptions {
  directory: string;
  path: string;
  store: ObjectStore;
  // What is recorded for the path, if anything.
  known: RecordedPath | undefined;
  sizeOnlyAboveBytes?: number;
  sizeOnlyThresholdBytes?: number;
}

export interface SweptPath {
  // Whether a regular file is at the path, or it is left as recorded because
  // it changed size while it was fingerprinted.
  present: boolean;
  // The blob or size-only entry written for the file, when it differs from
  // what is recorded.
  change?: SweptChange;
  // Whether a regular file was fingerprinted, and how many bytes were read.
  fingerprinted: boolean;
  bytesRead: number;
}

// Fingerprints the file at one path of a realm directory and compares it
// with what is recorded, writing its blob or size-only entry when it
// differs, as a walk does for each file it finds.
export async function sweepPath({
  directory,
  path,
  store,
  known,
  sizeOnlyAboveBytes = DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  sizeOnlyThresholdBytes = CONTENT_HASH_WHOLE_LIMIT_BYTES,
}: SweepPathOptions): Promise<SweptPath> {
  let bytesRead = 0;
  // Only reads, so a read retried after `ESTALE` writes nothing twice.
  let read = await readRealmPath(directory, path, async (handle, size) => {
    try {
      let fingerprint: string;
      let bytes: Uint8Array | undefined;
      if (size <= CONTENT_HASH_WHOLE_LIMIT_BYTES) {
        bytes = await readAll(handle, size);
        bytesRead += bytes.byteLength;
        size = bytes.byteLength;
        fingerprint = computeContentHash(bytes);
      } else {
        fingerprint = await computeContentHashFromRanges(
          size,
          async (start, length) => {
            let range = await readRange(handle, start, length);
            bytesRead += range.byteLength;
            if (range.byteLength < length) {
              throw new ShortReadError(path);
            }
            return range;
          },
        );
      }
      if (known?.contentHash === fingerprint && known.size === size) {
        return { kind: 'unchanged' as const };
      }
      if (
        size > sizeOnlyAboveBytes ||
        (known &&
          known.size > sizeOnlyThresholdBytes &&
          (await isTree(store, known.objectId)))
      ) {
        return { kind: 'size-only' as const, fingerprint, size };
      }
      if (!bytes) {
        bytes = await readAll(handle, size);
        bytesRead += bytes.byteLength;
      }
      return { kind: 'blob' as const, bytes };
    } catch (error) {
      if (error instanceof ShortReadError) {
        // The write that changed it is recorded by its own event, or by the
        // next sweep.
        return { kind: 'unchanged' as const };
      }
      throw error;
    }
  });
  if (read.status === 'missing') {
    return { present: false, fingerprinted: false, bytesRead };
  }
  if (read.status === 'replaced') {
    // A write replaced the file while each attempt read it. It is recorded
    // by its own event, or by the next sweep.
    return { present: true, fingerprinted: false, bytesRead };
  }
  let found = read.value;
  let unchanged = { present: true, fingerprinted: true, bytesRead };
  if (found.kind === 'unchanged') {
    return unchanged;
  }
  if (found.kind === 'size-only') {
    let { fingerprint, size } = found;
    let id = await writeSizeOnlyEntry(store, { size, fingerprint });
    return {
      ...unchanged,
      change: { path, entry: { mode: TREE_MODE, id }, fingerprint, size },
    };
  }
  let { bytes } = found;
  let { id } = await store.writeBlob(bytes);
  return {
    ...unchanged,
    change: {
      path,
      entry: { mode: BLOB_MODE, id },
      fingerprint: computeContentHash(bytes),
      size: bytes.byteLength,
    },
  };
}

// A directory's entries. A listing that fails with `ESTALE`, because another
// client replaced the directory while it was read, is read again, up to
// `STALE_READ_ATTEMPTS` in all. Skipping it would read its files as deleted,
// so a listing that fails every time fails the walk.
async function readDirectory(path: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readdir(path, { withFileTypes: true });
    } catch (error) {
      if (!isStale(error) || attempt >= STALE_READ_ATTEMPTS) {
        throw error;
      }
    }
  }
}

// Whether a walk looks at a path: one history can hold, and not a partial
// write's staging file.
export function isSweptPath(path: string): boolean {
  return (
    unrecordableReason(path) === undefined &&
    !path.endsWith(PARTIAL_WRITE_SUFFIX)
  );
}

async function isTree(store: ObjectStore, id: string): Promise<boolean> {
  try {
    let type = await runGit(store.gitDir, ['cat-file', '-t', id]);
    return type.toString('utf8').trim() === 'tree';
  } catch {
    return false;
  }
}

// The open file at the path and its size, or undefined when no regular file
// is there: nothing, a directory, a symlink, which is not followed, or a
// special file, which is not read.
async function openRealmFile(
  path: string,
): Promise<{ handle: FileHandle; size: number } | undefined> {
  let handle;
  try {
    // Non-blocking, so opening a FIFO doesn't wait for a writer.
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error: any) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error?.code)) {
      return undefined;
    }
    throw error;
  }
  try {
    let stats = await handle.stat();
    if (stats.isFile()) {
      return { handle, size: stats.size };
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return undefined;
}

// What reading a realm path found: what `read` returned for its regular
// file, no regular file at the path, or a file that another write replaced
// during every attempt to read it.
export type RealmPathRead<T> =
  | { status: 'read'; value: T }
  | { status: 'missing' }
  | { status: 'replaced' };

export interface RealmPathReadOptions {
  // Whether the path is expected to hold a file, as for a path its event
  // added or modified: a path that reads as missing is then read again after
  // its parent directories are revalidated.
  revalidateMissing?: boolean;
}

// How many times a read that fails with `ESTALE` is tried in all.
export const STALE_READ_ATTEMPTS = 5;

// Whether an error is `ESTALE`. libuv has no name for it, so Node reports it
// by number, as `Unknown system error -116`.
export function isStale(error: unknown): boolean {
  let { code, errno } = (error ?? {}) as { code?: unknown; errno?: unknown };
  return code === 'ESTALE' || errno === -osConstants.errno.ESTALE;
}

// Opens the regular file at a realm path and runs `read` on it, given the
// size the file's stat said, then closes it. Two NFS client caches can make
// a read wrong, and this corrects for both (ADR 068 §1.5):
//
// * A write from another client that renames a newer file over the path
//   leaves the open file stale: its open, stat or read fails with `ESTALE`.
//   The path is opened and read again, which reads that newer write or a
//   later one, up to `STALE_READ_ATTEMPTS` in all.
// * The client trusts a cached "no such file" until its directory's
//   attributes expire (`lookupcache=all`, the EFS default), so a path
//   recreated soon after it was missing can read as missing. With
//   `revalidateMissing`, each directory from the realm directory down to
//   the path's parent is opened, which revalidates what the client has
//   cached of it, and the path is read again.
//
// `read` may run more than once, so it should only read.
export async function readRealmPath<T>(
  directory: string,
  path: string,
  read: (handle: FileHandle, size: number) => Promise<T>,
  { revalidateMissing = false }: RealmPathReadOptions = {},
): Promise<RealmPathRead<T>> {
  let full = join(directory, path);
  let revalidated = !revalidateMissing;
  let staleReads = 0;
  for (;;) {
    try {
      let opened = await openRealmFile(full);
      if (!opened) {
        if (revalidated) {
          return { status: 'missing' };
        }
        await revalidateDirectories(directory, path);
        revalidated = true;
        continue;
      }
      try {
        return {
          status: 'read',
          value: await read(opened.handle, opened.size),
        };
      } finally {
        await opened.handle.close();
      }
    } catch (error) {
      if (!isStale(error)) {
        throw error;
      }
      if (++staleReads >= STALE_READ_ATTEMPTS) {
        return { status: 'replaced' };
      }
    }
  }
}

// Opens each directory from the realm directory down to the parent of the
// path, so an NFS client asks the server for each directory's attributes
// and drops what it cached of a directory that changed, including names it
// cached as missing. Stops at a directory that isn't there.
async function revalidateDirectories(
  directory: string,
  path: string,
): Promise<void> {
  let current = directory;
  for (let segment of ['', ...path.split('/').slice(0, -1)]) {
    current = segment === '' ? current : join(current, segment);
    let handle;
    try {
      handle = await open(current, constants.O_RDONLY | constants.O_DIRECTORY);
    } catch (error: any) {
      if (['ENOENT', 'ENOTDIR'].includes(error?.code)) {
        return;
      }
      throw error;
    }
    await handle.close();
  }
}

// The file's bytes, or only its first `limit` bytes, read as
// `readRealmPath` reads.
export async function readRealmFile(
  directory: string,
  path: string,
  { limit, ...options }: RealmPathReadOptions & { limit?: number } = {},
): Promise<RealmPathRead<Uint8Array>> {
  return await readRealmPath(
    directory,
    path,
    (handle, size) =>
      limit === undefined ? readAll(handle, size) : readRange(handle, 0, limit),
    options,
  );
}

// Every byte from the start of the file to its end, read at explicit
// positions, so earlier reads of the handle don't move where this starts.
// `size` is what the file's stat said: the first read asks for one byte
// more, so a file that hasn't grown is read in one call.
async function readAll(handle: FileHandle, size: number): Promise<Uint8Array> {
  let chunks: Uint8Array[] = [];
  let position = 0;
  let length = size + 1;
  for (;;) {
    let chunk = await readRange(handle, position, length);
    chunks.push(chunk);
    position += chunk.byteLength;
    if (chunk.byteLength < length) {
      break;
    }
    length = READ_CHUNK_BYTES;
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
}

const READ_CHUNK_BYTES = 1024 * 1024;

// Up to `length` bytes from `start`: fewer only at the end of the file.
async function readRange(
  handle: FileHandle,
  start: number,
  length: number,
): Promise<Uint8Array> {
  let buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    let { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      start + filled,
    );
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}
