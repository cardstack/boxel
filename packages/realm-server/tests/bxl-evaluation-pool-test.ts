import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import type {
  LinkedCard,
  LinkedCardRead,
  LinkedCardReader,
  LinkedFields,
} from '@cardstack/bxl';
import type { BxlCardEvaluation } from '@cardstack/runtime-common/bxl-evaluator';

import {
  BxlEvaluationPool,
  NODE_INDEX_CHANNEL,
} from '../lib/bxl-evaluation-pool.ts';
import { logLinesDuring } from './helpers/log-capture.ts';

// Catastrophic backtracking: regular expressions aren't metered by BXL's step
// limit, and each extra `a` doubles the work, so this runs for minutes unless
// something stops the thread.
const RUNAWAY_REGEX = '"' + 'a'.repeat(34) + '!" | test("^(a+)+$")';
// Doubles an array 40 times in 40 steps, far under BXL's step limit, asking
// for terabytes long before anything measures the output.
const RUNAWAY_ALLOCATION = 'reduce range(0; 40) as $i ([0]; . + .) | length';

const AUTHOR_ID = 'https://example.test/realm/Author/ada';
const STUCK_ID = 'https://example.test/realm/Stuck/1';
const HUGE_ID = 'https://example.test/realm/Huge/1';

const authorType = {
  displayName: 'Author',
  fields: {
    name: { type: 'contains' },
  } as LinkedFields,
};

function card(
  fields: Record<string, string>,
  id = 'https://example.test/realm/Post/1',
): LinkedCard {
  let defs: LinkedFields = {
    author: { type: 'linksTo' },
    title: { type: 'contains' },
  };
  for (let [name, source] of Object.entries(fields)) {
    defs[name] = { type: 'contains', computed: { mode: 'jq', source } };
  }
  return {
    id,
    type: { displayName: 'Post', fields: defs },
    fields: { author: AUTHOR_ID, title: 'Engines' },
  };
}

function reader(delayMs = 0): LinkedCardReader & { reads: string[] } {
  let reads: string[] = [];
  return {
    reads,
    async read(id): Promise<LinkedCardRead> {
      reads.push(id);
      await new Promise((r) => setTimeout(r, delayMs));
      return id === AUTHOR_ID
        ? { status: 'found', type: authorType, fields: { name: 'Ada' } }
        : { status: 'not-found' };
    },
  };
}

// The reason a card went over budget, or its status when it didn't.
function outcome(evaluation: BxlCardEvaluation) {
  return evaluation.status === 'over-budget'
    ? evaluation.reason
    : evaluation.status;
}

function evaluated(evaluation: BxlCardEvaluation) {
  if (evaluation.status !== 'evaluated') {
    throw new Error(
      `expected an evaluation, got ${JSON.stringify(evaluation)}`,
    );
  }
  return Object.fromEntries(
    Object.entries(evaluation.fields).map(([k, v]) => [k, v.value]),
  );
}

module(basename(import.meta.filename), function (hooks) {
  let pool: BxlEvaluationPool;

  hooks.afterEach(async function () {
    await pool?.close();
  });

  test('evaluates a card in a thread, reading links through the caller', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 200 });
    // Each read takes longer than the whole time budget: waiting on the
    // reader isn't computing, so it must not count.
    let links = reader(300);
    let pass = pool.beginPass(links);
    let evaluation = await pass.evaluateCard({
      card: card({
        byline: '.title + " by " + .author.name',
        shout: '.title | ascii_upcase',
      }),
      fields: ['byline', 'shout'],
      definition: 'https://example.test/realm/post/Post',
    });
    assert.deepEqual(evaluated(evaluation), {
      byline: 'Engines by Ada',
      shout: 'ENGINES',
    });
    assert.deepEqual(
      evaluation.status === 'evaluated'
        ? evaluation.fields.byline.cardsRead
        : undefined,
      [AUTHOR_ID],
    );
    assert.deepEqual(links.reads, [AUTHOR_ID]);
    assert.ok(
      evaluation.timings.evaluationMs >= 300,
      `the evaluation includes the read (${evaluation.timings.evaluationMs} ms)`,
    );

    // The pass's memo lives in the thread: a second card reading the same
    // author doesn't read it again.
    await pass.evaluateCard({
      card: card(
        { byline: '.author.name' },
        'https://example.test/realm/Post/2',
      ),
      fields: ['byline'],
      definition: 'https://example.test/realm/post/Post',
    });
    assert.deepEqual(links.reads, [AUTHOR_ID]);
    pass.close();
  });

  test('a formula that never ends fails its card with bxl-time-budget', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 300 });
    let pass = pool.beginPass(reader());
    let evaluation = await pass.evaluateCard({
      card: card({ stuck: RUNAWAY_REGEX }, STUCK_ID),
      fields: ['stuck'],
      definition: 'https://example.test/realm/post/Stuck',
    });
    assert.strictEqual(outcome(evaluation), 'bxl-time-budget');
    assert.ok(
      evaluation.timings.evaluationMs >= 300,
      `ran for the budget (${evaluation.timings.evaluationMs} ms)`,
    );
    assert.ok(
      evaluation.timings.evaluationMs < 5_000,
      `stopped at the budget (${evaluation.timings.evaluationMs} ms)`,
    );
    assert.strictEqual(
      pool.stats().restarts,
      1,
      'the stuck thread is replaced',
    );
  });

  test('an allocation past the heap limit fails its card with bxl-memory-budget', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 30_000,
      heapLimitMb: 64,
    });
    let pass = pool.beginPass(reader());
    let evaluation = await pass.evaluateCard({
      card: card({ huge: RUNAWAY_ALLOCATION }, HUGE_ID),
      fields: ['huge'],
      definition: 'https://example.test/realm/post/Huge',
    });
    assert.strictEqual(outcome(evaluation), 'bxl-memory-budget');
    assert.strictEqual(pool.stats().restarts, 1, 'the dead thread is replaced');
  });

  test('the pool recovers: a runaway card fails alone, and later cards evaluate', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 2,
      timeBudgetMs: 300,
      heapLimitMb: 64,
    });
    let pass = pool.beginPass(reader());
    let normal = (n: number) =>
      pass.evaluateCard({
        card: card(
          { byline: '.title + " by " + .author.name' },
          `https://example.test/realm/Post/${n}`,
        ),
        fields: ['byline'],
        definition: 'https://example.test/realm/post/Post',
      });

    // Each runaway card runs beside a normal one, which the other thread
    // finishes whatever happens to the runaway card's thread.
    let [stuck, beside1] = await Promise.all([
      pass.evaluateCard({
        card: card({ stuck: RUNAWAY_REGEX }, STUCK_ID),
        fields: ['stuck'],
        definition: 'https://example.test/realm/post/Stuck',
      }),
      normal(1),
    ]);
    let [huge, beside2] = await Promise.all([
      pass.evaluateCard({
        card: card({ huge: RUNAWAY_ALLOCATION }, HUGE_ID),
        fields: ['huge'],
        definition: 'https://example.test/realm/post/Huge',
      }),
      normal(2),
    ]);
    assert.strictEqual(outcome(stuck), 'bxl-time-budget');
    assert.strictEqual(outcome(huge), 'bxl-memory-budget');
    assert.deepEqual(evaluated(beside1), { byline: 'Engines by Ada' });
    assert.deepEqual(evaluated(beside2), { byline: 'Engines by Ada' });

    // Both replacement threads take work.
    let after = await Promise.all([normal(3), normal(4), normal(5), normal(6)]);
    for (let evaluation of after) {
      assert.deepEqual(evaluated(evaluation), { byline: 'Engines by Ada' });
    }
    let stats = pool.stats();
    assert.strictEqual(stats.restarts, 2);
    assert.strictEqual(stats.threads, 2, 'the pool is back to its size');
    assert.strictEqual(stats.busyThreads, 0);
    assert.strictEqual(stats.evaluations, 8);
    assert.deepEqual(
      stats.overBudget.sort((a, b) => a.reason.localeCompare(b.reason)),
      [
        {
          definition: 'https://example.test/realm/post/Huge',
          reason: 'bxl-memory-budget',
          count: 1,
        },
        {
          definition: 'https://example.test/realm/post/Stuck',
          reason: 'bxl-time-budget',
          count: 1,
        },
      ],
    );
  });

  test('reports queue wait, busy threads and over-budget cards by definition', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 300 });
    let pass = pool.beginPass(reader());
    let lines = await logLinesDuring([NODE_INDEX_CHANNEL], async () => {
      // One thread, three cards: the second and third wait behind the
      // runaway card's whole budget.
      let results = await Promise.all([
        pass.evaluateCard({
          card: card({ stuck: RUNAWAY_REGEX }, STUCK_ID),
          fields: ['stuck'],
          definition: 'https://example.test/realm/post/Stuck',
        }),
        ...[1, 2].map((n) =>
          pass.evaluateCard({
            card: card(
              { shout: '.title | ascii_upcase' },
              `https://example.test/realm/Post/${n}`,
            ),
            fields: ['shout'],
            definition: 'https://example.test/realm/post/Post',
          }),
        ),
      ]);
      assert.ok(
        results[1].timings.queueWaitMs >= 300,
        `the second card waited for the first (${results[1].timings.queueWaitMs} ms)`,
      );
      pool.report();
    });
    let events = lines.map((l) => JSON.parse(l.message));
    let overBudget = events.filter((e) => e.event === 'bxl-over-budget');
    assert.strictEqual(overBudget.length, 1);
    assert.strictEqual(overBudget[0].card, STUCK_ID);
    assert.strictEqual(overBudget[0].reason, 'bxl-time-budget');

    let [summary] = events.filter((e) => e.event === 'bxl-pool');
    assert.strictEqual(summary.channel, NODE_INDEX_CHANNEL);
    assert.strictEqual(summary.evaluations, 3);
    assert.strictEqual(summary.restarts, 1);
    assert.strictEqual(summary.busyThreadsMax, 1);
    assert.strictEqual(summary.queuedMax, 3);
    assert.ok(summary.queueWaitMs.max >= 300, 'the longest wait is reported');
    assert.ok(
      summary.busyThreadsMean > 0,
      `busy threads averaged over the window (${summary.busyThreadsMean})`,
    );
    assert.ok(summary.busyThreadsMean <= 1, 'never more than the one thread');
    assert.deepEqual(summary.overBudget, [
      {
        definition: 'https://example.test/realm/post/Stuck',
        reason: 'bxl-time-budget',
        count: 1,
      },
    ]);
  });
});
