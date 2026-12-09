import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createRequire } from 'module';
import {
  approvalMatches,
  capabilityKeyOf,
  capsWithin,
  versionKeyOf,
  type AutomationVersion,
  type AutomationVersionKey,
} from '@cardstack/runtime-common/automation-key-approval';

const require = createRequire(import.meta.url);
// The migration that backfills `capability_key` keeps its own copy of the
// computation, since a migration can't import the runtime.
const backfill =
  require('../../postgres/migrations/1796652020017_add-automation-key-approval-capability.js') as {
    capabilityKeyOf: (version: unknown) => string;
  };

const CAPS = {
  callApiCalls: 10,
  responseBytes: 1_000_000,
  resolveCalls: 2,
  aiCredits: 40,
  writes: 5,
  seconds: 300,
  dailyCredits: null,
  monthlyCredits: 500,
};

const VERSION: AutomationVersion = {
  payer: '@payer:example.test',
  operations: [
    'https://realm.example.test/inbox#Inbox/list',
    'https://realm.example.test/inbox#Inbox/shared',
  ],
  scriptHash:
    '6a0a4e3fb6f0b6f2b0b8c5b0f6b8e7c3c1d7a9f0e2b4c6d8e0f2a4b6c8d0e2f4',
  triggers: [
    {
      label: 'a hook',
      timing: JSON.stringify(['webhook']),
      count: null,
      webhookPath: 'hook-2',
    },
    {
      label: 'nightly',
      timing: JSON.stringify(['cron', '0 9 * * *', 'UTC', null]),
      count: 3,
      webhookPath: null,
    },
    {
      label: 'z hook',
      timing: JSON.stringify(['webhook']),
      count: null,
      webhookPath: 'hook-1',
    },
  ],
  params: { city: 'Zürich', alpha: '1' },
  caps: CAPS,
};

// Every stored approval is matched on this key, so a change to how it is
// computed stops every approval from matching. It changes only with a
// migration that recomputes `capability_key`.
const CAPABILITY_KEY =
  'c47bb292cd1ea1489c28a5f97b4fdf1f261181ac1e5eeb91a495076841a4332d';

module(basename(import.meta.filename), function () {
  test('the capability key is pinned, and the backfill computes the same key', async function (assert) {
    assert.strictEqual(await capabilityKeyOf(VERSION), CAPABILITY_KEY);
    // Postgres returns a jsonb object's keys shortest first.
    let stored = JSON.parse(JSON.stringify(VERSION));
    stored.params = { alpha: '1', city: 'Zürich' };
    assert.strictEqual(backfill.capabilityKeyOf(stored), CAPABILITY_KEY);
  });

  test('the schedule is not part of the capability, and webhooks are', async function (assert) {
    let rescheduled: AutomationVersion = {
      ...VERSION,
      triggers: VERSION.triggers.map((trigger) =>
        trigger.webhookPath === null
          ? {
              ...trigger,
              label: 'twice daily',
              timing: JSON.stringify(['cron', '0 9,21 * * *', 'UTC', null]),
              count: null,
            }
          : trigger,
      ),
    };
    assert.strictEqual(await capabilityKeyOf(rescheduled), CAPABILITY_KEY);
    let rehooked: AutomationVersion = {
      ...VERSION,
      triggers: VERSION.triggers.map((trigger) =>
        trigger.webhookPath === 'hook-1'
          ? { ...trigger, webhookPath: 'hook-3' }
          : trigger,
      ),
    };
    assert.notStrictEqual(await capabilityKeyOf(rehooked), CAPABILITY_KEY);
  });

  test('a cap fits under its ceiling, and an unlimited cap only under no ceiling', function (assert) {
    assert.true(capsWithin(CAPS, CAPS));
    assert.true(capsWithin({ ...CAPS, writes: 4 }, CAPS), 'a lower cap');
    assert.false(capsWithin({ ...CAPS, writes: 6 }, CAPS), 'a higher cap');
    assert.true(
      capsWithin({ ...CAPS, dailyCredits: 1000 }, CAPS),
      'any cap under no ceiling',
    );
    assert.false(
      capsWithin({ ...CAPS, monthlyCredits: null }, CAPS),
      'no limit over a ceiling',
    );
    assert.true(
      capsWithin(CAPS, { callApiCalls: 10 }),
      'a cap the approval doesn’t name',
    );
  });

  test('an approval matches on its capability, and one with no capability matches nothing', async function (assert) {
    let current = await versionKeyOf(VERSION);
    assert.true(approvalMatches(current, current));
    let rescheduled = await versionKeyOf({
      ...VERSION,
      triggers: VERSION.triggers.map((trigger) =>
        trigger.webhookPath === null ? { ...trigger, count: null } : trigger,
      ),
    });
    assert.notStrictEqual(rescheduled.versionKey, current.versionKey);
    assert.true(
      approvalMatches(current, rescheduled),
      'the version key is not compared',
    );
    let noCapability: AutomationVersionKey = { capability: null };
    assert.false(approvalMatches(noCapability, current), 'an approval');
    assert.false(approvalMatches(current, noCapability), 'a version');
  });
});
