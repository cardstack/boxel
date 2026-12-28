import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import type { StepHook } from '@cardstack/realm-historian/src/testing';
import type { RecorderStep } from '@cardstack/realm-historian/src/recorder';
import { testRealmURLFor } from './helpers/index.ts';
import {
  OTHER_WRITER,
  setupRecordingRealm,
  WRITER,
} from './helpers/realm-history-faults.ts';

// Scan events: a writer changed the realm's files outside the realm server
// and says so. create-realm appends one by the realm's creator for the seed
// files, and a deploy appends one by its bot after its rsync, naming the
// repository and commit. realm-historian records every earlier event first,
// then sweeps the realm and records what differs as one revision by the
// scan's author: `Initial snapshot` for a realm with no HEAD, and
// `Deploy <repo>@<sha>` for a deploy. A write that lands while the scan's
// walk runs is left to its own event, so the scan never claims its bytes.

const BOT = '@deploy-bot:localhost';
const DEPLOY = {
  author: BOT,
  channel: 'deploy',
  source: 'cardstack/boxel',
  commit: '0123456789abcdef0123456789abcdef01234567',
} as const;

interface Recorded {
  author: string;
  subject: string;
  paths: string[];
}

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n', 'docs/guide.md': '# Guide\n' },
  });

  // Records the realm's first revisions, with no scan. Returns how many
  // revisions the realm has.
  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('a.txt', 'a\n');
    await realm.write('b.txt', 'b\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  async function recordedSince(before: number): Promise<Recorded[]> {
    let recorded: Recorded[] = [];
    for (let { id, message } of (await realm.revisions()).slice(before)) {
      let author = (
        await runGit(realm.gitDir, ['log', '-1', '--format=%an', id])
      )
        .toString('utf8')
        .trim();
      let paths = (
        await runGit(realm.gitDir, [
          'diff-tree',
          '--root',
          '--no-commit-id',
          '--name-only',
          '-r',
          id,
        ])
      )
        .toString('utf8')
        .split('\n')
        .filter(Boolean);
      recorded.push({ author, subject: message.split('\n')[0], paths });
    }
    return recorded;
  }

  // Starts a historian held at `step` the first time it reaches it.
  function startHeld(step: RecorderStep) {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    let reached = new Promise<void>((resolve) => (reach = resolve));
    let held = false;
    let hook: StepHook = async () => {
      if (!held) {
        held = true;
        reach();
        await released;
      }
    };
    realm.start({ before: { [step]: hook } });
    return { reached, release };
  }

  test("a new realm's scan records its seed files as an initial snapshot by its creator", async function (assert) {
    await realm.scan({ author: OTHER_WRITER });
    realm.start();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(0), [
      {
        author: OTHER_WRITER,
        subject: 'Initial snapshot',
        paths: ['docs/guide.md', 'seed.txt'],
      },
    ]);
  });

  test("a write that lands while a new realm's scan walks is left to its own event", async function (assert) {
    await realm.scan({ author: OTHER_WRITER });
    let held = startHeld('walk');
    await held.reached;
    await realm.write('seed.txt', 'seed, written by the user\n');
    held.release();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(0), [
      {
        author: OTHER_WRITER,
        subject: 'Initial snapshot',
        paths: ['docs/guide.md'],
      },
      { author: WRITER, subject: 'Add seed.txt', paths: ['seed.txt'] },
    ]);
  });

  test("a deploy's scan records what its rsync changed as one revision by the deploy", async function (assert) {
    let before = await warmUp();
    await realm.editOutOfBand('a.txt', 'a, from the deploy\n');
    await realm.editOutOfBand('b.txt', undefined);
    await realm.editOutOfBand('lib/new.gts', 'export const x = 1;\n');
    await realm.scan(DEPLOY);
    realm.start();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      {
        author: BOT,
        subject: 'Deploy cardstack/boxel@0123456',
        paths: ['a.txt', 'b.txt', 'lib/new.gts'],
      },
    ]);
  });

  test("a write that lands while a deploy's scan walks is left to its own event", async function (assert) {
    let before = await warmUp();
    await realm.editOutOfBand('a.txt', 'a, from the deploy\n');
    await realm.editOutOfBand('lib/new.gts', 'export const x = 1;\n');
    await realm.scan(DEPLOY);
    let held = startHeld('walk');
    await held.reached;
    await realm.write('a.txt', 'a, written by the user\n');
    held.release();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      {
        author: BOT,
        subject: 'Deploy cardstack/boxel@0123456',
        paths: ['lib/new.gts'],
      },
      { author: WRITER, subject: 'Update a.txt', paths: ['a.txt'] },
    ]);
  });

  test("a write before a deploy's scan is recorded before the deploy", async function (assert) {
    let before = await warmUp();
    await realm.write('a.txt', 'a, written by the user\n');
    await realm.editOutOfBand('lib/new.gts', 'export const x = 1;\n');
    await realm.scan(DEPLOY);
    realm.start();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      { author: WRITER, subject: 'Update a.txt', paths: ['a.txt'] },
      {
        author: BOT,
        subject: 'Deploy cardstack/boxel@0123456',
        paths: ['lib/new.gts'],
      },
    ]);
  });

  test("a deploy's scan that finds nothing changed records no revision", async function (assert) {
    let before = await warmUp();
    await realm.scan(DEPLOY);
    let events = await realm.events();
    realm.start();
    await realm.assertRecordedExactlyOnce(assert, {
      changedNothing: [events[events.length - 1].seq],
    });
    assert.deepEqual(await recordedSince(before), []);
  });
});
