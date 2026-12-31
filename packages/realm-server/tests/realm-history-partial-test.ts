import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { LocalPath } from '@cardstack/runtime-common';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import { testRealmURLFor } from './helpers/index.ts';
import { setupRecordingRealm, WRITER } from './helpers/realm-history-faults.ts';

// A batch that fails partway leaves the files before the failure on disk,
// and its event, marked partial, names only those. Its revision records them
// by the batch's author, with `Boxel-Partial: true`, and never the file the
// batch didn't write. A batch fails here on a file over the realm's size
// limit, after the files before it have landed.

const LIMIT = 64;
const TOO_BIG = 'x'.repeat(LIMIT * 2);

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
    fileSizeLimitBytes: LIMIT,
  });

  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  // Writes `files` in one batch that fails partway, at the file over the
  // limit.
  async function failingBatch(assert: Assert, files: [string, string][]) {
    let failed = false;
    try {
      await realm.realm.writeMany(
        new Map(files.map(([path, content]) => [path as LocalPath, content])),
        { initiatingUser: WRITER },
      );
    } catch {
      failed = true;
    }
    assert.true(failed, 'the batch fails');
  }

  async function pathsChangedBy(revision: string): Promise<string[]> {
    return (
      await runGit(realm.gitDir, [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        revision,
      ])
    )
      .toString('utf8')
      .split('\n')
      .filter(Boolean);
  }

  test('a batch that fails partway records the files that landed, marked partial', async function (assert) {
    let before = await warmUp();
    realm.start();
    await failingBatch(assert, [
      ['a.txt', 'a\n'],
      ['b.txt', 'b\n'],
      ['refused.txt', TOO_BIG],
      ['after.txt', 'after\n'],
    ]);
    await realm.assertRecordedExactlyOnce(assert);

    let added = (await realm.revisions()).slice(before);
    assert.strictEqual(added.length, 1, 'one revision');
    assert.deepEqual(added[0].trailers.partial, ['true'], 'marked partial');
    assert.deepEqual(
      await pathsChangedBy(added[0].id),
      ['a.txt', 'b.txt'],
      'it records only the files that landed',
    );
  });

  test('a retry after a partial batch is a revision of its own, not marked partial', async function (assert) {
    let before = await warmUp();
    realm.start();
    await failingBatch(assert, [
      ['a.txt', 'a\n'],
      ['refused.txt', TOO_BIG],
    ]);
    await realm.recorded();
    await realm.realm.writeMany(
      new Map([
        ['a.txt' as LocalPath, 'a\n'],
        ['refused.txt' as LocalPath, 'small now\n'],
      ]),
      { initiatingUser: WRITER },
    );
    await realm.assertRecordedExactlyOnce(assert);

    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      await Promise.all(
        added.map(async ({ id, trailers }) => [
          trailers.partial,
          await pathsChangedBy(id),
        ]),
      ),
      [
        [['true'], ['a.txt']],
        [undefined, ['refused.txt']],
      ],
      'the retry records only what changed, and is complete',
    );
  });

  test("a partial batch among one writer's writes marks the revision they share", async function (assert) {
    let before = await warmUp();
    realm.start({ limits: { quietPeriodMs: 3000, maxAgeMs: 10_000 } });
    await realm.realm.writeMany(new Map([['first.txt' as LocalPath, '1\n']]), {
      initiatingUser: WRITER,
    });
    await failingBatch(assert, [
      ['middle.txt', '2\n'],
      ['refused.txt', TOO_BIG],
    ]);
    await realm.realm.writeMany(new Map([['last.txt' as LocalPath, '3\n']]), {
      initiatingUser: WRITER,
    });
    await realm.assertRecordedExactlyOnce(assert);

    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      await Promise.all(
        added.map(async ({ id, trailers }) => [
          trailers.partial,
          trailers.writeCount,
          await pathsChangedBy(id),
        ]),
      ),
      [[['true'], ['3'], ['first.txt', 'last.txt', 'middle.txt']]],
      'one revision of the three writes, marked partial',
    );
  });
});
