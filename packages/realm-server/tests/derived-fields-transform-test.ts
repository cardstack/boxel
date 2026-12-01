import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import { ruleTransforms } from '@cardstack/runtime-common/invalidation/transform';
import type { TransformError } from '../derived-fields/transform-pool.ts';
import {
  TransformPool,
  defaultThreads,
  installTransformPool,
  removeTransformPool,
} from '../derived-fields/transform-pool.ts';
import { inspectTransform } from '../derived-fields/transform-bxl.ts';
import {
  bounded,
  field,
  save,
  setupStack,
  type Stack,
  type World,
  withDerived,
  type DerivedDeclarations,
} from './helpers/derived-fields-stack.ts';

// A rule's transform as the realm server runs it: a BXL program over the
// rows the rule selected, in a worker thread, with limits. The realm, worker,
// index writer and search are the real ones and nothing is injected, so the
// transforms run through the pool the realm server installs.

// A program that never ends on its own, each step of which the evaluator
// counts, so the evaluator's own clock stops it.
const RUNAWAY = '[range(1e12)] | length';
// One regular expression match that takes most of a minute. The evaluator
// cannot count inside it, so only ending the thread stops it.
const STUCK = '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab" | test("(a+)+$")';

const MS_PER_DAY = 86_400_000;
// The day the test began, as the refresh counts days.
const TODAY = Math.floor(Date.now() / MS_PER_DAY);

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);
const boolean = () =>
  field('@cardstack/base/boolean', { serializerName: 'boolean' } as any);

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let compound = (many: boolean) =>
    field(cards, {
      isPrimitive: false,
      type: many ? 'containsMany' : 'contains',
      fieldOrCard: { module: rri(cards), name: 'Compound' },
    });
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: DerivedDeclarations,
  ): Definition => {
    let names = Object.keys(fields);
    return withDerived(
      {
        type: 'card-def',
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
        fieldDefs: Object.fromEntries(
          names.map((n, i) => [`f${i}`, fields[n]]),
        ),
      },
      derived,
    );
  };
  let ofList = { eq: { list: '$this.key' } };
  let rule = (select: string[], transform: string) => ({
    query: { type: 'Item', filter: ofList, select },
    transform: { $bxl: transform },
    lag: 0,
  });
  let byName = {
    Compound: {
      type: 'field-def',
      codeRef: { module: rri(cards), name: 'Compound' },
      displayName: 'Compound',
      fields: {},
      fieldDefs: {},
    } as Definition,
    Item: define('Item', {
      name: string(),
      list: string(),
      amount: number(),
      done: boolean(),
      due: number(),
    }),
    List: define(
      'List',
      {
        key: string(),
        rate: number(),
        total: number(),
        open: number(),
        totals: compound(false),
        top: compound(true),
        scaled: number(),
        recursive: number(),
        looping: number(),
        timed: number(),
        day: number(),
        overdue: number(),
        pastDue: number(),
      },
      {
        total: rule(['amount'], 'map(.amount) | add'),
        open: rule(['done'], '[.[] | select(.done | not)] | length'),
        totals: rule(
          ['amount', 'done'],
          `{
             all: (map(.amount) | add),
             done: (map(select(.done) | .amount) | add),
             largest: (map(.amount) | max)
           }`,
        ),
        top: rule(
          ['name', 'amount'],
          'sort_by(.amount) | reverse | .[:3] | map({name, amount})',
        ),
        scaled: rule(['amount'], 'SUM(map(.amount)) * $this.rate'),
        // Each of these is outside what a transform may be.
        recursive: rule(['amount'], 'def f: f; f'),
        looping: rule(['amount'], 'reduce .[] as $row (0; . + $row.amount)'),
        timed: rule(['amount'], 'now'),
        // The date, read by a transform and by a filter.
        day: rule(['amount'], '$today'),
        overdue: rule(
          ['due'],
          'map(select(.due != null and .due < $today)) | length',
        ),
        pastDue: {
          query: {
            type: 'Item',
            filter: { every: [ofList, { range: { due: { lt: '$today' } } }] },
          },
          lag: 0,
        },
      },
    ),
    // An owner with one field that never finishes and one that does.
    Slow: define(
      'Slow',
      { key: string(), stuck: number(), sum: number() },
      {
        stuck: rule(['amount'], RUNAWAY),
        sum: rule(['amount'], 'map(.amount) | add'),
      },
    ),
  };
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  let item = (
    list: string,
    n: number,
    amount: number,
    done: boolean,
    due?: number,
  ) => [
    `Item/${list}${n}.json`,
    card('Item', { name: `Item ${list}${n}`, list, amount, done, due }),
  ];
  return {
    byName,
    fileSystem: {
      'List/a.json': card('List', { key: 'a', rate: 2 }),
      'List/b.json': card('List', { key: 'b', rate: 3 }),
      'Slow/z.json': card('Slow', { key: 'z' }),
      ...Object.fromEntries([
        item('a', 1, 10, true, TODAY - 1),
        item('a', 2, 20, false, TODAY + 1),
        item('a', 3, 30, true, TODAY + 2),
        item('a', 4, 5, false),
        item('b', 1, 7, false),
        item('z', 1, 1, false),
      ]),
    },
  };
}

interface Watch {
  value: unknown;
  pending: boolean;
  last_error: { message: string } | null;
}

async function watch(stack: Stack, id: string, name: string): Promise<Watch> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, last_error, pending_since IS NOT NULL AS pending
       FROM invalidation_watches
      WHERE realm_url = $1 AND owner_url = $2 AND field = $3`,
    { bind: [stack.realmURL, `${stack.realmURL}${id}.json`, name] },
  )) as unknown as Watch[];
  if (!found) {
    throw new Error(`no watch for ${id}.${name}`);
  }
  return found;
}

// The longest the event loop went without turning while `work` ran, beyond
// the 50 ms a timer asks for.
async function drift(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  let timer = setInterval(() => {
    let now = performance.now();
    worst = Math.max(worst, now - last - 50);
    last = now;
  }, 50);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return worst;
}

module(basename(import.meta.filename), function () {
  module('in a realm', function (hooks) {
    // Before the stack's own hooks, so the realm starts with the pool in place
    // as a realm server's does.
    hooks.before(function () {
      installTransformPool();
    });
    let realmURL = 'http://127.0.0.1:4461/transform/';
    let stack = setupStack(hooks, realmURL, true, world(realmURL));
    hooks.before(async function () {
      await bounded(
        stack.realm.derivedFields.reconcile(),
        'the first reconcile',
      );
    });
    hooks.after(async function () {
      await removeTransformPool();
    });

    let value = (id: string, name: string) =>
      watch(stack, id, name).then((w) => w.value);
    let settle = () =>
      bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
    let item = (id: string, attributes: Record<string, unknown>) =>
      save(stack, `Item/${id}`, { attributes }, { type: 'Item' });

    test('a sum, a count of some rows, an object of three totals and a top three are filled', async function (assert) {
      assert.strictEqual(await value('List/a', 'total'), 65);
      assert.strictEqual(await value('List/a', 'open'), 2);
      assert.deepEqual(await value('List/a', 'totals'), {
        all: 65,
        done: 40,
        largest: 30,
      });
      assert.deepEqual(await value('List/a', 'top'), [
        { name: 'Item a3', amount: 30 },
        { name: 'Item a2', amount: 20 },
        { name: 'Item a1', amount: 10 },
      ]);
      assert.strictEqual(await value('List/b', 'total'), 7);

      await item('a4', { amount: 50, done: true });
      await settle();
      assert.strictEqual(await value('List/a', 'total'), 110);
      assert.strictEqual(await value('List/a', 'open'), 1);
      assert.deepEqual(await value('List/a', 'totals'), {
        all: 110,
        done: 90,
        largest: 50,
      });
      assert.deepEqual(await value('List/a', 'top'), [
        { name: 'Item a4', amount: 50 },
        { name: 'Item a3', amount: 30 },
        { name: 'Item a2', amount: 20 },
      ]);
      assert.strictEqual(await value('List/b', 'total'), 7, 'the other list');
    });

    test('a transform reads the owner through $this, and runs again when that field changes', async function (assert) {
      let rules = (await stack.realm.derivedFieldRules())!.rules;
      assert.deepEqual(rules.get(`${realmURL}cards/List.scaled`)!.ownerReads, [
        'rate',
      ]);
      assert.deepEqual(
        rules.get(`${realmURL}cards/List.total`)!.ownerReads,
        [],
      );
      assert.strictEqual(await value('List/b', 'scaled'), 21);
      await save(
        stack,
        'List/b',
        { attributes: { rate: 10 } },
        { type: 'List' },
      );
      await settle();
      assert.strictEqual(await value('List/b', 'scaled'), 70);
    });

    test('a program outside what a transform may be is refused when its rule is lowered', async function (assert) {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${realmURL}_indexing-errors`, {
            headers: { Accept: SupportedMimeType.JSONAPI },
          }),
        ),
        'the indexing errors to answer',
      );
      assert.strictEqual(response?.status, 200);
      let refused = ((await response!.json()).data as any[])
        .filter((entry) => entry.type === 'derived-field-refused')
        .map((entry) => [entry.attributes.field, entry.attributes.code]);
      assert.deepEqual(refused, [
        ['looping', 'transform-profile'],
        ['recursive', 'transform-profile'],
        ['timed', 'transform-profile'],
      ]);
      let rules = (await stack.realm.derivedFieldRules())!.rules;
      assert.false(rules.has(`${realmURL}cards/List.recursive`));
      assert.true(rules.has(`${realmURL}cards/List.total`), 'the others stand');
    });

    let lastRun = async (id: string, name: string) => {
      let [row] = (await stack.dbAdapter.execute(
        `SELECT (EXTRACT(EPOCH FROM last_run_at) * 1000)::float8 AS at
         FROM invalidation_watches WHERE owner_url = $1 AND field = $2`,
        { bind: [`${realmURL}${id}.json`, name] },
      )) as unknown as { at: number }[];
      return row?.at;
    };

    test('a transform reads the day as $today, the number its filter is bound to, and the fields that read it are due when the day changes', async function (assert) {
      let refresher = stack.realm.derivedFields.refresher!;
      let rules = (await stack.realm.derivedFieldRules())!.rules;
      let reads = (name: string) =>
        rules.get(`${realmURL}cards/List.${name}`)!.readsToday;
      assert.true(reads('day'), 'a transform that reads it');
      assert.true(reads('pastDue'), 'a filter that reads it');
      assert.false(reads('total'), 'one that does not');
      assert.true(refresher.dayTimerSet, 'the daily sweep is set');

      assert.strictEqual(await value('List/a', 'day'), TODAY);
      assert.strictEqual(await value('List/a', 'overdue'), 1);
      assert.strictEqual(await value('List/a', 'pastDue'), 1);

      let totalRan = await lastRun('List/a', 'total');
      let dayRan = await lastRun('List/a', 'day');
      let today = refresher.today;
      refresher.today = () => TODAY + 2;
      try {
        await bounded(refresher.newDay(), 'the daily sweep');
        await settle();
        assert.strictEqual(await value('List/a', 'day'), TODAY + 2);
        assert.strictEqual(
          await value('List/a', 'overdue'),
          2,
          'the transform counted with the new day',
        );
        assert.strictEqual(
          await value('List/a', 'pastDue'),
          2,
          'and the filter agrees',
        );
        assert.strictEqual(await value('List/b', 'day'), TODAY + 2);
        assert.true(
          (await lastRun('List/a', 'day'))! > dayRan!,
          'the field that reads the date ran',
        );
        assert.strictEqual(
          await lastRun('List/a', 'total'),
          totalRan,
          'a field that does not read the date did not',
        );
        let again = await lastRun('List/a', 'day');
        await bounded(refresher.newDay(), 'a second sweep on the same day');
        await settle();
        assert.strictEqual(
          await lastRun('List/a', 'day'),
          again,
          'a second sweep on the same day refreshes nothing',
        );
      } finally {
        refresher.today = today;
      }
    });

    test('a realm that starts on a later day than a field that reads the date was computed for refreshes that field', async function (assert) {
      // As though the process stopped before midnight and started after it:
      // the value was computed for two days ago.
      await stack.dbAdapter.execute(
        `UPDATE invalidation_watches
          SET valid_until = DATE '1970-01-01' + $2::int, value = '-1'::jsonb
        WHERE owner_url = $1 AND field = 'day'`,
        { bind: [`${realmURL}List/b.json`, TODAY - 1] },
      );
      let ran: string[] = [];
      let refresher = stack.realm.derivedFields.refresher!;
      refresher.onQuery = (ruleId, owner) => ran.push(`${owner}#${ruleId}`);
      try {
        await bounded(
          stack.realm.derivedFields.reconcile(),
          'the reconcile at start',
        );
        await settle();
      } finally {
        refresher.onQuery = undefined;
      }
      assert.strictEqual(
        await value('List/b', 'day'),
        TODAY,
        'the field that reads the date was refreshed',
      );
      assert.true(
        ran.includes(`${realmURL}List/b.json#${realmURL}cards/List.day`),
        ran.join(', '),
      );
      let [row] = (await stack.dbAdapter.execute(
        `SELECT (valid_until - DATE '1970-01-01')::int AS day FROM invalidation_watches
        WHERE owner_url = $1 AND field = 'day'`,
        { bind: [`${realmURL}List/b.json`] },
      )) as unknown as { day: number }[];
      assert.strictEqual(row.day, TODAY + 1, 'it holds until tomorrow');
    });

    test('a transform that never ends is stopped at its limit, its reason is kept, and the server answers throughout', async function (assert) {
      let started = await watch(stack, 'Slow/z', 'stuck');
      assert.strictEqual(started.value, null);
      assert.true(/1000ms/.test(started.last_error!.message));
      assert.strictEqual(await value('Slow/z', 'sum'), 1);

      let began = performance.now();
      let worst = await drift(async () => {
        await item('z1', { amount: 9 });
        await settle();
      });
      let took = performance.now() - began;
      let after = await watch(stack, 'Slow/z', 'stuck');
      assert.strictEqual(after.value, null, 'no value');
      assert.true(
        /1000ms/.test(after.last_error!.message),
        after.last_error!.message,
      );
      assert.false(after.pending, 'and it is not left due');
      assert.strictEqual(
        await value('Slow/z', 'sum'),
        9,
        "the owner's other field was refreshed",
      );
      assert.true(took >= 1000, `the transform had its second (${took} ms)`);
      assert.true(took < 5000, `and no more (${took} ms)`);
      assert.true(worst < 200, `a 50 ms timer drifted ${worst} ms`);
    });
  });

  module('the pool', function (hooks) {
    let pool: TransformPool;
    hooks.before(function () {
      pool = new TransformPool(1);
    });
    hooks.after(async function () {
      await pool.close();
    });

    let failure = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (error) {
        return error as TransformError;
      }
      throw new Error('the transform gave a value');
    };

    test("the pool's threads are half the machine's parallelism, at least two and at most eight", async function (assert) {
      assert.strictEqual(defaultThreads(1), 2);
      assert.strictEqual(defaultThreads(4), 2);
      assert.strictEqual(defaultThreads(10), 5);
      assert.strictEqual(defaultThreads(18), 8);
      assert.strictEqual(defaultThreads(64), 8);
      let sized = new TransformPool();
      let expected =
        Number(process.env.DERIVED_FIELD_TRANSFORM_THREADS) || defaultThreads();
      try {
        assert.strictEqual(sized.size, expected);
      } finally {
        await sized.close();
      }
    });

    test('rows over the size limit are refused before anything runs', async function (assert) {
      let rows = Array.from({ length: 11_000 }, (_, n) => ({
        url: `http://x/${n}`,
        note: 'x'.repeat(80),
      }));
      let error = await failure(pool.run('length', rows, {}));
      assert.strictEqual(error.phase, 'limit');
      assert.true(/over the limit of 1000000/.test(error.message));
      assert.strictEqual(
        await pool.run('length', rows.slice(0, 5000), {}),
        5000,
        'rows under it run',
      );
    });

    test('a value over the size limit is refused', async function (assert) {
      let error = await failure(
        pool.run('[range(200000)] | map("0123456789")', [], {}),
      );
      assert.strictEqual(error.phase, 'limit', error.message);
    });

    test('a match the evaluator cannot count is stopped by ending its thread, and the next transform runs', async function (assert) {
      let began = performance.now();
      let error: TransformError | undefined;
      let worst = await drift(async () => {
        error = await failure(pool.run(STUCK, [], {}));
      });
      let took = performance.now() - began;
      assert.strictEqual(error!.phase, 'limit');
      assert.true(/was stopped/.test(error!.message), error!.message);
      assert.strictEqual(pool.ended, 1, 'the thread was ended');
      assert.true(took < 3000, `stopped after ${took} ms`);
      assert.true(worst < 200, `a 50 ms timer drifted ${worst} ms`);
      assert.strictEqual(
        await pool.run('map(.n) | add', [{ n: 1 }, { n: 2 }], {}),
        3,
        'a new thread took the next one',
      );
    });

    test('a transform is handed the day it is asked for as $today', async function (assert) {
      assert.strictEqual(await pool.run('$today', [], {}, 20000), 20000);
      assert.strictEqual(
        await pool.run(
          'map(select(.due < $today)) | length',
          [{ due: 5 }, { due: 9 }],
          {},
          7,
        ),
        1,
      );
    });

    test('a program that fails on its rows says so, and one outside the profile never runs', async function (assert) {
      let failed = await failure(
        pool.run('map(.n) | add', [{ n: 1 }, { n: 'x' }], {}),
      );
      assert.strictEqual(failed.phase, 'evaluate');
      let refused = await failure(pool.run('def f: f; f', [], {}));
      assert.strictEqual(refused.phase, 'profile');
    });

    test('what a transform may be', function (assert) {
      let ok = (source: string) => inspectTransform(source).issues.length === 0;
      assert.true(ok('map(.amount) | add'));
      assert.true(ok('PMT($this.rate, length, SUM(map(.amount)))'));
      assert.false(ok('def f: f; f'), 'no definitions, so no recursion');
      assert.false(ok('reduce .[] as $r (0; . + 1)'), 'no reduce');
      assert.false(ok('foreach .[] as $r (0; . + 1)'), 'no foreach');
      assert.false(ok('now'), 'no clock');
      assert.false(ok('TODAY()'), 'no clock');
      assert.false(ok('actor()'), 'no request');
      assert.false(ok('input'), 'no other input');
      assert.false(ok('env'), 'no environment');
      assert.false(ok('map(.amount) | add |'), 'it has to parse');
      assert.false(ok('$this'), 'the owner is read a field at a time');
      assert.false(ok('. as $this | 1'), 'and is not bound again');
      assert.true(ok('$today - 1'), 'the date is read as $today');
      assert.false(ok('1 as $today | $today'), 'and is not bound again');
      assert.true(inspectTransform('map(select(.due < $today))').readsToday);
      assert.false(inspectTransform('map(.due)').readsToday);
      assert.deepEqual(
        inspectTransform('$this.rate * $this["bonus"] + $this.tax.rate')
          .ownerReads,
        ['bonus', 'rate', 'tax'],
      );
      assert.strictEqual(
        ruleTransforms(),
        undefined,
        'nothing is left installed',
      );
    });
  });
});
