import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { mkdir, readFile } from 'fs/promises';
import {
  computeContentHash,
  isCardError,
  partialWritePath,
  type RealmFileRewrite,
} from '@cardstack/runtime-common';
import { testRealmURLFor } from './helpers/index.ts';
import { setupRecordingRealm } from './helpers/realm-history-faults.ts';

// A platform rewrite of a realm's files (`Realm.rewriteFiles`), and how
// realm-historian records it. `server-endpoints/worker-request-test.ts` covers
// how a worker job reaches it, and `realm-history-revert-test.ts` undoing one.

module(basename(import.meta.filename), function (hooks) {
  let recording = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: {
      'a.txt': 'a, by hand\n',
      'b.txt': 'b, by hand\n',
      'docs/c.txt': 'c, by hand\n',
    },
  });

  // A rewrite of `path` computed from `base`.
  function rewrite(
    path: string,
    base: string,
    content: string,
  ): RealmFileRewrite {
    return { path, content, baseContentHash: computeContentHash(base) };
  }

  function onDisk(path: string): Promise<string> {
    return readFile(join(recording.directory, path), 'utf8');
  }

  // Each revision's paths, author, channel and `partial` trailer, oldest
  // first, without the realm's initial snapshot.
  async function recordedRevisions() {
    return (await recording.revisions())
      .slice(1)
      .map(({ changedPaths, trailers }) => ({
        changedPaths,
        channel: trailers.channel,
        partial: trailers.partial,
      }));
  }

  // Gives the realm a HEAD, so what the test writes are ordinary revisions
  // rather than part of the realm's initial snapshot.
  async function snapshot() {
    recording.start();
    await recording.write('warm.txt', 'warm\n');
    await recording.recorded();
    await recording.stop();
  }

  test('each rewrite is one revision of its own, whatever is written just before and after it', async function (assert) {
    await snapshot();
    let before = (await recording.revisions()).length;

    await recording.write('before.txt', 'mine\n');
    let first = await recording.realm.rewriteFiles([
      rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n'),
      rewrite('docs/c.txt', 'c, by hand\n', 'c, rewritten\n'),
    ]);
    await recording.realm.rewriteFiles([
      rewrite('b.txt', 'b, by hand\n', 'b, rewritten\n'),
    ]);
    await recording.write('after.txt', 'mine\n');

    assert.deepEqual(first, {
      written: [
        { path: 'a.txt', contentHash: computeContentHash('a, rewritten\n') },
        {
          path: 'docs/c.txt',
          contentHash: computeContentHash('c, rewritten\n'),
        },
      ],
      alreadyApplied: [],
      conflicts: [],
    });
    assert.strictEqual(await onDisk('docs/c.txt'), 'c, rewritten\n');

    recording.start();
    await recording.assertRecordedExactlyOnce(assert);
    let revisions = (await recording.revisions()).slice(before);
    assert.deepEqual(
      revisions.map(({ changedPaths, trailers }) => ({
        changedPaths,
        channel: trailers.channel,
      })),
      [
        { changedPaths: ['before.txt'], channel: ['api'] },
        { changedPaths: ['a.txt', 'docs/c.txt'], channel: ['system'] },
        { changedPaths: ['b.txt'], channel: ['system'] },
        { changedPaths: ['after.txt'], channel: ['api'] },
      ],
    );
  });

  test('a rewrite writes nothing when a file changed or was removed since it was computed, and names each one', async function (assert) {
    await recording.write('a.txt', 'a, edited since\n');

    let result = await recording.realm.rewriteFiles([
      rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n'),
      rewrite('gone.txt', 'gone\n', 'gone, rewritten\n'),
      rewrite('b.txt', 'b, by hand\n', 'b, rewritten\n'),
    ]);

    assert.deepEqual(result, {
      written: [],
      alreadyApplied: [],
      conflicts: [
        {
          path: 'a.txt',
          contentHash: computeContentHash('a, edited since\n'),
        },
        { path: 'gone.txt', contentHash: null },
      ],
    });
    assert.strictEqual(await onDisk('a.txt'), 'a, edited since\n');
    await assert.rejects(onDisk('gone.txt'), /ENOENT/);
    assert.strictEqual(await onDisk('b.txt'), 'b, by hand\n');
  });

  test('a rewrite writes nothing when a file it relies on changed, unless it had landed already', async function (assert) {
    let files = [rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n')];
    let reliesOn = [
      { path: 'b.txt', contentHash: computeContentHash('b, by hand\n') },
      { path: 'docs/c.txt', contentHash: computeContentHash('c, before\n') },
    ];
    assert.deepEqual(await recording.realm.rewriteFiles(files, { reliesOn }), {
      written: [],
      alreadyApplied: [],
      conflicts: [
        {
          path: 'docs/c.txt',
          contentHash: computeContentHash('c, by hand\n'),
        },
      ],
    });
    assert.strictEqual(await onDisk('a.txt'), 'a, by hand\n');

    let [b] = reliesOn;
    let landed = await recording.realm.rewriteFiles(files, { reliesOn: [b] });
    assert.deepEqual(landed.conflicts, []);
    assert.strictEqual(await onDisk('a.txt'), 'a, rewritten\n');
    await recording.write('b.txt', 'b, edited since\n');
    assert.deepEqual(
      await recording.realm.rewriteFiles(files, { reliesOn: [b] }),
      { written: [], alreadyApplied: ['a.txt'], conflicts: [] },
    );
  });

  test('a rewrite that fails partway is recorded as partial, and sending it again writes the rest', async function (assert) {
    await snapshot();
    let before = (await recordedRevisions()).length;
    let files = [
      rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n'),
      rewrite('b.txt', 'b, by hand\n', 'b, rewritten\n'),
      rewrite('docs/c.txt', 'c, by hand\n', 'c, rewritten\n'),
    ];

    // A file is staged beside itself before it is renamed into place, so a
    // directory at the staging path fails that file's write, once: the failed
    // write removes it.
    await mkdir(join(recording.directory, partialWritePath('b.txt')));
    await assert.rejects(recording.realm.rewriteFiles(files));
    assert.strictEqual(await onDisk('a.txt'), 'a, rewritten\n');
    assert.strictEqual(await onDisk('b.txt'), 'b, by hand\n');
    assert.strictEqual(await onDisk('docs/c.txt'), 'c, by hand\n');

    let again = await recording.realm.rewriteFiles(files);
    assert.deepEqual(again.alreadyApplied, ['a.txt']);
    assert.deepEqual(
      again.written.map(({ path }) => path),
      ['b.txt', 'docs/c.txt'],
    );
    assert.deepEqual(again.conflicts, []);

    recording.start();
    await recording.assertRecordedExactlyOnce(assert);
    assert.deepEqual((await recordedRevisions()).slice(before), [
      { changedPaths: ['a.txt'], channel: ['system'], partial: ['true'] },
      {
        changedPaths: ['b.txt', 'docs/c.txt'],
        channel: ['system'],
        partial: undefined,
      },
    ]);
  });

  test('sending a rewrite that landed again writes and records nothing', async function (assert) {
    let files = [rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n')];
    await recording.realm.rewriteFiles(files);
    let events = (await recording.events()).length;

    assert.deepEqual(await recording.realm.rewriteFiles(files), {
      written: [],
      alreadyApplied: ['a.txt'],
      conflicts: [],
    });
    assert.strictEqual((await recording.events()).length, events);
  });

  test('a rewrite no attempt could make is refused whole, before anything is written', async function (assert) {
    let good = rewrite('a.txt', 'a, by hand\n', 'a, rewritten\n');
    let refusals: [string, RealmFileRewrite][] = [
      ['a path named twice', good],
      ['a path outside the realm', rewrite('../other/x.txt', '', 'x')],
      ['a path that is not canonical', rewrite('docs/../b.txt', '', 'x')],
      ['a reserved path', rewrite(partialWritePath('b.txt'), '', 'x')],
      ['the realm config', rewrite('realm.json', '', '{}')],
      [
        'a file over the size limit',
        rewrite('b.txt', 'b, by hand\n', 'x'.repeat(50 * 1024 * 1024)),
      ],
    ];
    for (let [label, bad] of refusals) {
      let refusal: unknown;
      try {
        await recording.realm.rewriteFiles([good, bad]);
      } catch (e: unknown) {
        refusal = e;
      }
      let status = isCardError(refusal) ? refusal.status : undefined;
      assert.true(
        [413, 422].includes(status ?? 0),
        `${label}: ${String(refusal)}`,
      );
      assert.strictEqual(await onDisk('a.txt'), 'a, by hand\n', label);
    }
    assert.deepEqual(await recording.events(), []);
  });
});
