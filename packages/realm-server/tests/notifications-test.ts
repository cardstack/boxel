import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PgAdapter } from '@cardstack/postgres';
import type { Realm } from '@cardstack/runtime-common';
import type {
  NotificationAppendInput,
  NotificationEvent,
} from '@cardstack/runtime-common/notifications';
import {
  Notifications,
  NotificationNotFoundError,
  NotificationUndecidedError,
} from '../lib/notifications/index.ts';
import { setupDB } from './helpers/index.ts';

const MAYA = '@maya:localhost';
const JONAS = '@jonas:localhost';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const update: NotificationAppendInput = {
  threadKey: 'automation:1',
  title: 'Nightly digest finished',
  eventKind: 'done',
  label: 'Finished',
};
const decision: NotificationAppendInput = {
  threadKey: 'key:1',
  title: 'Weather key is near its limit',
  detail: '400 of 500 calls used today.',
  source: 'Weather key',
  kind: 'key-notice',
  eventKind: 'alert',
  alertReason: 'budget-warning',
  label: 'Close to its limit',
  status: 'needs-attention',
  action: 'adjust-key-limit',
  data: { subject: { kind: 'share', id: 's1' } },
};
const approval: NotificationAppendInput = {
  threadKey: 'approval:1',
  kind: 'approval',
  eventKind: 'approval',
  title: 'Digest is waiting for your key',
  label: 'Asked',
  status: 'needs-attention',
};

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let root: string;
  let now: number;
  // What the realm does with a write, for a test to break.
  let beforeWrite: (file: string) => void;
  let servers: Notifications[];

  setupDB(hooks, {
    beforeEach: async (adapter) => {
      dbAdapter = adapter;
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'notifications-'));
      now = Date.UTC(2027, 0, 12, 18);
      beforeWrite = () => {};
      servers = [];
    },
    afterEach: async () => {
      await Promise.all(servers.map((server) => server.close()));
      fs.rmSync(root, { recursive: true, force: true });
    },
  });

  // A realm as far as notifications write to one: files on disk.
  function realmAt(url: URL): Realm {
    let dir = path.join(root, url.pathname);
    return {
      async writeMany(files: Map<string, string>) {
        for (let [name, text] of files) {
          beforeWrite(name);
          let file = path.join(dir, name);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, text);
        }
        return [];
      },
      async deleteAll(names: string[]) {
        for (let name of names) {
          fs.rmSync(path.join(dir, name), { force: true });
        }
      },
    } as unknown as Realm;
  }

  function server(): Notifications {
    let one = new Notifications({
      dbAdapter,
      clock: () => now,
      realmsRootPath: root,
      serverURL: new URL('http://127.0.0.1:4299/'),
      realmFor: async (url) => realmAt(url),
    });
    servers.push(one);
    return one;
  }

  async function loseDatabaseCopy() {
    await dbAdapter.execute('DELETE FROM notification_threads');
  }

  test('a thread gathers entries, and records each notice once', async function (assert) {
    let notifications = server();
    let first = await notifications.append(MAYA, {
      ...decision,
      dedupeKey: 'notice:1',
    });
    assert.strictEqual(first?.level, 'needs-you');
    assert.strictEqual(
      await notifications.append(MAYA, { ...decision, dedupeKey: 'notice:1' }),
      undefined,
      'the same notice again is not recorded',
    );
    now += HOUR;
    let worse = await notifications.append(MAYA, {
      threadKey: decision.threadKey,
      dedupeKey: 'notice:2',
      eventKind: 'alert',
      label: 'Reached its limit',
      priority: 'urgent',
    });
    assert.strictEqual(worse?.id, first?.id);
    assert.strictEqual(worse?.level, 'urgent');
    assert.strictEqual(worse?.title, decision.title, 'what is left out stays');
    let { entries } = await notifications.get(MAYA, first!.id);
    assert.deepEqual(
      entries.map(({ seq, label }) => [seq, label]),
      [
        [1, 'Close to its limit'],
        [2, 'Reached its limit'],
      ],
    );
  });

  test('two first entries of one thread start it once', async function (assert) {
    let [one, other] = [server(), server()];
    await Promise.all([
      one.append(MAYA, decision),
      other.append(MAYA, { ...decision, label: 'Again' }),
    ]);
    let threads = await one.list(MAYA);
    assert.strictEqual(threads.length, 1);
    assert.strictEqual(threads[0]!.lastSeq, 2);
  });

  test('read marks only move forward, and getting worse ends a snooze', async function (assert) {
    let { store } = server();
    let { id } = (await store.append(MAYA, decision))!;
    await store.append(MAYA, { ...decision, label: 'Still close' });
    assert.false((await store.markRead(MAYA, id)).unread);
    assert.false((await store.markRead(MAYA, id, 1)).unread, 'a late mark');
    assert.true((await store.markUnread(MAYA, id)).unread);

    await store.snooze(MAYA, id, now + DAY);
    let same = await store.append(MAYA, { ...decision, label: 'No worse' });
    assert.strictEqual(same?.snoozedUntil, now + DAY);
    let worse = await store.append(MAYA, { ...decision, priority: 'urgent' });
    assert.strictEqual(worse?.snoozedUntil, null);
  });

  test('settling can be taken back until something happens', async function (assert) {
    let { store } = server();
    let { id } = (await store.append(MAYA, decision))!;
    now += HOUR;
    let settled = await store.dismiss(MAYA, id);
    assert.strictEqual(settled.resolution, 'Dismissed');
    assert.true(settled.canUndo);
    let [back] = await store.restore(MAYA, [id]);
    assert.strictEqual(back?.status, 'needs-attention');
    assert.strictEqual(back?.lastEventAt, now - HOUR, 'with its old time');
    assert.true(back?.unread, 'and its old mark');

    await store.resolve(MAYA, id);
    let reopened = await store.append(MAYA, decision);
    assert.false(reopened?.canUndo);
  });

  test('an approval that waits is snoozed, never put away', async function (assert) {
    let { store } = server();
    let { id } = (await store.append(MAYA, approval))!;
    await assert.rejects(store.resolve(MAYA, id), NotificationUndecidedError);
    await assert.rejects(store.dismiss(MAYA, id), NotificationUndecidedError);
    let [cleared] = await store.clear(MAYA, [{ id, seq: 1 }], now + DAY);
    assert.strictEqual(cleared?.snoozedUntil, now + DAY);
    assert.strictEqual(cleared?.status, 'needs-attention');
  });

  test('a clear leaves what the user has not seen', async function (assert) {
    let { store } = server();
    let { id } = (await store.append(MAYA, decision))!;
    await store.append(MAYA, { ...decision, label: 'News' });
    assert.deepEqual(await store.clear(MAYA, [{ id, seq: 1 }], now + DAY), []);
    assert.strictEqual((await store.list(MAYA))[0]?.status, 'needs-attention');
  });

  test('another user’s thread is one that does not exist', async function (assert) {
    let { store } = server();
    let { id } = (await store.append(MAYA, decision))!;
    assert.deepEqual(await store.list(JONAS), []);
    for (let attempt of [
      () => store.get(JONAS, id),
      () => store.markRead(JONAS, id),
      () => store.resolve(JONAS, id),
      () => store.get(MAYA, 'not-an-id'),
    ]) {
      await assert.rejects(attempt(), NotificationNotFoundError);
    }
    assert.deepEqual(await store.restore(JONAS, [id]), []);
  });

  test('a change on one server reaches a tab on the other', async function (assert) {
    let [one, other] = [server(), server()];
    await Promise.all([one.start(), other.start()]);
    let heard: NotificationEvent[] = [];
    let arrived = new Promise<void>((resolve) => {
      other.follow(MAYA, {
        changed(event) {
          heard.push(event);
          if (heard.length === 2) {
            resolve();
          }
        },
        missed() {},
        ended() {},
      });
    });
    let { id } = (await one.append(MAYA, decision))!;
    await one.append(JONAS, decision);
    await one.store.markRead(MAYA, id);
    await arrived;
    assert.deepEqual(
      heard.map(({ thread, entry }) => [thread.id, entry?.kind]),
      [
        [id, 'alert'],
        [id, undefined],
      ],
      'what was added is named, and a read mark adds nothing',
    );
    assert.deepEqual(await other.list(MAYA), await one.list(MAYA));
  });

  test('a tab that connected before the server heard of changes reads again', async function (assert) {
    let one = server();
    let missed = 0;
    one.follow(MAYA, { changed() {}, missed: () => missed++, ended() {} });
    await one.start();
    assert.strictEqual(missed, 1);
  });

  module('the realm’s files', function () {
    // Threads of every kind, in every state a user can leave one.
    async function fill({ store }: Notifications) {
      let add = async (threadKey: string, more: object = {}) =>
        (await store.append(MAYA, {
          ...decision,
          threadKey,
          dedupeKey: `${threadKey}:1`,
          ...more,
        }))!.id;
      await add('left');
      let read = await add('read');
      let unread = await add('unread', { priority: 'urgent' });
      let snoozed = await add('snoozed', { kind: 'mention' });
      let woken = await add('woken', { kind: 'system' });
      now += HOUR;
      let resolved = await add('resolved', { kind: 'automation' });
      let dismissed = await add('dismissed', { kind: 'card-activity' });
      let undone = await add('undone');
      await add('approval', {
        ...approval,
        threadKey: 'approval',
        expiresAt: now + HOUR,
      });
      await store.append(MAYA, update);
      now += 1000;
      await store.markRead(MAYA, read);
      await store.markRead(MAYA, unread);
      await store.markUnread(MAYA, unread);
      await store.snooze(MAYA, snoozed, now + DAY);
      await store.snooze(MAYA, woken, now + DAY);
      await store.wake(MAYA, woken);
      await store.resolve(MAYA, resolved);
      await store.dismiss(MAYA, dismissed);
      await store.dismiss(MAYA, undone);
      now += 1000;
      await store.restore(MAYA, [undone]);
      await store.append(MAYA, {
        ...decision,
        threadKey: 'left',
        label: 'More',
      });
      // The approval runs out.
      now += 2 * HOUR;
    }

    test('everything can be rebuilt from them', async function (assert) {
      let notifications = server();
      await fill(notifications);
      await notifications.files.flush();
      let before = await notifications.list(MAYA);
      assert.strictEqual(before.length, 10);

      await loseDatabaseCopy();
      let other = server();
      assert.deepEqual(
        await other.list(MAYA),
        before,
        'the list is the same: its order, read marks and undo included',
      );
      assert.strictEqual(
        await other.append(MAYA, {
          ...decision,
          threadKey: 'left',
          dedupeKey: 'left:1',
        }),
        undefined,
        'a notice told before is still known',
      );
      let dismissed = before.find(({ canUndo }) => canUndo)!;
      let [back] = await other.store.restore(MAYA, [dismissed.id]);
      assert.strictEqual(back?.status, 'needs-attention', 'undo still works');
    });

    test('marking one read writes to its receipts and nothing else', async function (assert) {
      let notifications = server();
      let { id } = (await notifications.append(MAYA, decision))!;
      await notifications.files.flush();
      let written: string[] = [];
      beforeWrite = (file) => written.push(file);
      await notifications.store.markRead(MAYA, id);
      await notifications.files.flush();
      assert.deepEqual(written, [`notifications/${id}/receipts.jsonl`]);

      written = [];
      await notifications.append(MAYA, { ...decision, label: 'More' });
      await notifications.append(MAYA, { ...decision, label: 'Yet more' });
      await notifications.files.flush();
      assert.deepEqual(
        written.filter((file) => file.startsWith('Notification/')),
        [`Notification/${id}.json`],
        'what comes close together writes the card once',
      );
    });

    test('a server that stops halfway through a write leaves it for another', async function (assert) {
      let notifications = server();
      await fill(notifications);
      let written = 0;
      beforeWrite = () => {
        if (++written > 7) {
          throw new Error('the server stopped');
        }
      };
      await notifications.files.flush();
      beforeWrite = () => {};
      let before = await notifications.list(MAYA);

      // Its claims run out.
      await dbAdapter.execute(
        `UPDATE notification_threads SET claimed_until = now() - interval '1 second' WHERE unwritten_since IS NOT NULL`,
      );
      let other = server();
      await other.files.flush();
      let [{ left }] = (await dbAdapter.execute(
        `SELECT count(*)::int AS left FROM notification_threads WHERE unwritten_since IS NOT NULL AND unwritten_since <= to_timestamp(${now / 1000})`,
      )) as { left: number }[];
      assert.strictEqual(left, 0, 'nothing is left to write');

      await loseDatabaseCopy();
      assert.deepEqual(await other.list(MAYA), before);
    });

    test('a change made during a write is written after it', async function (assert) {
      let notifications = server();
      let { id } = (await notifications.append(MAYA, decision))!;
      let late: Promise<unknown> | undefined;
      beforeWrite = () => {
        late ??= notifications.append(MAYA, { ...decision, label: 'Late' });
      };
      await notifications.files.flush();
      await late;
      await notifications.files.flush();
      let events = fs.readFileSync(
        path.join(root, 'maya/notifications/notifications', id, 'events.jsonl'),
        'utf8',
      );
      assert.true(events.includes('"label":"Late"'));
    });

    test('an old update goes for good, and what needed the user stays', async function (assert) {
      let notifications = server();
      let old = (await notifications.append(MAYA, {
        ...update,
        status: 'resolved',
      }))!;
      let needed = (await notifications.append(MAYA, {
        ...decision,
        dedupeKey: '1',
      }))!;
      await notifications.store.resolve(MAYA, needed.id);
      await notifications.files.flush();
      now += 31 * DAY;
      let ids = (await notifications.list(MAYA)).map(({ id }) => id);
      assert.deepEqual(ids, [needed.id]);
      await notifications.files.flush();
      assert.false(
        fs.existsSync(
          path.join(root, 'maya/notifications/Notification', `${old.id}.json`),
        ),
      );
      await loseDatabaseCopy();
      ids = (await notifications.list(MAYA)).map(({ id }) => id);
      assert.deepEqual(ids, [needed.id], 'a rebuild does not bring it back');
    });

    test('what Postgres lost comes back though something new came first', async function (assert) {
      let notifications = server();
      let old = (await notifications.append(MAYA, decision))!;
      await notifications.files.flush();
      await loseDatabaseCopy();
      let other = server();
      let late = (await other.append(MAYA, { ...decision, threadKey: 'new' }))!;
      assert.deepEqual(
        (await other.list(MAYA)).map(({ id }) => id).sort(),
        [old.id, late.id].sort(),
      );
    });

    test('what can’t be a notification doesn’t stop the rest from coming back', async function (assert) {
      let notifications = server();
      let { id } = (await notifications.append(MAYA, decision))!;
      await notifications.files.flush();
      let folder = path.join(root, 'maya/notifications/notifications');
      fs.writeFileSync(path.join(folder, 'a-file'), 'x');
      fs.mkdirSync(path.join(folder, 'not-an-id'));
      let broken = path.join(folder, '6b1f0f4e-3f5a-4c5e-9f0e-0d8f6a1b2c3d');
      fs.mkdirSync(broken);
      fs.writeFileSync(path.join(broken, 'events.jsonl'), '{"rev":1,');
      await loseDatabaseCopy();
      assert.deepEqual(
        (await server().list(MAYA)).map((thread) => thread.id),
        [id],
      );
    });

    test('a card says so when its time runs out', async function (assert) {
      let notifications = server();
      let { id } = (await notifications.append(MAYA, {
        ...decision,
        expiresAt: now + HOUR,
      }))!;
      let status = () =>
        JSON.parse(
          fs.readFileSync(
            path.join(root, 'maya/notifications/Notification', `${id}.json`),
            'utf8',
          ),
        ).data.attributes.status;
      await notifications.files.flush();
      assert.strictEqual(status(), 'needs-attention');
      let writes = 0;
      beforeWrite = () => writes++;
      await notifications.files.flush();
      assert.strictEqual(writes, 0, 'nothing to write until then');
      now += HOUR;
      await notifications.files.flush();
      assert.strictEqual(status(), 'resolved');

      await loseDatabaseCopy();
      now -= HOUR;
      let other = server();
      await other.list(MAYA);
      now += HOUR;
      fs.rmSync(path.join(root, 'maya/notifications/Notification'), {
        recursive: true,
      });
      await other.files.flush();
      assert.strictEqual(status(), 'resolved', 'also after a rebuild');
    });

    test('an old update whose time ran out goes too', async function (assert) {
      let notifications = server();
      await notifications.append(MAYA, { ...update, expiresAt: now + HOUR });
      now += 30 * DAY;
      assert.strictEqual((await notifications.list(MAYA)).length, 1);
      now += 2 * HOUR;
      assert.deepEqual(await notifications.list(MAYA), []);
    });

    module('a workspace the user made by that name', function (hooks) {
      hooks.beforeEach(async function () {
        await dbAdapter.execute(
          `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
           VALUES ('http://127.0.0.1:4299/maya/notifications/', '${MAYA}', true, true, true)`,
        );
      });

      test('is left alone, and nothing waits to be written to it', async function (assert) {
        let notifications = server();
        await notifications.append(MAYA, decision);
        await notifications.append(MAYA, { ...update, status: 'resolved' });
        await notifications.files.flush();
        assert.false(fs.existsSync(path.join(root, 'maya')));
        assert.strictEqual((await notifications.list(MAYA)).length, 2);
        now += 31 * DAY;
        assert.strictEqual((await notifications.list(MAYA)).length, 1);
        await notifications.files.flush();
        assert.deepEqual(
          await dbAdapter.execute(
            'SELECT is_removed, unwritten_since FROM notification_threads',
          ),
          [{ is_removed: false, unwritten_since: null }],
          'the old update is gone',
        );
      });

      test('can’t make notifications up', async function (assert) {
        let id = '6b1f0f4e-3f5a-4c5e-9f0e-0d8f6a1b2c3d';
        let folder = path.join(root, 'maya/notifications/notifications', id);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(
          path.join(folder, 'events.jsonl'),
          `${JSON.stringify({
            rev: 1,
            seq: 1,
            at: now,
            threadKey: 'made-up',
            kind: 'alert',
            label: 'Made up',
            changes: { title: 'Made up', status: 'needs-attention' },
          })}\n`,
        );
        assert.deepEqual(await server().list(MAYA), []);
      });
    });
  });
});
