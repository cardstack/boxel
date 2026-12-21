import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { Query } from '@cardstack/runtime-common/query';
import {
  heldForm,
  type StoredPage,
} from '@cardstack/runtime-common/invalidation/live-queries';
import {
  bounded,
  field,
  open,
  save,
  setupStack,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// L1: a live query is put in one canonical form, its values lifted out as
// parameters, and its shape held as an ordinary rule whose owner is a
// stand-in record, one record a set of values, one watch a record.

const REALM_URL = 'http://127.0.0.1:4463/live-queries/';
const CARDS = `${REALM_URL}cards`;
const TASKS = 60;

function world(): World {
  let task: Definition = {
    type: 'card-def',
    codeRef: { module: rri(CARDS), name: 'Task' },
    displayName: 'Task',
    fields: { title: 'f0', points: 'f1', done: 'f2', list: 'f3' },
    fieldDefs: {
      f0: field('@cardstack/base/string'),
      f1: field('@cardstack/base/number', { serializerName: 'number' } as any),
      f2: field('@cardstack/base/boolean'),
      f3: field('@cardstack/base/string'),
    },
  };
  let fileSystem: Record<string, unknown> = {};
  for (let n = 0; n < TASKS; n++) {
    fileSystem[`Task/${n}.json`] = {
      data: {
        type: 'card',
        attributes: {
          title: `Task ${n}`,
          points: (n * 37) % 101,
          done: n % 3 === 0,
          list: `list-${n % 4}`,
        },
        meta: { adoptsFrom: { module: rri('../cards'), name: 'Task' } },
      },
    };
  }
  return { byName: { Task: task }, fileSystem };
}

const on = { module: rri(CARDS), name: 'Task' };

function openInList(list: string, size = 5): Query {
  return {
    filter: {
      every: [{ type: on }, { on, eq: { list, done: false } }],
    },
    sort: [{ by: 'points', on, direction: 'desc' }],
    page: { size },
  };
}

// The held answer, or a failure that says why it was refused.
function held<T extends object>(
  answer: T | { refused: string; message: string },
): T {
  if ('refused' in answer) {
    throw new Error(`refused: ${answer.refused}: ${answer.message}`);
  }
  return answer as T;
}

module(basename(import.meta.filename), function (hooks) {
  let stack: Stack = setupStack(hooks, REALM_URL, true, world());

  async function searched(query: Query): Promise<StoredPage> {
    let { cards, meta } = await new IndexQueryEngine(
      stack.dbAdapter,
      stack.definitionLookup,
      stack.virtualNetwork,
    ).searchCards(new URL(REALM_URL), query);
    return {
      ids: cards.map((card) => String(card.id)),
      total: meta.page.total,
    };
  }

  async function settle() {
    await open(stack);
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
  }

  async function watchRows(): Promise<
    { owner_url: string; rule_id: string; key_value: string | null }[]
  > {
    return (await stack.dbAdapter.execute(
      `SELECT owner_url, rule_id, key_value FROM invalidation_watches
        WHERE realm_url = $1 AND owner_url LIKE $2 ORDER BY owner_url`,
      { bind: [REALM_URL, `${REALM_URL}_live-query/%`] },
    )) as any;
  }

  test('two spellings of one query come to one hash, and queries that differ in a value share a shape', function (assert) {
    let a = held(heldForm(openInList('list-1'), REALM_URL));
    let b = held(
      heldForm(
        {
          page: { size: 5 },
          sort: [{ on, by: 'points', direction: 'desc' }],
          filter: {
            on,
            every: [{ on, eq: { done: false } }, { eq: { list: 'list-1' } }],
          },
        } as Query,
        REALM_URL,
      ),
    );
    let c = held(heldForm(openInList('list-2'), REALM_URL));
    assert.strictEqual(a.hash, b.hash, 'the same query, spelled two ways');
    assert.strictEqual(a.shapeHash, c.shapeHash, 'one shape');
    assert.notStrictEqual(a.hash, c.hash, 'different values');
    assert.deepEqual(a.shape.params, { done: 'boolean', list: 'string' });
    assert.deepEqual(a.values, { done: false, list: 'list-1' });
    assert.deepEqual(
      a.shape.query.filter,
      {
        every: [{ eq: { done: '$done' } }, { eq: { list: '$list' } }],
      },
      'the shape refers to each parameter by its name',
    );
  });

  test('a query whose tests the kernel does not share with the search is refused, with a reason', function (assert) {
    let refused = (query: unknown) => {
      let form = heldForm(query as Query, REALM_URL);
      return 'refused' in form ? form.refused : 'held';
    };
    assert.strictEqual(
      refused({ filter: { on, range: { points: { gt: 3 } } } }),
      'filter-form',
    );
    assert.strictEqual(
      refused({ filter: { on, not: { eq: { done: true } } } }),
      'filter-form',
    );
    assert.strictEqual(
      refused({ filter: { on, contains: { title: 'x' } } }),
      'filter-form',
    );
    assert.strictEqual(
      refused({ filter: { on, eq: { list: null } } }),
      'filter-value',
    );
    assert.strictEqual(refused({ filter: { eq: { list: 'a' } } }), 'type');
    assert.strictEqual(
      refused({
        filter: { type: on },
        sort: [
          { by: 'points', on },
          { by: 'title', on },
        ],
      }),
      'sort',
    );
    assert.strictEqual(
      refused({ filter: { type: on }, page: { size: 5, number: 1 } }),
      'page',
    );
    assert.strictEqual(refused({ filter: { type: on } }), 'held');
  });

  test('a held query is a rule whose stand-in record holds the page the search gives, one watch however often it is held', async function (assert) {
    await settle();
    let first = held(
      await stack.realm.derivedFields.holdQuery(openInList('list-1')),
    );
    let again = held(
      await stack.realm.derivedFields.holdQuery(openInList('list-1')),
    );
    let other = held(
      await stack.realm.derivedFields.holdQuery(openInList('list-2')),
    );
    await settle();
    assert.strictEqual(first.hash, again.hash);
    assert.strictEqual(first.ruleId, other.ruleId, 'one rule for the shape');
    let rows = await watchRows();
    assert.strictEqual(rows.length, 2, 'one watch for each set of values');
    assert.deepEqual(
      [...new Set(rows.map((row) => row.rule_id))],
      [first.ruleId],
    );
    assert.deepEqual(
      await stack.realm.derivedFields.storedPage(first.hash),
      await searched(openInList('list-1')),
      'the stored page is what the search gives',
    );
    assert.deepEqual(
      await stack.realm.derivedFields.storedPage(other.hash),
      await searched(openInList('list-2')),
    );

    // The realm's own rules know nothing of it: no type to look up, nothing
    // degraded.
    let lowered = (await stack.realm.derivedFieldRules())!;
    assert.notOk(lowered.degraded, 'the rules are whole');
    assert.deepEqual(lowered.unresolved, []);
    assert.false(
      [...lowered.rules.keys()].some((id) => id.includes('_live-query')),
    );
    // A full reconcile, which hands over the values of rules no declaration
    // names, leaves the stand-in records' watches alone.
    await stack.realm.derivedFields.reconcile();
    await settle();
    assert.strictEqual((await watchRows()).length, 2);
  });

  test('a write that moves a held page refreshes it, and one to a field the query does not read runs no search for it', async function (assert) {
    await settle();
    let query = held(
      await stack.realm.derivedFields.holdQuery(openInList('list-1')),
    );
    await settle();
    let refresher = stack.realm.derivedFields.refresher!;
    let searches: string[] = [];
    refresher.onQuery = (ruleId, ownerUrl) => {
      if (ruleId === query.ruleId && ownerUrl.endsWith(query.hash)) {
        searches.push(ownerUrl);
      }
    };
    try {
      let [top] = (await stack.realm.derivedFields.storedPage(query.hash))!.ids;
      let id = top.slice(REALM_URL.length);
      await save(
        stack,
        id,
        { attributes: { title: 'renamed' } },
        { type: 'Task' },
      );
      await settle();
      assert.deepEqual(
        searches,
        [],
        'a title edit runs no search for the query',
      );

      await save(stack, id, { attributes: { done: true } }, { type: 'Task' });
      await settle();
      assert.strictEqual(
        searches.length,
        1,
        'closing a task on the page runs one',
      );
      let page = await stack.realm.derivedFields.storedPage(query.hash);
      assert.false(page!.ids.includes(top), 'it left the page');
      assert.deepEqual(page, await searched(openInList('list-1')));

      searches.length = 0;
      await save(
        stack,
        'Task/2',
        { attributes: { done: true } },
        { type: 'Task' },
      );
      await settle();
      assert.deepEqual(
        searches,
        [],
        'closing a task of another list wakes nothing: the key does not reach it',
      );
    } finally {
      refresher.onQuery = undefined;
    }
  });
});
