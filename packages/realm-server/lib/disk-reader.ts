// Reads realm files from the volume they sit on, for a process that has it
// mounted, and gives what the realm server gives for the same file over HTTP.
//
// Disk only ever answers that a file is there. The kernel can still hold "no
// such file" for a path another host just wrote, so a miss says nothing, and
// it goes to the realm server like everything else the disk doesn't settle: a
// realm that isn't on the volume, a card's id that has no file of its own, a
// file replaced each time it was read, a volume that isn't mounted.
//
// A volume that is mounted and doesn't work is an error. The realm server reads
// the same volume, so asking it instead would only move the problem there.

import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import {
  DiskTimeoutError,
  hasExecutableExtension,
  isRealmArchived,
  param,
  query,
  RealmPaths,
  unixTime,
  type DBAdapter,
  type Reader,
  type ReadFromDisk,
} from '@cardstack/runtime-common';
import {
  isStale,
  STALE_READ_ATTEMPTS,
} from '@cardstack/realm-historian/src/sweeper';
import { limitFileOperation, open, stat } from './limited-fs.ts';
import { realmDiskPath, safeJoinUnderRoot } from './realm-disk-path.ts';
import type { RealmRegistryRow } from './realm-registry-reconciler.ts';

// A call on a network volume that has stalled waits for as long as the stall
// lasts, and holds its turn in `limited-fs.ts` meanwhile. So this covers the
// wait for a turn as well as the call.
//
// It is counted in seconds that each leave the event loop a turn. Index visits
// can hold the thread for longer than the timeout while a read is under way,
// and what the disk answered then waits to be seen.
const DISK_TIMEOUT_SECONDS = 10;

// The reads skip the realm server's permission check, so they are for a caller
// that reads the realm as its owner. Whether the realm is archived is checked
// when the reader is made, so a caller with many files to read makes one for
// each batch.
export function readFromDisk({
  dbAdapter,
  realmsRootPath,
}: {
  dbAdapter: DBAdapter;
  realmsRootPath: string;
}): ReadFromDisk {
  return async (realmURL, overHTTP) => {
    let directory = await realmDirectory(dbAdapter, realmURL, realmsRootPath);
    return directory ? diskReader(realmURL, directory, overHTTP) : overHTTP;
  };
}

// Undefined when the realm's files aren't here to read. An archived realm's
// are, but the realm server refuses to serve them.
async function realmDirectory(
  dbAdapter: DBAdapter,
  realmURL: string,
  realmsRootPath: string,
): Promise<string | undefined> {
  let [row] = (await query(dbAdapter, [
    `SELECT kind, disk_id FROM realm_registry WHERE url =`,
    param(realmURL),
  ])) as Pick<RealmRegistryRow, 'kind' | 'disk_id'>[];
  let directory = row && realmDiskPath(row, realmsRootPath);
  if (!directory || (await isRealmArchived(dbAdapter, new URL(realmURL)))) {
    return undefined;
  }
  try {
    let stats = await withinTimeout(directory, stat(directory));
    return stats.isDirectory() ? directory : undefined;
  } catch (error) {
    if (isMiss(error)) {
      return undefined;
    }
    throw error;
  }
}

function isMiss(error: any): boolean {
  return ['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP'].includes(error?.code);
}

async function withinTimeout<T>(path: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setInterval> | undefined;
  let seconds = 0;
  let timeout = new Promise<never>((_resolve, reject) => {
    timer = setInterval(() => {
      if (++seconds === DISK_TIMEOUT_SECONDS) {
        reject(
          new DiskTimeoutError(
            `the disk did not answer for ${path} in ${DISK_TIMEOUT_SECONDS} seconds`,
          ),
        );
      }
    }, 1000);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearInterval(timer);
  }
}

function diskReader(
  realmURL: string,
  directory: string,
  overHTTP: Reader,
): Reader {
  let paths = new RealmPaths(new URL(realmURL));
  return {
    ...overHTTP,
    async readFile(url, opts) {
      let path = paths.local(url);
      let file = safeJoinUnderRoot(directory, path);
      let startedAt = performance.now();
      let read = file
        ? await withinTimeout(file, readFromVolume(file))
        : undefined;
      // The realm server sends a card's or a module's file as text, which
      // changes one that isn't valid UTF-8.
      let isSentAsText = path.endsWith('.json') || hasExecutableExtension(path);
      if (!read || (isSentAsText && !isUtf8(read.bytes))) {
        return await overHTTP.readFile(url, opts);
      }
      if (opts?.timings) {
        opts.timings.diskMs = performance.now() - startedAt;
      }
      return {
        content: new TextDecoder().decode(read.bytes),
        size: read.bytes.byteLength,
        bytes: read.bytes,
        lastModified: read.lastModified,
        path,
      };
    },
  };
}

interface VolumeRead {
  bytes: Uint8Array;
  lastModified: number;
}

// A write from another host that renames a file over the one being read fails
// the read with `ESTALE`, and one that writes in place changes its stats. Both
// are read again.
async function readFromVolume(file: string): Promise<VolumeRead | undefined> {
  for (let attempt = 0; attempt < STALE_READ_ATTEMPTS; attempt++) {
    try {
      let read = await readOnce(file);
      if (read !== 'changed') {
        return read;
      }
    } catch (error: any) {
      if (isStale(error)) {
        continue;
      }
      if (isMiss(error)) {
        return undefined;
      }
      throw error;
    }
  }
  return undefined;
}

// The bytes and the time are the open file's, so they belong together whatever
// is renamed over the path meanwhile. A read that a rename doesn't disturb
// gives the version that was there when it began, as the realm server's does.
async function readOnce(
  file: string,
): Promise<VolumeRead | 'changed' | undefined> {
  // A symlink isn't followed, since it can lead out of the realm. Opening a
  // FIFO doesn't wait for a writer.
  let handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    let before = await limitFileOperation(() => handle.stat());
    if (!before.isFile()) {
      return undefined;
    }
    let bytes = await limitFileOperation(() => handle.readFile());
    let after = await limitFileOperation(() => handle.stat());
    if (
      bytes.byteLength !== after.size ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs
    ) {
      return 'changed';
    }
    return {
      // As the bytes of a response are. A `Buffer` can share its memory, and
      // its `slice` doesn't copy.
      bytes: new Uint8Array(bytes),
      lastModified: unixTime(before.mtimeMs),
    };
  } finally {
    // Nothing here depends on the close, which on a network volume can take a
    // round trip.
    void limitFileOperation(() => handle.close()).catch(() => undefined);
  }
}
