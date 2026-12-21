import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createRequire } from 'module';
import {
  approvalMatches,
  capabilityKeyOf,
  capsWithin,
  scopeKeyOf,
  versionKeyOf,
  type AutomationVersion,
  type AutomationVersionKey,
} from '@cardstack/runtime-common/automation-key-approval';
import {
  capLimitsOf,
  capText,
  versionChanges,
} from '@cardstack/runtime-common/automation-key-approval-changes';

const require = createRequire(import.meta.url);
// The migration that backfills `capability_key` keeps its own copy of the
// computation, since a migration can't import the runtime.
const backfill =
  require('../../postgres/migrations/1796652020017_add-automation-key-approval-capability.js') as {
    capabilityKeyOf: (version: unknown) => string;
  };
// The migration that adds `scope_key` keeps its own copy of the scope key.
const scopeBackfill =
  require('../../postgres/migrations/1797444365435_add-automation-key-approval-scope.js') as {
    scopeKeyOf: (version: unknown) => string;
  };
// The migration that gives every approval with no capability key one.
const capabilityBackfill =
  require('../../postgres/migrations/1796834030336_backfill-automation-key-approval-capability.js') as {
    up: (pgm: {
      db: {
        query: (
          sql: string,
          params?: unknown[],
        ) => Promise<{ rows: Record<string, unknown>[] }>;
      };
    }) => Promise<void>;
  };

// Runs the capability backfill over `rows`, as its SELECT returns them, and
// answers the capability key and caps it writes for each automation, or
// none.
async function backfillCaps(
  rows: Record<string, unknown>[],
): Promise<
  Record<
    string,
    { key: string; caps: Record<string, number | null> } | undefined
  >
> {
  let written: Record<
    string,
    { key: string; caps: Record<string, number | null> }
  > = {};
  await capabilityBackfill.up({
    db: {
      async query(sql, params) {
        if (/^\s*SELECT/.test(sql)) {
          return { rows };
        }
        if (/^\s*UPDATE/.test(sql)) {
          written[String(params![2])] = {
            key: String(params![0]),
            caps: JSON.parse(String(params![1])),
          };
        }
        return { rows: [] };
      },
    },
  });
  return Object.fromEntries(
    rows.map((row) => [
      String(row.automation_id),
      written[String(row.automation_id)],
    ]),
  );
}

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

// Every stored approval is matched on this key: the SHA-256 of the payer,
// the operations and the sorted webhook paths. It changes only with a
// migration that recomputes `scope_key`.
const SCOPE_KEY =
  'b68622981a800b30b5485caed15ec3387b6164ed29a269881e37ce8514c3e2ae';

module(basename(import.meta.filename), function () {
  test('the scope key is pinned, and the migration computes the same key', async function (assert) {
    assert.strictEqual(await scopeKeyOf(VERSION), SCOPE_KEY);
    assert.strictEqual(
      (await versionKeyOf(VERSION)).capability.key,
      SCOPE_KEY,
      'approvals match on the scope key',
    );
    let stored = JSON.parse(JSON.stringify(VERSION));
    stored.params = { alpha: '1', city: 'Zürich' };
    assert.strictEqual(scopeBackfill.scopeKeyOf(stored), SCOPE_KEY);
  });

  test('a script or params edit keeps the scope, and a payer, operation or webhook change does not', async function (assert) {
    let edited = await versionKeyOf({
      ...VERSION,
      scriptHash: 'f'.repeat(64),
      params: { city: 'Basel' },
    });
    assert.strictEqual(edited.capability.key, SCOPE_KEY);
    assert.true(
      approvalMatches(await versionKeyOf(VERSION), edited),
      'an approval of the earlier version still matches',
    );
    assert.notStrictEqual(
      edited.legacyCapabilityKey,
      CAPABILITY_KEY,
      'the previous release still sees the edit as a change',
    );
    for (let [what, changed] of [
      ['payer', { ...VERSION, payer: '@other:example.test' }],
      [
        'operations',
        {
          ...VERSION,
          operations: [
            ...VERSION.operations,
            'https://realm.example.test/inbox#Inbox/create',
          ],
        },
      ],
      [
        'webhooks',
        {
          ...VERSION,
          triggers: VERSION.triggers.map((t) =>
            t.webhookPath === 'hook-1' ? { ...t, webhookPath: 'hook-3' } : t,
          ),
        },
      ],
    ] as [string, AutomationVersion][]) {
      assert.notStrictEqual(await scopeKeyOf(changed), SCOPE_KEY, what);
    }
  });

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

  test('a cap reads in the units the automation card edits it in, and two different caps never read the same', function (assert) {
    assert.deepEqual(
      [
        capText('responseBytes', 5_000_000),
        capText('responseBytes', 1_048_576),
        capText('responseBytes', 1_048_577),
        capText('responseBytes', 1_500),
        capText('responseBytes', 999),
        capText('seconds', 600),
        capText('seconds', 90),
        capText('aiCredits', 2_500),
        capText('callApiCalls', 12_000),
        capText('monthlyCredits', null),
      ],
      [
        '5 MB',
        '1.048576 MB',
        '1.048577 MB',
        '1.5 KB',
        '999 bytes',
        '10 minutes',
        '90 seconds',
        '2,500 credits',
        '12,000',
        'no limit',
      ],
    );
  });

  test('an automation’s limits mark exactly the caps the change summary names as raised', function (assert) {
    let approved = VERSION;
    let current: AutomationVersion = {
      ...VERSION,
      caps: {
        ...CAPS,
        responseBytes: CAPS.responseBytes + 1,
        writes: CAPS.writes - 1,
        monthlyCredits: null,
      },
    };
    let limits = capLimitsOf(approved, current);
    assert.deepEqual(
      limits.filter((l) => l.raised).map((l) => l.cap),
      versionChanges(approved, current).raisedCaps.map((c) => c.cap),
    );
    assert.deepEqual(
      limits.filter((l) => l.raised).map((l) => l.cap),
      ['responseBytes', 'monthlyCredits'],
      'a byte more is raised, a lower cap is not, and no limit is above any ceiling',
    );
    let first = capLimitsOf(undefined, current);
    assert.true(
      first.every((l) => !l.raised && l.approved === undefined),
      'a first approval has no ceiling to compare with',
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
    assert.strictEqual(
      rescheduled.capability.key,
      current.capability.key,
      'a schedule change keeps the capability',
    );
    assert.true(
      approvalMatches(current, rescheduled),
      'a schedule change matches',
    );
    let noCapability: AutomationVersionKey = { capability: null };
    assert.false(approvalMatches(noCapability, current), 'an approval');
    assert.false(approvalMatches(current, noCapability), 'a version');
  });

  test('the capability backfill takes each cap from the approval, the snapshot, the latest run, then the platform default', async function (assert) {
    let version = { ...VERSION, caps: undefined };
    let snapshot = {
      callApiCalls: 99,
      responseBytes: 100,
      resolveCalls: 2,
      aiCredits: 40,
      writes: 5,
      seconds: 300,
      dailyCredits: 50,
      monthlyCredits: null,
    };
    let held = {
      callApiCalls: 8,
      responseBytes: 101,
      resolveCalls: 3,
      aiCredits: 30,
      writes: 6,
      seconds: 200,
      scriptCreditCaps: { dailyCredits: 10, monthlyCredits: 100 },
    };
    let row = (
      automationId: string,
      capsSnapshot: Record<string, unknown> | null,
      heldCaps: Record<string, unknown> | null,
    ) => ({
      automation_id: automationId,
      binding_id: `${automationId}-binding`,
      version: JSON.stringify(version),
      call_api_calls: 7,
      caps_snapshot: capsSnapshot,
      held_caps: heldCaps,
    });
    let {
      writes: _writes,
      dailyCredits: _daily,
      ...noWritesOrDaily
    } = snapshot;
    let {
      seconds: _seconds,
      monthlyCredits: _monthly,
      ...noSecondsOrMonthly
    } = snapshot;
    let caps = await backfillCaps([
      row('snapshot', snapshot, held),
      row('held', noWritesOrDaily, held),
      row('defaults', noSecondsOrMonthly, null),
      row('unnamed', noWritesOrDaily, null),
    ]);
    // The SELECT can answer `version` as text, which the backfill parses
    // before computing the key.
    assert.strictEqual(
      caps.snapshot?.key,
      CAPABILITY_KEY,
      'the capability key of the recorded version',
    );
    assert.deepEqual(
      caps.snapshot?.caps,
      { ...snapshot, callApiCalls: 7 },
      'the approved callApiCalls, then the snapshot',
    );
    assert.deepEqual(
      caps.held?.caps,
      { ...snapshot, callApiCalls: 7, writes: 6, dailyCredits: 10 },
      'a cap the snapshot doesn’t name comes from the latest run, credit caps included',
    );
    assert.deepEqual(
      caps.defaults?.caps,
      { ...snapshot, callApiCalls: 7, seconds: 1200, monthlyCredits: null },
      'then the platform default',
    );
    assert.strictEqual(
      caps.unnamed,
      undefined,
      'a cap none of them names leaves the approval without a capability',
    );
  });
});
