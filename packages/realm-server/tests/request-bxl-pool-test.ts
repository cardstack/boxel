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
  RequestBxlFault,
  requestBxl,
  setRequestBxlRunner,
} from '@cardstack/runtime-common/card-operations/request-bxl';

import {
  REQUEST_BXL_HEAP_LIMIT_MB,
  RequestBxlPool,
} from '../lib/request-bxl-pool.ts';

// A program that the `policy` profile accepts and that backtracks
// catastrophically on a run of `a`s followed by a `b`: each added `a` doubles
// the work, and no BXL runtime limit interrupts a single match. It
// reads the value from its input, so one program serves every length.
const RUNAWAY = '.name | gsub("^(a+)+$"; "x") == "x"';
const RUNAWAY_INPUT = { name: 'a'.repeat(40) + 'b' };

// Programs that each build far more than a thread's heap holds, each through
// a different builtin.
const ALLOCATES = [
  '[range(0;30)] | map("x" * 40000000) | length',
  '[range(0;30)] | map("x" * 4000000 | explode) | length',
  '[range(0;30)] | map("xy" * 4000000 | split("")) | length',
];

const REALM_A = 'https://realm-a.example/';
const REALM_B = 'https://realm-b.example/';

function failure(e: unknown): string {
  if (isBxlTransformError(e)) {
    return `${e.name} (${e.phase}): ${e.message}`;
  }
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

module(basename(import.meta.filename), function (hooks) {
  let pool: RequestBxlPool;

  hooks.beforeEach(function () {
    pool = new RequestBxlPool({
      processes: 2,
      timeBudgetMs: 300,
      heapLimitMb: 64,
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
        { params: { b: 3 } },
        REALM_A,
      ),
      5,
    );
    let program = await pool.prepareTransform('.name | ascii_upcase', REALM_A);
    assert.strictEqual(await program.run({ name: 'ada' }, {}, REALM_A), 'ADA');
    await assert.rejects(
      pool.runTransform('.a +', {}, {}, REALM_A),
      (e: unknown) => isBxlTransformError(e) && e.phase !== 'evaluate',
      "a program that doesn't parse fails as BXL's own error",
    );
  });

  test('a program past its time budget fails as the program, and the calling thread keeps serving', async function (assert) {
    let started = performance.now();
    let runaway = pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}, REALM_A);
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
      await pool.runTransform('.n * 2', { n: 21 }, {}, REALM_A),
      42,
      'the pool answers the next program',
    );
    assert.strictEqual(pool.stats().overBudget['bxl-time-budget'], 1);
  });

  test('a program past its memory budget fails as the program, and neither the pool nor this process goes down', async function (assert) {
    // Time enough that only the memory budget can stop them, at the heap
    // limit the realm server runs with.
    await pool.close();
    pool = new RequestBxlPool({ processes: 1, timeBudgetMs: 30_000 });
    for (let program of ALLOCATES) {
      // A process that has already run a program, which is the one whose
      // overshoot aborts it rather than only its thread.
      assert.strictEqual(
        await pool.runTransform('.n + 1', { n: 1 }, {}, REALM_A),
        2,
      );
      let error = await pool.runTransform(program, null, {}, REALM_A).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.strictEqual(
        failure(error).split(':')[0],
        'BxlTransformError (evaluate)',
        `fails as an evaluation failure: ${failure(error)}`,
      );
      assert.true(
        new RegExp(`memory budget of ${REQUEST_BXL_HEAP_LIMIT_MB} MB`).test(
          (error as Error).message,
        ),
        'names the budget it ran out of',
      );
    }
    assert.strictEqual(
      await pool.runTransform('.n + 1', { n: 1 }, {}, REALM_A),
      2,
      'the pool answers the next program',
    );
    assert.strictEqual(
      pool.stats().overBudget['bxl-memory-budget'],
      ALLOCATES.length,
    );
  });

  test("one realm's runaway programs leave a thread for another realm", async function (assert) {
    // Both threads started, so the wait below measures the queue alone.
    await Promise.all([
      pool.runTransform('1', null, {}, REALM_A),
      pool.runTransform('1', null, {}, REALM_B),
    ]);
    assert.strictEqual(pool.stats().processes, 2);
    let runaways = [
      pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}, REALM_A).catch((e) => e),
      pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}, REALM_A).catch((e) => e),
    ];
    let started = performance.now();
    assert.strictEqual(
      await pool.runTransform('.n', { n: 7 }, {}, REALM_B),
      7,
      "the other realm's program is answered",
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
        { realmURL: REALM_A, realmConfig: { blocked: 'a'.repeat(40) + 'b' } },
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

  test("a stall of the calling thread isn't charged to a program that already answered", async function (assert) {
    // Started, so the program runs as soon as it is sent.
    await pool.runTransform('1', null, {}, REALM_A);
    let answer = pool.runTransform('.n * 2', { n: 21 }, {}, REALM_A);
    // Hold this thread past the budget while the program answers on its own.
    let until = Date.now() + 500;
    while (Date.now() < until) {
      // spin
    }
    assert.strictEqual(await answer, 42);
    assert.strictEqual(pool.stats().overBudget['bxl-time-budget'], 0);
    assert.strictEqual(pool.stats().restarts, 0);
  });

  test("a thread that can't start fails the programs waiting for it, and isn't restarted in a loop", async function (assert) {
    // A heap too small to load BXL in.
    let starved = new RequestBxlPool({ processes: 1, heapLimitMb: 6 });
    try {
      let error = await starved.runTransform('1', null, {}, REALM_A).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.true(
        error instanceof RequestBxlFault,
        `fails as the runner's own fault: ${failure(error)}`,
      );
      assert.strictEqual(starved.stats().processes, 0, 'no process is left');
      assert.strictEqual(starved.stats().restarts, 0, 'nothing restarted it');
      let again = await starved.runTransform('1', null, {}, REALM_A).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.true(
        again instanceof RequestBxlFault,
        'a program queued right after fails without another start',
      );
    } finally {
      await starved.close();
    }
  });

  test("realms take turns, so two realms' runaway backlogs leave a third waiting about one budget", async function (assert) {
    await Promise.all([
      pool.runTransform('1', null, {}, REALM_A),
      pool.runTransform('1', null, {}, REALM_B),
    ]);
    let runaways = [];
    for (let realm of [REALM_A, REALM_B]) {
      for (let i = 0; i < 4; i++) {
        runaways.push(
          pool.runTransform(RUNAWAY, RUNAWAY_INPUT, {}, realm).catch((e) => e),
        );
      }
    }
    let started = performance.now();
    assert.strictEqual(
      await pool.runTransform('.n', { n: 7 }, {}, 'https://realm-c.example/'),
      7,
    );
    let waited = performance.now() - started;
    // Behind eight queued runaways first-in, first-out, it would wait four
    // budgets; taking turns, it runs when the first budget runs out.
    assert.ok(
      waited < 600,
      `answered after about one budget (${Math.round(waited)} ms)`,
    );
    await Promise.all(runaways);
  });

  test("a grant expression the runner can't run is the server's failure, not the expression's", async function (assert) {
    let compiled = compileGrantExpression(
      bxl as unknown as GrantExpressionParser,
      'blocklist',
      '"192.0.2.1"',
    );
    if ('problem' in compiled) {
      throw new Error(`fixture does not compile: ${compiled.problem}`);
    }
    let previous = requestBxl();
    await pool.close();
    setRequestBxlRunner(pool);
    try {
      await assert.rejects(
        settleTraffic(
          { blocklist: compiled },
          { realmURL: REALM_A },
          { requests: 300, windowSeconds: 60 },
        ),
        (e: unknown) => e instanceof RequestBxlFault,
      );
    } finally {
      setRequestBxlRunner(previous);
    }
  });
});
