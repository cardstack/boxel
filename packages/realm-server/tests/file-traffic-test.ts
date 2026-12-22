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
import {
  createAutomationRun,
  dbAdapterQuerier,
  insertPermissions,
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
import { countFilesFor, recordFileTraffic } from '../lib/file-traffic.ts';
import { createWriteStream } from '../lib/limited-fs.ts';
import { NodeAdapter } from '../node-realm.ts';
import { insertUser, setupDB, testPricing } from './helpers/index.ts';

const REALM_URL = 'http://127.0.0.1:4444/ledger/';
const REALM = ri(REALM_URL);
const AUTOMATION = rri(`${REALM_URL}Automation/import`);
const OTHER = rri(`${REALM_URL}Automation/other`);
const PAYER = '@owner:localhost';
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
      await insertUser(dbAdapter, PAYER, 'cus_traffic', 'owner@test.com');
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
  async function newRun(automationId = AUTOMATION): Promise<string> {
    let run = await createAutomationRun(dbAdapter, {
      automationId,
      realm: REALM,
      trigger: 'daily',
      slot: `slot-${slots++}`,
      actsAs: PAYER,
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
      4 + 4 + 4 + 32,
      'and a small file: a stat, an open and one read',
    );

    let before = (await recorded()).read;
    await countFilesFor(run, async () => {
      let file = await adapter.openFile('large.bin');
      await drain(file!.content as Readable);
    });
    // Streamed 64 KiB at a time, the last read is 8 KiB and metered as 32.
    assert.strictEqual(
      (await recorded()).read - before,
      4 + 4 + 3 * 64 + 32,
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
    assert.strictEqual(counted.read, 4 + 4 + 32);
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

  test('an automation that is switched off has no traffic recorded', async function (assert) {
    let run = await newRun();
    await removeAutomation(
      dbAdapter,
      { automationId: AUTOMATION, user: PAYER },
      options,
    );
    await countFilesFor(run, () => adapter.exists('small.json'));
    assert.strictEqual((await recorded()).read, 0);
  });
});
