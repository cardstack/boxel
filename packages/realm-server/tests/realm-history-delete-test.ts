import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SYSTEM_AUTHOR } from '@cardstack/runtime-common';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import {
  setRealmHistorySink,
  type StalledRecord,
} from '@cardstack/realm-historian/src/telemetry';
import type { StepHook } from '@cardstack/realm-historian/src/testing';
import type { RecorderStep } from '@cardstack/realm-historian/src/recorder';
import { testRealmURLFor, waitUntil } from './helpers/index.ts';
import { FailableChangeJournal } from './helpers/failable-change-journal.ts';
import {
  OTHER_WRITER,
  setupRecordingRealm,
  WAIT,
  WRITER,
} from './helpers/realm-history-faults.ts';

// Deletes, of a file and of the realm. A deleted file is a revision by the
// writer who deleted it, and a delete whose journal row was lost is recorded
// by the reconcile pass. Deleting the realm removes its repo and history rows,
// whatever the recorder was doing at the time, and nothing writes them again:
// with its group open, during a sweep's walk, or while no task ran.

interface Recorded {
  author: string;
  subject: string;
  paths: string[];
}

module(basename(import.meta.filename), function (hooks) {
  let journal = new FailableChangeJournal();
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
    journal,
  });

  let stalls: StalledRecord[] = [];
  hooks.beforeEach(function () {
    journal.reset();
    stalls = [];
    setRealmHistorySink((record) => {
      if (record.kind === 'stalled') {
        stalls.push(record);
      }
    });
  });
  hooks.afterEach(function () {
    setRealmHistorySink(undefined);
  });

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
  function startHeld(
    step: RecorderStep,
    controls: Parameters<typeof realm.start>[0] = {},
  ) {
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
    realm.start({ ...controls, before: { [step]: hook } });
    return { reached, release };
  }

  async function removed(): Promise<void> {
    await waitUntil(
      async () => {
        let { repo, state, paths } = await realm.history();
        return !repo && !state && paths === 0;
      },
      { ...WAIT, timeoutMessage: "the realm's history was never removed" },
    );
  }

  // The history stays removed for a while after its removal, so nothing
  // still running for the realm wrote to it again, and no recorder stalled
  // on the repo it lost.
  async function staysRemoved(assert: Assert): Promise<void> {
    await removed();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(
      await realm.history(),
      { repo: false, state: false, paths: 0 },
      'the history stays removed',
    );
    assert.deepEqual(
      stalls.map(({ realm }) => realm),
      [],
      'no recording stalled',
    );
  }

  test('a file deleted through the realm server is a revision by its writer', async function (assert) {
    let before = await warmUp();
    realm.start();
    await realm.remove('a.txt', { author: OTHER_WRITER });
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      { author: OTHER_WRITER, subject: 'Delete a.txt', paths: ['a.txt'] },
    ]);
  });

  test('a file deleted before its write is captured leaves the write a revision without content', async function (assert) {
    let before = await warmUp();
    let held = startHeld('capture');
    await realm.write('c.txt', 'c\n');
    await held.reached;
    await realm.remove('c.txt', { author: OTHER_WRITER });
    held.release();
    // The delete leaves the realm as HEAD has it, so its group records
    // nothing.
    let events = await realm.events();
    let deletion = events[events.length - 1].seq;
    await realm.assertRecordedExactlyOnce(assert, {
      changedNothing: [deletion],
    });
    let [revision] = (await realm.revisions()).slice(before);
    assert.deepEqual(revision?.trailers.superseded, ['c.txt']);
    assert.deepEqual(await recordedSince(before), [
      { author: WRITER, subject: 'Add c.txt (content not kept)', paths: [] },
    ]);
  });

  test('a file written again before its delete is captured leaves the delete a revision without content', async function (assert) {
    let before = await warmUp();
    let held = startHeld('capture');
    await realm.remove('a.txt');
    await held.reached;
    await realm.write('a.txt', 'a, written again\n', {
      author: OTHER_WRITER,
    });
    held.release();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      { author: WRITER, subject: 'Delete a.txt (content not kept)', paths: [] },
      { author: OTHER_WRITER, subject: 'Update a.txt', paths: ['a.txt'] },
    ]);
  });

  test('a delete whose journal row was lost is recorded by the reconcile pass', async function (assert) {
    let before = await warmUp();
    journal.failNext = true;
    await realm.remove('a.txt');
    realm.start({ reconcile: true });
    await waitUntil(
      async () => (await realm.revisions()).length > before,
      WAIT,
    );
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      {
        author: SYSTEM_AUTHOR,
        subject: 'Unattributed changes',
        paths: ['a.txt'],
      },
    ]);
  });

  test("deleting the realm while its group is open removes the realm's history", async function (assert) {
    await warmUp();
    let held = startHeld('commit');
    await realm.write('c.txt', 'c\n');
    await held.reached;
    await realm.deleteRealm();
    held.release();
    await staysRemoved(assert);
  });

  test("deleting the realm while a sweep walks it removes the realm's history", async function (assert) {
    await warmUp();
    let held = startHeld('walk', { sweep: true });
    await realm.requestSweep();
    await held.reached;
    await realm.deleteRealm();
    held.release();
    await staysRemoved(assert);
  });

  test('a realm deleted while no task ran has its history removed when one starts', async function (assert) {
    await warmUp();
    await realm.deleteRealm();
    assert.true((await realm.history()).repo, 'the history is still there');
    realm.start();
    await staysRemoved(assert);
  });

  test('a realm whose registry row went with no delete-realm event keeps its history', async function (assert) {
    let before = await warmUp();
    await realm.db.execute(`DELETE FROM realm_registry WHERE id = $1::uuid`, {
      bind: [realm.realmId],
    });
    realm.start();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    let { repo, state } = await realm.history();
    assert.deepEqual({ repo, state }, { repo: true, state: true });
    assert.strictEqual((await realm.revisions()).length, before);
  });
});
