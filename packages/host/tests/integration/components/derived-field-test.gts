import type { RenderingTestContext } from '@ember/test-helpers';

import { createCache, getValue } from '@glimmer/tracking/primitives/cache';

import BooleanField from '@cardstack/base/boolean';
import * as CardAPI from '@cardstack/base/card-api';
import {
  annotations,
  contains,
  containsMany,
  CardDef,
  createFromSerialized,
  field,
  getFields,
  serializeCard,
  updateFromSerialized,
} from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/base/operations';
import StringField from '@cardstack/base/string';
import { expression, fx, jq, prepareBxl } from '@cardstack/bxl';
import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  PermissionsContextName,
  annotationsFor,
  clearAnnotation,
  getFieldDefinitions,
  registerKind,
  setAnnotation,
  type Definition,
  type Permissions,
} from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import {
  testRealmURL,
  provideConsumeContext,
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

let loader: Loader;

function fieldDefs(card: typeof CardDef): Record<string, any> {
  let { fields, fieldDefs } = getFieldDefinitions(CardAPI, card) as Pick<
    Definition,
    'fields' | 'fieldDefs'
  >;
  return Object.fromEntries(
    Object.entries(fields).map(([name, id]) => [name, fieldDefs[id]]),
  );
}

module('Integration | derived fields', function (hooks) {
  setupRenderingTest(hooks);
  hooks.beforeEach(async function (this: RenderingTestContext) {
    let permissions: Permissions = { canWrite: true, canRead: true };
    provideConsumeContext(PermissionsContextName, permissions);
    loader = getService('loader-service').loader;
  });
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks);
  setupCardLogs(
    hooks,
    async () => await loader.import('@cardstack/base/card-api'),
  );

  async function cards() {
    class Task extends CardDef {
      @field listId = contains(StringField);
      @field points = contains(NumberField);
    }
    class Plain extends CardDef {
      @field title = contains(StringField);
      @field shout = contains(StringField, {
        computeVia: function (this: Plain) {
          return `${this.title}!`;
        },
      });
      @field tags = containsMany(StringField);
    }
    class TodoList extends CardDef {
      @field listId = contains(StringField);
      @field shout = contains(StringField, {
        computeVia: function (this: TodoList) {
          return `${this.listId}!`;
        },
      });
      @field openCount = contains(NumberField, {
        deriveVia: {
          query: { type: Task, filter: { eq: { listId: '$this.listId' } } },
          lag: '5s',
        },
      });
      @field later = contains(NumberField, {
        deriveVia: {
          query: { type: () => Task, select: ['points'] },
          transform: bxl`map(.points) | add`,
          lag: 'on-read',
        },
      });
      @field labels = containsMany(StringField, {
        deriveVia: { query: { type: 'Task' } },
      });
    }
    // The same declarations under `rollupVia`, the earlier name of
    // `deriveVia`.
    class Renamed extends CardDef {
      @field listId = contains(StringField);
      @field openCount = contains(NumberField, {
        rollupVia: {
          query: { type: Task, filter: { eq: { listId: '$this.listId' } } },
          lag: '5s',
        },
      });
      @field later = contains(NumberField, {
        rollupVia: {
          query: { type: () => Task, select: ['points'] },
          transform: bxl`map(.points) | add`,
          lag: 'on-read',
        },
      });
    }
    // A field that gives its query to `computeVia`, the spelling `deriveVia`
    // replaced.
    class Misdeclared extends CardDef {
      @field listId = contains(StringField);
      @field openCount = contains(NumberField, {
        computeVia: { query: { type: 'Task' }, lag: 0 },
      } as any);
    }
    // Derived fields beside a computed and a plain field.
    class Older extends CardDef {
      @field count = contains(NumberField, {
        deriveVia: { query: { type: 'Task' } },
      });
      @field own = contains(NumberField, {
        deriveVia: { query: { type: 'Task' }, lag: 0 },
      });
      @field shout = contains(StringField, {
        computeVia: function (this: Older) {
          return 'x';
        },
      });
      @field plain = contains(NumberField);
    }
    await setupIntegrationTestRealm({
      skipBootIndex: true,
      mockMatrixUtils,
      contents: {
        'test-cards.gts': {
          Task,
          Plain,
          TodoList,
          Older,
          Misdeclared,
          Renamed,
        },
      },
    });
    return { Task, Plain, TodoList, Older, Misdeclared, Renamed };
  }

  test('a card with no derived field has the definition it had before', async function (assert) {
    let { Plain } = await cards();
    let defs = fieldDefs(Plain as unknown as typeof CardDef);
    assert.false(
      JSON.stringify(defs).includes('computeVia'),
      'no definition gained a member',
    );
    assert.deepEqual(Object.keys(defs.title).sort(), [
      'fieldOrCard',
      'isComputed',
      'isPrimitive',
      'query',
      'searchable',
      'serializerName',
      'type',
    ]);
    assert.strictEqual(
      JSON.stringify(defs.title),
      JSON.stringify({
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: defs.title.fieldOrCard,
      }),
      'byte for byte',
    );
    assert.strictEqual(defs.title.fieldOrCard.name, 'StringField');
    assert.true(defs.shout.isComputed);
    assert.false(defs.tags.isComputed);
    assert.strictEqual(defs.tags.type, 'containsMany');
  });

  test('a derived field records its declaration as data on its definition', async function (assert) {
    let { TodoList } = await cards();
    let defs = fieldDefs(TodoList as unknown as typeof CardDef);
    assert.true(defs.openCount.isComputed, 'skipped wherever a computed is');
    let task = defs.openCount.deriveVia.query.type;
    assert.strictEqual(task.name, 'Task', 'the class is named by its ref');
    assert.true(task.module.includes('test-cards'), task.module);
    assert.deepEqual(defs.openCount.deriveVia, {
      query: { type: task, filter: { eq: { listId: '$this.listId' } } },
      lag: '5s',
    });
    assert.deepEqual(
      defs.later.deriveVia,
      {
        query: { type: task, select: ['points'] },
        transform: { $bxl: 'map(.points) | add' },
        lag: 'on-read',
      },
      'a function answering the class is called',
    );
    assert.deepEqual(defs.labels.deriveVia, { query: { type: 'Task' } });
    assert.strictEqual(defs.labels.type, 'containsMany');
    assert.false(
      'computeVia' in defs.openCount,
      'the declaration is not recorded under computeVia',
    );
    assert.true(defs.shout.isComputed);
    assert.false('computeVia' in defs.shout, 'a function is not recorded');
    assert.false('computeVia' in defs.listId);
    assert.false(defs.listId.isComputed);
  });

  test('each field’s deriveVia is its declaration, and a computed or plain field declares nothing', async function (assert) {
    let { Older } = await cards();
    let defs = fieldDefs(Older as unknown as typeof CardDef);
    assert.deepEqual(defs.count.deriveVia, { query: { type: 'Task' } });
    assert.true(defs.count.isComputed);
    assert.deepEqual(defs.own.deriveVia, {
      query: { type: 'Task' },
      lag: 0,
    });
    assert.false('computeVia' in defs.shout, 'a computed keeps its function');
    assert.false('computeVia' in defs.plain);
    assert.false(defs.plain.isComputed);
  });

  test('a field that gives its query to computeVia is refused as use-deriveVia, and is held as a derived field', async function (assert) {
    let { Misdeclared } = await cards();
    let recorded = getFieldDefinitions(
      CardAPI,
      Misdeclared as unknown as typeof CardDef,
    );
    let defs = fieldDefs(Misdeclared as unknown as typeof CardDef);
    assert.deepEqual(Object.keys(recorded.derivedRefused!), ['openCount']);
    assert.strictEqual(
      recorded.derivedRefused!.openCount.code,
      'use-deriveVia',
    );
    assert.true(defs.openCount.isComputed, 'left out of a save');
    assert.false('deriveVia' in defs.openCount, 'no declaration is recorded');
    assert.false('computeVia' in defs.openCount);

    let resource = {
      id: `${testRealmURL}Misdeclared/1`,
      attributes: { listId: 'a', openCount: 3 },
      meta: {
        adoptsFrom: {
          module: `${testRealmURL}test-cards`,
          name: 'Misdeclared',
        },
      },
    };
    let card = (await createFromSerialized(
      resource as any,
      { data: resource } as any,
      undefined,
    )) as any;
    assert.strictEqual(card.openCount, 3, 'the object is never run');
    card.openCount = 9;
    assert.strictEqual(card.openCount, 3, 'an assignment does nothing');
    assert.false('openCount' in serializeCard(card, {}).data.attributes!);
  });

  test('a field with both computeVia and deriveVia is an error where its class is defined', async function (assert) {
    assert.throws(() => {
      class Both extends CardDef {
        @field openCount = contains(NumberField, {
          computeVia: function () {
            return 1;
          },
          deriveVia: { query: { type: 'Task' } },
        });
      }
      return Both;
    }, /"openCount" has both computeVia and deriveVia/);
  });

  test('a field declared with rollupVia records the same declaration as deriveVia, under deriveVia', async function (assert) {
    let { TodoList, Renamed } = await cards();
    let defs = fieldDefs(TodoList as unknown as typeof CardDef);
    let renamed = fieldDefs(Renamed as unknown as typeof CardDef);
    assert.true(renamed.openCount.isComputed);
    assert.deepEqual(renamed.openCount.deriveVia, defs.openCount.deriveVia);
    assert.deepEqual(renamed.later.deriveVia, defs.later.deriveVia);
    assert.false('rollupVia' in renamed.openCount, 'recorded as deriveVia');
  });

  test('a field with both deriveVia and rollupVia is an error where its class is defined', async function (assert) {
    assert.throws(() => {
      class Both extends CardDef {
        @field openCount = contains(NumberField, {
          deriveVia: { query: { type: 'Task' } },
          rollupVia: { query: { type: 'Task' } },
        });
      }
      return Both;
    }, /"openCount" has both deriveVia and rollupVia/);
  });

  test('a computed made by expression() records its program, and the recorded program gives what the card computes', async function (assert) {
    await cards();
    class Line extends CardDef {
      @field name = contains(StringField);
      @field price = contains(NumberField);
      @field qty = contains(NumberField);
      @field total = contains(NumberField, {
        computeVia: expression('ROUND(.price * .qty, 2)'),
      });
      @field label = contains(StringField, {
        computeVia: expression(fx`Name & " x" & Qty`),
      });
      @field slash = contains(StringField, {
        computeVia: expression(jq`"\(.name)/\(.qty)"`),
      });
      @field large = contains(BooleanField, {
        computeVia: expression('.total > 100'),
      });
      @field shout = contains(StringField, {
        computeVia: function (this: Line) {
          return `${this.name}!`;
        },
      });
    }
    let defs = fieldDefs(Line as unknown as typeof CardDef);
    assert.deepEqual(defs.total.computeVia, {
      expression: 'ROUND(.price * .qty, 2)',
      compiled: 'ROUND(.price * .qty; 2)',
    });
    assert.strictEqual(defs.label.computeVia.expression, 'Name & " x" & Qty');
    assert.true(defs.total.isComputed);
    assert.false('computeVia' in defs.shout, 'a function is not recorded');
    assert.false('computeVia' in defs.price);

    // The realm server runs the recorded program over the card's stored
    // fields, each result going into the input for the next. The card
    // computes the same fields itself, as it does in a render.
    let stored = { name: 'Bolt M8', price: 33.335, qty: 7 };
    let line = new Line(stored);
    let input: Record<string, unknown> = { ...stored };
    for (let name of ['total', 'label', 'slash', 'large']) {
      let value = prepareBxl(defs[name].computeVia.compiled, {
        readableSyntax: false,
      }).evaluate(input).value;
      input[name] = value;
      assert.strictEqual(value, (line as any)[name], name);
    }
    assert.strictEqual(line.total, 233.35);
    assert.true(line.large);
  });

  test('a derived field holds what the document carries, is never set and is left out of a save', async function (assert) {
    await cards();
    let resource = {
      id: `${testRealmURL}TodoList/values`,
      attributes: { listId: 'a', openCount: 7, labels: ['x', 'y'] },
      meta: {
        adoptsFrom: { module: `${testRealmURL}test-cards`, name: 'TodoList' },
      },
    };
    let list = (await createFromSerialized(
      resource as any,
      { data: resource } as any,
      undefined,
    )) as any;
    assert.strictEqual(list.openCount, 7);
    assert.deepEqual([...list.labels], ['x', 'y']);
    assert.notStrictEqual(
      typeof list.later,
      'number',
      'nothing is computed in the tab',
    );
    assert.strictEqual(list.shout, 'a!', 'a function computed still runs');

    (list as any).openCount = 99;
    assert.strictEqual(list.openCount, 7, 'an assignment does nothing');

    assert.deepEqual(
      Object.keys(getFields(list)).filter((n) =>
        ['listId', 'openCount', 'later', 'labels', 'shout'].includes(n),
      ),
      ['listId'],
      'listed on the terms a computed is',
    );
    let all = getFields(list, { includeComputeds: true });
    assert.ok(all.labels);
    assert.ok(all.shout);
    assert.strictEqual(all.openCount!.computeVia, undefined);

    let saved = serializeCard(list, {}).data.attributes!;
    assert.strictEqual(saved.listId, 'a');
    assert.false('openCount' in saved);
    assert.false('labels' in saved);
    assert.false('shout' in saved);
    let whole = serializeCard(list, { includeComputeds: true }).data
      .attributes!;
    assert.strictEqual(whole.openCount, 7, 'a render still writes it out');
    assert.deepEqual(whole.labels, ['x', 'y']);
    assert.strictEqual(whole.shout, 'a!');
  });

  test('a reload brings the derived annotation and records the fields it changed', async function (assert) {
    await cards();
    let id = `${testRealmURL}TodoList/reloaded`;
    let doc = (openCount: number, meta: Record<string, unknown> = {}) => {
      let resource = {
        id,
        attributes: { listId: 'a', openCount },
        meta: {
          adoptsFrom: {
            module: `${testRealmURL}test-cards`,
            name: 'TodoList',
          },
          ...meta,
        },
      };
      return { data: resource } as any;
    };
    let first = doc(1, {
      generation: 4,
      annotations: {
        fields: { openCount: { derived: { pending: true, lag: '5s' } } },
      },
    });
    let list = (await createFromSerialized(
      first.data,
      first,
      undefined,
    )) as any;
    let own = annotations(list, 'openCount');
    assert.deepEqual(own.derived, { pending: true, lag: '5s' });
    assert.strictEqual(own.status.phase, 'pending');
    assert.true(own.status.pending);
    assert.deepEqual(own.changes, [], 'a first load changes nothing');
    assert.true(annotations(list).fields.status.pending);
    assert.deepEqual(annotations(list).fields.having.derived, ['openCount']);
    assert.strictEqual(annotations(list, 'listId').status.phase, 'settled');

    await updateFromSerialized(
      list,
      doc(2, {
        generation: 5,
        annotations: {
          fields: { openCount: { derived: { pending: false, lag: '5s' } } },
        },
      }),
    );
    own = annotations(list, 'openCount');
    assert.strictEqual(list.openCount, 2);
    assert.false(own.status.pending);
    assert.strictEqual(own.changes.length, 1);
    assert.strictEqual(own.changes[0].origin, 'server');
    assert.strictEqual(own.changes[0].generation, 5);
    assert.strictEqual(typeof own.changes[0].id, 'string');
    assert.strictEqual(typeof own.changes[0].at, 'number');
    assert.deepEqual(annotations(list, 'listId').changes, []);

    // A field out of date until someone reads it fresh is behind, not
    // pending, and so is the card's fold over its fields.
    await updateFromSerialized(
      list,
      doc(2, {
        generation: 6,
        annotations: {
          fields: {
            openCount: {
              derived: { pending: false, behind: true, lag: 'on-read' },
            },
          },
        },
      }),
    );
    own = annotations(list, 'openCount');
    assert.strictEqual(own.status.phase, 'behind');
    assert.false(own.status.pending);
    assert.true(own.status.behind);
    assert.strictEqual(annotations(list).fields.status.phase, 'behind');
    assert.false(annotations(list).fields.status.pending);

    // The same value again is no change, and a document without the member
    // clears what the server wrote.
    await updateFromSerialized(list, doc(2, { generation: 7 }));
    own = annotations(list, 'openCount');
    assert.strictEqual(own.derived, undefined);
    assert.strictEqual(own.changes.length, 1);
  });
});

const presenceKind = {
  name: 'test-presence',
  subjects: 'field' as const,
  lifetime: 'live' as const,
  shape: 'by-actor' as const,
  writer: 'this test',
  status: false,
};
const scoreKind = {
  name: 'test-score',
  subjects: 'field' as const,
  lifetime: 'stable' as const,
  shape: 'one' as const,
  writer: 'this test',
  status: false,
};

module('Integration | annotations', function (hooks) {
  setupRenderingTest(hooks);
  hooks.afterEach(function () {
    delete (globalThis as any).__boxelRenderContext;
  });

  let n = 0;
  let card = () => `${testRealmURL}annotated/${n++}`;
  let ana = { id: '@ana:localhost', name: 'Ana', agent: false };
  let bot = { id: '@bot:localhost', name: 'Bot', agent: true };

  test('a subject with no annotation reads as one shared settled set', function (assert) {
    let id = card();
    let none = annotationsFor(id, 'a');
    assert.strictEqual(none, annotationsFor(card(), 'b'));
    assert.strictEqual(none, annotationsFor(id));
    assert.strictEqual(none, annotationsFor(undefined, 'a'));
    assert.true(Object.isFrozen(none));
    assert.deepEqual(none.status, {
      phase: 'settled',
      pending: false,
      behind: false,
      valid: true,
      issues: [],
    });
    assert.strictEqual(none.derived, undefined);
    assert.deepEqual(none.changes, []);
    assert.strictEqual(none.get('nothing-registered'), undefined);
  });

  test('reads are tracked for each field and each kind', function (assert) {
    let id = card();
    setAnnotation(id, 'a', 'derived', { pending: true, lag: '1s' });
    setAnnotation(id, 'a', 'changes', { id: '1', at: 1, origin: 'server' });
    setAnnotation(id, 'b', 'derived', { pending: false, lag: '1s' });
    let runs = 0;
    let derivedOfA = createCache(() => {
      runs++;
      return annotationsFor(id, 'a').derived?.pending;
    });
    assert.true(getValue(derivedOfA));
    assert.strictEqual(runs, 1);

    setAnnotation(id, 'b', 'derived', { pending: true, lag: '1s' });
    getValue(derivedOfA);
    assert.strictEqual(runs, 1, 'another field changing does not run it');

    setAnnotation(id, 'a', 'changes', { id: '2', at: 2, origin: 'local' });
    getValue(derivedOfA);
    assert.strictEqual(runs, 1, 'nor the same field’s changes growing');

    setAnnotation(id, 'a', 'derived', { pending: true, lag: '1s' });
    getValue(derivedOfA);
    assert.strictEqual(runs, 1, 'nor the same payload set again');

    setAnnotation(id, 'a', 'derived', { pending: false, lag: '1s' });
    assert.false(getValue(derivedOfA));
    assert.strictEqual(runs, 2, 'its own kind changing does');

    let folds = 0;
    let fold = createCache(() => {
      folds++;
      return annotationsFor(id).fields.status.pending;
    });
    assert.true(getValue(fold), 'b is still pending');
    setAnnotation(id, 'b', 'derived', { pending: false, lag: '1s' });
    assert.false(getValue(fold));
    assert.strictEqual(folds, 2, 'the fold follows every field');
  });

  test('a list keeps its limit, newest first, and a by-actor kind one payload for each actor', function (assert) {
    let id = card();
    for (let i = 0; i < 8; i++) {
      setAnnotation(id, 'a', 'changes', {
        id: `c${i}`,
        at: i,
        origin: 'server',
      });
    }
    assert.deepEqual(
      annotationsFor(id, 'a').changes.map((entry) => entry.id),
      ['c7', 'c6', 'c5', 'c4', 'c3'],
    );

    registerKind(presenceKind);
    setAnnotation(id, 'a', 'test-presence', {
      actor: ana,
      activity: 'viewing',
    });
    setAnnotation(id, 'a', 'test-presence', {
      actor: bot,
      activity: 'proposing',
    });
    setAnnotation(id, 'a', 'test-presence', {
      actor: ana,
      activity: 'editing',
    });
    assert.deepEqual(
      (annotationsFor(id, 'a').get('test-presence') as any[]).map((p) => [
        p.actor.id,
        p.activity,
      ]),
      [
        [ana.id, 'editing'],
        [bot.id, 'proposing'],
      ],
    );
    clearAnnotation(id, 'a', 'test-presence', ana.id);
    assert.deepEqual(
      (annotationsFor(id, 'a').get('test-presence') as any[]).map(
        (p) => p.actor.id,
      ),
      [bot.id],
    );
    assert.throws(
      () =>
        setAnnotation(id, 'a', 'test-presence', { activity: 'viewing' } as any),
      /names none/,
    );
    assert.throws(
      () => setAnnotation(id, 'a', 'unheard-of', {}),
      /not registered/,
    );
    assert.throws(
      () => setAnnotation(id, undefined, 'derived', {} as any),
      /not about a card/,
    );
  });

  test('a failed refresh is an issue beside a settled value, and a card can be annotated', function (assert) {
    let id = card();
    setAnnotation(id, 'a', 'derived', {
      pending: false,
      lag: '1s',
      error: 'boom',
    });
    let { status } = annotationsFor(id, 'a');
    assert.strictEqual(status.phase, 'settled');
    assert.false(status.pending);
    assert.true(status.valid);
    assert.deepEqual(status.issues, [
      { kind: 'derived', severity: 'warning', message: 'boom' },
    ]);
    let fold = annotationsFor(id).fields;
    assert.strictEqual(fold.status.issues[0].field, 'a');
    assert.deepEqual(fold.having.derived, ['a']);

    setAnnotation(id, undefined, 'changes', {
      id: 'c',
      at: 1,
      origin: 'server',
    });
    assert.strictEqual(annotationsFor(id).changes[0].id, 'c');
    assert.deepEqual(annotationsFor(id, 'a').changes, []);
  });

  test('a kind registered elsewhere is read with get', function (assert) {
    registerKind(scoreKind);
    let id = card();
    setAnnotation(id, 'a', 'test-score', { score: 3 });
    assert.deepEqual(annotationsFor(id, 'a').get('test-score'), { score: 3 });
  });

  test('a render whose output is stored sees no live kind, and a stable one', function (assert) {
    registerKind(scoreKind);
    let id = card();
    setAnnotation(id, 'a', 'derived', { pending: true, lag: '1s' });
    setAnnotation(id, 'a', 'changes', { id: '1', at: 1, origin: 'server' });
    setAnnotation(id, 'a', 'test-score', { score: 3 });
    setAnnotation(id, 'b', 'derived', { pending: true, lag: '1s' });

    (globalThis as any).__boxelRenderContext = true;
    let stored = annotationsFor(id, 'a');
    assert.strictEqual(stored.derived, undefined);
    assert.deepEqual(stored.changes, []);
    assert.strictEqual(stored.status.phase, 'settled');
    assert.deepEqual(stored.get('test-score'), { score: 3 });
    assert.strictEqual(
      annotationsFor(id, 'b'),
      annotationsFor(card(), 'x'),
      'a field with only live kinds reads as the shared empty set',
    );
    assert.deepEqual(annotationsFor(id).fields.having, {
      'test-score': ['a'],
    });
    assert.false(annotationsFor(id).fields.status.pending);

    delete (globalThis as any).__boxelRenderContext;
    assert.true(annotationsFor(id, 'a').derived!.pending);
  });
});
