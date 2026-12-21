import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import * as bxl from '@cardstack/bxl';
import { isBxlTransformError } from '@cardstack/bxl/transform';
import {
  compileGrantExpression,
  settleTraffic,
  type GrantExpressionParser,
} from '@cardstack/runtime-common/card-operations/grant-expressions';
import {
  requestBxl,
  setRequestBxlRunner,
} from '@cardstack/runtime-common/card-operations/request-bxl';

import { RequestBxlPool } from '../lib/request-bxl-pool.ts';

// A program that the `policy` profile accepts and that backtracks
// catastrophically on a run of `a`s followed by a `b`: each added `a` doubles
// the work, and no BXL runtime limit interrupts a single match. It
// reads the value from its input, so one program serves every length.
const RUNAWAY = '.name | gsub("^(a+)+$"; "x") == "x"';
const RUNAWAY_INPUT = { name: 'a'.repeat(40) + 'b' };

// Thirty strings of forty million characters: about 2.4 GB of string data,
// which no thread heap in this pool holds.
const ALLOCATES = '[range(0;30)] | map("x" * 40000000) | length';

function failure(e: unknown): string {
  if (isBxlTransformError(e)) {
    return `${e.name} (${e.phase}): ${e.message}`;
  }
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

module(basename(import.meta.filename), function (hooks) {
  let pool: RequestBxlPool;
  let tenant: string | undefined;

  hooks.beforeEach(function () {
    tenant = undefined;
    pool = new RequestBxlPool({
      threads: 2,
      timeBudgetMs: 300,
      heapLimitMb: 64,
      tenantOf: () => tenant,
    });
  });

  hooks.afterEach(async function () {
    await pool.close();
  });

  test('a program answers as it would inline', async function (assert) {
    assert.strictEqual(
      await pool.runTransform(
        '.a + params("b")',
        { a: 2 },
        {
          params: { b: 3 },
        },
      ),
      5,
    );
    let program = await pool.prepareTransform('.name | ascii_upcase');
    assert.strictEqual(await program.run({ name: 'ada' }), 'ADA');
    await assert.rejects(
      pool.runTransform('.a +', {}, {}),
      (e: unknown) => isBxlTransformError(e) && e.phase !== 'evaluate',
      "a program that doesn't parse fails as BXL's own error",
    );
  });

  test('a program past its time budget fails as the program, and the calling thread keeps serving', async function (assert) {
    let started = performance.now();
    let runaway = pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {});
    // A timer on this thread fires on time while the program runs.
    let lateBy = await new Promise<number>((resolve) => {
      let due = performance.now() + 20;
      setTimeout(() => resolve(performance.now() - due), 20);
    });
    assert.ok(lateBy < 100, `a timer fired ${Math.round(lateBy)} ms late`);
    let error = await runaway.then(
      () => undefined,
      (e: unknown) => e,
    );
    let elapsed = performance.now() - started;
    assert.strictEqual(
      failure(error).split(':')[0],
      'BxlTransformError (evaluate)',
      `fails as an evaluation failure: ${failure(error)}`,
    );
    assert.true(
      /time budget of 300 ms/.test((error as Error).message),
      'names the budget it ran out of',
    );
    assert.ok(
      elapsed < 2_000,
      `stopped near its budget, not when the match ends (${Math.round(elapsed)} ms)`,
    );
    assert.strictEqual(
      await pool.runTransform('.n * 2', { n: 21 }, {}),
      42,
      'the pool answers the next program',
    );
    assert.strictEqual(pool.stats().overBudget['bxl-time-budget'], 1);
  });

  test('a program past its memory budget fails as the program, and the pool keeps answering', async function (assert) {
    let error = await pool.runTransform(ALLOCATES, null, {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.strictEqual(
      failure(error).split(':')[0],
      'BxlTransformError (evaluate)',
      `fails as an evaluation failure: ${failure(error)}`,
    );
    assert.true(
      /memory budget of 64 MB/.test((error as Error).message),
      'names the budget it ran out of',
    );
    assert.strictEqual(await pool.runTransform('.n + 1', { n: 1 }, {}), 2);
    assert.strictEqual(pool.stats().overBudget['bxl-memory-budget'], 1);
  });

  test("one tenant's runaway programs leave a thread for another tenant", async function (assert) {
    // Both threads started, so the wait below measures the queue alone.
    await Promise.all([
      pool.runTransform('1', null, {}),
      pool.runTransform('1', null, {}),
    ]);
    assert.strictEqual(pool.stats().threads, 2);
    tenant = 'https://realm-a.example/';
    let runaways = [
      pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}).catch((e) => e),
      pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}).catch((e) => e),
    ];
    tenant = 'https://realm-b.example/';
    let started = performance.now();
    assert.strictEqual(
      await pool.runTransform('.n', { n: 7 }, {}),
      7,
      "the other tenant's program is answered",
    );
    let waited = performance.now() - started;
    assert.ok(
      waited < 250,
      `before the first runaway's budget ran out (${Math.round(waited)} ms)`,
    );
    for (let error of await Promise.all(runaways)) {
      assert.ok(
        isBxlTransformError(error),
        `each runaway fails on its own budget: ${failure(error)}`,
      );
    }
  });

  test('a grant expression that runs past its budget settles as one that failed', async function (assert) {
    let compiled = compileGrantExpression(
      bxl as unknown as GrantExpressionParser,
      'blocklist',
      'realmConfig("blocked") | if test("^(a+)+$") then "192.0.2.1" else "" end',
    );
    if ('problem' in compiled) {
      throw new Error(`fixture does not compile: ${compiled.problem}`);
    }
    let previous = requestBxl();
    setRequestBxlRunner(pool);
    try {
      let traffic = await settleTraffic(
        { blocklist: compiled },
        { realmConfig: { blocked: 'a'.repeat(40) + 'b' } },
        { requests: 300, windowSeconds: 60 },
      );
      assert.deepEqual(
        traffic.blocklist,
        { ranges: [], invalid: [], failed: 'BxlTransformError (evaluate)' },
        'the blocklist settles as an expression that failed',
      );
    } finally {
      setRequestBxlRunner(previous);
    }
  });
});
