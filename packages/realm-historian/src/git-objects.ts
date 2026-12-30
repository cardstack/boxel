// Loose git objects, written in git's own format so that git reads them and
// nothing else has to (an initial snapshot is written as a pack instead,
// `pack-writer.ts`): an object is the zlib deflate of
// `<type> <length>\0<body>`, named by the SHA-256 of those same bytes, at
// `objects/<first 2 hex>/<remaining 62>`. Every repo is in git's SHA-256
// object format (ADR 034 §1.1): a realm writer chooses each blob's bytes,
// and two SHA-1 colliding blobs would share one object.
//
// Each object goes to a temp file beside its final path, is fsynced, then
// renamed into place, so a reader never sees a partial object and a crash
// leaves at most a temp file. An object whose file exists is not written
// again: its name is its content, so the file is already right. Its
// modification time is set to now instead, so `git prune`'s expiry counts
// from the object's latest use.
//
// A maintenance pass removes the loose objects no revision reaches while the
// realm goes on recording (`beginObjectRemoval`). Within the process, it
// never removes an object a write has used since the pass began, whatever
// the object's age: such an object may be in a revision about to commit.

import { createHash } from 'node:crypto';
import { deflate } from 'node:zlib';
import { promisify } from 'node:util';
import { mkdir, open, rename, stat, unlink, utimes } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Deflating runs on the thread pool, so a large blob doesn't hold the event
// loop that every recorder, the lease renewal and the health endpoint share.
const deflateAsync = promisify(deflate);

export type ObjectType = 'blob' | 'tree' | 'commit';

// An object id, 64 hex characters, and the id git writes for no object, as
// in a ref update that creates the ref.
export const OBJECT_ID_PATTERN = /^[0-9a-f]{64}$/;
export const NULL_OBJECT_ID = '0'.repeat(64);

export const BLOB_MODE = '100644';
export const TREE_MODE = '40000';

export interface TreeEntry {
  mode: typeof BLOB_MODE | typeof TREE_MODE;
  name: string;
  // The entry's object id, as 64 hex characters.
  id: string;
}

export interface Identity {
  name: string;
  email: string;
  // Seconds since the epoch; written with a UTC offset.
  timestamp: number;
}

export interface CommitInput {
  tree: string;
  parents: string[];
  author: Identity;
  committer: Identity;
  message: string;
}

export interface WriteResult {
  id: string;
  // False when the object's file already existed.
  written: boolean;
}

const textEncoder = new TextEncoder();

// The object's id: the SHA-256 of the header and body git hashes.
export function hashObject(type: ObjectType, body: Uint8Array): string {
  return createHash('sha256').update(framed(type, body)).digest('hex');
}

function framed(type: ObjectType, body: Uint8Array): Uint8Array {
  let header = textEncoder.encode(`${type} ${body.byteLength}\0`);
  let bytes = new Uint8Array(header.byteLength + body.byteLength);
  bytes.set(header);
  bytes.set(body, header.byteLength);
  return bytes;
}

export function blobBody(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? textEncoder.encode(content) : content;
}

// A tree body: each entry as `<mode> <name>\0<32 raw id bytes>`, in git's
// order: by the UTF-8 bytes of the name, with every subtree's name read as if
// it ended in `/`.
export function treeBody(entries: TreeEntry[]): Uint8Array {
  let sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(sortKey(a)), Buffer.from(sortKey(b))),
  );
  let parts: Uint8Array[] = [];
  let names = new Set<string>();
  for (let entry of sorted) {
    // The names git fsck refuses: empty, with a slash or NUL, `.` and `..`,
    // a name git reads as `.git`, and a name used twice, which a file and a
    // directory of one name would be.
    if (
      entry.name === '' ||
      entry.name === '.' ||
      entry.name === '..' ||
      isDotGitName(entry.name) ||
      entry.name.includes('/') ||
      entry.name.includes('\0') ||
      names.has(entry.name)
    ) {
      throw new Error(`invalid tree entry name ${JSON.stringify(entry.name)}`);
    }
    names.add(entry.name);
    // A shorter id, such as a SHA-1 id from a repo in the old format, would
    // write a tree git can't read.
    if (!OBJECT_ID_PATTERN.test(entry.id)) {
      throw new Error(`invalid tree entry id ${JSON.stringify(entry.id)}`);
    }
    parts.push(textEncoder.encode(`${entry.mode} ${entry.name}\0`));
    parts.push(Uint8Array.from(Buffer.from(entry.id, 'hex')));
  }
  return concat(parts);
}

// Whether git fsck reads a tree entry name as `.git`, which it refuses: `.git`
// in any case, also with code points macOS ignores in file names, and the
// names Windows takes for it: `.git` or its short name `git~1`, trailing
// spaces and dots, or an alternate data stream, in any part of a name split
// at backslashes.
export function isDotGitName(name: string): boolean {
  if (name.replace(HFS_IGNORED, '').toLowerCase() === '.git') {
    return true;
  }
  return name.split('\\').some((part) => NTFS_DOT_GIT.test(part));
}

const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const NTFS_DOT_GIT = /^(?:\.git|git~1)[. ]*(?::.*)?$/i;

function sortKey(entry: TreeEntry): string {
  return entry.mode === TREE_MODE ? `${entry.name}/` : entry.name;
}

// A commit body. The message is written as given, with a newline added when
// it lacks one, so a trailer block stays the message's last paragraph.
export function commitBody({
  tree,
  parents,
  author,
  committer,
  message,
}: CommitInput): Uint8Array {
  let lines = [`tree ${tree}`];
  for (let parent of parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(`author ${identityLine(author)}`);
  lines.push(`committer ${identityLine(committer)}`);
  let body = `${lines.join('\n')}\n\n${message}`;
  return textEncoder.encode(body.endsWith('\n') ? body : `${body}\n`);
}

function identityLine({ name, email, timestamp }: Identity): string {
  for (let [label, value] of [
    ['name', name],
    ['email', email],
  ]) {
    if (/[<>\n]/.test(value)) {
      throw new Error(`invalid ${label} ${JSON.stringify(value)}`);
    }
  }
  return `${name} <${email}> ${Math.floor(timestamp)} +0000`;
}

export class ObjectStore {
  #gitDir: string;

  constructor(gitDir: string) {
    this.#gitDir = gitDir;
  }

  get gitDir(): string {
    return this.#gitDir;
  }

  async writeBlob(content: string | Uint8Array): Promise<WriteResult> {
    return this.write('blob', blobBody(content));
  }

  async writeTree(entries: TreeEntry[]): Promise<WriteResult> {
    return this.write('tree', treeBody(entries));
  }

  async writeCommit(commit: CommitInput): Promise<WriteResult> {
    return this.write('commit', commitBody(commit));
  }

  // Tells a removal under way on this repo that the object is in use. Call
  // it before anything else is awaited, so a removal that hasn't begun
  // leaves the object alone, and one under way finishes first and the
  // caller writes the object again.
  protected async markUsed(id: string): Promise<void> {
    let removal = removals.get(resolve(this.#gitDir));
    if (removal) {
      removal.used.add(id);
      await removal.removing.get(id);
    }
  }

  // Writes the object unless its file exists, and returns its id. An
  // existing file's modification time is set to now, as git sets it when it
  // would write an object it already has: `git prune` removes an object HEAD
  // doesn't reach once that time is older than its expiry, and the object
  // is about to be used.
  async write(type: ObjectType, body: Uint8Array): Promise<WriteResult> {
    let id = hashObject(type, body);
    let path = this.pathOf(id);
    await this.markUsed(id);
    if (await freshen(path)) {
      return { id, written: false };
    }
    let directory = join(this.#gitDir, 'objects', id.slice(0, 2));
    let temp = join(
      directory,
      `tmp_obj_${process.pid}_${Math.random().toString(36).slice(2, 10)}`,
    );
    // A maintenance pass's `git repack -d` removes every fan-out directory
    // it finds empty, and runs alongside recording, so the directory can go
    // between creating it and opening the temp file in it. Once the temp
    // file is open the directory isn't empty, and stays. Linux reports the
    // gone directory as ENOENT; macOS reports a file created in a directory
    // as it is removed as EINVAL.
    let handle: Awaited<ReturnType<typeof open>>;
    for (let attempt = 1; ; attempt++) {
      try {
        await mkdir(directory, { recursive: true });
        handle = await open(temp, 'wx', 0o444);
        break;
      } catch (error: any) {
        if (
          !['ENOENT', 'EINVAL'].includes(error?.code) ||
          attempt === MAX_OPEN_ATTEMPTS
        ) {
          throw error;
        }
      }
    }
    try {
      await handle.writeFile(await deflateAsync(framed(type, body)));
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, path);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
    return { id, written: true };
  }

  pathOf(id: string): string {
    return join(this.#gitDir, 'objects', id.slice(0, 2), id.slice(2));
  }
}

// Sets the file's access and modification times to now. False when there is
// no file, or when its times can't be set, as on a file another user owns or
// a read-only file system: the caller then writes a fresh copy in its place,
// as git does when it can't freshen an object.
async function freshen(path: string): Promise<boolean> {
  try {
    let now = new Date();
    await utimes(path, now, now);
    return true;
  } catch (error: any) {
    if (UNFRESHENABLE.has(error?.code)) {
      return false;
    }
    throw error;
  }
}

const UNFRESHENABLE = new Set(['ENOENT', 'EPERM', 'EACCES', 'EROFS']);

// How many times a write tries to create its fan-out directory and open its
// temp file there, while a repack keeps removing the directory.
const MAX_OPEN_ATTEMPTS = 5;

// The removal under way in each repo, by its resolved path: the objects
// written or freshened since it began, and the removals started.
interface Removal {
  used: Set<string>;
  removing: Map<string, Promise<void>>;
}
const removals = new Map<string, Removal>();

export interface ObjectRemoval {
  // Removes the object's loose file, unless a write in this process has
  // used the object since the removal began, or the file was modified
  // after `olderThan`, in milliseconds since the epoch, as another process
  // using it would. True when it removed the file.
  remove(id: string, options: { olderThan: number }): Promise<boolean>;
  // Ends the removal: writes stop being tracked.
  end(): void;
}

// Begins removing loose objects from the repo. A write that uses an object
// once its removal has begun waits for it, then writes the object again, so
// neither order loses it. Only one removal runs on a repo at a time.
export function beginObjectRemoval(gitDir: string): ObjectRemoval {
  let key = resolve(gitDir);
  if (removals.has(key)) {
    throw new Error(`a removal of objects from ${gitDir} is under way`);
  }
  let removal: Removal = { used: new Set(), removing: new Map() };
  removals.set(key, removal);
  return {
    remove(id, { olderThan }) {
      if (removal.used.has(id) || removal.removing.has(id)) {
        return Promise.resolve(false);
      }
      let path = join(gitDir, 'objects', id.slice(0, 2), id.slice(2));
      let removed = (async () => {
        try {
          if ((await stat(path)).mtimeMs > olderThan) {
            return false;
          }
          await unlink(path);
          return true;
        } catch (error: any) {
          if (error?.code === 'ENOENT') {
            return false;
          }
          throw error;
        }
      })();
      removal.removing.set(
        id,
        removed.then(
          () => undefined,
          () => undefined,
        ),
      );
      return removed;
    },
    end() {
      if (removals.get(key) === removal) {
        removals.delete(key);
      }
    },
  };
}

function concat(parts: Uint8Array[]): Uint8Array {
  let length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  let bytes = new Uint8Array(length);
  let offset = 0;
  for (let part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

// A flat map of paths to entries, written as nested trees. A path's entry is
// a blob id, or a tree id for a subtree written separately, such as a
// size-only entry. `write` encodes every directory each time, so the
// builder suits a snapshot or a test; a commit that changes a few paths of
// a large tree rewrites only the changed paths' ancestors, from the tree
// of HEAD, and that incremental writer is the recorder's.
export class TreeBuilder {
  #entries = new Map<string, { mode: TreeEntry['mode']; id: string }>();

  // Sets a path's entry. A path that is a directory of another entry, or
  // lies under another entry, is refused: one name can't be both a file
  // and a directory.
  set(path: string, entry: { mode: TreeEntry['mode']; id: string }): void {
    if (path === '' || path.startsWith('/') || path.endsWith('/')) {
      throw new Error(`invalid path ${JSON.stringify(path)}`);
    }
    for (let other of this.#entries.keys()) {
      if (
        other !== path &&
        (other.startsWith(`${path}/`) || path.startsWith(`${other}/`))
      ) {
        throw new Error(
          `${JSON.stringify(path)} collides with the entry at ${JSON.stringify(other)}`,
        );
      }
    }
    this.#entries.set(path, entry);
  }

  delete(path: string): void {
    this.#entries.delete(path);
  }

  get size(): number {
    return this.#entries.size;
  }

  // Writes every tree the entries need and returns the root's id.
  async write(store: ObjectStore): Promise<string> {
    return (await this.#writeDirectory(store, '')).id;
  }

  async #writeDirectory(
    store: ObjectStore,
    prefix: string,
  ): Promise<WriteResult> {
    let entries: TreeEntry[] = [];
    let subdirectories = new Set<string>();
    for (let [path, entry] of this.#entries) {
      if (!path.startsWith(prefix)) {
        continue;
      }
      let rest = path.slice(prefix.length);
      let slash = rest.indexOf('/');
      if (slash === -1) {
        entries.push({ mode: entry.mode, name: rest, id: entry.id });
      } else {
        subdirectories.add(rest.slice(0, slash));
      }
    }
    for (let name of subdirectories) {
      let { id } = await this.#writeDirectory(store, `${prefix}${name}/`);
      entries.push({ mode: TREE_MODE, name, id });
    }
    return store.writeTree(entries);
  }
}
