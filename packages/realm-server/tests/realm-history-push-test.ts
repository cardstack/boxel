import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { DEFAULT_GROUPING_LIMITS } from '@cardstack/realm-historian/src/grouper';
import { testRealmURLFor } from './helpers/index.ts';
import {
  HOST,
  OTHER_WRITER,
  push,
  setupRecordingRealm,
} from './helpers/realm-history-faults.ts';

// A batch is one write, so its files land in one revision. A push's batches
// share a push ID, and stay one revision past the quiet period and the
// maximum age until the push's final request. Another writer's write closes
// a push's revision at once, and the push's later batches start another. A
// push that never sends its final request is recorded once the push timeout
// passes, which the test reaches by moving the historian's clock.

// Longer than the harness's quiet period and maximum age, so a push group
// that closed by either would close while the test waits.
const PAUSE_MS = 800;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  test("a batch's files are one revision of one write", async function (assert) {
    let before = await warmUp();
    realm.start();
    await realm.batch(
      { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' },
      { headers: HOST },
    );
    await realm.assertRecordedExactlyOnce(assert);
    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      added.map(({ trailers }) => trailers.writeCount),
      [['1']],
      'one revision of one write',
    );
  });

  test("a push's batches are one revision, closed by its final request", async function (assert) {
    let before = await warmUp();
    realm.start();
    await realm.batch({ 'a.txt': 'a\n' }, { headers: push('push-1') });
    await sleep(PAUSE_MS);
    await realm.batch({ 'b.txt': 'b\n' }, { headers: push('push-1') });
    await sleep(PAUSE_MS);
    await realm.batch(
      { 'c.txt': 'c\n' },
      { headers: push('push-1', { final: true }) },
    );
    await realm.assertRecordedExactlyOnce(assert);
    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      added.map(({ trailers }) => [trailers.pushId, trailers.writeCount]),
      [[['push-1'], ['3']]],
      'the push is one revision of its three batches',
    );
  });

  test("another writer's write between a push's batches splits the push", async function (assert) {
    let before = await warmUp();
    realm.start();
    await realm.batch({ 'a.txt': 'a\n' }, { headers: push('push-1') });
    await realm.write('other.txt', 'other\n', {
      author: OTHER_WRITER,
      headers: HOST,
    });
    await realm.batch(
      { 'b.txt': 'b\n' },
      { headers: push('push-1', { final: true }) },
    );
    await realm.assertRecordedExactlyOnce(assert);
    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      added.map(({ trailers }) => [
        trailers.channel,
        trailers.pushId,
        trailers.writeCount,
      ]),
      [
        [['boxel-cli'], ['push-1'], ['1']],
        [['host'], undefined, ['1']],
        [['boxel-cli'], ['push-1'], ['1']],
      ],
      "the push's batches are two revisions, around the other writer's",
    );
  });

  test('an abandoned push is recorded once the push timeout passes', async function (assert) {
    let before = await warmUp();
    realm.start();
    await realm.batch({ 'a.txt': 'a\n' }, { headers: push('push-1') });
    await realm.batch({ 'b.txt': 'b\n' }, { headers: push('push-1') });
    let events = await realm.events();
    let last = events[events.length - 1];
    await sleep(PAUSE_MS * 2);
    assert.notStrictEqual(
      (await realm.cursor()).seq,
      last.seq,
      'the push is still open before its timeout',
    );
    assert.strictEqual(
      (await realm.revisions()).length,
      before,
      'nothing of the push is recorded before its timeout',
    );

    realm.advanceClock(DEFAULT_GROUPING_LIMITS.pushTimeoutMs);
    await realm.assertRecordedExactlyOnce(assert);
    let added = (await realm.revisions()).slice(before);
    assert.deepEqual(
      added.map(({ trailers }) => [trailers.pushId, trailers.writeCount]),
      [[['push-1'], ['2']]],
      'the abandoned push is one revision of both batches',
    );
  });
});
