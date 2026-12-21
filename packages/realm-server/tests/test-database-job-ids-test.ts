import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createTestPgAdapter,
  JOB_IDS_PER_TEST_DATABASE,
  prepareTestDB,
  TEST_DATABASE_JOB_ID_BASE,
} from './helpers/index.ts';

// The test process shares one prerender server, whose tab keeps state keyed
// by job id, across every test database it creates. So a job id one test
// database hands out must never be one another database in the process hands
// out too, as in a deployment, where one database hands out every id.
module(basename(import.meta.filename), function (hooks) {
  let adapters: PgAdapter[] = [];

  hooks.afterEach(async function () {
    for (let adapter of adapters) {
      await closeTestPgAdapter(adapter);
    }
    adapters = [];
  });

  async function newDatabaseJobId(): Promise<number> {
    prepareTestDB();
    let adapter = await createTestPgAdapter();
    adapters.push(adapter);
    let [{ id }] = (await adapter.execute(
      `INSERT INTO jobs (job_type, args, status, timeout)
       VALUES ('logJob', '{}'::jsonb, 'unfulfilled', 1) RETURNING id`,
    )) as unknown as { id: number }[];
    return Number(id);
  }

  test('each test database hands out job ids no earlier test database hands out', async function (assert) {
    let first = await newDatabaseJobId();
    let second = await newDatabaseJobId();

    assert.true(
      first > TEST_DATABASE_JOB_ID_BASE,
      `the first database's job id ${first} is above the ids a test may give a pass with no jobs row`,
    );
    assert.true(
      second >= first + JOB_IDS_PER_TEST_DATABASE,
      `the second database's job id ${second} is past the first database's range, which starts below ${first}`,
    );
  });
});
