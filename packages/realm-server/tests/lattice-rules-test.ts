import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  SupportedMimeType,
  VirtualNetwork,
  rri,
  type DBAdapter,
  type Definition,
  type DefinitionLookup,
  type FieldDefinition,
  type Realm,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import { dirSync } from 'tmp';
import { captureRuleDeclarations } from '@cardstack/runtime-common/lattice/capture';
import { latticeEnabled } from '@cardstack/runtime-common/lattice/flag';
import {
  lowerRealmRules,
  resolveRuleType,
  type RuleType,
} from '@cardstack/runtime-common/lattice/rules';
import { plainTypeOf } from '@cardstack/runtime-common/lattice/plain-fields';
import { storedValues } from '@cardstack/runtime-common/lattice/stored-values';
import { createRealm, realmConfigCardJSON, setupDB } from './helpers/index.ts';
import { standInPrerenderer } from './helpers/lattice-stack.ts';

// Lowering works from stored definitions alone, so these tests build the
// definitions by hand and need no realm, database or render.

const realm = 'http://lattice-rules/';
const cards = `${realm}cards`;

function field(
  module: string,
  over: Partial<FieldDefinition> = {},
): FieldDefinition {
  return {
    type: 'contains',
    isPrimitive: true,
    isComputed: false,
    // As real definitions spell them: a string field is the class card-api
    // defines, and number and boolean are their own modules' default exports.
    fieldOrCard:
      module === '@cardstack/base/string'
        ? { module: rri('@cardstack/base/card-api'), name: 'StringField' }
        : { module: rri(module), name: 'default' },
    ...over,
  };
}
const number = () => field('@cardstack/base/number');
const string = () => field('@cardstack/base/string');

function definition(
  name: string,
  fields: Record<string, FieldDefinition>,
  latticeRules?: Definition['latticeRules'],
): [string, RuleType] {
  let names = Object.keys(fields);
  return [
    `${cards}/${name}`,
    {
      realm,
      definition: {
        type: 'card-def',
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
        fieldDefs: Object.fromEntries(
          names.map((n, i) => [`f${i}`, fields[n]]),
        ),
        ...(latticeRules === undefined ? {} : { latticeRules }),
      },
    },
  ];
}

const task = () =>
  definition('Task', {
    listId: string(),
    done: field('@cardstack/base/boolean'),
    points: number(),
    label: field('@cardstack/base/string', {
      isComputed: true,
    }),
  });

function lowerList(rules: Definition['latticeRules'], extra = {}) {
  return lowerRealmRules(
    new Map([
      task(),
      definition(
        'TodoList',
        {
          listId: string(),
          openCount: number(),
          total: number(),
          summary: field(`${cards}`, { isPrimitive: false }),
          rows: field(`${cards}`, { isPrimitive: false, type: 'containsMany' }),
          owner: field(`${cards}`, { isPrimitive: false, type: 'linksTo' }),
          ...extra,
        },
        rules,
      ),
    ]),
  );
}
const listKey = `${cards}/TodoList`;
const codes = (r: ReturnType<typeof lowerList>) =>
  Object.fromEntries(r.refused.map((x) => [x.field, x.code]));

module(basename(import.meta.filename), function () {
  module('Lattice rules: lowering from definitions', function () {
    test('a rule with an equality on the owner is keyed and runs at once', function (assert) {
      let { rules, refused } = lowerList({
        openCount: {
          query: {
            type: 'Task',
            filter: {
              every: [
                { eq: { listId: '$this.listId' } },
                { eq: { done: false } },
              ],
            },
          },
        },
      });
      assert.deepEqual(refused, []);
      let rule = rules.get(`${listKey}.openCount`)!;
      assert.strictEqual(rule.queriedType, `${cards}/Task`);
      assert.deepEqual(rule.joinKeys, [
        { queriedPath: 'listId', ownerPath: 'listId' },
      ]);
      assert.deepEqual(rule.lag, { kind: 'zero', ms: 0 });
      assert.false(rule.lagHeld);
      assert.strictEqual(rule.ownerRealm, realm);
    });

    test('a rule with no equality on the owner runs once a second, whatever lag it asks for', function (assert) {
      let { rules } = lowerList({
        openCount: { query: { type: 'Task' } },
        total: {
          query: { type: 'Task', filter: { in: { listId: ['$this.listId'] } } },
          lag: 0,
        },
      });
      let whole = rules.get(`${listKey}.openCount`)!;
      assert.deepEqual(whole.lag, { kind: 'period', ms: 1000 });
      assert.false(whole.lagHeld, 'a default is not a held lag');
      let held = rules.get(`${listKey}.total`)!;
      assert.deepEqual(held.lag, { kind: 'period', ms: 1000 });
      assert.true(held.lagHeld);
    });

    test('what a field may hold comes from its declaration', function (assert) {
      let { rules, refused } = lowerList({
        total: {
          query: { type: 'Task', select: ['points'] },
          transform: 'sum',
        },
        summary: {
          query: { type: 'Task', select: ['points'] },
          transform: 'x',
        },
        rows: {
          query: {
            type: 'Task',
            select: ['points'],
            sort: { by: 'points', direction: 'desc' },
            limit: 3,
          },
          transform: 'page',
        },
        owner: { query: { type: 'Task' } },
      });
      assert.deepEqual([...rules.keys()].sort(), [
        `${listKey}.rows`,
        `${listKey}.summary`,
        `${listKey}.total`,
      ]);
      assert.deepEqual(codes({ rules, refused }), { owner: 'field-type' });
      assert.strictEqual(rules.get(`${listKey}.rows`)!.limit, 3);
    });

    test('each refusal names the field and says why', function (assert) {
      let result = lowerList(
        {
          missing: { query: { type: 'Task' } },
          'summary.count': { query: { type: 'Task' } },
          openCount: { query: { type: 'Nowhere' } },
          total: { query: { type: 'Task' }, lag: 'soon' },
          rows: { query: { type: 'Task', limit: 3 } },
          listId: { query: { type: 'Task', filter: { eq: { label: 'x' } } } },
          owner: 'not a rule',
          computed: { query: { type: 'Task' } },
        } as any,
        { computed: field('@cardstack/base/number', { isComputed: true }) },
      );
      assert.deepEqual(codes(result), {
        missing: 'unknown-field',
        'summary.count': 'nested-field',
        openCount: 'unknown-type',
        total: 'bad-lag',
        rows: 'limit-without-sort',
        listId: 'reads-js-computed',
        owner: 'bad-declaration',
        computed: 'field-type',
      });
      assert.strictEqual(result.rules.size, 0);
      for (let refused of result.refused) {
        assert.strictEqual(refused.ownerType, listKey);
        assert.ok(refused.message.length > 10, refused.message);
      }
    });

    test('a declaration that could not be copied is one refusal for the type', function (assert) {
      let { refused } = lowerList('latticeRules is not plain data: cyclic');
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0].code, 'bad-declaration');
      assert.true(refused[0].message.includes('cyclic'));
    });

    test('a rule in another realm is refused', function (assert) {
      let [taskKey, taskType] = task();
      let { refused } = lowerRealmRules(
        new Map([
          [taskKey, { ...taskType, realm: 'http://elsewhere/' }],
          definition(
            'TodoList',
            { openCount: number() },
            { openCount: { query: { type: 'Task' } } },
          ),
        ]),
      );
      assert.deepEqual(
        refused.map((r) => r.code),
        ['other-realm-unreadable'],
      );
    });

    test('a rule that reads another rule sits a level above it', function (assert) {
      let { rules, refused } = lowerRealmRules(
        new Map([
          task(),
          definition(
            'TodoList',
            { listId: string(), boardId: string(), openCount: number() },
            {
              openCount: {
                query: {
                  type: 'Task',
                  filter: { eq: { listId: '$this.listId' } },
                },
                lag: 'downstream',
              },
            },
          ),
          definition(
            'Board',
            { boardId: string(), open: number() },
            {
              open: {
                query: {
                  type: 'TodoList',
                  filter: { eq: { boardId: '$this.boardId' } },
                  select: ['openCount'],
                },
                transform: 'sum',
              },
            },
          ),
        ]),
      );
      assert.deepEqual(refused, []);
      assert.strictEqual(rules.get(`${listKey}.openCount`)!.level, 1);
      let board = rules.get(`${cards}/Board.open`)!;
      assert.strictEqual(board.level, 2);
      assert.deepEqual(board.reads, [`${listKey}.openCount`]);
    });
  });

  module('Lattice rules: plain field types', function () {
    let typed = (module: string, name: string) =>
      field('', { fieldOrCard: { module: rri(module), name } as any });

    test('a string, number or boolean field is known by every spelling a definition gives it', function (assert) {
      for (let base of ['@cardstack/base/', 'https://cardstack.com/base/']) {
        assert.strictEqual(
          plainTypeOf(typed(`${base}card-api`, 'StringField')),
          'string',
          'the class card-api defines',
        );
        assert.strictEqual(
          plainTypeOf(typed(`${base}string`, 'default')),
          'string',
        );
        assert.strictEqual(
          plainTypeOf(typed(`${base}number`, 'default')),
          'number',
        );
        assert.strictEqual(
          plainTypeOf(typed(`${base}card-api`, 'NumberField')),
          'number',
        );
        assert.strictEqual(
          plainTypeOf(typed(`${base}boolean`, 'default')),
          'boolean',
        );
        assert.strictEqual(
          plainTypeOf(typed(`${base}card-api`, 'TextAreaField')),
          undefined,
          'another type is not one of them',
        );
      }
    });

    test('a written card gives its row a string field declared the way card-api names it', function (assert) {
      let stored = storedValues(
        definition('List', {
          listId: typed('@cardstack/base/card-api', 'StringField'),
          count: number(),
        })[1].definition,
        { attributes: { listId: 'a', count: 2 } },
        { attributes: ['listId', 'count'], relationships: [] },
        `${realm}List/1`,
      );
      assert.deepEqual(stored.attributes, { listId: 'a', count: 2 });
      assert.deepEqual(stored.leftOut, []);
    });

    test('a rule may fill a string field declared the way card-api names it', function (assert) {
      let result = lowerList({ label: { query: { type: 'Task' } } } as any, {
        label: typed('@cardstack/base/card-api', 'StringField'),
      });
      assert.deepEqual(codes(result), {});
    });
  });

  module('Lattice rules: naming, capture and the flag', function () {
    test('a queried type is named from the owner’s module', function (assert) {
      let owner = `${realm}board/app`;
      assert.strictEqual(resolveRuleType('Task', owner), `${owner}/Task`);
      assert.strictEqual(
        resolveRuleType('./cards/Task', owner),
        `${realm}board/cards/Task`,
      );
      assert.strictEqual(
        resolveRuleType({ module: '../cards.gts', name: 'Task' }, owner),
        `${realm}cards/Task`,
      );
      assert.strictEqual(resolveRuleType(7, owner), undefined);
      assert.strictEqual(resolveRuleType({ module: './x' }, owner), undefined);
    });

    test('capture copies data and reports what it cannot copy', function (assert) {
      assert.strictEqual(captureRuleDeclarations(undefined), undefined);
      assert.strictEqual(captureRuleDeclarations({}), undefined);
      let declared = { n: { query: { type: 'Task' }, run() {} } };
      let copy = captureRuleDeclarations(declared);
      assert.deepEqual(copy, { n: { query: { type: 'Task' } } });
      assert.notStrictEqual((copy as any).n, declared.n);
      assert.strictEqual(typeof captureRuleDeclarations([]), 'string');
      let cyclic: any = {};
      cyclic.self = cyclic;
      assert.strictEqual(typeof captureRuleDeclarations(cyclic), 'string');
      assert.strictEqual(
        typeof captureRuleDeclarations({ n: 'x'.repeat(70_000) }),
        'string',
      );
    });

    test('the flag is on only for an explicit true', function (assert) {
      assert.true(latticeEnabled({ lattice: true }));
      assert.false(latticeEnabled({ lattice: 'true' }));
      assert.false(latticeEnabled({}));
      assert.false(latticeEnabled(undefined));
    });
  });

  // The realm's own leg: the flag in `realm.json`, the rule-declaring types
  // found from the types the index lists, their definitions asked of the
  // lookup, and refusals answered by `_indexing-errors`. No definition is
  // cached anywhere and nothing is rendered, so the host's capture is not
  // what is under test here.
  for (let enabled of [true, false]) {
    module(
      `Lattice rules: a realm with the flag ${enabled ? 'on' : 'off'}`,
      function (hooks) {
        let realmURL = `http://lattice-rules-${enabled ? 'on' : 'off'}/`;
        let cardsModule = `${realmURL}cards`;
        let realm: Realm;
        let dbAdapter: DBAdapter;
        let lookups: string[] = [];

        function named(name: string, type: RuleType): Definition {
          return {
            ...type.definition,
            codeRef: { module: rri(cardsModule), name },
          };
        }
        const known: Record<string, Definition> = {
          Task: named('Task', task()[1]),
          TodoList: named(
            'TodoList',
            definition(
              'TodoList',
              { listId: string(), openCount: number(), total: number() },
              {
                openCount: {
                  query: {
                    type: 'Task',
                    filter: { eq: { listId: '$this.listId' } },
                  },
                },
                total: { query: { type: 'Task' }, lag: 'whenever' },
                missing: { query: { type: 'Task' } },
              },
            )[1],
          ),
        };

        function lookup(): DefinitionLookup {
          let self = {
            async lookupDefinition(ref: ResolvedCodeRef) {
              lookups.push(`${ref.module}/${ref.name}`);
              if (ref.module === cardsModule && known[ref.name]) {
                return known[ref.name];
              }
              throw new Error(`no definition for ${JSON.stringify(ref)}`);
            },
            async lookupCachedDefinition() {
              return undefined;
            },
            async lookupCachedDefinitionEntry() {
              return { status: 'not-cached' as const };
            },
            async invalidate() {
              return [];
            },
            async clearRealmDefinitions() {},
            async clearAllDefinitions() {},
            async getCachedDefinitions() {
              return undefined;
            },
            async populateDefinitionCacheEntry() {
              return undefined;
            },
            async getCachedDefinitionsBatch() {
              return {};
            },
            // Unchanged definitions, so the realm keeps the rules it read.
            definitionGeneration() {
              return 0;
            },
            registerRealm() {},
            forRealm() {
              return self;
            },
          } as unknown as DefinitionLookup;
          return self;
        }

        setupDB(hooks, {
          before: async (adapter, publisher, runner) => {
            dbAdapter = adapter;
            ({ realm } = await createRealm({
              dir: dirSync().name,
              realmURL,
              permissions: { '*': ['read', 'write'] },
              virtualNetwork: new VirtualNetwork(),
              publisher,
              runner,
              dbAdapter: adapter,
              withWorker: true,
              prerenderer: standInPrerenderer(realmURL, {
                shut: undefined,
                visits: 0,
                seen: [],
              }),
              definitionLookup: lookup(),
              fileSystem: {
                'realm.json': realmConfigCardJSON({
                  name: 'Lattice rules',
                  config: enabled ? { lattice: true } : {},
                }),
                'cards.gts': `export class TodoList {} export class Task {}`,
                // The one instance whose type declares rules. Nothing is an
                // instance of the type its rules query.
                'TodoList/1.json': {
                  data: {
                    type: 'card',
                    attributes: { listId: 'one' },
                    meta: {
                      adoptsFrom: { module: rri('../cards'), name: 'TodoList' },
                    },
                  },
                },
              },
            }));
            await realm.start();
          },
        });

        test(`rules are ${enabled ? 'lowered and refusals reported' : 'not read'}`, async function (assert) {
          assert.strictEqual(await realm.latticeEnabled(), enabled);
          let rules = await realm.latticeRules();
          let response = await realm.handle(
            new Request(`${realmURL}_indexing-errors`, {
              headers: { Accept: SupportedMimeType.JSONAPI },
            }),
          );
          assert.strictEqual(response!.status, 200);
          let findings = ((await response!.json()).data as any[]).filter(
            (f) => f.type === 'rule-refused',
          );
          if (enabled) {
            assert.deepEqual(
              [...rules!.rules.keys()],
              [`${cardsModule}/TodoList.openCount`],
            );
            assert.strictEqual(
              lookups.filter((l) => l === `${cardsModule}/TodoList`).length,
              1,
              'the indexed type that declares rules was asked for once',
            );
            assert.strictEqual(
              lookups.filter((l) => l === `${cardsModule}/Task`).length,
              1,
              'and the type its rules query once, for the two askers',
            );
            assert.deepEqual(
              findings.map((f) => [f.attributes.field, f.attributes.code]),
              [
                ['missing', 'unknown-field'],
                ['total', 'bad-lag'],
              ],
            );
            assert.strictEqual(
              findings[0].attributes.url,
              `${cardsModule}/TodoList`,
            );
            assert.ok(findings[1].attributes.message.includes('lag'));
            assert.strictEqual(
              await dbAdapterCount(),
              0,
              'no module row was read: none is cached',
            );
            assert.true(
              rules!.unresolved!.every(
                (u) => !u.type.startsWith(`${cardsModule}/T`),
              ),
            );
          } else {
            assert.strictEqual(rules, undefined);
            assert.deepEqual(findings, []);
            assert.deepEqual(
              lookups.filter((l) => l.startsWith(cardsModule)),
              [],
              'no definition of the realm is asked for',
            );
          }
        });

        async function dbAdapterCount() {
          let rows = await dbAdapter.execute(
            `SELECT count(*)::int AS n FROM modules WHERE resolved_realm_url = $1`,
            { bind: [realmURL] },
          );
          return (rows[0] as { n: number }).n;
        }
      },
    );
  }
});
