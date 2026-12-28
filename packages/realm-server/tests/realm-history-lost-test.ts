import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SYSTEM_AUTHOR } from '@cardstack/runtime-common';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import {
  setRealmHistorySink,
  type ReconcileRecord,
} from '@cardstack/realm-historian/src/telemetry';
import { testRealmURLFor, waitUntil } from './helpers/index.ts';
import { FailableChangeJournal } from './helpers/failable-change-journal.ts';
import {
  OTHER_WRITER,
  setupRecordingRealm,
  WAIT,
} from './helpers/realm-history-faults.ts';

// What the journal can lose. A write whose journal row failed to insert
// still lands, with its file meta, and the reconcile pass records it as
// `Unattributed changes` by `boxel-system`, unless a later event records the
// path. A pass that runs between a write and its event, while the event is
// held above the visibility horizon, leaves the path to the event. A wakeup
// that never arrives delays an event only until the next poll.

module(basename(import.meta.filename), function (hooks) {
  let journal = new FailableChangeJournal();
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
    journal,
  });

  let passes: ReconcileRecord[] = [];
  hooks.beforeEach(function () {
    journal.reset();
    passes = [];
    setRealmHistorySink((record) => {
      if (record.kind === 'reconcile') {
        passes.push(record);
      }
    });
  });
  hooks.afterEach(function () {
    setRealmHistorySink(undefined);
  });

  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  async function reconciled(): Promise<ReconcileRecord> {
    await waitUntil(async () => passes.length > 0, {
      ...WAIT,
      timeoutMessage: 'no reconcile pass ran',
    });
    return passes[0];
  }

  async function authorsAndSubjectsSince(before: number) {
    let found: [string, string][] = [];
    for (let { id, message } of (await realm.revisions()).slice(before)) {
      let author = (
        await runGit(realm.gitDir, ['log', '-1', '--format=%an', id])
      )
        .toString('utf8')
        .trim();
      found.push([author, message.split('\n')[0]]);
    }
    return found;
  }

  test('a write whose journal row was lost is recorded by the reconcile pass as unattributed', async function (assert) {
    let before = await warmUp();
    journal.failNext = true;
    await realm.write('lost.txt', 'lost\n');
    assert.strictEqual(
      (await realm.events()).length,
      1,
      'the write has no event beside the warm-up',
    );

    realm.start({ reconcile: true });
    let pass = await reconciled();
    assert.strictEqual(pass.recorded, 1, 'the pass records the lost write');
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await authorsAndSubjectsSince(before), [
      [SYSTEM_AUTHOR, 'Unattributed changes'],
    ]);
  });

  test('a lost journal row on a path a later event records leaves it to that event', async function (assert) {
    let before = await warmUp();
    journal.failNext = true;
    await realm.write('a.txt', 'one\n');
    await realm.write('a.txt', 'two\n', { author: OTHER_WRITER });

    realm.start({ reconcile: true });
    let pass = await reconciled();
    assert.strictEqual(pass.recorded, 0, 'the pass records nothing');
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await authorsAndSubjectsSince(before), [
      [OTHER_WRITER, 'Add a.txt'],
    ]);
  });

  test('a reconcile pass between a write and its event leaves the path to the event', async function (assert) {
    let before = await warmUp();
    let transaction = await realm.openTransaction();
    try {
      // The write's event commits, but stays above the horizon.
      await realm.write('a.txt', 'a\n');
      realm.start({ reconcile: true });
      let pass = await reconciled();
      assert.strictEqual(
        pass.recorded,
        0,
        'the pass records nothing while the event is unread',
      );
      assert.strictEqual(
        (await realm.revisions()).length,
        before,
        'nothing is recorded before the event is read',
      );
    } finally {
      await transaction.commit();
    }
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await authorsAndSubjectsSince(before), [
      ['@writer:localhost', 'Add a.txt'],
    ]);
  });

  test('a lost wakeup delays an event only until the next poll', async function (assert) {
    let before = await warmUp();
    realm.start({ dropWakeups: true, pollMs: 1500 });
    // Past the task's first read, so only a later poll finds the write.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await realm.write('a.txt', 'a\n');
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(
      (await realm.subjects()).slice(before),
      ['Add a.txt'],
      'the write is recorded once',
    );
  });
});
