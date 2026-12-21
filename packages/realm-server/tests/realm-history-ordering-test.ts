import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { writeFile } from 'fs/promises';
import { PostgresChangeJournal } from '@cardstack/postgres';
import { computeContentHash } from '@cardstack/runtime-common';
import { testRealmURLFor } from './helpers/index.ts';
import {
  OTHER_WRITER,
  setupRecordingRealm,
} from './helpers/realm-history-faults.ts';

// realm-historian reads only events below the visibility horizon, the oldest
// transaction still in progress, in `(xid, seq)` order. A transaction that
// has taken its id holds every later event back until it ends, and one that
// took its id before another write but appends its event after that write
// commits has the older `xid` and the newer `seq`; it is still recorded, and
// first. The open transaction here is the test's own, on its own connection.

// Long enough for the harness's quiet period and maximum age to pass, so an
// event read past the horizon would have been recorded by then.
const PAUSE_MS = 1000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module(basename(import.meta.filename), function (hooks) {
  let realm = setupRecordingRealm(hooks, {
    realmURL: testRealmURLFor('test/'),
    fileSystem: { 'seed.txt': 'seed\n' },
  });

  async function warmUp(): Promise<number> {
    realm.start();
    await realm.write('warm.txt', 'warm\n');
    await realm.recorded();
    await realm.stop();
    return (await realm.revisions()).length;
  }

  test('an open transaction holds back every later event until it ends', async function (assert) {
    let before = await warmUp();
    let cursor = await realm.cursor();
    let transaction = await realm.openTransaction();
    try {
      realm.start();
      await realm.write('a.txt', 'a\n');
      await realm.write('b.txt', 'b\n', { author: OTHER_WRITER });
      await sleep(PAUSE_MS);
      assert.deepEqual(
        await realm.cursor(),
        cursor,
        'the cursor stays put while the transaction is open',
      );
      assert.strictEqual(
        (await realm.revisions()).length,
        before,
        'nothing is recorded while the transaction is open',
      );
    } finally {
      await transaction.commit();
    }
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(
      (await realm.subjects()).slice(before),
      ['Add a.txt', 'Add b.txt'],
      'both writes are recorded once the transaction ends',
    );
  });

  test('an event whose transaction began first but committed last is recorded, before the newer one', async function (assert) {
    let before = await warmUp();
    let transaction = await realm.openTransaction();
    try {
      realm.start();
      // A newer transaction writes and commits while the older one is open.
      await realm.write('a.txt', 'a\n');
      // The older transaction now changes a file and appends its event, which
      // takes a later `seq` than the write that committed first.
      let content = Buffer.from('b\n');
      await writeFile(join(realm.directory, 'b.txt'), content);
      await new PostgresChangeJournal().append(transaction.querier, {
        realmURL: realm.realmURL.href,
        author: OTHER_WRITER,
        channel: 'api',
        changes: [
          {
            path: 'b.txt',
            status: 'A',
            contentHash: computeContentHash(content),
            size: content.byteLength,
          },
        ],
      });
    } finally {
      await transaction.commit();
    }

    let events = await realm.events();
    let [older, newer] = events.slice(-2);
    assert.true(
      older.seq > newer.seq,
      'in journal order, the older transaction comes first with the later seq',
    );
    await realm.assertRecordedExactlyOnce(assert);
    assert.deepEqual(
      (await realm.subjects()).slice(before),
      ['Add b.txt', 'Add a.txt'],
      "the older transaction's event is recorded first",
    );
  });
});
