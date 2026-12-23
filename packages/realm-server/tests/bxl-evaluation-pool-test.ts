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

// BXL stops a runaway formula itself (ADR 064 §1.4), so the tests of the
// pool's own budgets switch BXL's limits off, and these formulas run until
// the pool stops them.
const UNMETERED = {
  maxSteps: Infinity,
  maxMillis: Infinity,
  maxAllocation: Infinity,
};
// Runs for longer than any test, in about 20 MB of heap, well under the
// pool's memory budget.
const RUNAWAY_LOOP = 'any(range(1e18); . < 0)';
// Doubles an array 40 times in 40 steps, asking for terabytes.
const RUNAWAY_ALLOCATION = 'reduce range(0; 40) as $i ([0]; . + .) | length';
// Doubles a string to 134 million characters, then makes an array of them.
const RUNAWAY_EXPLODE =
  'reduce range(0; 27) as $i ("a"; . + .) | explode | length';

const AUTHOR_ID = 'https://example.test/realm/Author/ada';
const EDITOR_ID = 'https://example.test/realm/Author/grace';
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
    editor: { type: 'linksTo' },
    title: { type: 'contains' },
  };
  for (let [name, source] of Object.entries(fields)) {
    defs[name] = { type: 'contains', computed: { mode: 'jq', source } };
  }
  return {
    id,
    type: { displayName: 'Post', fields: defs },
    fields: { author: AUTHOR_ID, editor: EDITOR_ID, title: 'Engines' },
  };
}

const authors: Record<string, string> = {
  [AUTHOR_ID]: 'Ada',
  [EDITOR_ID]: 'Grace',
};

// Reads each author after `delayMs`. A read of an id in `failing` rejects
// after its own delay instead.
function reader(
  delayMs = 0,
  failing: Record<string, number> = {},
): LinkedCardReader & { reads: string[] } {
  let reads: string[] = [];
  return {
    reads,
    async read(id): Promise<LinkedCardRead> {
      reads.push(id);
      await new Promise((r) => setTimeout(r, failing[id] ?? delayMs));
      if (id in failing) {
        throw new Error('the database went away');
      }
      return id in authors
        ? { status: 'found', type: authorType, fields: { name: authors[id] } }
        : { status: 'not-found' };
    },
  };
}

function blockThisThread(ms: number) {
  let until = Date.now() + ms;
  while (Date.now() < until) {
    // a synchronous stall, such as a long JSON parse in the worker
  }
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
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 300,
      runtimeLimits: UNMETERED,
    });
    let pass = pool.beginPass(reader());
    let evaluation = await pass.evaluateCard({
      card: card({ stuck: RUNAWAY_LOOP }, STUCK_ID),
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

  // These run at the default heap limit, where V8's own limit aborts the whole
  // process for both formulas instead of ending the thread.
  for (let [name, source] of Object.entries({
    'an array that keeps doubling': RUNAWAY_ALLOCATION,
    'a huge string turned into an array': RUNAWAY_EXPLODE,
  })) {
    test(`${name} fails its card with bxl-memory-budget`, async function (assert) {
      pool = new BxlEvaluationPool({
        threads: 1,
        timeBudgetMs: 30_000,
        runtimeLimits: UNMETERED,
      });
      let pass = pool.beginPass(reader());
      let evaluation = await pass.evaluateCard({
        card: card({ huge: source }, HUGE_ID),
        fields: ['huge'],
        definition: 'https://example.test/realm/post/Huge',
      });
      assert.strictEqual(outcome(evaluation), 'bxl-memory-budget');
      assert.strictEqual(
        pool.stats().restarts,
        2,
        'the card is tried once more on a fresh thread, and both are replaced',
      );
    });
  }

  test('garbage a formula leaves behind does not count as going over the memory budget', async function (assert) {
    // Appending copies the list each step, which can take longer than BXL's
    // default time limit on a thread that just started.
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 30_000,
      runtimeLimits: { maxMillis: 30_000 },
    });
    let pass = pool.beginPass(reader());
    // Holds one list of 6,000 numbers, and drops a copy of it at every step.
    let evaluation = await pass.evaluateCard({
      card: card({
        count: 'reduce range(0; 6000) as $i ([]; . + [$i]) | length',
      }),
      fields: ['count'],
      definition: 'https://example.test/realm/post/Post',
    });
    assert.deepEqual(evaluated(evaluation), { count: 6000 });
  });

  test('the pool recovers: a runaway card fails alone, and later cards evaluate', async function (assert) {
    // The allocation spends a few hundred milliseconds collecting garbage
    // before it reaches the heap limit on a busy runner, so the time budget
    // leaves it room to fail on memory, not time.
    pool = new BxlEvaluationPool({
      threads: 2,
      timeBudgetMs: 2_000,
      runtimeLimits: UNMETERED,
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
        card: card({ stuck: RUNAWAY_LOOP }, STUCK_ID),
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
    assert.strictEqual(stats.restarts, 3, 'one for time, two for memory');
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

  test('a stall on the worker thread is not charged to the card', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 300 });
    let pass = pool.beginPass(reader());
    let post = (n: number) =>
      pass.evaluateCard({
        card: card(
          { shout: '.title | ascii_upcase' },
          `https://example.test/realm/Post/${n}`,
        ),
        fields: ['shout'],
        definition: 'https://example.test/realm/post/Post',
      });
    await post(1);
    // The thread is ready, so this card starts now, finishes in a
    // millisecond, and its result waits behind a stall twice the budget.
    let evaluation = post(2);
    // Blocking from the check phase means the timers phase runs before the
    // poll phase that delivers the card's result.
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        blockThisThread(600);
        resolve();
      }),
    );
    assert.deepEqual(evaluated(await evaluation), { shout: 'ENGINES' });
    assert.strictEqual(pool.stats().restarts, 0);
  });

  test('a read that fails a card leaves the next card reading the same link unharmed', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 300 });
    // The author's read fails first while the editor's is still in flight.
    let pass = pool.beginPass(reader(150, { [AUTHOR_ID]: 10 }));
    await assert.rejects(
      pass.evaluateCard({
        card: card({ names: '[.author.name, .editor.name]' }),
        fields: ['names'],
        definition: 'https://example.test/realm/post/Post',
      }),
      /the database went away/,
    );
    let evaluation = await pass.evaluateCard({
      card: card(
        { editorName: '.editor.name' },
        'https://example.test/realm/Post/2',
      ),
      fields: ['editorName'],
      definition: 'https://example.test/realm/post/Post',
    });
    assert.deepEqual(evaluated(evaluation), { editorName: 'Grace' });
  });

  test('closing the pool fails the cards running and queued, and stops its threads', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 30_000,
      runtimeLimits: UNMETERED,
    });
    let pass = pool.beginPass(reader());
    let running = pass.evaluateCard({
      card: card({ stuck: RUNAWAY_LOOP }, STUCK_ID),
      fields: ['stuck'],
      definition: 'https://example.test/realm/post/Stuck',
    });
    let queued = pass.evaluateCard({
      card: card({ shout: '.title | ascii_upcase' }),
      fields: ['shout'],
      definition: 'https://example.test/realm/post/Post',
    });
    while (pool.stats().busyThreads === 0) {
      await new Promise((r) => setTimeout(r, 10));
    }
    let rejections = Promise.all([
      assert.rejects(running, /pool is closed/),
      assert.rejects(queued, /pool is closed/),
    ]);
    await pool.close();
    await rejections;
    assert.strictEqual(pool.stats().threads, 0);
  });

  test('a value nested too deep to send back fails only its field', async function (assert) {
    pool = new BxlEvaluationPool({ threads: 1, timeBudgetMs: 1_000 });
    let pass = pool.beginPass(reader());
    let evaluation = await pass.evaluateCard({
      card: card({
        nested: 'reduce range(0; 4000) as $i (0; [.])',
        shout: '.title | ascii_upcase',
      }),
      fields: ['nested', 'shout'],
      definition: 'https://example.test/realm/post/Post',
    });
    assert.strictEqual(outcome(evaluation), 'evaluated');
    let fields = evaluation.status === 'evaluated' ? evaluation.fields : {};
    assert.strictEqual(fields.nested?.value, null);
    assert.strictEqual(fields.nested?.reason, 'evaluation-error');
    assert.strictEqual(fields.shout?.value, 'ENGINES');
    assert.strictEqual(pool.stats().restarts, 0);
  });

  test('an ordinary card survives a pass whose memo fills the heap', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 5_000,
    });
    // Each card links its own 200 KB target, which the thread's memo for the
    // pass keeps, so the memo outgrows the heap every few hundred cards.
    let blob = 'x'.repeat(200_000);
    let pass = pool.beginPass({
      async read(id) {
        return {
          status: 'found',
          type: {
            fields: {
              name: { type: 'contains' },
              blob: { type: 'contains' },
            },
          },
          fields: { name: id, blob: blob + id },
        };
      },
    });
    let outcomes = new Set<string>();
    for (let i = 0; i < 1_000; i++) {
      let evaluation = await pass.evaluateCard({
        card: {
          id: `https://example.test/realm/Post/${i}`,
          type: {
            fields: {
              target: { type: 'linksTo' },
              targetName: {
                type: 'contains',
                computed: { mode: 'jq', source: '.target.name' },
              },
            },
          },
          fields: { target: `https://example.test/realm/Blob/${i}` },
        },
        fields: ['targetName'],
        definition: 'https://example.test/realm/post/Post',
      });
      outcomes.add(outcome(evaluation));
    }
    assert.deepEqual([...outcomes], ['evaluated']);
    assert.ok(
      pool.stats().restarts > 0,
      `the memo filled a thread's heap (${pool.stats().restarts} restarts)`,
    );
    assert.deepEqual(pool.stats().overBudget, []);
  });

  test('a card retried for memory waits for a fresh thread, not an older idle one', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 2,
      timeBudgetMs: 30_000,
      runtimeLimits: UNMETERED,
    });
    // Each read takes longer than a thread takes to start, so the two
    // warm-up cards land on different threads, and each thread's memo for
    // the pass holds the author.
    let links = reader(300);
    let pass = pool.beginPass(links);
    let warm = (n: number) =>
      pass.evaluateCard({
        card: card(
          { byline: '.author.name' },
          `https://example.test/realm/Post/${n}`,
        ),
        fields: ['byline'],
        definition: 'https://example.test/realm/post/Post',
      });
    await Promise.all([warm(1), warm(2)]);
    assert.strictEqual(links.reads.length, 2, 'each thread read the author');

    // Allocates only once the author has been read. On a thread whose memo
    // holds the author it runs out of memory with no read; on a fresh thread
    // it reads the author first.
    let evaluation = await pass.evaluateCard({
      card: card(
        {
          huge: `if .author.name == null then null else (${RUNAWAY_ALLOCATION}) end`,
        },
        HUGE_ID,
      ),
      fields: ['huge'],
      definition: 'https://example.test/realm/post/Huge',
    });
    assert.strictEqual(outcome(evaluation), 'bxl-memory-budget');
    assert.strictEqual(
      links.reads.length,
      3,
      'the retry ran on a fresh thread, which read the author again',
    );
  });

  test('reports queue wait, busy threads and over-budget cards by definition', async function (assert) {
    pool = new BxlEvaluationPool({
      threads: 1,
      timeBudgetMs: 300,
      runtimeLimits: UNMETERED,
    });
    let pass = pool.beginPass(reader());
    let lines = await logLinesDuring([NODE_INDEX_CHANNEL], async () => {
      // One thread, three cards: the second and third wait behind the
      // runaway card's whole budget.
      let results = await Promise.all([
        pass.evaluateCard({
          card: card({ stuck: RUNAWAY_LOOP }, STUCK_ID),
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
