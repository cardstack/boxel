// A pack of git objects, written in git's own pack and index formats (pack
// version 2, index version 2, SHA-256 names and checksums), for a realm's
// initial snapshot. A many-file realm written as loose objects costs one
// file, fsync and rename per object on the shared file system, and its first
// maintenance pass then reads and deletes every one of them again. A pack is
// one file and its index.
//
// Objects are appended to a temporary file in `objects/pack` as they are
// written, each stored whole, deflated, with no delta: a later repack finds
// the deltas. An object already in the pack isn't written again. `finish`
// writes the header's object count, the pack's checksum and its index, makes
// both durable, and renames them into place, the pack before its index, as
// git does: git finds a pack by its index, so a reader never sees a partial
// one. Until then git sees no object of the pack, so the objects must not
// be reachable from HEAD before `finish` returns.
//
// A pack that is never finished is removed by `discard`. A crash leaves its
// `tmp_` files, or a pack renamed without its index. Maintenance never runs
// on a repo with no HEAD, which is the state such a crash leaves, so
// `create` removes them once they are older than the prune expiry
// (`maintenance.ts`), which keeps a pack another task may still be writing
// during a lease handover.
//
// Between the end of a walk and its commit, `pause` closes the file until
// the next write, so a sweep that is dropped without `discard` leaves a
// closed temporary file and no open handle.

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';
import { logger } from '@cardstack/runtime-common';
import {
  hashObject,
  ObjectStore,
  type ObjectType,
  type WriteResult,
} from './git-objects.ts';
import { DEFAULT_PRUNE_EXPIRY_MS } from './maintenance.ts';

const log = logger('realm-historian:pack-writer');
const deflateAsync = promisify(deflate);

const TYPE_CODES: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3 };
const HEADER_BYTES = 12;
// Appends are gathered into writes of about this size.
const FLUSH_BYTES = 1024 * 1024;
// An index entry's offset is 31 bits; a larger one goes to the 64-bit table.
const LARGE_OFFSET = 0x80000000;

export interface PackWriterOptions {
  // Offsets at or above this go to the index's 64-bit table, which git
  // reads for any offset, so a test can cover the table without a 2 GB pack.
  largeOffsetAt?: number;
}

interface PackedObject {
  offset: number;
  crc: number;
}

export class PackWriter extends ObjectStore {
  #temp: string;
  #tempIndex: string;
  #largeOffsetAt: number;
  #handle: FileHandle | undefined;
  #state: 'writing' | 'paused' | 'finishing' | 'finished' | 'discarded' =
    'writing';
  #objects = new Map<string, PackedObject>();
  // The next object's offset: the pack's length so far.
  #offset = HEADER_BYTES;
  #buffer: Uint8Array[] = [];
  #bufferStart = HEADER_BYTES;
  #bufferBytes = 0;
  #flushes: Promise<void>[] = [];
  #failure: unknown;
  #reopening: Promise<void> | undefined;

  private constructor(
    gitDir: string,
    temp: string,
    handle: FileHandle,
    largeOffsetAt: number,
  ) {
    super(gitDir);
    this.#temp = temp;
    this.#tempIndex = temp.replace('tmp_pack_', 'tmp_idx_');
    this.#handle = handle;
    this.#largeOffsetAt = largeOffsetAt;
  }

  // Starts a pack in the repo's `objects/pack`, first removing what an
  // earlier writer's crash left there.
  static async create(
    gitDir: string,
    { largeOffsetAt = LARGE_OFFSET }: PackWriterOptions = {},
  ): Promise<PackWriter> {
    let directory = join(gitDir, 'objects', 'pack');
    await mkdir(directory, { recursive: true });
    await removeLeftovers(directory);
    let temp = join(
      directory,
      `tmp_pack_${process.pid}_${Math.random().toString(36).slice(2, 10)}`,
    );
    let handle = await open(
      temp,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
      0o644,
    );
    return new PackWriter(gitDir, temp, handle, largeOffsetAt);
  }

  override async write(
    type: ObjectType,
    body: Uint8Array,
  ): Promise<WriteResult> {
    let id = hashObject(type, body);
    // Maintenance doesn't run on a repo with no HEAD, which is the only kind
    // the recorder packs a snapshot into, but a pack written into a repo
    // with one is marked like a loose write, so a removal leaves its
    // objects alone.
    await this.markUsed(id);
    await this.#reopen();
    if (this.#objects.has(id)) {
      return { id, written: false };
    }
    let data = await deflateAsync(body);
    this.#assertOpen();
    // Another write of the same object may have finished while this one
    // deflated.
    if (this.#objects.has(id)) {
      return { id, written: false };
    }
    let header = entryHeader(type, body.byteLength);
    this.#objects.set(id, {
      offset: this.#offset,
      crc: crc32(data, crc32(header)),
    });
    this.#append(header);
    this.#append(data);
    if (this.#bufferBytes >= FLUSH_BYTES) {
      await this.#flush();
    }
    return { id, written: true };
  }

  // Closes the file until the next write or `finish`.
  async pause(): Promise<void> {
    if (this.#state !== 'writing') {
      return;
    }
    await this.#flush();
    await this.#settleFlushes();
    this.#state = 'paused';
    let handle = this.#handle!;
    this.#handle = undefined;
    await handle.close();
  }

  // Writes the pack's header, checksum and index, makes them durable, and
  // renames them into place. Returns the pack's name, `pack-<checksum>`.
  async finish(): Promise<string> {
    await this.#reopen();
    if (this.#objects.size === 0) {
      throw new Error('a pack needs at least one object');
    }
    // No write may append once the header's count is taken.
    this.#state = 'finishing';
    let handle = this.#handle!;
    let checksum: Buffer;
    try {
      await this.#flush();
      await this.#settleFlushes();
      let header = Buffer.alloc(HEADER_BYTES);
      header.write('PACK', 0, 'latin1');
      header.writeUInt32BE(2, 4);
      header.writeUInt32BE(this.#objects.size, 8);
      await handle.write(header, 0, HEADER_BYTES, 0);
      checksum = await hashFile(handle, this.#offset);
      await handle.write(checksum, 0, checksum.byteLength, this.#offset);
      // Read-only once whole, as git leaves its packs.
      await handle.chmod(0o444);
      await handle.sync();
    } finally {
      this.#handle = undefined;
      await handle.close();
    }
    let name = `pack-${checksum.toString('hex')}`;
    let directory = join(this.gitDir, 'objects', 'pack');
    let index = this.#tempIndex;
    let indexHandle = await open(index, 'wx', 0o444);
    try {
      await indexHandle.writeFile(this.#index(checksum));
      await indexHandle.sync();
    } finally {
      await indexHandle.close();
    }
    let pack = join(directory, `${name}.pack`);
    await rename(this.#temp, pack).catch(async (error) => {
      await unlink(index).catch(() => {});
      throw error;
    });
    try {
      await rename(index, join(directory, `${name}.idx`));
    } catch (error) {
      // Git can't read a pack without its index, and nothing else would
      // remove it under its final name.
      await unlink(index).catch(() => {});
      await unlink(pack).catch(() => {});
      throw error;
    }
    this.#state = 'finished';
    return name;
  }

  // Removes the unfinished pack. Never fails: a file it can't remove is left
  // for `git prune`.
  async discard(): Promise<void> {
    if (this.#state === 'finished' || this.#state === 'discarded') {
      return;
    }
    this.#state = 'discarded';
    await Promise.allSettled(this.#flushes);
    let handle = this.#handle;
    this.#handle = undefined;
    await handle?.close().catch(() => {});
    for (let path of [this.#temp, this.#tempIndex]) {
      await unlink(path).catch((error) => {
        if (error?.code !== 'ENOENT') {
          log.warn(`couldn't remove ${path}: ${error?.message}`);
        }
      });
    }
  }

  #assertOpen(): void {
    if (this.#state !== 'writing') {
      throw new Error(`the pack is ${this.#state}`);
    }
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
  }

  async #reopen(): Promise<void> {
    if (this.#state === 'paused') {
      this.#reopening ??= open(this.#temp, 'r+').then(async (handle) => {
        this.#reopening = undefined;
        if (this.#state !== 'paused') {
          // Discarded while it reopened.
          await handle.close();
          return;
        }
        this.#handle = handle;
        this.#state = 'writing';
      });
    }
    await this.#reopening;
    this.#assertOpen();
  }

  #append(bytes: Uint8Array): void {
    this.#buffer.push(bytes);
    this.#bufferBytes += bytes.byteLength;
    this.#offset += bytes.byteLength;
  }

  // Writes the gathered appends at their offset. Writes are positional, so
  // flushes may overlap.
  async #flush(): Promise<void> {
    if (this.#bufferBytes === 0) {
      return;
    }
    let bytes = Buffer.concat(this.#buffer);
    let position = this.#bufferStart;
    this.#buffer = [];
    this.#bufferStart = this.#offset;
    this.#bufferBytes = 0;
    let handle = this.#handle!;
    let flush = writeAll(handle, bytes, position).catch((error) => {
      this.#failure ??= error;
    });
    this.#flushes.push(flush);
    await flush;
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
  }

  async #settleFlushes(): Promise<void> {
    await Promise.all(this.#flushes);
    this.#flushes = [];
    if (this.#failure !== undefined) {
      throw this.#failure;
    }
  }

  // The pack's index, version 2: the fan-out table, the sorted object ids,
  // each object's CRC-32, its offset (31 bits, or a reference into the
  // 64-bit table), the pack's checksum, and the index's own.
  #index(packChecksum: Buffer): Buffer {
    let ids = [...this.#objects.keys()].sort();
    let count = ids.length;
    let fanout = Buffer.alloc(256 * 4);
    let names = Buffer.alloc(count * 32);
    let crcs = Buffer.alloc(count * 4);
    let offsets = Buffer.alloc(count * 4);
    let large: Buffer[] = [];
    let counts = new Array<number>(256).fill(0);
    ids.forEach((id, index) => {
      let { offset, crc } = this.#objects.get(id)!;
      Buffer.from(id, 'hex').copy(names, index * 32);
      counts[parseInt(id.slice(0, 2), 16)]++;
      crcs.writeUInt32BE(crc, index * 4);
      if (offset < this.#largeOffsetAt) {
        offsets.writeUInt32BE(offset, index * 4);
      } else {
        offsets.writeUInt32BE((0x80000000 | large.length) >>> 0, index * 4);
        let entry = Buffer.alloc(8);
        entry.writeBigUInt64BE(BigInt(offset));
        large.push(entry);
      }
    });
    let total = 0;
    for (let byte = 0; byte < 256; byte++) {
      total += counts[byte];
      fanout.writeUInt32BE(total, byte * 4);
    }
    let body = Buffer.concat([
      Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
      fanout,
      names,
      crcs,
      offsets,
      ...large,
      packChecksum,
    ]);
    return Buffer.concat([body, createHash('sha256').update(body).digest()]);
  }
}

// Removes, from a pack directory, the temporary files and the packs with no
// index that are older than the prune expiry.
async function removeLeftovers(directory: string): Promise<void> {
  let names = await readdir(directory);
  let indexed = new Set(
    names
      .filter((name) => name.endsWith('.idx'))
      .map((name) => name.slice(0, -4)),
  );
  let before = Date.now() - DEFAULT_PRUNE_EXPIRY_MS;
  for (let name of names) {
    let leftover =
      name.startsWith('tmp_pack_') ||
      name.startsWith('tmp_idx_') ||
      (/^pack-[0-9a-f]+\.pack$/.test(name) && !indexed.has(name.slice(0, -5)));
    if (!leftover) {
      continue;
    }
    let path = join(directory, name);
    let stats = await stat(path).catch(() => undefined);
    if (stats && stats.mtimeMs < before) {
      log.warn(`removing ${path}, left by a pack writer that didn't finish`);
      await unlink(path).catch(() => {});
    }
  }
}

// An entry's header: its type and its body's length, the length's low four
// bits first, then seven bits a byte, each byte but the last with its high
// bit set.
function entryHeader(type: ObjectType, length: number): Uint8Array {
  let bytes: number[] = [];
  let byte = (TYPE_CODES[type] << 4) | (length & 0x0f);
  let rest = Math.floor(length / 16);
  while (rest > 0) {
    bytes.push(byte | 0x80);
    byte = rest % 128;
    rest = Math.floor(rest / 128);
  }
  bytes.push(byte);
  return Uint8Array.from(bytes);
}

async function writeAll(
  handle: FileHandle,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    let result = await handle.write(
      bytes,
      written,
      bytes.byteLength - written,
      position + written,
    );
    written += result.bytesWritten;
  }
}

// The SHA-256 of the file's first `length` bytes.
async function hashFile(handle: FileHandle, length: number): Promise<Buffer> {
  let hash = createHash('sha256');
  let chunk = Buffer.alloc(Math.min(FLUSH_BYTES, length));
  let position = 0;
  while (position < length) {
    let { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.byteLength, length - position),
      position,
    );
    if (bytesRead === 0) {
      throw new Error(`the pack ended at ${position} of ${length} bytes`);
    }
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest();
}
