import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import * as fsPromises from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { basename, join } from 'path';
import {
  Deferred,
  DiskTimeoutError,
  param,
  query,
  type Reader,
  type ReadFileTimings,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import sinon from 'sinon';
import { dirSync } from 'tmp';
import { readFromDisk } from '../lib/disk-reader.ts';
import { fileOperationLimit, limitFileOperation } from '../lib/limited-fs.ts';
import { setupDB } from './helpers/index.ts';

const REALM = 'http://127.0.0.1:4444/luke/notes/';

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let realmsRootPath: string;
  let directory: string;
  // The files the realm server would serve, by URL, and those it was asked for.
  let served: Map<string, string>;
  let asked: string[];

  let overHTTP: Reader = {
    async readFile(url) {
      asked.push(url.href);
      let content = served.get(url.href);
      return content === undefined
        ? undefined
        : { content, lastModified: 1, path: 'over-http' };
    },
    mtimes: async () => ({}),
  };

  setupDB(hooks, {
    beforeEach: async (adapter) => {
      dbAdapter = adapter;
    },
  });

  hooks.beforeEach(async function () {
    served = new Map();
    asked = [];
    realmsRootPath = dirSync({ unsafeCleanup: true }).name;
    directory = join(realmsRootPath, 'luke', 'notes');
    mkdirSync(join(directory, 'people'), { recursive: true });
    await query(dbAdapter, [
      `INSERT INTO realm_registry (url, kind, disk_id, owner_username) VALUES (`,
      param(REALM),
      `, 'source', 'luke/notes', 'luke')`,
    ]);
  });

  hooks.afterEach(function () {
    sinon.restore();
    rmSync(realmsRootPath, { recursive: true, force: true });
  });

  let reader = (realmURL = REALM) =>
    readFromDisk({ dbAdapter, realmsRootPath })(realmURL, overHTTP);

  // Runs `change` the first time an open file's bytes are read, with the bytes
  // already read, and answers with what it returns or throws.
  async function onFirstRead(change: (bytes: Buffer) => Buffer) {
    let handle = await fsPromises.open(directory, 'r');
    let prototype = Object.getPrototypeOf(handle);
    await handle.close();
    let readFile = prototype.readFile;
    let reads = 0;
    sinon.stub(prototype, 'readFile').callsFake(async function (
      this: fsPromises.FileHandle,
    ) {
      let bytes = await readFile.call(this);
      return reads++ === 0 ? change(bytes) : bytes;
    });
  }

  function staleError(): Error {
    return Object.assign(new Error('Unknown system error -116'), {
      errno: -osConstants.errno.ESTALE,
      code: 'Unknown system error -116',
    });
  }

  test('a realm on the volume is read there, as the realm server serves it', async function (assert) {
    // 0xff starts no UTF-8 character.
    let image = Buffer.from([0x89, 0x50, 0xff, 0x00]);
    writeFileSync(join(directory, 'people', 'ann lee.json'), '\uFEFF{"a":"é"}');
    writeFileSync(join(directory, 'dot.png'), image);
    utimesSync(join(directory, 'dot.png'), 1700000000.9, 1700000000.9);
    let disk = await reader();
    let timings: ReadFileTimings = {
      requests: 0,
      headersMs: 0,
      bodyMs: 0,
      metadataMs: 0,
    };

    let card = await disk.readFile(new URL(`${REALM}people/ann%20lee.json`), {
      timings,
    });
    assert.strictEqual(card?.content, '{"a":"é"}', 'no byte order mark');
    assert.strictEqual(card?.size, 13, 'the size of the file’s own bytes');
    assert.strictEqual(card?.path, 'people/ann lee.json');
    assert.strictEqual(timings.requests, 0);
    assert.true(timings.diskMs! > 0, 'says it was read from disk');

    let png = await disk.readFile(new URL(`${REALM}dot.png`));
    assert.deepEqual([...png!.bytes!], [...image], 'every byte');
    assert.strictEqual(png!.lastModified, 1700000000, 'in whole seconds');
    assert.deepEqual(asked, []);
  });

  test('a realm whose files aren’t on the volume is read over HTTP', async function (assert) {
    writeFileSync(join(directory, 'note.md'), 'on disk');
    let elsewhere = 'http://127.0.0.1:4444/luke/elsewhere/';
    served.set(`${elsewhere}note.md`, 'served');
    served.set(`${REALM}note.md`, 'served');
    let read = async (realmURL: string) =>
      (await (await reader(realmURL)).readFile(new URL(`${realmURL}note.md`)))
        ?.content;

    assert.strictEqual(await read(elsewhere), 'served', 'not registered');
    assert.strictEqual(await read(REALM), 'on disk');
    await query(dbAdapter, [
      `INSERT INTO realm_metadata (url, archived_at) VALUES (`,
      param(REALM),
      `, now())`,
    ]);
    assert.strictEqual(await read(REALM), 'served', 'archived');
    await query(dbAdapter, [`DELETE FROM realm_metadata`]);
    rmSync(directory, { recursive: true });
    assert.strictEqual(await read(REALM), 'served', 'no volume');
  });

  test('what the disk doesn’t have is asked of the realm server', async function (assert) {
    writeFileSync(join(directory, 'people', 'ann.json'), '{}');
    served.set(`${REALM}just-written.json`, 'served');
    let disk = await reader();
    let timings: ReadFileTimings = {
      requests: 0,
      headersMs: 0,
      bodyMs: 0,
      metadataMs: 0,
    };

    let file = await disk.readFile(new URL(`${REALM}just-written.json`), {
      timings,
    });
    assert.strictEqual(file?.content, 'served');
    assert.strictEqual(timings.diskMs, undefined);
    for (let path of ['people/ann', 'people', 'people/ann.json/x']) {
      assert.strictEqual(
        await disk.readFile(new URL(REALM + path)),
        undefined,
        `${path} is no file`,
      );
    }
    assert.strictEqual(asked.length, 4, 'the realm server decides each');
  });

  test('a link or a FIFO is no file on the volume', async function (assert) {
    let outside = join(realmsRootPath, 'outside.md');
    writeFileSync(outside, 'outside the realm');
    symlinkSync(outside, join(directory, 'link.md'));
    execFileSync('mkfifo', [join(directory, 'fifo.md')]);
    let disk = await reader();
    for (let name of ['link.md', 'fifo.md']) {
      served.set(REALM + name, 'served');
      let file = await disk.readFile(new URL(REALM + name));
      assert.strictEqual(file?.content, 'served', name);
    }
  });

  test('a card whose bytes aren’t UTF-8 is read as the realm server sends it', async function (assert) {
    writeFileSync(join(directory, 'odd.json'), Buffer.from([0x22, 0xff, 0x22]));
    served.set(`${REALM}odd.json`, '"\uFFFD"');
    let file = await (await reader()).readFile(new URL(`${REALM}odd.json`));
    assert.strictEqual(file?.path, 'over-http');
  });

  test('a file replaced during the read is read again', async function (assert) {
    let path = join(directory, 'note.md');
    let replace = () => {
      writeFileSync(`${path}.new`, 'the newer note');
      utimesSync(`${path}.new`, 1700000000, 1700000000);
      renameSync(`${path}.new`, path);
    };
    for (let [how, change] of Object.entries({
      'renamed over': () => {
        replace();
        throw staleError();
      },
      'written in place': () => {
        writeFileSync(path, 'the newer note');
        utimesSync(path, 1700000000, 1700000000);
        return Buffer.from('the no');
      },
    })) {
      writeFileSync(path, 'the note');
      await onFirstRead(change);
      let file = await (await reader()).readFile(new URL(`${REALM}note.md`));
      assert.strictEqual(file?.content, 'the newer note', how);
      assert.strictEqual(file?.lastModified, 1700000000, how);
      sinon.restore();
    }
    assert.deepEqual(asked, []);
    assert.true(statSync(path).isFile());
  });

  test('a file replaced every time it is read is read over HTTP', async function (assert) {
    writeFileSync(join(directory, 'note.md'), 'the note');
    served.set(`${REALM}note.md`, 'served');
    let handle = await fsPromises.open(directory, 'r');
    sinon
      .stub(Object.getPrototypeOf(handle), 'readFile')
      .callsFake(async () => {
        throw staleError();
      });
    await handle.close();
    let file = await (await reader()).readFile(new URL(`${REALM}note.md`));
    assert.strictEqual(file?.content, 'served');
  });

  test('a disk that doesn’t answer is an error, and the realm server isn’t asked', async function (assert) {
    writeFileSync(join(directory, 'note.md'), 'on disk');
    let note = new URL(`${REALM}note.md`);
    let disk = await reader();
    // As calls on a stalled volume do, these hold every turn.
    let stall = new Deferred<void>();
    let stalledCalls = Array.from({ length: fileOperationLimit }, () =>
      limitFileOperation(() => stall.promise),
    );
    let clock = sinon.useFakeTimers({
      toFake: ['setInterval', 'clearInterval'],
    });
    try {
      let refused = assert.rejects(
        disk.readFile(note),
        (error: unknown) => error instanceof DiskTimeoutError,
      );
      await clock.tickAsync(60_000);
      await refused;
    } finally {
      clock.restore();
      stall.fulfill();
      await Promise.all(stalledCalls);
    }
    assert.strictEqual((await disk.readFile(note))?.content, 'on disk');
    assert.deepEqual(asked, []);
  });

  test('a read that fails is an error, and the realm server isn’t asked', async function (assert) {
    writeFileSync(join(directory, 'note.md'), 'on disk');
    await onFirstRead(() => {
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    });
    await assert.rejects(
      (await reader()).readFile(new URL(`${REALM}note.md`)),
      /EIO/,
    );
    assert.deepEqual(asked, []);
  });
});
