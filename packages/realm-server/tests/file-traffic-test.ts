import QUnit from 'qunit';
const { module, test } = QUnit;
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { PgAdapter } from '@cardstack/postgres';
import { addToCreditsLedger } from '@cardstack/billing/billing-queries';
import {
  chargeFileTraffic,
  createAutomationRun,
  creditsHeldByUnchargedFileTraffic,
  dbAdapterQuerier,
  forgetReleasedJob,
  insertPermissions,
  JobReleasedError,
  logger,
  releaseJob,
  ri,
  rri,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  automationCreditsByDay,
  automationCreditsSince,
} from '@cardstack/runtime-common/automation-spend';
import {
  removeAutomation,
  switchOnAutomation,
} from '@cardstack/runtime-common/automations';
import { automationStorageCharge } from '@cardstack/runtime-common/tasks/automation-storage-charge';
import { countFilesFor, recordFileTraffic } from '../lib/file-traffic.ts';
import { createWriteStream } from '../lib/limited-fs.ts';
import { meteredChargesFor } from '../lib/metered-charge.ts';
import { NodeAdapter } from '../node-realm.ts';
import { BYTES_PER_GB } from '@cardstack/runtime-common/metered-charges';
import { insertUser, setupDB, testPricing } from './helpers/index.ts';

const REALM_URL = 'http://127.0.0.1:4444/ledger/';
const REALM = ri(REALM_URL);
const AUTOMATION = rri(`${REALM_URL}Automation/import`);
const OTHER = rri(`${REALM_URL}Automation/other`);
const PAYER = '@owner:localhost';
const CLICKER = '@writer:localhost';
const KIB = 1024;

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let dir: string;
  let adapter: NodeAdapter;
  let options = {
    matrixServerName: 'localhost',
    virtualNetwork: new VirtualNetwork(),
  };

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      dir = mkdtempSync(join(tmpdir(), 'file-traffic-test-'));
      adapter = new NodeAdapter(dir);
      await insertPermissions(dbAdapter, new URL(REALM_URL), {
        [PAYER]: ['read', 'write', 'realm-owner'],
      });
      for (let [user, customer] of [
        [PAYER, 'cus_traffic'],
        [CLICKER, 'cus_clicker'],
      ]) {
        let { id } = await insertUser(dbAdapter, user, customer, null);
        await addToCreditsLedger(dbAdapter, {
          userId: id,
          creditAmount: 10_000,
          creditType: 'extra_credit',
          subscriptionCycleId: null,
        });
      }
      for (let automationId of [AUTOMATION, OTHER]) {
        await switchOn(automationId);
      }
    },
    afterEach: async () => {
      rmSync(dir, { recursive: true, force: true });
    },
  });

  async function switchOn(automationId: typeof AUTOMATION) {
    let result = await switchOnAutomation(
      dbAdapter,
      {
        automationId,
        realm: REALM,
        user: PAYER,
        declaration: {
          url: automationId,
          realmURL: REALM_URL,
          script: rri(`${REALM_URL}scripts/import.js`),
          triggers: [
            {
              kind: 'cron',
              label: 'daily',
              expression: '30 5 * * *',
              timeZone: 'UTC',
            },
          ],
          operations: [],
          realms: [],
          caps: {
            callApiCalls: 20,
            responseBytes: 1_000_000,
            resolveCalls: 5,
            aiCredits: 100,
            writes: 50,
            seconds: 300,
            dailyCredits: 100,
            monthlyCredits: 2_000,
          },
          params: {},
          batchedAI: false,
          batchDeadlineMinutes: 60,
        },
      },
      options,
    );
    if (!result.ok) {
      throw new Error(`expected switch-on, got ${result.reason}`);
    }
  }

  let slots = 0;
  async function newRun(
    automationId = AUTOMATION,
    { trigger = 'daily', actsAs = PAYER } = {},
  ): Promise<string> {
    let run = await createAutomationRun(dbAdapter, {
      automationId,
      realm: REALM,
      trigger,
      slot: `slot-${slots++}`,
      actsAs,
    });
    return run.id;
  }

  // What is recorded once everything counted so far is, in KiB.
  async function recorded(automationId = AUTOMATION) {
    await recordFileTraffic(dbAdapter, testPricing());
    let [row] = (await dbAdapter.execute(
      `SELECT SUM(read_bytes)::float AS read, SUM(written_bytes)::float AS written,
         SUM(credits)::float AS credits
       FROM automation_file_traffic_days WHERE automation_id = $1`,
      { bind: [automationId] },
    )) as { read: number; written: number; credits: number }[];
    return {
      read: row.read / KIB,
      written: row.written / KIB,
      credits: row.credits,
    };
  }

  async function drain(stream: Readable) {
    for await (let _chunk of stream) {
      // Read to the end.
    }
  }

  test('each operation is counted at the least the file system meters it as', async function (assert) {
    writeFileSync(join(dir, 'small.json'), '{}');
    writeFileSync(join(dir, 'large.bin'), Buffer.alloc(200 * KIB));

    let run = await newRun();
    await countFilesFor(run, () => adapter.lastModified('small.json'));
    assert.strictEqual((await recorded()).read, 4, 'a stat');

    await countFilesFor(run, async () => {
      let file = await adapter.openFile('small.json');
      await drain(file!.content as Readable);
    });
    assert.strictEqual(
      (await recorded()).read,
      4 + 4 + 4 + 4 + 32,
      'and a small file: a stat, an open, a stat of what it opened and one read',
    );

    let before = (await recorded()).read;
    await countFilesFor(run, async () => {
      let file = await adapter.openFile('large.bin');
      await drain(file!.content as Readable);
    });
    // Streamed 64 KiB at a time, the last read is 8 KiB and metered as 32.
    assert.strictEqual(
      (await recorded()).read - before,
      4 + 4 + 4 + 3 * 64 + 32,
      'a large file at the bytes it holds',
    );
    assert.strictEqual((await recorded()).written, 0);

    before = (await recorded()).read;
    await countFilesFor(run, () => adapter.write('new.json', '{}'));
    let after = await recorded();
    assert.strictEqual(readFileSync(join(dir, 'new.json'), 'utf8'), '{}');
    assert.strictEqual(after.written, 32 + 4 + 4, 'its bytes, create, rename');
    assert.strictEqual(after.read - before, 8);
  });

  test('looking up every file in a directory counts every lookup', async function (assert) {
    mkdirSync(join(dir, 'Card'));
    for (let i = 0; i < 100; i++) {
      writeFileSync(join(dir, 'Card', `${i}.json`), '{}');
    }
    let run = await newRun();
    await countFilesFor(run, () => adapter.revalidateDirectory('Card'));
    assert.strictEqual((await recorded()).read, 4);
    await countFilesFor(run, async () => {
      for await (let _entry of adapter.readdir('Card')) {
        // List them all.
      }
    });
    assert.strictEqual((await recorded()).read, 4 + 4 + 100 * 4);
  });

  test('work is counted for its own run, whoever reads what it opened, and other work for none', async function (assert) {
    writeFileSync(join(dir, 'small.json'), '{}');
    let [mine, theirs] = [await newRun(), await newRun(OTHER)];
    let [opened] = await Promise.all([
      countFilesFor(mine, () => adapter.openFile('small.json')),
      countFilesFor(theirs, () => adapter.lastModified('small.json')),
      adapter.lastModified('small.json'),
    ]);
    await drain(opened!.content as Readable);
    let written = countFilesFor(mine, () =>
      createWriteStream(join(dir, 'streamed.txt')),
    );
    await new Promise<void>((resolve) => written.end('text', resolve));

    assert.strictEqual((await recorded(OTHER)).read, 4);
    let counted = await recorded();
    assert.strictEqual(counted.read, 4 + 4 + 4 + 32);
    assert.strictEqual(counted.written, 4 + 32);
  });

  test('traffic counts toward the credits of the day it happened, before it is charged', async function (assert) {
    let run = await newRun();
    // 1 GB of writes: $0.06 at the test prices' margin.
    let perGB = 0.06 * testPricing().values.margin * 1000;
    await countFilesFor(run, () => adapter.write('new.json', '{}'));
    let { written, read, credits } = await recorded();
    let expected = ((written + read / 2) * KIB * perGB) / 1024 ** 3;
    assert.true(Math.abs(credits - expected) < 1e-12, `${credits}`);

    let querier = dbAdapterQuerier(dbAdapter);
    let today = Math.floor(Date.now() / 1000);
    today -= today % (24 * 60 * 60);
    assert.strictEqual(
      await automationCreditsSince(querier, AUTOMATION, today),
      credits,
    );
    assert.deepEqual(
      [...(await automationCreditsByDay(querier, AUTOMATION, today)).values()],
      [{ credits: { fileTraffic: credits }, runs: 0 }],
    );
    assert.strictEqual(
      await automationCreditsSince(querier, AUTOMATION, today + 86_400),
      0,
      'and not toward the next day',
    );
  });

  test('each run’s traffic is owed by the person it acts as, and a run started by hand counts toward no credit cap', async function (assert) {
    let read = async (run: string) =>
      await countFilesFor(run, () => adapter.exists('small.json'));
    await read(await newRun());
    await read(await newRun(AUTOMATION, { trigger: 'manual', actsAs: PAYER }));
    await read(
      await newRun(AUTOMATION, { trigger: 'manual', actsAs: CLICKER }),
    );
    await removeAutomation(
      dbAdapter,
      { automationId: AUTOMATION, user: PAYER },
      options,
    );
    await recordFileTraffic(dbAdapter, testPricing());

    let rows = (await dbAdapter.execute(
      `SELECT payer, by_hand, read_bytes::int AS read, credits::float AS credits
       FROM automation_file_traffic_days ORDER BY payer, by_hand`,
    )) as { payer: string; by_hand: boolean; read: number; credits: number }[];
    assert.deepEqual(
      rows.map(({ payer, by_hand, read }) => [payer, by_hand, read]),
      [
        [PAYER, false, 4 * KIB],
        [PAYER, true, 4 * KIB],
        [CLICKER, true, 4 * KIB],
      ],
      'also once the automation is switched off',
    );
    let querier = dbAdapterQuerier(dbAdapter);
    let today = Math.floor(Date.now() / 1000);
    today -= today % (24 * 60 * 60);
    assert.strictEqual(
      await automationCreditsSince(querier, AUTOMATION, today),
      rows[0].credits,
      'the caps count the automation’s own run alone',
    );
  });

  // A day's traffic of `gb` written, at $0.06 a GB and the test prices' margin.
  async function counted(
    day: string,
    payer: string,
    gb: number,
    { byHand = false, automationId = AUTOMATION } = {},
  ) {
    await dbAdapter.execute(
      `INSERT INTO automation_file_traffic_days
         (automation_id, day, payer, by_hand, realm, read_bytes, written_bytes, credits)
       VALUES ($1, $2::date, $3, $4, $5, 0, $6, $7)`,
      {
        bind: [
          automationId,
          day,
          payer,
          byHand,
          REALM,
          Math.round(gb * BYTES_PER_GB),
          gb * creditsPerGb(),
        ],
      },
    );
  }

  function creditsPerGb() {
    return 0.06 * testPricing().values.margin * 1000;
  }

  async function chargeThrough(day: string) {
    let { charges, failed } = await chargeFileTraffic(
      dbAdapter,
      meteredChargesFor(dbAdapter, testPricing),
      day,
    );
    if (failed.length > 0) {
      throw failed[0].error;
    }
    return charges.map(({ payer, outcome }) => [payer, outcome]);
  }

  async function ledger() {
    return (
      (await dbAdapter.execute(
        `SELECT u.matrix_user_id AS payer, l.automation_id,
           to_char(l.charge_day, 'YYYY-MM-DD') AS day,
           -SUM(l.credit_amount)::int AS credits
         FROM credits_ledger l JOIN users u ON u.id = l.user_id
         WHERE l.charge_kind = 'file_traffic'
         GROUP BY 1, 2, 3 ORDER BY 3, 1, 2`,
      )) as {
        payer: string;
        automation_id: string;
        day: string;
        credits: number;
      }[]
    ).map(({ payer, automation_id, day, credits }) => [
      day,
      payer,
      automation_id,
      credits,
    ]);
  }

  test('each person is charged once for their own days, whoever pays for the automation now or whether it is on', async function (assert) {
    let whole = (gb: number) => Math.ceil(gb * creditsPerGb());
    // The payer changed on the 11th, and the new one also clicked Run now
    // before that. The automation is then switched off.
    await counted('2026-11-10', PAYER, 1);
    await counted('2026-11-11', PAYER, 2);
    await counted('2026-11-11', CLICKER, 4);
    await counted('2026-11-10', CLICKER, 0.5, { byHand: true });
    await counted('2026-11-11', PAYER, 0.25, { automationId: OTHER });
    await counted('2026-11-12', CLICKER, 8);
    await removeAutomation(
      dbAdapter,
      { automationId: AUTOMATION, user: PAYER },
      options,
    );
    let querier = dbAdapterQuerier(dbAdapter);
    let held = async (payer: string) =>
      await creditsHeldByUnchargedFileTraffic(querier, payer);
    assert.strictEqual(await held(PAYER), 3.25 * creditsPerGb());
    assert.strictEqual(await held(CLICKER), 12.5 * creditsPerGb());

    await chargeThrough('2026-11-11');
    let first = [
      ['2026-11-11', PAYER, AUTOMATION, whole(3)],
      ['2026-11-11', PAYER, OTHER, whole(0.25)],
      ['2026-11-11', CLICKER, AUTOMATION, whole(4.5)],
    ];
    assert.deepEqual(await ledger(), first);
    assert.strictEqual(await held(PAYER), 0);
    assert.strictEqual(await held(CLICKER), 8 * creditsPerGb());

    assert.deepEqual(await chargeThrough('2026-11-11'), []);
    assert.deepEqual(await ledger(), first, 'a retry charges no one again');

    await chargeThrough('2026-11-12');
    assert.deepEqual(await ledger(), [
      ...first,
      ['2026-11-12', CLICKER, AUTOMATION, whole(8)],
    ]);
  });

  test('traffic is charged once it costs a whole credit, and once the balance can pay', async function (assert) {
    let gbPerCredit = 1 / creditsPerGb();
    await counted('2026-11-10', PAYER, 0.75 * gbPerCredit);
    assert.deepEqual(await chargeThrough('2026-11-10'), [
      [PAYER, 'under-a-credit'],
    ]);
    await counted('2026-11-11', PAYER, 0.75 * gbPerCredit);
    assert.deepEqual(await chargeThrough('2026-11-11'), [[PAYER, 'charged']]);
    assert.deepEqual(await ledger(), [['2026-11-11', PAYER, AUTOMATION, 2]]);

    let broke = '@broke:localhost';
    let { id } = await insertUser(dbAdapter, broke, 'cus_broke', null);
    await counted('2026-11-12', broke, gbPerCredit * 4.5);
    let [[, outcome]] = await chargeThrough('2026-11-12');
    assert.notStrictEqual(outcome, 'charged');
    assert.strictEqual((await ledger()).length, 1);
    await addToCreditsLedger(dbAdapter, {
      userId: id,
      creditAmount: 100,
      creditType: 'extra_credit',
      subscriptionCycleId: null,
    });
    assert.deepEqual(await chargeThrough('2026-11-13'), [[broke, 'charged']]);
    assert.deepEqual((await ledger())[1], ['2026-11-13', broke, AUTOMATION, 5]);
  });

  async function chargeJob(day: string, adapter: PgAdapter = dbAdapter) {
    let job = automationStorageCharge({
      dbAdapter: adapter,
      meteredCharges: meteredChargesFor(dbAdapter, testPricing),
      log: logger('test'),
      reportStatus: () => {},
    } as unknown as Parameters<typeof automationStorageCharge>[0]);
    await job({
      day,
      jobInfo: { jobId: 1, reservationId: 1 },
    } as unknown as Parameters<typeof job>[0]);
  }

  // Runs the daily charge job with every query that contains `sql` failing.
  async function chargeJobFailingOn(sql: string, day: string) {
    let failing = new Proxy(dbAdapter, {
      get(target, property) {
        if (property === 'execute') {
          return async (...args: Parameters<PgAdapter['execute']>) => {
            if (args[0].includes(sql)) {
              throw new Error(`refused a query of ${sql}`);
            }
            return await target.execute(...args);
          };
        }
        let value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await chargeJob(day, failing);
  }

  test('traffic is charged by a job that fails to measure storage', async function (assert) {
    await counted('2026-11-10', PAYER, 1);
    await assert.rejects(
      chargeJobFailingOn('switched_on_at', '2026-11-10'),
      /refused a query of switched_on_at/,
    );
    assert.deepEqual(await ledger(), [
      ['2026-11-10', PAYER, AUTOMATION, Math.ceil(creditsPerGb())],
    ]);
  });

  test('a job the queue released stops measuring storage', async function (assert) {
    await dbAdapter.execute(
      `UPDATE automations SET switched_on_at = '2026-11-10T08:00:00Z'`,
    );
    releaseJob(1);
    try {
      await assert.rejects(
        chargeJob('2026-11-10'),
        (error: unknown) => error instanceof JobReleasedError,
      );
    } finally {
      forgetReleasedJob(1);
    }
    assert.deepEqual(
      await dbAdapter.execute(`SELECT day FROM automation_storage_days`),
      [],
    );
  });

  test('storage is measured by a job that fails to charge traffic', async function (assert) {
    await dbAdapter.execute(
      `UPDATE automations SET switched_on_at = '2026-11-10T08:00:00Z'`,
    );
    await assert.rejects(
      chargeJobFailingOn('automation_file_traffic_days', '2026-11-10'),
      /refused a query of automation_file_traffic_days/,
    );
    assert.deepEqual(
      await dbAdapter.execute(
        `SELECT automation_id, to_char(day, 'YYYY-MM-DD') AS day
         FROM automation_storage_days ORDER BY automation_id`,
      ),
      [AUTOMATION, OTHER].map((automation_id) => ({
        automation_id,
        day: '2026-11-10',
      })),
    );
  });
});
