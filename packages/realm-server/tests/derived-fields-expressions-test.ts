import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import { bxl, expression, fx, jq } from '@cardstack/bxl';
import {
  captureDerivedDeclaration,
  captureExpression,
} from '@cardstack/runtime-common/invalidation/capture';
import {
  expressionPlan,
  type PlannedExpression,
} from '@cardstack/runtime-common/invalidation/expressions';
import { lowerRealmRules } from '@cardstack/runtime-common/invalidation/rules';
import {
  bxlRuleTransforms,
  installTransformPool,
  removeTransformPool,
} from '../derived-fields/transform-pool.ts';
import { inspectExpression } from '../derived-fields/transform-bxl.ts';
import {
  bounded,
  field,
  open,
  outcomesOf,
  row,
  save,
  setupStack,
  shut,
  type World,
  bxl as transformOf,
} from './helpers/derived-fields-stack.ts';

// A card's same-card expressions as the realm server computes them: at the
// write, in a worker thread, from the program the field's definition records.
// The realm, worker, index writer and search are the real ones. The stand-in
// for a render computes the same fields with the compute functions
// `expression()` makes, which are what a real render runs.

const string = (over = {}) => field('@cardstack/base/string', over);
const number = (over = {}) =>
  field('@cardstack/base/number', { serializerName: 'number', ...over } as any);
const boolean = (over = {}) =>
  field('@cardstack/base/boolean', {
    serializerName: 'boolean',
    ...over,
  } as any);

// The computeds of each type, as their card code declares them.
const COMPUTEDS: Record<string, Record<string, () => unknown>> = {
  Item: {
    total: expression('ROUND(.price * .qty, 2)'),
    label: expression(fx`Name & " x" & Qty`),
    slash: expression(jq`"\(.name)/\(.list)"`),
    large: expression('.total > 100'),
    // Reads the card whole, so what it reads cannot be listed.
    width: expression('keys | length'),
    // A plain function, whose value only card code gives.
    secret: function (this: any) {
      return `${this.name}!`;
    },
  },
  List: {
    doubled: expression('.sum * 2'),
    // The base card type's own computed, overridden by a plain function.
    cardTitle: function (this: any) {
      return `List ${this.key}`;
    },
  },
  Shelf: {
    // Reads into a derived compound field.
    best: expression('.summary.best'),
    // A plain function over a derived field: only a render gives its value.
    shout: function (this: any) {
      return `${this.count ?? 0}!`;
    },
  },
};

function computedBy(
  compute: () => unknown,
  make: (over: object) => ReturnType<typeof field>,
) {
  let program = captureExpression(compute);
  return make({
    isComputed: true,
    ...(program ? { computeVia: program } : {}),
  });
}

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
  ): Definition => {
    let names = Object.keys(fields);
    return {
      type: 'card-def',
      codeRef: { module: rri(cards), name },
      displayName: name,
      fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
      fieldDefs: Object.fromEntries(names.map((n, i) => [`f${i}`, fields[n]])),
    };
  };
  let derived = (make: typeof number, declared: unknown) =>
    make({
      isComputed: true,
      rollupVia: captureDerivedDeclaration(declared, () => undefined),
    });
  let ofList = (select: string[], transform: string) => ({
    query: { type: 'Item', filter: { eq: { list: '$this.key' } }, select },
    transform: { $bxl: transform },
    lag: 0,
  });
  let item = COMPUTEDS.Item;
  let byName = {
    Item: define('Item', {
      name: string(),
      list: string(),
      price: number(),
      qty: number(),
      total: computedBy(item.total, number),
      label: computedBy(item.label, string),
      slash: computedBy(item.slash, string),
      large: computedBy(item.large, boolean),
      width: computedBy(item.width, number),
      secret: computedBy(item.secret, string),
    }),
    List: define('List', {
      key: string(),
      board: string(),
      sum: derived(number, ofList(['total'], 'map(.total) | add')),
      doubled: computedBy(COMPUTEDS.List.doubled, number),
      cardTitle: computedBy(COMPUTEDS.List.cardTitle, string),
      // Counts the rows an expression says are large.
      large: derived(number, {
        query: {
          type: 'Item',
          filter: {
            every: [{ eq: { list: '$this.key' } }, { eq: { large: true } }],
          },
        },
        lag: 0,
      }),
      // Each of these reads a computed the server does not evaluate.
      secrets: derived(number, ofList(['secret'], 'length')),
      widths: derived(number, ofList(['width'], 'map(.width) | add')),
    }),
    // What a field holding an object is declared as.
    Compound: {
      type: 'field-def',
      codeRef: { module: rri(cards), name: 'Compound' },
      displayName: 'Compound',
      fields: {},
      fieldDefs: {},
    } as Definition,
    Shelf: define('Shelf', {
      key: string(),
      count: derived(number, {
        query: { type: 'Item', filter: { eq: { list: '$this.key' } } },
        lag: 0,
      }),
      summary: {
        ...field(cards, {
          isPrimitive: false,
          type: 'contains',
          fieldOrCard: { module: rri(cards), name: 'Compound' },
        } as any),
        isComputed: true,
        rollupVia: captureDerivedDeclaration(
          ofList(['total'], '{ count: length, best: (map(.total) | max) }'),
          () => undefined,
        ),
      },
      best: computedBy(COMPUTEDS.Shelf.best, number),
      shout: computedBy(COMPUTEDS.Shelf.shout, string),
    }),
    Board: define('Board', {
      key: string(),
      // Reads an expression that reads a derived field.
      grand: derived(number, {
        query: {
          type: 'List',
          filter: { eq: { board: '$this.key' } },
          select: ['doubled'],
        },
        transform: transformOf`map(.doubled) | add`,
        lag: 0,
      }),
    }),
  };
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  return {
    byName,
    fileSystem: {
      'Board/x.json': card('Board', { key: 'x' }),
      'List/a.json': card('List', { key: 'a', board: 'x' }),
      'List/b.json': card('List', { key: 'b', board: 'x' }),
      'Shelf/b.json': card('Shelf', { key: 'b' }),
      'Item/a1.json': card('Item', {
        name: 'Nut',
        list: 'a',
        price: 1.25,
        qty: 4,
      }),
      'Item/a2.json': card('Item', {
        name: 'Bolt',
        list: 'a',
        price: 10,
        qty: 3,
      }),
      'Item/b1.json': card('Item', {
        name: 'Gear',
        list: 'b',
        price: 7,
        qty: 1,
      }),
    },
  };
}

// What a render gives for a card's computeds: each compute function run on
// the document the render was handed, in declaration order.
function rendered(type: string, attributes: Record<string, unknown>) {
  let card: Record<string, unknown> = { ...attributes };
  for (let [name, compute] of Object.entries(COMPUTEDS[type] ?? {})) {
    card[name] = compute.call(card) ?? null;
  }
  return Object.fromEntries(
    Object.keys(COMPUTEDS[type] ?? {}).map((name) => [name, card[name]]),
  );
}

module(basename(import.meta.filename), function () {
  module('what a definition records', function () {
    test('a computed made by expression() is recorded with its program, in each spelling', function (assert) {
      assert.deepEqual(captureExpression(expression('ROUND(.a * 2, 2)')), {
        expression: 'ROUND(.a * 2, 2)',
        compiled: 'ROUND(.a * 2; 2)',
      });
      assert.deepEqual(captureExpression(expression(fx`Price * Qty`)), {
        expression: 'Price * Qty',
        compiled: '.price * .qty',
      });
      assert.deepEqual(captureExpression(expression(jq`"\(.a)/\(.b)"`)), {
        expression: '"\\(.a)/\\(.b)"',
        compiled: '"\\(.a)/\\(.b)"',
      });
      assert.deepEqual(captureExpression(bxl('.a + 1')), {
        expression: '.a + 1',
        compiled: '.a + 1',
      });
    });

    test('a computed that is a plain function is recorded with none', function (assert) {
      assert.strictEqual(
        captureExpression(function () {
          return 1;
        }),
        undefined,
      );
      assert.strictEqual(captureExpression(undefined), undefined);
      assert.false(
        'computeVia' in
          computedBy(function () {
            return 1;
          }, number),
      );
    });
  });

  module('which expressions the server computes', function () {
    let { byName } = world('http://127.0.0.1:4462/expressions/');
    let planned = (definition: Definition) =>
      Object.fromEntries(
        expressionPlan(definition, inspectExpression).map(
          (p: PlannedExpression) => [p.field, p.reads],
        ),
      );

    test('one that names the plain fields it reads is planned, after what it reads', function (assert) {
      assert.deepEqual(planned(byName.Item), {
        total: ['price', 'qty'],
        label: ['name', 'qty'],
        slash: ['list', 'name'],
        large: ['total'],
      });
      assert.deepEqual(
        expressionPlan(byName.Item, inspectExpression).map((p) => p.field),
        ['total', 'label', 'slash', 'large'],
      );
      assert.deepEqual(planned(byName.List), { doubled: ['sum'] });
    });

    test('one that reads the card whole, the clock, a link or a list is not', function (assert) {
      for (let source of [
        'keys | length',
        'to_entries',
        '. as $card | $card.a',
        '.[]',
        'now',
      ]) {
        assert.strictEqual(inspectExpression(source), undefined, source);
      }
      let link = {
        ...byName.Item,
        fields: { owner: 'f0', ownerName: 'f1' },
        fieldDefs: {
          f0: {
            type: 'linksTo',
            isPrimitive: false,
            isComputed: false,
            fieldOrCard: byName.List.codeRef,
          },
          f1: computedBy(expression('.owner.key'), string),
        },
      } as Definition;
      assert.deepEqual(planned(link), {});
    });

    test('with nothing to inspect a program, none is planned', function (assert) {
      assert.deepEqual(expressionPlan(byName.Item, undefined), []);
    });
  });

  module('lowering', function () {
    let realmURL = 'http://127.0.0.1:4462/expressions/';
    let { byName } = world(realmURL);
    let types = new Map(
      Object.entries(byName).map(([name, definition]) => [
        `${realmURL}cards/${name}`,
        { definition, realm: realmURL },
      ]),
    );
    let key = (name: string) => `${realmURL}cards/${name}`;

    test('a derived field may read an evaluated expression, and only a computed the server cannot evaluate is refused', function (assert) {
      let { rules, refused } = lowerRealmRules(types, bxlRuleTransforms());
      assert.deepEqual([...rules.keys()].sort(), [
        `${key('Board')}.grand`,
        `${key('List')}.large`,
        `${key('List')}.sum`,
        `${key('Shelf')}.count`,
        `${key('Shelf')}.summary`,
      ]);
      assert.deepEqual(
        refused.map((r) => [r.field, r.code]),
        [
          ['secrets', 'reads-js-computed'],
          ['widths', 'reads-js-computed'],
        ],
      );
      assert.true(
        refused[0].message.includes('computed by a function'),
        refused[0].message,
      );
    });

    test('a rule that reads an expression reads the derived field behind it', function (assert) {
      let { rules } = lowerRealmRules(types, bxlRuleTransforms());
      let grand = rules.get(`${key('Board')}.grand`)!;
      assert.deepEqual(grand.reads, [`${key('List')}.sum`]);
      assert.strictEqual(grand.level, 2);
    });

    test('without an inspector every computed is refused, as before', function (assert) {
      let { checkTransform, ownerReads } = bxlRuleTransforms();
      let { refused } = lowerRealmRules(types, { checkTransform, ownerReads });
      assert.deepEqual(
        refused.map((r) => r.field),
        ['grand', 'large', 'secrets', 'sum', 'widths', 'summary'],
      );
    });

    test('a derived field that reads its own value through an expression is refused', function (assert) {
      let list = byName.List;
      let item = {
        ...byName.Item,
        fields: { ...byName.Item.fields, back: 'fb', twice: 'ft' },
        fieldDefs: {
          ...byName.Item.fieldDefs,
          // An item's field filled from its list's sum, through an
          // expression on the item that the list's sum then reads.
          fb: number({
            isComputed: true,
            rollupVia: captureDerivedDeclaration(
              {
                query: {
                  type: 'List',
                  filter: { eq: { key: '$this.list' } },
                  select: ['sum'],
                },
                transform: transformOf`map(.sum) | add`,
                lag: 0,
              },
              () => undefined,
            ),
          }),
          ft: computedBy(expression('.back * 2'), number),
        },
      } as Definition;
      let sumId = Object.entries(list.fields).find(([n]) => n === 'sum')![1];
      let circled = {
        ...list,
        fieldDefs: {
          ...list.fieldDefs,
          [sumId]: number({
            isComputed: true,
            rollupVia: captureDerivedDeclaration(
              {
                query: {
                  type: 'Item',
                  filter: { eq: { list: '$this.key' } },
                  select: ['twice'],
                },
                transform: transformOf`map(.twice) | add`,
                lag: 0,
              },
              () => undefined,
            ),
          }),
        },
      } as Definition;
      let { refused } = lowerRealmRules(
        new Map([
          [key('Item'), { definition: item, realm: realmURL }],
          [key('List'), { definition: circled, realm: realmURL }],
        ]),
        bxlRuleTransforms(),
      );
      assert.true(
        refused.some((r) => r.code === 'rule-cycle'),
        JSON.stringify(refused.map((r) => [r.field, r.code])),
      );
    });
  });

  module('in a realm', function (hooks) {
    hooks.before(function () {
      installTransformPool();
    });
    let realmURL = 'http://127.0.0.1:4462/expressions/';
    let stack = setupStack(hooks, realmURL, true, world(realmURL));
    // Before the realm starts, so its first index pass renders them too.
    stack.hold.computed = rendered;
    hooks.before(async function () {
      await bounded(
        stack.realm.derivedFields.reconcile(),
        'the first reconcile',
      );
    });
    hooks.after(async function () {
      await removeTransformPool();
    });

    let settle = () =>
      bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
    let item = (id: string, attributes: Record<string, unknown>) =>
      save(stack, `Item/${id}`, { attributes }, { type: 'Item' });
    let doc = async (id: string) => (await row(stack, id)).search_doc;
    // A new item of list b, which the shelf and the list of that key read.
    let post = (name: string) =>
      bounded(
        stack.realm.handle(
          new Request(realmURL, {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.card+json',
              'Content-Type': 'application/vnd.card+json',
              'x-boxel-skip-index-wait': 'true',
            },
            body: JSON.stringify({
              data: {
                type: 'card',
                attributes: { name, list: 'b', price: 1, qty: 1 },
                meta: {
                  adoptsFrom: { module: `${realmURL}cards`, name: 'Item' },
                },
              },
            }),
          }),
        ),
        'the POST to answer',
      );

    test('a write puts the expressions that read what it changed into the row, before any render', async function (assert) {
      shut(stack);
      let visits = stack.hold.visits;
      let outcomes = await outcomesOf(stack, () =>
        item('a1', { price: 2.5, qty: 5 }),
      );
      assert.strictEqual(stack.hold.visits, visits, 'nothing was rendered');
      let found = await row(stack, 'Item/a1');
      assert.strictEqual(found.search_doc.total, 12.5);
      assert.strictEqual(found.search_doc.label, 'Nut x5');
      assert.strictEqual(found.pristine_doc.attributes.total, 12.5);
      assert.strictEqual(found.pristine_doc.attributes.label, 'Nut x5');
      let [card] = outcomes[0].cards;
      assert.deepEqual(
        [...card.changedPaths].sort(),
        ['label', 'large', 'price', 'qty', 'total'],
        'the expressions that read a changed field count as changed, and no other',
      );
      assert.strictEqual(card.newValues.total, 12.5);
      assert.strictEqual(card.row, 'patched');
      assert.deepEqual(card.leftOut, []);
    });

    test('a render gives each expression the value the write stored', async function (assert) {
      shut(stack);
      await item('a2', { price: 33.335, qty: 7, name: 'Bolt M8' });
      await settle();
      let stored = await doc('Item/a2');
      let render = rendered('Item', {
        name: 'Bolt M8',
        list: 'a',
        price: 33.335,
        qty: 7,
      });
      for (let name of ['total', 'label', 'slash', 'large']) {
        assert.strictEqual(stored[name], render[name], name);
      }
      assert.strictEqual(stored.total, 233.35);
      assert.true(stored.large);
      // And the pass, which renders the card, leaves the row holding them.
      let visits = stack.hold.visits;
      await open(stack);
      assert.true(stack.hold.visits > visits, 'the pass rendered the card');
      let after = await doc('Item/a2');
      for (let name of ['total', 'label', 'slash', 'large']) {
        assert.strictEqual(after[name], stored[name], `${name} after the pass`);
      }
    });

    test('a derived field reads an expression of the cards it queries, in its select and in its filter', async function (assert) {
      await item('a1', { price: 2, qty: 3 });
      await item('a2', { price: 60, qty: 2 });
      await settle();
      let list = await doc('List/a');
      assert.strictEqual(list.sum, 126);
      assert.strictEqual(list.large, 1);
      shut(stack);
      await item('a1', { price: 200 });
      await settle();
      list = await doc('List/a');
      assert.strictEqual(list.sum, 720, 'before the item was rendered');
      assert.strictEqual(list.large, 2);
    });

    test('an expression that reads a derived field is evaluated again in the commit that stores the field', async function (assert) {
      await open(stack);
      await item('b1', { price: 7, qty: 1 });
      await settle();
      let before = stack.patchCalls.length;
      shut(stack);
      await item('b1', { qty: 3 });
      await settle();
      let list = `${realmURL}List/b.json`;
      let commits = stack.patchCalls
        .slice(before)
        .filter(({ result }) =>
          result.rows.some((r) => r.url === list && r.outcome === 'patched'),
        );
      assert.strictEqual(commits.length, 1, 'one commit patched the list');
      let found = await row(stack, 'List/b');
      assert.strictEqual(found.search_doc.sum, 21);
      assert.strictEqual(found.search_doc.doubled, 42);
      assert.strictEqual(found.pristine_doc.attributes.doubled, 42);
      assert.strictEqual(found.generation, commits[0].result.generation);
      // And the rule that reads the expression follows it.
      let board = await doc('Board/x');
      let a = await doc('List/a');
      assert.strictEqual(board.grand, a.doubled + 42);
      // A render of the list, handed the stored sum, agrees.
      assert.strictEqual(rendered('List', { sum: 21 }).doubled, 42);
      await open(stack);
      assert.strictEqual((await doc('List/b')).doubled, 42);
    });

    test('an expression that reads into a derived compound field is planned, and stored in the commit that stores the field', async function (assert) {
      assert.deepEqual(
        expressionPlan(world(realmURL).byName.Shelf, inspectExpression).map(
          (p) => [p.field, p.reads],
        ),
        [['best', ['summary']]],
        'the expression is one the server computes',
      );
      await open(stack);
      await item('b1', { price: 7, qty: 1 });
      await open(stack);
      shut(stack);
      await item('b1', { qty: 5 });
      await settle();
      let shelf = await row(stack, 'Shelf/b');
      assert.strictEqual(
        shelf.search_doc.summary.best,
        35,
        'the derived field holds the new figure, with every pass held',
      );
      assert.strictEqual(
        shelf.search_doc.best,
        35,
        'and so does the expression that reads into it',
      );
      assert.strictEqual(shelf.pristine_doc.attributes.best, 35);
      await open(stack);
      assert.strictEqual((await doc('Shelf/b')).best, 35);
    });

    test('a card with a computed only a render gives is indexed again when a derived field it may read is stored, once for a burst', async function (assert) {
      await open(stack);
      let shelf = `${realmURL}Shelf/b.json`;
      let again = async () => {
        // The pass is asked for as the values are stored, and not waited for.
        let end = Date.now() + 10_000;
        while (
          (await doc('Shelf/b')).shout !== `${(await doc('Shelf/b')).count}!`
        ) {
          if (Date.now() > end) {
            throw new Error('the shelf was not indexed again');
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await open(stack);
      };
      let was = (await doc('Shelf/b')).count as number;
      await post('One');
      await settle();
      await again();
      let found = await doc('Shelf/b');
      assert.strictEqual(found.count, was + 1, 'the count moved');
      assert.strictEqual(
        found.shout,
        `${was + 1}!`,
        'and the function that reads it was computed again by a render',
      );

      // A burst: the first pass is held while four more values are stored.
      stack.hold.rendered = [];
      stack.hold.only = shelf;
      shut(stack);
      for (let n = 0; n < 5; n++) {
        await post(`Burst ${n}`);
        await settle();
      }
      let held = stack.hold.rendered.filter((r) => r.url === shelf).length;
      await open(stack);
      await again();
      let visits = stack.hold.rendered.filter((r) => r.url === shelf);
      stack.hold.rendered = undefined;
      assert.strictEqual(
        (await doc('Shelf/b')).shout,
        `${was + 6}!`,
        'the last value of the burst is the one rendered',
      );
      let passes = visits.filter((v) => v.visitType === 'index').length;
      assert.strictEqual(held, 1, 'one pass of the shelf began and was held');
      assert.true(
        passes <= 2,
        `five stored values indexed the shelf ${passes} times: the pass that was running and one more`,
      );
    });

    test('the owners of values stored in a burst are followed up once, when the window closes: by an index pass where the type has a function computed of its own, by a render of the HTML alone elsewhere', async function (assert) {
      await open(stack);
      let derivedFields = stack.realm.derivedFields;
      let window = derivedFields.followUpWindowMs;
      // Long enough that the four writes below land inside one window.
      derivedFields.followUpWindowMs = 4000;
      let visitsOf = (id: string) =>
        stack
          .hold!.rendered!.filter((r) => r.url === `${realmURL}${id}.json`)
          .map((r) => r.visitType);
      let until = async (what: string, check: () => Promise<boolean>) => {
        let end = Date.now() + 20_000;
        while (!(await check())) {
          if (Date.now() > end) {
            throw new Error(`timed out waiting for ${what}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
      try {
        // The renders the tests before this one asked for have all run.
        await until('no render job to be waiting', async () => {
          let [{ jobs }] = (await stack.dbAdapter.execute(
            `SELECT COUNT(*)::int AS jobs FROM jobs
              WHERE job_type = 'prerender_html' AND status = 'unfulfilled'`,
          )) as { jobs: number }[];
          return jobs === 0;
        });
        stack.hold.rendered = [];
        let count = (await doc('Shelf/b')).count as number;
        let sum = (await doc('List/b')).sum as number;
        let started = Date.now();
        for (let n = 1; n <= 4; n++) {
          await post(`Window ${n}`);
          // Each value is waited for in the index, not through the refresher,
          // which would ask for the renders at once.
          await until(
            `value ${n} to be stored`,
            async () =>
              (await doc('Shelf/b')).count === count + n &&
              (await doc('List/b')).sum === sum + n,
          );
        }
        let inside = Date.now() - started < derivedFields.followUpWindowMs;
        assert.true(inside, 'the four values were stored inside one window');
        assert.deepEqual(
          [visitsOf('Shelf/b'), visitsOf('List/b')],
          [[], []],
          'neither owner has been rendered: the window is open',
        );
        assert.strictEqual(
          (await doc('Shelf/b')).shout,
          `${count}!`,
          'so the function computed still holds what the last pass gave it',
        );

        await until(
          'the follow-ups',
          async () =>
            (await doc('Shelf/b')).shout === `${count + 4}!` &&
            visitsOf('List/b').length > 0,
        );
        await bounded(
          Promise.resolve(stack.realm.incrementalIndexing()),
          'indexing to settle',
        );
        assert.strictEqual(
          visitsOf('Shelf/b').filter((type) => type === 'index').length,
          1,
          'the shelf, whose type has a function computed of its own, was indexed once for the four values',
        );
        assert.deepEqual(
          visitsOf('List/b'),
          ['prerender-html'],
          "the list, whose one function computed is the base card type's, had its HTML rendered once and was not indexed",
        );
        let html = stack.hold.rendered!.find(
          (r) => r.url === `${realmURL}List/b.json`,
        )!;
        assert.strictEqual(
          html.attributes.sum,
          sum + 4,
          'from the last value stored',
        );
      } finally {
        derivedFields.followUpWindowMs = window;
        stack.hold.rendered = undefined;
      }
      await open(stack);
    });

    test('a new card is given its expressions with its row', async function (assert) {
      shut(stack);
      let response = await bounded(
        stack.realm.handle(
          new Request(realmURL, {
            method: 'POST',
            headers: {
              Accept: 'application/vnd.card+json',
              'Content-Type': 'application/vnd.card+json',
              'x-boxel-skip-index-wait': 'true',
            },
            body: JSON.stringify({
              data: {
                type: 'card',
                attributes: { name: 'Cog', list: 'b', price: 4, qty: 2 },
                meta: {
                  adoptsFrom: { module: `${realmURL}cards`, name: 'Item' },
                },
              },
            }),
          }),
        ),
        'the POST to answer',
      );
      assert.strictEqual(response?.status, 201);
      let id = (await response!.json()).data.id.slice(realmURL.length);
      await settle();
      let found = await row(stack, id);
      assert.strictEqual(found.search_doc.total, 8);
      assert.strictEqual(found.search_doc.label, 'Cog x2');
      assert.false(found.search_doc.large);
    });
  });
});
