// Reads realm files from the volume they sit on, for a process that has it
// mounted, and gives what the realm server gives for the same file over HTTP.
//
// Disk only ever answers that a file is there. The kernel can still hold "no
// such file" for a path another host just wrote, so a miss says nothing, and
// it goes to the realm server like everything else the disk doesn't settle: a
// realm that isn't on the volume, a card's id that has no file of its own, a
// file replaced each time it was read, a volume that isn't mounted or doesn't
// answer.

import { isUtf8 } from 'node:buffer';
import {
  hasExecutableExtension,
  isRealmArchived,
  logger,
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

const log = logger('worker');

// A call on a network volume that has stalled waits for as long as the stall
// lasts, and holds its turn in `limited-fs.ts` meanwhile. So this covers the
// wait for a turn as well as the call.
const DISK_TIMEOUT_MS = 10_000;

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
  let isThere = await withinTimeout(
    stat(directory).then(
      (stats) => stats.isDirectory(),
      () => false,
    ),
  );
  if (isThere === 'timeout') {
    warnOfStall(directory);
    return undefined;
  }
  return isThere ? directory : undefined;
}

// The work keeps running after a timeout, so it must not reject.
async function withinTimeout<T>(work: Promise<T>): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), DISK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function warnOfStall(path: string) {
  log.warn(
    `the disk did not answer for ${path} in ${DISK_TIMEOUT_MS} ms; reading over HTTP`,
  );
}

function diskReader(
  realmURL: string,
  directory: string,
  overHTTP: Reader,
): Reader {
  let paths = new RealmPaths(new URL(realmURL));
  // Set once a read times out, so that the reader's other files don't each
  // wait for the same stalled volume.
  let stalled = false;
  return {
    ...overHTTP,
    async readFile(url, opts) {
      let path = paths.local(url);
      let file = safeJoinUnderRoot(directory, path);
      let startedAt = performance.now();
      let read =
        file && !stalled
          ? await withinTimeout(readFromVolume(file))
          : undefined;
      if (read === 'timeout') {
        stalled = true;
        warnOfStall(path);
        read = undefined;
      }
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
      if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error?.code)) {
        log.warn(
          `could not read ${file} from disk; reading it over HTTP`,
          error,
        );
      }
      return undefined;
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
  let handle = await open(file, 'r');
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
    await handle.close().catch(() => undefined);
  }
}
