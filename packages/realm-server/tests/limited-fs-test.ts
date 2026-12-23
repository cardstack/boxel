import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import {
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { open as openUnlimited } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  copyDirectory,
  createReadStream,
  createWriteStream,
  fileOperationLimitFor,
  listDirectory,
  open,
  remove,
} from '../lib/limited-fs.ts';

module(basename(import.meta.filename), function (hooks) {
  let dir: string;

  hooks.beforeEach(function () {
    dir = mkdtempSync(join(tmpdir(), 'limited-fs-test-'));
  });

  hooks.afterEach(function () {
    rmSync(dir, { recursive: true, force: true });
  });

  test('the limit leaves threads free for a pool of any size but one', function (assert) {
    assert.deepEqual(
      ['16', '4', undefined, 'nonsense', '0', '2', '1'].map(
        fileOperationLimitFor,
      ),
      [12, 3, 3, 3, 3, 1, 1],
    );
  });

  // Opening a FIFO to read it blocks its thread until something opens the FIFO
  // to write, which makes a file call as slow as a throttled filesystem's.
  async function lookupBeside(
    openFile: (path: string) => Promise<{ close(): Promise<void> }>,
  ): Promise<'answered' | 'starved'> {
    let threads = Number(process.env.UV_THREADPOOL_SIZE ?? 4);
    let fifos = Array.from({ length: threads * 3 }, (_, i) =>
      join(dir, `fifo-${i}`),
    );
    execFileSync('mkfifo', fifos);
    let opened = fifos.map((path) => openFile(path));
    try {
      return await Promise.race([
        lookup('localhost').then(() => 'answered' as const),
        new Promise<'starved'>((resolve) =>
          setTimeout(() => resolve('starved'), 1_000),
        ),
      ]);
    } finally {
      // Opened for reading and writing, a FIFO never blocks, and lets the
      // blocked open go.
      let writers = fifos.map((path) => openSync(path, constants.O_RDWR));
      for (let handle of await Promise.all(opened)) {
        await handle.close();
      }
      writers.forEach((fd) => closeSync(fd));
      fifos.forEach((path) => rmSync(path));
    }
  }

  test('a DNS lookup is answered while more file operations hang than there are threads', async function (assert) {
    assert.strictEqual(
      await lookupBeside((path) => openUnlimited(path, 'r')),
      'starved',
      'without the limit the lookup waits behind the file operations',
    );
    assert.strictEqual(
      await lookupBeside((path) => open(path, 'r')),
      'answered',
    );
  });

  test('streams deliver what they read and write', async function (assert) {
    let content = Buffer.alloc(300_000, 'boxel ');
    let path = join(dir, 'written.bin');
    await new Promise<void>((resolve, reject) => {
      let stream = createWriteStream(path, { flags: 'wx', mode: 0o600 });
      stream.on('error', reject).on('close', resolve);
      stream.write(content.subarray(0, 100_000));
      stream.end(content.subarray(100_000));
    });
    assert.true(
      readFileSync(path).equals(content),
      'the whole file is written',
    );

    let read = async (options?: Parameters<typeof createReadStream>[1]) => {
      let chunks: Buffer[] = [];
      for await (let chunk of createReadStream(path, options)) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    };
    assert.true((await read()).equals(content), 'the whole file is read');
    assert.true(
      (await read({ start: 5, end: 70_000 })).equals(
        content.subarray(5, 70_001),
      ),
      'a range is read, its end included',
    );

    let handle = await open(path, 'r');
    assert.true(
      (await read({ handle, start: 0, end: 9 })).equals(
        content.subarray(0, 10),
      ),
      'an open file is read',
    );
    await assert.rejects(handle.stat(), 'the stream closed the file it read');
  });

  test('a directory lists its files and directories, and copies with its times and modes', async function (assert) {
    let source = join(dir, 'source');
    mkdirSync(join(source, 'Card', 'nested'), { recursive: true });
    for (let i = 0; i < 50; i++) {
      writeFileSync(join(source, 'Card', `${i}.json`), String(i));
    }
    writeFileSync(join(source, 'Card', 'nested', 'deep.json'), 'deep');
    writeFileSync(join(source, 'read-only.json'), 'kept', { mode: 0o440 });
    utimesSync(join(source, 'read-only.json'), 1_000, 2_000);
    execFileSync('ln', ['-s', 'read-only.json', join(source, 'link.json')]);

    let listed = await listDirectory(source);
    assert.deepEqual(
      listed.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: 'Card', kind: 'directory' },
        { name: 'read-only.json', kind: 'file' },
      ],
      'a link is neither',
    );

    let target = join(dir, 'new-parent', 'target');
    await copyDirectory(source, target);
    assert.strictEqual((await listDirectory(join(target, 'Card'))).length, 51);
    assert.strictEqual(
      readFileSync(join(target, 'Card', 'nested', 'deep.json'), 'utf8'),
      'deep',
    );
    let copied = statSync(join(target, 'read-only.json'));
    assert.strictEqual(copied.mtimeMs, 2_000_000, 'the time is kept');
    assert.strictEqual(copied.mode & 0o777, 0o440, 'the mode is kept');

    await remove(target);
    assert.false(existsSync(target), 'a removed directory is gone');
    await remove(target);
    await remove(join(source, 'link.json'));
    assert.strictEqual(
      readFileSync(join(source, 'read-only.json'), 'utf8'),
      'kept',
      'removing a link leaves the file it names',
    );
  });

  test('a copy that fails has stopped working in the target when it says so', async function (assert) {
    let source = join(dir, 'source');
    mkdirSync(source);
    for (let i = 0; i < 500; i++) {
      writeFileSync(join(source, `${i}.json`), String(i));
    }
    let target = join(dir, 'target');
    // A directory where one of the copied files goes.
    mkdirSync(join(target, readdirSync(source)[3]), { recursive: true });

    await assert.rejects(copyDirectory(source, target));
    let copied = readdirSync(target).length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(readdirSync(target).length, copied);
    assert.true(copied < 500, 'the rest was not copied');
  });
});
