import QUnit from 'qunit';
const { module, test } = QUnit;
import { execFile, execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import {
  beginObjectRemoval,
  BLOB_MODE,
  ObjectStore,
  TREE_MODE,
  TreeBuilder,
  hashObject,
  blobBody,
  treeBody,
  type TreeEntry,
} from '../src/git-objects.ts';
import { initRepo } from '../src/repo-format.ts';
import { PackWriter } from '../src/pack-writer.ts';
import { sleep } from './helpers.ts';

const execFileAsync = promisify(execFile);

export async function git(gitDir: string, ...args: string[]): Promise<string> {
  let { stdout } = await execFileAsync('git', [`--git-dir=${gitDir}`, ...args]);
  return stdout;
}

export async function fsck(gitDir: string): Promise<string> {
  let { stdout, stderr } = await execFileAsync('git', [
    `--git-dir=${gitDir}`,
    'fsck',
    '--strict',
    '--no-dangling',
  ]);
  // A repo with no ref yet draws a notice, which is not a finding.
  return `${stdout}${stderr}`
    .split('\n')
    .filter((line) => line && !line.startsWith('notice:'))
    .join('\n');
}

module('git objects', (hooks) => {
  let gitDir: string;
  let store: ObjectStore;

  hooks.beforeEach(async () => {
    gitDir = join(await mkdtemp(join(tmpdir(), 'realm-history-')), 'realm.git');
    await initRepo(gitDir);
    store = new ObjectStore(gitDir);
  });

  hooks.afterEach(async () => {
    await rm(join(gitDir, '..'), { recursive: true, force: true });
  });

  test('a blob is hashed and read back as git does', async (assert) => {
    let { id, written } = await store.writeBlob('hello\n');
    assert.true(written);
    assert.strictEqual(
      id,
      '2cf8d83d9ee29543b34a87727421fdecb7e3f3a183d337639025de576db9ebb4',
      "git's own SHA-256 id for 'hello\\n'",
    );
    assert.strictEqual(hashObject('blob', blobBody('hello\n')), id);
    assert.strictEqual(await git(gitDir, 'cat-file', '-t', id), 'blob\n');
    assert.strictEqual(await git(gitDir, 'cat-file', '-p', id), 'hello\n');
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('binary content survives the round trip', async (assert) => {
    let bytes = new Uint8Array(4096);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = (i * 31) % 256;
    }
    let { id } = await store.writeBlob(bytes);
    let { stdout } = await execFileAsync(
      'git',
      [`--git-dir=${gitDir}`, 'cat-file', '-p', id],
      { encoding: 'buffer' },
    );
    assert.deepEqual(new Uint8Array(stdout), bytes);
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('a tree lists its entries in git order, subtrees as if named with a slash', async (assert) => {
    let { id: blob } = await store.writeBlob('x');
    let { id: sub } = await store.writeTree([
      { mode: BLOB_MODE, name: 'inner.json', id: blob },
    ]);
    // The last two names sort by their UTF-8 bytes: `（` (U+FF08, three
    // bytes starting 0xEF) comes before `😀` (U+1F600, four bytes starting
    // 0xF0), though as UTF-16 the emoji's surrogate pair sorts first.
    let entries: TreeEntry[] = [
      { mode: BLOB_MODE, name: 'b.json', id: blob },
      { mode: TREE_MODE, name: 'a', id: sub },
      { mode: BLOB_MODE, name: 'a.json', id: blob },
      { mode: BLOB_MODE, name: 'a-1', id: blob },
      { mode: BLOB_MODE, name: '😀.json', id: blob },
      { mode: BLOB_MODE, name: '（memo）.json', id: blob },
    ];
    let { id: tree } = await store.writeTree(entries);
    assert.strictEqual(
      await git(gitDir, '-c', 'core.quotePath=false', 'ls-tree', tree),
      [
        `100644 blob ${blob}\ta-1`,
        `100644 blob ${blob}\ta.json`,
        `040000 tree ${sub}\ta`,
        `100644 blob ${blob}\tb.json`,
        `100644 blob ${blob}\t（memo）.json`,
        `100644 blob ${blob}\t😀.json`,
        '',
      ].join('\n'),
    );
    assert.strictEqual(await fsck(gitDir), '');
    let fromGit = execFileSync('git', [`--git-dir=${gitDir}`, 'mktree'], {
      encoding: 'utf8',
      input: entries
        .map(
          (entry) =>
            `${entry.mode.padStart(6, '0')} ${entry.mode === TREE_MODE ? 'tree' : 'blob'} ${entry.id}\t${entry.name}\n`,
        )
        .join(''),
    });
    assert.strictEqual(fromGit.trim(), tree, "the id is git's own");
  });

  test('a commit is read back with its tree, parents, identities and message', async (assert) => {
    let { id: blob } = await store.writeBlob('{}');
    let { id: tree } = await store.writeTree([
      { mode: BLOB_MODE, name: 'card.json', id: blob },
    ]);
    let { id: first } = await store.writeCommit({
      tree,
      parents: [],
      author: {
        name: '@user:localhost',
        email: '@user:localhost',
        timestamp: 1_700_000_000,
      },
      committer: {
        name: 'realm-historian',
        email: 'realm-historian',
        timestamp: 1_700_000_010,
      },
      message: 'Add card.json\n\nBoxel-Channel: api\n',
    });
    let { id: second } = await store.writeCommit({
      tree,
      parents: [first],
      author: {
        name: '@user:localhost',
        email: '@user:localhost',
        timestamp: 1_700_000_020,
      },
      committer: {
        name: 'realm-historian',
        email: 'realm-historian',
        timestamp: 1_700_000_030,
      },
      message: 'Update card.json',
    });
    assert.strictEqual(
      await git(gitDir, 'cat-file', '-p', second),
      [
        `tree ${tree}`,
        `parent ${first}`,
        'author @user:localhost <@user:localhost> 1700000020 +0000',
        'committer realm-historian <realm-historian> 1700000030 +0000',
        '',
        'Update card.json',
        '',
      ].join('\n'),
    );
    await git(gitDir, 'update-ref', 'refs/heads/main', second);
    assert.strictEqual(
      await git(
        gitDir,
        'log',
        '--format=%H %an <%ae> %at %cn %ct %s',
        'refs/heads/main',
      ),
      [
        `${second} @user:localhost <@user:localhost> 1700000020 realm-historian 1700000030 Update card.json`,
        `${first} @user:localhost <@user:localhost> 1700000000 realm-historian 1700000010 Add card.json`,
        '',
      ].join('\n'),
    );
    assert.strictEqual(await fsck(gitDir), '');
  });

  test('an object that exists is not written again, and its time is refreshed', async (assert) => {
    let { id, written } = await store.writeBlob('same bytes');
    assert.true(written);
    let before = await stat(store.pathOf(id));
    await sleep(20);
    let again = await store.writeBlob('same bytes');
    assert.strictEqual(again.id, id);
    assert.false(again.written);
    let after = await stat(store.pathOf(id));
    assert.strictEqual(after.ino, before.ino, 'the file is not replaced');
    assert.true(
      after.mtimeMs > before.mtimeMs,
      "its modification time is refreshed, which git prune's expiry reads",
    );
    assert.strictEqual(after.mode & 0o777, 0o444, 'objects are read-only');
  });

  test('a write survives a repack removing empty fan-out directories as it writes', async (assert) => {
    // As `git repack -d` does, a loop removes every fan-out directory it
    // finds empty while the writes run.
    let objects = join(gitDir, 'objects');
    let writing = true;
    let sweeping = (async () => {
      while (writing) {
        for (let name of await readdir(objects)) {
          if (/^[0-9a-f]{2}$/.test(name)) {
            await rmdir(join(objects, name)).catch(() => {});
          }
        }
      }
    })();
    let failures: string[] = [];
    try {
      for (let batch = 0; batch < 30; batch++) {
        let results = await Promise.allSettled(
          Array.from({ length: 100 }, (_, i) =>
            store.writeBlob(`blob ${batch * 100 + i}`),
          ),
        );
        for (let result of results) {
          if (result.status === 'rejected') {
            failures.push(String(result.reason));
          } else {
            // Emptied again, so the next batch writes into directories the
            // loop can remove.
            await rm(store.pathOf(result.value.id), { force: true });
          }
        }
      }
    } finally {
      writing = false;
      await sweeping;
    }
    assert.deepEqual(failures, [], 'every write succeeded');
    let { id } = await store.writeBlob('written after the loop');
    assert.strictEqual(
      await git(gitDir, 'cat-file', 'blob', id),
      'written after the loop',
    );
  });

  test("a removal keeps an object a write uses once it has begun, whatever the object's age, and a write during a removal writes the object again", async (assert) => {
    let hourAgo = new Date(Date.now() - 60 * 60_000);
    let age = async (id: string) => utimes(store.pathOf(id), hourAgo, hourAgo);
    let used = (await store.writeBlob('used during the pass')).id;
    let racing = (await store.writeBlob('written while it is removed')).id;
    let unused = (await store.writeBlob('never used again')).id;
    let packed = (await store.writeBlob('packed during the pass')).id;
    for (let id of [used, racing, unused, packed]) {
      await age(id);
    }

    let removal = beginObjectRemoval(gitDir);
    try {
      assert.throws(
        () => beginObjectRemoval(gitDir),
        /under way/,
        'one removal at a time',
      );
      // Used, then made old again, as a task whose clock is behind would:
      // the use alone keeps it.
      await store.writeBlob('used during the pass');
      await age(used);
      let olderThan = Date.now();
      assert.false(await removal.remove(used, { olderThan }));
      assert.strictEqual(
        await git(gitDir, 'cat-file', 'blob', used),
        'used during the pass',
      );

      // A pack's write uses the object as a loose write does.
      let pack = await PackWriter.create(gitDir);
      try {
        await pack.write('blob', blobBody('packed during the pass'));
      } finally {
        await pack.discard();
      }
      assert.false(await removal.remove(packed, { olderThan }));

      // The write comes while the removal is under way: it waits, then
      // writes the object again.
      let removed = removal.remove(racing, { olderThan });
      let written = store.writeBlob('written while it is removed');
      assert.true(await removed, 'the old file was removed');
      assert.true((await written).written, 'then written again');
      assert.strictEqual(
        await git(gitDir, 'cat-file', 'blob', racing),
        'written while it is removed',
      );

      assert.true(await removal.remove(unused, { olderThan }));
      await assert.rejects(
        stat(store.pathOf(unused)),
        'the unused one is gone',
      );
    } finally {
      removal.end();
    }
    beginObjectRemoval(gitDir).end();
  });

  // Root can set the times of any file, so the test needs another user.
  let unlessRoot = process.getuid?.() === 0 ? QUnit.skip : test;

  unlessRoot(
    "an object whose file's times can't be set is written again",
    async (assert) => {
      // The object's path links to a file another user owns, whose times the
      // store's user can't set.
      let id = hashObject('blob', blobBody('same bytes'));
      await mkdir(dirname(store.pathOf(id)), { recursive: true });
      await symlink('/etc/hosts', store.pathOf(id));

      let { written } = await store.writeBlob('same bytes');
      assert.true(written, 'a fresh copy is written');
      assert.true(
        (await lstat(store.pathOf(id))).isFile(),
        'the copy takes the place of the link',
      );
      assert.strictEqual(
        await git(gitDir, 'cat-file', 'blob', id),
        'same bytes',
      );
    },
  );

  test('names git refuses are refused', async (assert) => {
    let { id: blob } = await store.writeBlob('x');
    let { id: sub } = await store.writeTree([]);
    for (let name of ['', '.', '..', '.git', '.GIT', 'a/b', 'a\0b']) {
      assert.throws(
        () => treeBody([{ mode: BLOB_MODE, name, id: blob }]),
        /invalid tree entry name/,
        JSON.stringify(name),
      );
    }
    assert.throws(
      () =>
        treeBody([
          { mode: BLOB_MODE, name: 'Author', id: blob },
          { mode: TREE_MODE, name: 'Author', id: sub },
        ]),
      /invalid tree entry name "Author"/,
      'a file and a directory of one name',
    );
    let builder = new TreeBuilder();
    builder.set('Author/jane.json', { mode: BLOB_MODE, id: blob });
    assert.throws(
      () => builder.set('Author', { mode: BLOB_MODE, id: blob }),
      /collides with the entry at "Author\/jane.json"/,
    );
    assert.throws(
      () => builder.set('Author/jane.json/x', { mode: BLOB_MODE, id: blob }),
      /collides with the entry at "Author\/jane.json"/,
    );
  });

  test('a tree builder writes nested trees from flat paths', async (assert) => {
    let { id: blob } = await store.writeBlob('content');
    let builder = new TreeBuilder();
    builder.set('Author/jane.json', { mode: BLOB_MODE, id: blob });
    builder.set('Author/joe.json', { mode: BLOB_MODE, id: blob });
    builder.set('index.json', { mode: BLOB_MODE, id: blob });
    builder.set('deep/er/file.txt', { mode: BLOB_MODE, id: blob });
    builder.delete('deep/er/file.txt');
    let root = await builder.write(store);
    assert.strictEqual(
      await git(gitDir, 'ls-tree', '-r', '--name-only', root),
      'Author/jane.json\nAuthor/joe.json\nindex.json\n',
    );
    assert.strictEqual(await fsck(gitDir), '');
  });
});

module('pack writer', (hooks) => {
  let gitDir: string;

  hooks.beforeEach(async () => {
    gitDir = join(await mkdtemp(join(tmpdir(), 'realm-history-')), 'realm.git');
    await initRepo(gitDir);
  });

  hooks.afterEach(async () => {
    await rm(join(gitDir, '..'), { recursive: true, force: true });
  });

  test('a pack and its index are the ones git builds, with offsets in both tables', async (assert) => {
    // Offsets from 300 on go to the 64-bit table, so both tables are used.
    let pack = await PackWriter.create(gitDir, { largeOffsetAt: 300 });
    let contents: Uint8Array[] = [
      blobBody(''),
      blobBody('a small file\n'),
      // Each side of 2 KB, where an entry's length takes a third byte.
      randomBytes(2047),
      randomBytes(2048),
      randomBytes(70_000),
    ];
    let tree = new TreeBuilder();
    for (let [index, content] of contents.entries()) {
      let { id } = await pack.writeBlob(content);
      tree.set(`dir/${index}.bin`, { mode: BLOB_MODE, id });
    }
    let duplicate = await pack.writeBlob(contents[1]);
    assert.false(
      duplicate.written,
      'an object already in the pack is not written again',
    );
    let root = await tree.write(pack);
    let commit = await pack.writeCommit({
      tree: root,
      parents: [],
      author: { name: 'a', email: 'a', timestamp: 1 },
      committer: { name: 'c', email: 'c', timestamp: 2 },
      message: 'Initial snapshot\n',
    });
    let name = await pack.finish();
    let packDir = join(gitDir, 'objects', 'pack');
    assert.deepEqual((await readdir(packDir)).sort(), [
      `${name}.idx`,
      `${name}.pack`,
    ]);

    // git's own index of the same pack, with the same 64-bit threshold:
    // git moves an offset above its limit, the writer one at or above.
    let rebuilt = join(gitDir, '..', 'rebuilt.idx');
    execFileSync('git', [
      `--git-dir=${gitDir}`,
      'index-pack',
      '--index-version=2,299',
      '-o',
      rebuilt,
      join(packDir, `${name}.pack`),
    ]);
    assert.true(
      Buffer.from(await readFile(rebuilt)).equals(
        await readFile(join(packDir, `${name}.idx`)),
      ),
      'the index is byte for byte the one git builds',
    );

    execFileSync('git', [
      `--git-dir=${gitDir}`,
      'update-ref',
      'refs/heads/main',
      commit.id,
    ]);
    assert.strictEqual(await fsck(gitDir), '');
    for (let [index, content] of contents.entries()) {
      let { stdout } = await execFileAsync(
        'git',
        [`--git-dir=${gitDir}`, 'cat-file', 'blob', `main:dir/${index}.bin`],
        { encoding: 'buffer', maxBuffer: 1024 * 1024 },
      );
      assert.true(
        Buffer.from(content).equals(stdout),
        `file ${index} reads back whole`,
      );
    }
  });

  test('a new pack removes what a crashed writer left, once it is past the prune expiry', async (assert) => {
    let packDir = join(gitDir, 'objects', 'pack');
    let hoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    let old = [
      'tmp_pack_1_old',
      'tmp_idx_1_old',
      `pack-${'a'.repeat(64)}.pack`,
    ];
    for (let name of old) {
      await writeFile(join(packDir, name), 'left behind');
      await utimes(join(packDir, name), hoursAgo, hoursAgo);
    }
    // A pack another task is still writing, and an old pack git reads.
    await writeFile(join(packDir, 'tmp_pack_2_young'), 'being written');
    for (let extension of ['pack', 'idx']) {
      let path = join(packDir, `pack-${'b'.repeat(64)}.${extension}`);
      await writeFile(path, 'kept');
      await utimes(path, hoursAgo, hoursAgo);
    }

    let pack = await PackWriter.create(gitDir);
    let names = (await readdir(packDir)).filter(
      (name) => !name.startsWith('tmp_pack_') || name === 'tmp_pack_2_young',
    );
    assert.deepEqual(names.sort(), [
      `pack-${'b'.repeat(64)}.idx`,
      `pack-${'b'.repeat(64)}.pack`,
      'tmp_pack_2_young',
    ]);
    await pack.discard();
    assert.deepEqual((await readdir(packDir)).sort(), [
      `pack-${'b'.repeat(64)}.idx`,
      `pack-${'b'.repeat(64)}.pack`,
      'tmp_pack_2_young',
    ]);
  });
});
