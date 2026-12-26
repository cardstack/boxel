import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SYSTEM_AUTHOR } from '@cardstack/runtime-common';
import { runGit } from '@cardstack/realm-historian/src/repo-format';
import {
  setRealmHistorySink,
  type ReconcileRecord,
  type SweepRecord,
} from '@cardstack/realm-historian/src/telemetry';
import { testRealmURLFor, waitUntil } from './helpers/index.ts';
import { FailableChangeJournal } from './helpers/failable-change-journal.ts';
import {
  setupRecordingRealm,
  WAIT,
  WRITER,
} from './helpers/realm-history-faults.ts';

// Edits that bypass the realm server, as an operator editing the volume
// would: they have no event and leave the file meta as it was. A sweep finds
// them and records them as one `Unattributed external changes` revision by
// `boxel-system`, with no `Boxel-Journal-Seq`. A sweep never claims a newer
// write's bytes: a path with an event after its walk began is left to that
// event. The reconcile pass leaves a file whose bytes differ from its file
// meta to the sweep. An edit a write overwrites before a sweep finds it isn't
// kept.

interface Recorded {
  author: string;
  subject: string;
  paths: string[];
  journalSeq?: string[];
}

module(basename(import.meta.filename), function (hooks) {
  let journal = new FailableChangeJournal();
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
    journal,
  });

  let passes: ReconcileRecord[] = [];
  let walks: SweepRecord[] = [];
  hooks.beforeEach(function () {
    journal.reset();
    passes = [];
    walks = [];
    setRealmHistorySink((record) => {
      if (record.kind === 'reconcile') {
        passes.push(record);
      } else if (record.kind === 'sweep') {
        walks.push(record);
      }
    });
  });
  hooks.afterEach(function () {
    setRealmHistorySink(undefined);
  });

  // Records the realm's first revisions and its first sweep, so the daily
  // sweep isn't due when the test starts a historian. Returns how many
  // revisions the realm has.
  async function warmUp(): Promise<number> {
    realm.start({ sweep: true });
    await realm.write('a.txt', 'a\n');
    await realm.write('b.txt', 'b\n');
    await realm.recorded();
    await realm.sweep();
    await realm.stop();
    return (await realm.revisions()).length;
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
        author,
        subject: message.split('\n')[0],
        paths,
        ...(trailers.journalSeq ? { journalSeq: trailers.journalSeq } : {}),
      });
    }
    return recorded;
  }

  test('a sweep records edits that bypassed the realm server as unattributed external changes', async function (assert) {
    let before = await warmUp();
    await realm.editOutOfBand('a.txt', 'a, edited on the volume\n');
    await realm.editOutOfBand('b.txt', undefined);
    await realm.editOutOfBand('docs/c.txt', 'c\n');

    realm.start({ sweep: true });
    await realm.sweep();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      {
        author: SYSTEM_AUTHOR,
        subject: 'Unattributed external changes',
        paths: ['a.txt', 'b.txt', 'docs/c.txt'],
      },
    ]);
  });

  test('a write that lands while a sweep walks is left to its own event', async function (assert) {
    let before = await warmUp();
    await realm.editOutOfBand('a.txt', 'a, edited on the volume\n');
    await realm.editOutOfBand('c.txt', 'c\n');

    // Held before the walk reads the realm, so the walk reads the write's
    // bytes for a.txt, as a walk that reached it after the write would.
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let reach!: () => void;
    let reached = new Promise<void>((resolve) => (reach = resolve));
    let held = false;
    realm.start({
      sweep: true,
      before: {
        walk: async () => {
          if (!held) {
            held = true;
            reach();
            await released;
          }
        },
      },
    });
    let swept = realm.sweep();
    await reached;
    // The write's event stays above the visibility horizon, which holds the
    // recorder's clock back, until the walk has ended and its maximum age
    // has passed. The event is then read in the same tick that makes the
    // sweep due, and the sweep commits before the event's group.
    let walked = walks.length;
    let transaction = await realm.openTransaction();
    try {
      await realm.write('a.txt', 'a, written by the user\n');
      release();
      await waitUntil(async () => walks.length > walked, {
        ...WAIT,
        timeoutMessage: 'the walk never ended',
      });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      release();
      await transaction.commit();
    }
    await swept;

    await realm.assertRecordedExactlyOnce(assert);
    let recorded = await recordedSince(before);
    assert.deepEqual(
      recorded.map(({ author, subject, paths }) => ({
        author,
        subject,
        paths,
      })),
      [
        {
          author: SYSTEM_AUTHOR,
          subject: 'Unattributed external changes',
          paths: ['c.txt'],
        },
        { author: WRITER, subject: 'Update a.txt', paths: ['a.txt'] },
      ],
      "the sweep records c.txt and leaves the write's bytes to its event",
    );
    assert.strictEqual(
      recorded[1].journalSeq?.length,
      1,
      "the write's revision covers its event",
    );
  });

  test('the reconcile pass leaves a file that differs from its file meta to the sweep', async function (assert) {
    let before = await warmUp();
    // A write whose journal row was lost leaves file meta the path state
    // doesn't match, and an edit on the volume then leaves bytes the file
    // meta doesn't match either.
    journal.failNext = true;
    await realm.write('a.txt', 'a, written by the user\n');
    await realm.editOutOfBand('a.txt', 'a, edited on the volume\n');

    realm.start({ reconcile: true, sweep: true });
    await waitUntil(async () => passes.length > 0, {
      ...WAIT,
      timeoutMessage: 'no reconcile pass ran',
    });
    assert.strictEqual(passes[0].recorded, 0, 'the pass records nothing');
    await realm.sweep();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(await recordedSince(before), [
      {
        author: SYSTEM_AUTHOR,
        subject: 'Unattributed external changes',
        paths: ['a.txt'],
      },
    ]);
  });

  test('an edit on the volume that a write overwrites before a sweep is not kept', async function (assert) {
    let before = await warmUp();
    realm.start({ sweep: true });
    await realm.editOutOfBand('a.txt', 'a, edited on the volume\n');
    await realm.write('a.txt', 'a, written by the user\n');
    await realm.recorded();
    await realm.sweep();
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(
      (await recordedSince(before)).map(({ author, subject }) => ({
        author,
        subject,
      })),
      [{ author: WRITER, subject: 'Update a.txt' }],
      'the sweep finds nothing to record',
    );
  });
});
