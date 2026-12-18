import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RecorderStep } from '@cardstack/realm-historian/src/recorder';
import { testRealmURLFor } from './helpers/index.ts';
import {
  WRITER,
  OTHER_WRITER,
  setupRecordingRealm,
} from './helpers/realm-history-faults.ts';

// A realm-historian crash at every step of recording: before it captures an
// event, before the HEAD check that starts a commit, before it moves HEAD,
// and before the transaction that moves the cursor. A crash is a hook that
// throws, which fails the task; a new task then starts from Postgres and the
// repo. However the crash falls, every event ends up in exactly one
// revision, and disk matches HEAD. A realm with no HEAD records an initial
// snapshot first, which walks the realm and commits through the same steps,
// so the crash falls there too.

const STEPS: RecorderStep[] = ['capture', 'commit', 'update-ref', 'cursor'];
const SNAPSHOT_STEPS: RecorderStep[] = [
  'walk',
  'commit',
  'update-ref',
  'cursor',
];

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
  });

  // Records a first write, so the realm has a HEAD and the crash falls on an
  // ordinary revision rather than on the realm's initial snapshot.
  async function warmUp() {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
  }

  for (let step of STEPS) {
    test(`a crash before ${step} records no event twice and skips none`, async function (assert) {
      await warmUp();
      let armed = true;
      let reached = 0;
      realm.start({
        before: {
          [step]: () => {
            if (armed) {
              armed = false;
              reached++;
              throw new Error(`crash before ${step}`);
            }
          },
        },
      });
      await realm.write('a.txt', 'one\n');
      await realm.write('b.txt', 'two\n', { author: OTHER_WRITER });
      await realm.crashed(step);
      assert.strictEqual(reached, 1, `the task crashed before ${step}`);

      await realm.write('a.txt', 'three\n');
      realm.start();
      await realm.assertRecordedExactlyOnce(assert);
    });
  }

  // With no HEAD, the first write waits on the snapshot, so each step fires
  // first on the snapshot's revision, before Postgres names any HEAD.
  for (let step of SNAPSHOT_STEPS) {
    test(`a crash before ${step} on the initial snapshot records it once`, async function (assert) {
      let armed = true;
      let headAtCrash: string | undefined = 'not reached';
      realm.start({
        before: {
          [step]: async () => {
            if (armed) {
              armed = false;
              headAtCrash = await realm.head();
              throw new Error(`crash before ${step}`);
            }
          },
        },
      });
      await realm.write('a.txt', 'one\n');
      await realm.write('b.txt', 'two\n', { author: OTHER_WRITER });
      await realm.crashed(step);
      assert.strictEqual(
        headAtCrash,
        undefined,
        `the task crashed before ${step} with no HEAD recorded`,
      );

      await realm.write('a.txt', 'three\n');
      realm.start();
      await realm.assertRecordedExactlyOnce(assert);
      let subjects = await realm.subjects();
      assert.strictEqual(
        subjects[0],
        'Initial snapshot',
        'the snapshot is the first revision',
      );
      assert.strictEqual(
        subjects.filter((subject) => subject === 'Initial snapshot').length,
        1,
        'the snapshot is recorded once',
      );
    });
  }

  // Both rounds write one path, so an event the next task recorded again
  // would find newer bytes there and commit a revision of its own, rather
  // than one that changes nothing at HEAD and records none. Each task
  // crashes only on the cursor update after a HEAD move of its own, not on
  // the one the HEAD check makes when it finds the last task's revision.
  test('a crash between moving HEAD and moving the cursor, twice in a row, still records each event once', async function (assert) {
    await warmUp();
    for (let round = 0; round < 2; round++) {
      let movedHead = false;
      let reached = 0;
      realm.start({
        before: {
          'update-ref': () => {
            movedHead = true;
          },
          cursor: () => {
            if (movedHead && reached === 0) {
              reached++;
              throw new Error('crash before cursor');
            }
          },
        },
      });
      await realm.write('shared.txt', `${round}\n`, {
        author: round === 0 ? WRITER : OTHER_WRITER,
      });
      await realm.crashed('cursor');
      assert.strictEqual(reached, 1, `round ${round} crashed after its commit`);
    }
    realm.start();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(
      (await realm.subjects()).slice(-2),
      ['Add shared.txt', 'Update shared.txt'],
      'the revisions the crashed tasks committed are kept, once each',
    );
  });
});
