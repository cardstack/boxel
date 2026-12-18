import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import { testRealmURLFor } from './helpers/index.ts';
import {
  aiAssistant,
  HOST,
  OTHER_WRITER,
  setupRecordingRealm,
  WRITER,
} from './helpers/realm-history-faults.ts';

// Writes to one path that land close together. When a newer write replaces a
// path before realm-historian captures the older one, the older write's
// revision leaves the path out and lists it in `Boxel-Superseded`, and the
// revision that records the path names every revision it superseded in
// `Boxel-Includes-Superseded`, newest first. A write whose every path was
// superseded is still a revision, by its author, ending `(content not kept)`.
// The recorder is held before its first capture until the newer writes have
// landed, so the supersession doesn't depend on timing.

interface Writer {
  author: string;
  headers: Record<string, string>;
}

const BY_OTHER_USER: Writer = { author: OTHER_WRITER, headers: HOST };
const BY_AI: Writer = {
  author: WRITER,
  headers: aiAssistant({ toolCall: 'call-1' }),
};

interface Recorded {
  id: string;
  author: string;
  subject: string;
  paths: string[];
  superseded?: string[];
  includesSuperseded?: string[];
}

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
  });

  // Records the realm's initial snapshot, so the writes after it are the
  // realm's only open group. Returns how many revisions the realm has.
  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  // Starts a historian held before its first capture. `reached` resolves once
  // it is held, and `release` lets it go on.
  function startHeld() {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    let reached = new Promise<void>((resolve) => (reach = resolve));
    let held = false;
    realm.start({
      before: {
        capture: async () => {
          if (!held) {
            held = true;
            reach();
            await released;
          }
        },
      },
    });
    return { reached, release };
  }

  async function recordedSince(before: number): Promise<Recorded[]> {
    let recorded: Recorded[] = [];
    for (let { id, message, trailers } of (await realm.revisions()).slice(
      before,
    )) {
      let author = (
        await runGit(realm.gitDir, ['log', '-1', '--format=%an', id])
      )
        .toString('utf8')
        .trim();
      let paths = (
        await runGit(realm.gitDir, [
          'diff-tree',
          '--no-commit-id',
          '--name-only',
          '-r',
          id,
        ])
      )
        .toString('utf8')
        .split('\n')
        .filter(Boolean);
      recorded.push({
        id,
        author,
        subject: message.split('\n')[0],
        paths,
        ...(trailers.superseded ? { superseded: trailers.superseded } : {}),
        ...(trailers.includesSuperseded
          ? { includesSuperseded: trailers.includesSuperseded }
          : {}),
      });
    }
    return recorded;
  }

  for (let [name, next] of [
    ['another user', BY_OTHER_USER],
    ['the AI assistant', BY_AI],
  ] as const) {
    test(`a write superseded before capture by ${name} keeps no content and is named by the revision that replaced it`, async function (assert) {
      let before = await warmUp();
      let { reached, release } = startHeld();
      await realm.write('a.txt', 'one\n', { headers: HOST });
      await reached;
      await realm.write('a.txt', 'two\n', next);
      release();
      await realm.assertRecordedExactlyOnce(assert);

      let [superseded, replacing, ...rest] = await recordedSince(before);
      assert.strictEqual(rest.length, 0, 'two revisions');
      assert.deepEqual(
        {
          author: superseded.author,
          paths: superseded.paths,
          superseded: superseded.superseded,
          keptNoContent: superseded.subject.endsWith('(content not kept)'),
        },
        {
          author: WRITER,
          paths: [],
          superseded: ['a.txt'],
          keptNoContent: true,
        },
        'the superseded write is a revision by its author that changes nothing',
      );
      assert.deepEqual(
        {
          author: replacing.author,
          paths: replacing.paths,
          includesSuperseded: replacing.includesSuperseded,
        },
        {
          author: next.author,
          paths: ['a.txt'],
          includesSuperseded: [`${superseded.id} a.txt`],
        },
        'the newer write records the path and names the superseded revision',
      );
    });
  }

  test('a write with one path superseded records its other paths', async function (assert) {
    let before = await warmUp();
    let { reached, release } = startHeld();
    await realm.batch({ 'a.txt': 'one\n', 'b.txt': 'b\n' }, { headers: HOST });
    await reached;
    await realm.write('a.txt', 'two\n', BY_OTHER_USER);
    release();
    await realm.assertRecordedExactlyOnce(assert);

    let [first, second, ...rest] = await recordedSince(before);
    assert.strictEqual(rest.length, 0, 'two revisions');
    assert.deepEqual(
      [first.author, first.paths, first.superseded, first.subject],
      [WRITER, ['b.txt'], ['a.txt'], 'Add 2 files'],
      'the first write records b.txt, lists a.txt as superseded, and its subject names both',
    );
    assert.deepEqual(
      [second.author, second.paths, second.includesSuperseded],
      [OTHER_WRITER, ['a.txt'], [`${first.id} a.txt`]],
      'the second write records a.txt',
    );
  });

  test('a path superseded twice in a row names both revisions, newest first', async function (assert) {
    let before = await warmUp();
    let { reached, release } = startHeld();
    await realm.write('a.txt', 'one\n', { headers: HOST });
    await reached;
    await realm.write('a.txt', 'two\n', BY_OTHER_USER);
    await realm.write('a.txt', 'three\n', BY_AI);
    release();
    await realm.assertRecordedExactlyOnce(assert);

    let [first, second, third, ...rest] = await recordedSince(before);
    assert.strictEqual(rest.length, 0, 'three revisions');
    assert.deepEqual(
      [first.superseded, second.superseded, third.superseded],
      [['a.txt'], ['a.txt'], undefined],
      'the first two writes are superseded',
    );
    assert.deepEqual(
      [third.author, third.paths, third.includesSuperseded],
      [WRITER, ['a.txt'], [`${second.id} a.txt`, `${first.id} a.txt`]],
      'the last write records a.txt and names both, newest first',
    );
  });

  test('writes to one path sent at once are each recorded once', async function (assert) {
    await warmUp();
    realm.start();
    for (let round = 0; round < 3; round++) {
      await Promise.all([
        realm.write('shared.txt', `${round} host\n`, { headers: HOST }),
        realm.write('shared.txt', `${round} other\n`, BY_OTHER_USER),
        realm.write('shared.txt', `${round} ai\n`, BY_AI),
      ]);
    }
    await realm.assertRecordedExactlyOnce(assert);
  });
});
