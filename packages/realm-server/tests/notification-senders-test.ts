import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'node:path';
import { DBRateLimitStore, insertPermissions } from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import {
  setKeyApprovalNoticeFollower,
  writeKeyApprovalNoticesIn,
} from '../lib/automation-key-approval-notices.ts';
import {
  chargeInteractiveCall,
  followKeyRemoved,
  setKeyLimitFollower,
  setKeyLimitStore,
  setShareLimits,
} from '../lib/key-limits.ts';
import { shareKey } from '../lib/key-shares.ts';
import { Notifications } from '../lib/notifications/index.ts';
import { KeyApprovalNotifications } from '../lib/notifications/key-approvals.ts';
import {
  installSecretsKeyring,
  LocalKeyProvider,
  resetSecretsAtRest,
} from '../lib/secrets-at-rest/index.ts';
import { addUserKey, mintKeyWriteTicket } from '../lib/user-keys.ts';
import { insertUser, setupDB } from './helpers/index.ts';

const MAYA = '@maya:localhost';
const JONAS = '@jonas:localhost';
// Six hours before a UTC day turns.
const NOON = Date.UTC(2027, 0, 12, 18);

async function started(
  dbAdapter: PgAdapter,
  clock?: () => number,
): Promise<Notifications> {
  let notifications = new Notifications({
    dbAdapter,
    clock,
    realmsRootPath: '/nowhere',
    serverURL: new URL('http://127.0.0.1:4299/'),
    // These tests are about who sends what, not the realm's files.
    realmFor: async () => undefined,
  });
  await notifications.start();
  return notifications;
}

module(basename(import.meta.filename), function () {
  module('key limits', function (hooks) {
    const realm = 'https://example.test/newsletter/';
    let now: number;
    let db: PgAdapter;
    let notifications: Notifications;
    let shareId: string;

    setupDB(hooks, {
      beforeEach: async (dbAdapter) => {
        db = dbAdapter;
        now = NOON;
        notifications = await started(db, () => now);
        setKeyLimitStore(
          (adapter) => new DBRateLimitStore(adapter, { now: () => now }),
        );
        let keyring = installSecretsKeyring(
          await new LocalKeyProvider().loadDataKeys(),
        );
        await insertUser(db, MAYA, 'cus_maya', 'maya@example.test');
        await insertUser(db, JONAS, 'cus_jonas', 'jonas@example.test');
        await insertPermissions(db, new URL(realm), {
          [MAYA]: ['read', 'write', 'realm-owner'],
          [JONAS]: ['read', 'write'],
        });
        let ticket = async (
          action: 'add' | 'share',
          keyId: string | null = null,
        ) =>
          (
            await mintKeyWriteTicket(db, MAYA, {
              action,
              keyId,
              realmURL: action === 'share' ? realm : null,
              shareId: null,
            })
          ).ticket;
        let key = await addUserKey(db, keyring, {
          owner: MAYA,
          name: 'summaries',
          value: 'sk-example-not-a-key',
          ticket: await ticket('add'),
        });
        let share = await shareKey(db, {
          owner: MAYA,
          realm,
          keyId: key.id,
          label: 'Team writing key',
          ticket: await ticket('share', key.id),
        });
        shareId = share.id;
        await setShareLimits(db, {
          user: MAYA,
          shareId,
          changes: { dailyBudget: 5, rateBurst: 100 },
        });
      },
      afterEach: async () => {
        await notifications.close();
        setKeyLimitStore(undefined);
        resetSecretsAtRest();
      },
    });

    const list = async (user: string) => {
      await notifications.settled();
      return await notifications.store.list(user);
    };

    async function call(times: number) {
      for (let i = 0; i < times; i++) {
        await chargeInteractiveCall(db, {
          caller: JONAS,
          realmURL: realm,
          operation: 'summarize',
          subjects: [{ kind: 'share', id: shareId }],
        });
      }
    }

    test('one thread goes from a warning, to paused, to fixed', async function (assert) {
      await call(3);
      assert.deepEqual(await list(MAYA), [], 'nothing to say below 80%');

      await call(1);
      let [warning] = await list(MAYA);
      assert.strictEqual(warning.title, 'Team writing key is near its limit');
      assert.strictEqual(warning.level, 'needs-you');
      assert.strictEqual(
        warning.detail,
        '4 of 5 calls used today. Calls pause at 5.',
      );

      await call(1);
      let threads = await list(MAYA);
      assert.strictEqual(threads.length, 1);
      let [paused] = threads;
      assert.strictEqual(paused.id, warning.id, 'it is the same thread');
      assert.strictEqual(paused.title, 'Team writing key is over budget');
      assert.strictEqual(paused.level, 'urgent');
      assert.strictEqual(paused.action, 'adjust-key-limit');
      assert.strictEqual(paused.expiresAt, Date.UTC(2027, 0, 13));

      await assert.rejects(call(1), 'the next call is refused');
      assert.strictEqual(
        (await list(MAYA))[0].lastSeq,
        2,
        'a refused call says nothing new',
      );

      await setShareLimits(db, {
        user: MAYA,
        shareId,
        changes: { dailyBudget: 50 },
      });
      let [fixed] = await list(MAYA);
      assert.strictEqual(fixed.status, 'resolved');
      assert.strictEqual(fixed.resolution, 'Limit raised to 50 calls a day');
      assert.strictEqual(
        fixed.detail,
        'It now serves 50 calls a day.',
        'it no longer says calls are paused',
      );
      assert.strictEqual(fixed.action, null);
      assert.strictEqual((await list(JONAS))[0].status, 'resolved');
    });

    test('someone who can’t raise the limit is told so, and not asked to', async function (assert) {
      await call(4);
      let [warning] = await list(JONAS);
      assert.strictEqual(warning.level, 'info');
      await call(1);
      let [paused] = await list(JONAS);
      assert.strictEqual(paused.level, 'urgent');
      assert.strictEqual(paused.action, null);
      assert.true(
        paused.detail!.includes('Only the key’s owner can raise it.'),
      );
    });

    test('a limit raised, but not past the budget that ran out, leaves the thread open', async function (assert) {
      await call(5);
      await setShareLimits(db, {
        user: MAYA,
        shareId,
        changes: { dailyBudget: 5, monthlyBudget: 9000 },
      });
      assert.strictEqual((await list(MAYA))[0].level, 'urgent');
    });

    test('the thread closes itself when the count starts over', async function (assert) {
      await call(5);
      now = Date.UTC(2027, 0, 13);
      assert.strictEqual((await list(MAYA))[0].status, 'resolved');
    });

    test('a share that is removed asks for nothing more', async function (assert) {
      await call(5);
      followKeyRemoved({ kind: 'share', id: shareId });
      for (let user of [MAYA, JONAS]) {
        let [gone] = await list(user);
        assert.strictEqual(gone.status, 'resolved');
        assert.strictEqual(gone.title, 'Team writing key was removed');
        assert.strictEqual(gone.action, null);
      }
    });

    test('a follower that throws costs the call nothing', async function (assert) {
      setKeyLimitFollower({
        crossed: () => {
          throw new Error('no');
        },
        changed: () => {
          throw new Error('no');
        },
        removed: () => {},
      });
      await call(5);
      await setShareLimits(db, {
        user: MAYA,
        shareId,
        changes: { dailyBudget: 50 },
      });
      await call(1);
      assert.deepEqual(await list(MAYA), []);
    });
  });

  module('key approvals', function (hooks) {
    const realm = 'https://example.test/newsletter/';
    const DIGEST = `${realm}Automation/nightly-digest`;
    const METRICS = `${realm}Automation/weekly-metrics`;
    let db: PgAdapter;
    let notifications: Notifications;
    let threads: KeyApprovalNotifications;

    setupDB(hooks, {
      beforeEach: async (dbAdapter) => {
        db = dbAdapter;
        notifications = await started(db);
        // Followed by hand below, so a test says when.
        setKeyApprovalNoticeFollower(undefined);
        threads = new KeyApprovalNotifications(db, notifications.store);
        await insertPermissions(db, new URL(realm), {
          [MAYA]: ['read', 'write', 'realm-owner'],
          [JONAS]: ['read', 'write'],
        });
      },
      afterEach: async () => {
        threads.close();
        await notifications.close();
      },
    });

    const list = (user: string) => notifications.store.list(user);

    async function waits(
      automation: string,
      {
        ask = 'approve',
        operation = 'summarize',
      }: { ask?: 'approve' | 'share-a-key'; operation?: string } = {},
    ) {
      await db.execute(
        `INSERT INTO automations (automation_id, realm, payer, state, caps_snapshot, scheduled_since)
         VALUES ($1, $2, $3, 'waiting-for-key-approval', '{}', NOW())
         ON CONFLICT (automation_id) DO UPDATE SET state = EXCLUDED.state, pause_reason = NULL`,
        { bind: [automation, realm, JONAS] },
      );
      await notices(automation, [
        {
          recipient: MAYA,
          ask,
          operation,
          targetType: { module: `${realm}story`, name: 'Story' },
          destination: 'https://api.example.com',
        },
      ]);
    }

    async function notices(automation: string, awaiting: unknown[]) {
      await db.withTransaction((txQuery) =>
        writeKeyApprovalNoticesIn(txQuery, {
          automationId: automation as any,
          automationURL: automation,
          realmURL: realm,
          state: 'waiting-for-key-approval',
          awaiting: awaiting as any,
        }),
      );
    }

    async function becomes(automation: string, state: string) {
      await db.execute(
        `UPDATE automations SET state = $2, pause_reason = CASE WHEN $2 = 'paused' THEN 'requested' END
          WHERE automation_id = $1`,
        { bind: [automation, state] },
      );
    }

    test('an automation that waits is a question, asked once', async function (assert) {
      await waits(DIGEST);
      await Promise.all([threads.follow(MAYA), threads.follow(MAYA)]);
      let [thread, ...others] = await list(MAYA);
      assert.deepEqual(others, []);
      assert.strictEqual(
        thread.title,
        'nightly-digest is waiting for your key',
      );
      assert.strictEqual(thread.level, 'needs-you');
      assert.strictEqual(thread.action, 'review-key-use');
      assert.strictEqual(thread.targetCard, DIGEST);
      assert.true(thread.detail!.includes('api.example.com'));
      assert.strictEqual(thread.lastSeq, 1);
      assert.deepEqual(await list(JONAS), [], 'its payer isn’t asked here');
      await assert.rejects(
        notifications.store.resolve(MAYA, thread.id),
        /waits for a decision/,
      );
    });

    test('two servers that see it wait at once ask once, and say once how it ended', async function (assert) {
      let other = new KeyApprovalNotifications(db, notifications.store);
      await waits(DIGEST);
      await Promise.all([threads.follow(MAYA), other.follow(MAYA)]);
      assert.strictEqual((await list(MAYA))[0].lastSeq, 1);
      await becomes(DIGEST, 'paused');
      await Promise.all([threads.follow(MAYA), other.follow(MAYA)]);
      assert.strictEqual((await list(MAYA))[0].lastSeq, 2);
      other.close();
    });

    test('reading the list asks about what began to wait while no server was up', async function (assert) {
      await waits(DIGEST);
      assert.strictEqual((await notifications.list(MAYA)).length, 1);
    });

    test('automations asking for the same calls are one question, others are not', async function (assert) {
      await waits(DIGEST);
      await waits(METRICS);
      await waits(`${realm}Automation/other`, { operation: 'translate' });
      await threads.follow(MAYA);
      let questions = new Map(
        (await list(MAYA)).map((t) => [t.targetCard, t.data.question]),
      );
      assert.strictEqual(questions.get(DIGEST), questions.get(METRICS));
      assert.notStrictEqual(
        questions.get(DIGEST),
        questions.get(`${realm}Automation/other`),
      );
    });

    test('a thread that stops waiting says why', async function (assert) {
      let ended = async (state: string | undefined) => {
        await waits(DIGEST);
        await threads.follow(MAYA);
        assert.strictEqual((await list(MAYA))[0].level, 'needs-you');
        await (state
          ? becomes(DIGEST, state)
          : db.execute(`DELETE FROM automations`));
        await threads.follow(MAYA);
        let [thread] = await list(MAYA);
        assert.strictEqual(thread.status, 'resolved');
        return thread.resolution;
      };
      assert.strictEqual(await ended('paused'), 'Paused, so it stopped asking');
      assert.strictEqual(
        await ended('active'),
        'It changed, and stopped asking',
        'no approval of Maya’s, so it doesn’t claim one',
      );
      assert.strictEqual(await ended(undefined), 'Removed before you decided');
    });

    test('asking about another call asks again; the same one doesn’t', async function (assert) {
      await waits(DIGEST);
      await threads.follow(MAYA);
      await waits(DIGEST);
      await threads.follow(MAYA);
      assert.strictEqual((await list(MAYA))[0].lastSeq, 1);
      await waits(DIGEST, { operation: 'translate' });
      await threads.follow(MAYA);
      assert.strictEqual((await list(MAYA))[0].lastSeq, 2);
    });

    test('a workspace with no key for it asks for one to be shared', async function (assert) {
      await waits(DIGEST, { ask: 'share-a-key' });
      await threads.follow(MAYA);
      let [thread] = await list(MAYA);
      assert.strictEqual(thread.action, 'share-key');
      assert.strictEqual(thread.data.question, undefined);
    });

    test('someone who no longer administers the workspace is not asked', async function (assert) {
      await waits(DIGEST);
      await insertPermissions(db, new URL(realm), { [MAYA]: ['read'] });
      await threads.follow(MAYA);
      assert.deepEqual(await list(MAYA), []);
    });
  });
});
