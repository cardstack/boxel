// The asynchronous file operations of the realm server, held below the size of
// Node's thread pool.
//
// Node runs asynchronous file calls on a small pool of threads, and runs DNS
// lookups on the same threads. When the shared filesystem is slow, enough file
// calls to fill the pool, or a long queue of them, keep every lookup waiting,
// and a process that can't look up its database's hostname opens no database
// connection. So at most `fileOperationLimit` file operations are handed to
// the pool at once, which leaves threads for everything else, and the rest
// wait here, where only other file operations wait behind them.
//
// Code that reads or writes realm files asynchronously uses these in place of
// `node:fs`. The names match. `listDirectory`, `copyDirectory` and `remove`
// stand in for `readdir` with `withFileTypes` and fs-extra's `copy` and
// `remove`, each of which starts an operation for every file in a directory at
// the same moment.
//
// Each operation is also counted for the automation run it is part of, if it
// is part of one (see `file-traffic.ts`).

import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { AsyncSemaphore } from '../prerender/async-semaphore.ts';
import {
  countData,
  countMetadata,
  runCounted,
  type TrafficDirection,
} from './file-traffic.ts';

// Node's own default when `UV_THREADPOOL_SIZE` is unset.
const DEFAULT_THREAD_POOL_SIZE = 4;

// A quarter of the pool, and at least one thread, stays free of file
// operations.
export function fileOperationLimitFor(threadPoolSize: string | undefined) {
  let threads = Number.parseInt(threadPoolSize ?? '', 10);
  if (!Number.isFinite(threads) || threads < 1) {
    threads = DEFAULT_THREAD_POOL_SIZE;
  }
  return Math.max(1, threads - Math.ceil(threads / 4));
}

export const fileOperationLimit = fileOperationLimitFor(
  process.env.UV_THREADPOOL_SIZE,
);

// How many operations one walk of a directory keeps in flight or waiting, so
// that a walk of a large directory leaves turns for single reads.
const WALK_CONCURRENCY = Math.max(1, Math.floor(fileOperationLimit / 2));

const turns = new AsyncSemaphore(fileOperationLimit);

export async function limitFileOperation<T>(
  operation: () => Promise<T>,
): Promise<T> {
  let release = await turns.acquire();
  try {
    return await operation();
  } finally {
    release();
  }
}

function limited<Args extends unknown[], Result>(
  direction: TrafficDirection,
  operation: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return (...args) => {
    countMetadata(direction);
    return limitFileOperation(() => operation(...args));
  };
}

export const mkdir = limited(
  'written',
  (path: string, options?: fs.MakeDirectoryOptions) =>
    fsPromises.mkdir(path, options),
);
export const open = limited('read', (path: string, flags: string | number) =>
  fsPromises.open(path, flags),
);
// The names in a directory. Listing them costs no operation per file, only
// the names' own bytes.
export async function readdir(path: string): Promise<string[]> {
  let names = await limitFileOperation(() => fsPromises.readdir(path));
  countMetadata('read', {
    bytes: names.reduce((sum, name) => sum + Buffer.byteLength(name), 0),
  });
  return names;
}
// Reads the start of a directory. The kernel may read ahead (Linux 6.1 fetches
// about 2 MB of a directory of 55,000 files over NFS), but it starts no
// operation per file.
export const touchDirectory = limited('read', async (path: string) => {
  let directory = await fsPromises.opendir(path, { bufferSize: 1 });
  try {
    await directory.read();
  } finally {
    await directory.close();
  }
});
export async function readFile(path: string): Promise<string> {
  countMetadata('read');
  let content = await limitFileOperation(() => fsPromises.readFile(path));
  countData('read', content.byteLength);
  return content.toString('utf8');
}
export const rename = limited('written', fsPromises.rename);
export const stat = limited('read', (path: string) => fsPromises.stat(path));
export const utimes = limited('written', fsPromises.utimes);

const lstat = limited('read', (path: string) => fsPromises.lstat(path));
const copyFile = limited('written', fsPromises.copyFile);
const chmod = limited('written', fsPromises.chmod);
const unlink = limited('written', fsPromises.unlink);
const rmdir = limited('written', fsPromises.rmdir);

// One of `node:fs`'s callback functions, taking a turn for each call. `count`
// is given what a call that succeeded answered: the bytes it moved, for a read
// or a write.
function limitedCall(
  call: (...args: any[]) => void,
  count?: (result: number) => void,
) {
  return (...args: any[]) => {
    let callback = args.pop();
    void turns.acquire().then((release) =>
      call(...args, (...results: unknown[]) => {
        release();
        if (count && !results[0]) {
          count(results[1] as number);
        }
        callback(...results);
      }),
    );
  };
}

// What a stream does its work through. Each read or write takes its own turn,
// so a stream whose other end is slow holds none while it waits. They are
// counted for the run the stream was created in, whoever drives it.
function streamOperations(direction: TrafficDirection) {
  let run = runCounted();
  let moved = (bytes: number) => {
    // A read at the end of a file moves nothing.
    if (bytes > 0) {
      countData(direction, bytes, run);
    }
  };
  return {
    open: limitedCall(fs.open, () => countMetadata(direction, { run })),
    read: limitedCall(fs.read, moved),
    write: limitedCall(fs.write, moved),
    writev: limitedCall(fs.writev, moved),
    // Closing a file written over NFS sends what the kernel still holds of it.
    close: limitedCall(fs.close),
  };
}

// With a `handle`, the stream reads the open file and owns the handle: it
// closes it when it ends, fails or is destroyed.
export function createReadStream(
  path: string,
  {
    handle,
    ...range
  }: { start?: number; end?: number; handle?: fsPromises.FileHandle } = {},
): fs.ReadStream {
  let operations = handle
    ? {
        ...streamOperations('read'),
        close: (_fd: number, callback: (err?: Error | null) => void) =>
          void handle.close().then(() => callback(null), callback),
      }
    : streamOperations('read');
  return fs.createReadStream(path, {
    ...range,
    ...(handle ? { fd: handle.fd } : {}),
    fs: operations,
  });
}

export function createWriteStream(
  path: string,
  options: { flags?: string; mode?: number } = {},
): fs.WriteStream {
  return fs.createWriteStream(path, {
    ...options,
    fs: streamOperations('written'),
  });
}

export interface DirectoryEntry {
  name: string;
  kind: 'file' | 'directory';
}

// The files and directories in a directory, in the order the directory lists
// them. Links and other kinds are left out, and so is an entry deleted while
// the directory is being read.
//
// Asking `readdir` for the types looks free and often isn't: where the
// filesystem doesn't answer them, as NFS doesn't for most of a large
// directory, Node stats every such file at the same moment.
export async function listDirectory(path: string): Promise<DirectoryEntry[]> {
  let entries = await mapWalk(await readdir(path), async (name) => {
    let stats: fs.Stats;
    try {
      stats = await lstat(join(path, name));
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
    return stats.isDirectory()
      ? ({ name, kind: 'directory' } as const)
      : stats.isFile()
        ? ({ name, kind: 'file' } as const)
        : undefined;
  });
  return entries.filter((entry) => entry !== undefined);
}

// Copies a directory and everything in it to a path where nothing exists,
// keeping each file's mode and times, and creating the path's parents.
export async function copyDirectory(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  let directories: string[] = [];
  await mapWalk(await readdir(from), async (name) => {
    let source = join(from, name);
    let target = join(to, name);
    let stats = await lstat(source);
    if (stats.isDirectory()) {
      directories.push(name);
    } else if (stats.isSymbolicLink()) {
      await limitFileOperation(async () =>
        fsPromises.symlink(await fsPromises.readlink(source), target),
      );
    } else {
      await copyFile(source, target);
      await utimes(target, stats.atime, stats.mtime);
    }
  });
  for (let name of directories) {
    await copyDirectory(join(from, name), join(to, name));
  }
  await chmod(to, (await stat(from)).mode);
}

// Removes a file, or a directory and everything in it. A path where nothing
// exists is left alone.
export async function remove(path: string): Promise<void> {
  try {
    await unlink(path);
    return;
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return;
    }
    // Unlinking a directory fails with EISDIR on Linux and EPERM elsewhere.
    if (
      (err?.code !== 'EISDIR' && err?.code !== 'EPERM') ||
      !(await lstat(path)).isDirectory()
    ) {
      throw err;
    }
  }
  let directories: string[] = [];
  await mapWalk(await readdir(path), async (name) => {
    let entry = join(path, name);
    try {
      await unlink(entry);
    } catch (err: any) {
      if (err?.code === 'EISDIR' || err?.code === 'EPERM') {
        directories.push(entry);
      } else if (err?.code !== 'ENOENT') {
        throw err;
      }
    }
  });
  for (let directory of directories) {
    await remove(directory);
  }
  await rmdir(path);
}

// Visits each item, a few at a time. Once a visit fails no other starts, and
// the failure is thrown when the visits already going have ended, so nothing
// is still at work in the directory when the caller hears of it.
async function mapWalk<Item, Result>(
  items: Item[],
  visit: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  let results = new Array<Result>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: WALK_CONCURRENCY }, async () => {
      while (!failure && next < items.length) {
        let index = next++;
        try {
          results[index] = await visit(items[index]);
        } catch (error: unknown) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure) {
    throw failure.error;
  }
  return results;
}
