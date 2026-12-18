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
import {
  captureDerivedDeclaration,
  isInvalidDerived,
} from '@cardstack/runtime-common/invalidation/capture';
import { getFieldDefinitions } from '@cardstack/runtime-common/definitions';
import { derivedFieldsEnabled } from '@cardstack/runtime-common/invalidation/flag';
import {
  lowerRealmRules,
  resolveRuleType,
  type RuleType,
} from '@cardstack/runtime-common/invalidation/rules';
import { plainTypeOf } from '@cardstack/runtime-common/invalidation/plain-fields';
import { storedValues } from '@cardstack/runtime-common/invalidation/stored-values';
import { createRealm, realmConfigCardJSON, setupDB } from './helpers/index.ts';
import {
  standInPrerenderer,
  withDerived,
  type DerivedDeclarations,
  bxl,
} from './helpers/derived-fields-stack.ts';

// Lowering works from stored definitions alone, so these tests build the
// definitions by hand and need no realm, database or render.

const realm = 'http://derived-fields-rules/';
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
  derived?: DerivedDeclarations,
): [string, RuleType] {
  let names = Object.keys(fields);
  return [
    `${cards}/${name}`,
    {
      realm,
      definition: withDerived(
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
      ),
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

function lowerList(rules: DerivedDeclarations, extra = {}) {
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
  module('derived-field rules: lowering from definitions', function () {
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
      assert.false(rule.holdable, 'a keyed rule is never held');
      assert.strictEqual(rule.ownerRealm, realm);
    });

    test('a rule with no equality on the owner defaults to once a second, and one asked for at once keeps its lag and can be held', function (assert) {
      let { rules } = lowerList({
        openCount: { query: { type: 'Task' } },
        total: {
          query: { type: 'Task', filter: { in: { listId: ['$this.listId'] } } },
          lag: 0,
        },
      });
      let whole = rules.get(`${listKey}.openCount`)!;
      assert.deepEqual(whole.lag, { kind: 'period', ms: 1000 });
      assert.false(whole.holdable, 'a default is not a held lag');
      let held = rules.get(`${listKey}.total`)!;
      assert.deepEqual(
        held.lag,
        { kind: 'zero', ms: 0 },
        'lowering keeps the lag as written; the refresher holds it by size',
      );
      assert.true(held.holdable);
      assert.false(held.lagHeld);
    });

    test('what a field may hold comes from its declaration', function (assert) {
      let { rules, refused } = lowerList({
        total: {
          query: { type: 'Task', select: ['points'] },
          transform: bxl`sum`,
        },
        summary: {
          query: { type: 'Task', select: ['points'] },
          transform: bxl`x`,
        },
        rows: {
          query: {
            type: 'Task',
            select: ['points'],
            sort: { by: 'points', direction: 'desc' },
            limit: 3,
          },
          transform: bxl`page`,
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
      let result = lowerList({
        openCount: { query: { type: 'Nowhere' } },
        total: { query: { type: 'Task' }, lag: 'soon' },
        rows: { query: { type: 'Task', limit: 3 } },
        listId: { query: { type: 'Task', filter: { eq: { label: 'x' } } } },
        summary: 'not a declaration',
        owner: { query: { type: 'Task' } },
      } as any);
      assert.deepEqual(codes(result), {
        openCount: 'unknown-type',
        total: 'bad-lag',
        rows: 'limit-without-sort',
        listId: 'reads-js-computed',
        summary: 'bad-declaration',
        owner: 'field-type',
      });
      assert.strictEqual(result.rules.size, 0);
      for (let refused of result.refused) {
        assert.strictEqual(refused.ownerType, listKey);
        assert.ok(refused.message.length > 10, refused.message);
      }
    });

    test('a declaration that could not be copied is refused, and says why', function (assert) {
      let cyclic: any = { query: { type: 'Task' } };
      cyclic.self = cyclic;
      let { refused } = lowerList({ openCount: cyclic });
      assert.strictEqual(refused.length, 1);
      assert.strictEqual(refused[0].code, 'bad-declaration');
      assert.true(refused[0].message.includes('not plain data'));
    });

    test('a filter node that is not every, any, not, eq, in or range is refused, and says what it found', function (assert) {
      let { rules, refused } = lowerList({
        // A bound written as an operator of its own, not inside a range.
        openCount: {
          query: { type: 'Task', filter: { gt: { points: '$this.total' } } },
        },
        rows: {
          query: {
            type: 'Task',
            filter: {
              every: [{ eq: { done: false } }, { lte: { points: 3 } }],
            },
          },
        },
        // The same bound inside a range is a rule.
        total: {
          query: { type: 'Task', filter: { range: { points: { gt: 2 } } } },
        },
      } as any);
      assert.deepEqual(codes({ rules, refused } as any), {
        openCount: 'bad-declaration',
        rows: 'bad-declaration',
      });
      assert.true(
        refused.every((r) => r.message.includes('goes inside "range"')),
        refused.map((r) => r.message).join(' | '),
      );
      assert.true(rules.has(`${listKey}.total`), 'a range is lowered');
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
                transform: bxl`sum`,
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

  module('derived-field rules: plain field types', function () {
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

  module('derived-field rules: naming, capture and the flag', function () {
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
      let none = () => undefined;
      let declared = { query: { type: 'Task' }, lag: '5s', run() {} };
      let copy = captureDerivedDeclaration(declared, none);
      assert.deepEqual(copy, { query: { type: 'Task' }, lag: '5s' });
      assert.notStrictEqual((copy as any).query, declared.query);
      for (let bad of [undefined, null, 'x', [], {}, { query: [] }]) {
        assert.true(isInvalidDerived(captureDerivedDeclaration(bad, none)));
      }
      let cyclic: any = { query: {} };
      cyclic.self = cyclic;
      assert.true(isInvalidDerived(captureDerivedDeclaration(cyclic, none)));
      assert.true(
        isInvalidDerived(
          captureDerivedDeclaration(
            { query: {}, transform: { $bxl: 'x'.repeat(70_000) } },
            none,
          ),
        ),
      );
    });

    test('capture names a class the query gives as its type', function (assert) {
      class Task {}
      let ref = { module: `${cards}`, name: 'Task' };
      assert.deepEqual(
        captureDerivedDeclaration({ query: { type: Task } }, (type) =>
          (type as unknown) === Task ? ref : undefined,
        ),
        { query: { type: ref } },
      );
      let unnamed = captureDerivedDeclaration(
        { query: { type: Task } },
        () => undefined,
      );
      assert.true(isInvalidDerived(unnamed));
      // A class recorded this way lowers as the type it names.
      let { rules } = lowerList({ openCount: { query: { type: ref } } });
      assert.strictEqual(
        rules.get(`${listKey}.openCount`)!.queriedType,
        `${cards}/Task`,
      );
    });

    test("the lags an author writes are the kernel's, under their public names", function (assert) {
      let { rules, refused } = lowerList({
        openCount: { query: { type: 'Task' }, lag: 'on-read' },
        total: { query: { type: 'Task' }, lag: 'read' },
      });
      assert.deepEqual(refused, []);
      assert.strictEqual(rules.get(`${listKey}.openCount`)!.lag.kind, 'read');
      assert.strictEqual(rules.get(`${listKey}.total`)!.lag.kind, 'read');
      let withReader = lowerList({
        openCount: { query: { type: 'Task' }, lag: 'with-reader' },
      });
      assert.deepEqual(codes(withReader), { openCount: 'downstream-unread' });
      assert.true(withReader.refused[0].message.includes('with-reader'));
    });

    test('a field that gives its query to computeVia is refused as use-deriveVia, and declares nothing', function (assert) {
      class Plain {}
      // The fields as card-api lists them: `derivedRefusal` is what it
      // records for a `computeVia` in the shape of a `deriveVia`.
      let api = {
        getFields: () => ({
          openCount: {
            fieldType: 'contains',
            card: Plain,
            derived: { query: { type: 'Task' } },
            derivedRefusal: 'use-deriveVia',
          },
          total: {
            fieldType: 'contains',
            card: Plain,
            derived: { query: { type: 'Task' } },
          },
        }),
      };
      let recorded = getFieldDefinitions(api as any, class {} as any);
      let openCount = recorded.fieldDefs[recorded.fields.openCount];
      assert.true(openCount.isComputed, 'left out of a save as a computed is');
      assert.false('deriveVia' in openCount, 'no declaration is recorded');
      assert.false('computeVia' in openCount);
      assert.deepEqual(
        recorded.fieldDefs[recorded.fields.total].deriveVia,
        { query: { type: 'Task' } },
        'a deriveVia beside it is recorded',
      );
      assert.deepEqual(Object.keys(recorded.derivedRefused ?? {}), [
        'openCount',
      ]);

      let [key, type] = definition('Old', { listId: string() });
      let { rules, refused } = lowerRealmRules(
        new Map([
          task(),
          [
            key,
            {
              ...type,
              definition: {
                ...type.definition,
                derivedRefused: recorded.derivedRefused,
              },
            },
          ],
        ]),
      );
      assert.strictEqual(rules.size, 0);
      assert.deepEqual(
        refused.map((r) => [r.field, r.code]),
        [['openCount', 'use-deriveVia']],
      );
      assert.true(refused[0].message.includes('deriveVia'), refused[0].message);
    });

    test('a definition recorded under rollupVia, the earlier name of deriveVia, lowers to the same rule with the same fingerprint', function (assert) {
      let declared = {
        openCount: {
          query: {
            type: 'Task',
            filter: { eq: { listId: '$this.listId' } },
            select: ['points'],
          },
          transform: bxl`map(.points) | add`,
          lag: '5s',
        },
      };
      let current = lowerList(declared);
      // What a definition recorded before the rename holds: the same
      // declaration under `rollupVia`.
      let [key, type] = definition(
        'TodoList',
        { listId: string(), openCount: number() },
        declared,
      );
      let fieldDefs = Object.fromEntries(
        Object.entries(type.definition.fieldDefs).map(([id, def]) => {
          let { deriveVia, ...rest } = def;
          return [id, deriveVia ? { ...rest, rollupVia: deriveVia } : def];
        }),
      );
      assert.false(JSON.stringify(fieldDefs).includes('deriveVia'));
      let recorded = lowerRealmRules(
        new Map([
          task(),
          [key, { ...type, definition: { ...type.definition, fieldDefs } }],
        ]),
      );
      assert.deepEqual(recorded.refused, []);
      let rule = recorded.rules.get(`${listKey}.openCount`)!;
      let same = current.rules.get(`${listKey}.openCount`)!;
      assert.ok(rule, 'the rule is lowered');
      assert.strictEqual(
        rule.fingerprint,
        same.fingerprint,
        'nothing stored is re-marked by the rename',
      );
      assert.deepEqual(rule.lag, same.lag);
      assert.strictEqual(rule.queriedType, same.queriedType);
    });

    test('a refusal recorded as use-rollupVia, before the rename, is reported as use-deriveVia', function (assert) {
      let [key, type] = definition('Old', { listId: string() });
      let { refused } = lowerRealmRules(
        new Map([
          task(),
          [
            key,
            {
              ...type,
              definition: {
                ...type.definition,
                derivedRefused: {
                  openCount: { code: 'use-rollupVia', detail: 'x' },
                } as any,
              },
            },
          ],
        ]),
      );
      assert.deepEqual(
        refused.map((r) => [r.field, r.code]),
        [['openCount', 'use-deriveVia']],
      );
    });

    test('a transform written as a plain string is refused as transform-not-bxl-tagged, and a tagged one is read as its source', function (assert) {
      let lowered = lowerList({
        total: {
          query: { type: 'Task', select: ['points'] },
          transform: 'map(.points) | add',
        },
        openCount: {
          query: { type: 'Task', select: ['points'] },
          transform: bxl`"\(.points)"`,
        },
      });
      assert.deepEqual(codes(lowered), { total: 'transform-not-bxl-tagged' });
      assert.true(
        lowered.refused[0].message.includes('bxl'),
        lowered.refused[0].message,
      );
      assert.strictEqual(
        lowered.rules.get(`${listKey}.openCount`)!.transform,
        '"\\(.points)"',
        'the tag keeps the backslash a plain string would lose',
      );
    });

    test('the flag is on only for an explicit true', function (assert) {
      assert.true(derivedFieldsEnabled({ derivedFields: true }));
      assert.false(derivedFieldsEnabled({ derivedFields: 'true' }));
      assert.false(derivedFieldsEnabled({}));
      assert.false(derivedFieldsEnabled(undefined));
    });
  });

  // The realm's own leg: the flag in `realm.json`, the rule-declaring types
  // found from the types the index lists, their definitions asked of the
  // lookup, and refusals answered by `_indexing-errors`. No definition is
  // cached anywhere and nothing is rendered, so the host's capture is not
  // what is under test here.
  for (let enabled of [true, false]) {
    module(
      `derived-field rules: a realm with the flag ${enabled ? 'on' : 'off'}`,
      function (hooks) {
        let realmURL = `http://derived-fields-rules-${enabled ? 'on' : 'off'}/`;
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
                  name: 'derived-field rules',
                  config: enabled ? { derivedFields: true } : {},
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
          after: async () => {
            // A re-read of the rules still waiting would otherwise fire into
            // a database that is gone, in whichever module runs next.
            realm?.stopDerivedFields();
          },
        });

        test(`rules are ${enabled ? 'lowered and refusals reported' : 'not read'}`, async function (assert) {
          assert.strictEqual(await realm.derivedFieldsEnabled(), enabled);
          let rules = await realm.derivedFieldRules();
          // The refresh the realm runs at start searches the queried type,
          // and that search asks for the type's definition too. Count once
          // it has finished, so the number does not depend on how far it got.
          await realm.derivedFieldsSettled();
          let response = await realm.handle(
            new Request(`${realmURL}_indexing-errors`, {
              headers: { Accept: SupportedMimeType.JSONAPI },
            }),
          );
          assert.strictEqual(response!.status, 200);
          let findings = ((await response!.json()).data as any[]).filter(
            (f) => f.type === 'derived-field-refused',
          );
          if (enabled) {
            assert.deepEqual(
              [...rules!.rules.keys()],
              [`${cardsModule}/TodoList.openCount`],
            );
            let todoListLookups = lookups.filter(
              (l) => l === `${cardsModule}/TodoList`,
            ).length;
            let taskLookups = lookups.filter(
              (l) => l === `${cardsModule}/Task`,
            ).length;
            if (rules!.degraded) {
              // On a slow machine the definitions may not be ready for the
              // first look, which is then degraded and looks again a moment
              // later. Each look asks for each type once more.
              assert.ok(
                todoListLookups >= 2,
                'the indexed type that declares rules was asked for at least once to read its rules, and once by the refresh at start',
              );
              assert.strictEqual(
                taskLookups,
                todoListLookups,
                'and the type its rules query as many times as the type that declares them',
              );
            } else {
              assert.strictEqual(
                todoListLookups,
                2,
                'the indexed type that declares rules was asked for once to read its rules, and once by the refresh at start',
              );
              assert.strictEqual(
                taskLookups,
                2,
                'and the type its rules query once for the two askers, and once by the search of the refresh at start',
              );
            }
            assert.deepEqual(
              findings.map((f) => [f.attributes.field, f.attributes.code]),
              [['total', 'bad-lag']],
            );
            assert.strictEqual(
              findings[0].attributes.url,
              `${cardsModule}/TodoList`,
            );
            assert.ok(findings[0].attributes.message.includes('lag'));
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
