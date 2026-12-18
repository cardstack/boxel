import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  rri,
  SupportedMimeType,
  type Definition,
} from '@cardstack/runtime-common';
import type { Query } from '@cardstack/runtime-common/query';
import {
  bounded,
  field,
  open,
  setupStack,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// L2: a holder registers its live query with the realm and is given the
// query's hash; the query's watch goes when its last holder's lease lapses.
// A query the rules refuse is answered with the reason, and nothing is kept.

const CARDS = (realmURL: string) => `${realmURL}cards`;

function world(realmURL: string): World {
  let task: Definition = {
    type: 'card-def',
    codeRef: { module: rri(CARDS(realmURL)), name: 'Task' },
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
  for (let n = 0; n < 12; n++) {
    fileSystem[`Task/${n}.json`] = {
      data: {
        type: 'card',
        attributes: {
          title: `Task ${n}`,
          points: n,
          done: false,
          list: `list-${n % 2}`,
        },
        meta: { adoptsFrom: { module: rri('../cards'), name: 'Task' } },
      },
    };
  }
  return { byName: { Task: task }, fileSystem };
}

function inList(realmURL: string, list: string): Query {
  let on = { module: rri(CARDS(realmURL)), name: 'Task' };
  return { filter: { on, eq: { list } } };
}

async function ask(
  stack: Stack,
  body: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}_live-query`, {
        method: 'QUERY',
        headers: {
          Accept: SupportedMimeType.JSON,
          'Content-Type': SupportedMimeType.JSON,
        },
        body: JSON.stringify(body),
      }),
    ),
    'the live query route to answer',
  );
  return { status: response!.status, json: await response!.json() };
}

async function count(stack: Stack, table: string): Promise<number> {
  let [row] = (await stack.dbAdapter.execute(
    `SELECT count(*)::int AS n FROM ${table} WHERE owner_url LIKE $1`,
    { bind: [`${stack.realmURL}_live-query/%`] },
  )) as { n: number }[];
  return row.n;
}

module(basename(import.meta.filename), function () {
  module('with derived fields on', function (hooks) {
    const REALM_URL = 'http://127.0.0.1:4464/live-query-leases/';
    let stack: Stack = setupStack(hooks, REALM_URL, true, world(REALM_URL));

    async function settle() {
      await open(stack);
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
    }

    test('a holder registers a query and is given its hash; a second holder of it is given the same', async function (assert) {
      await settle();
      let a = await ask(stack, {
        query: inList(REALM_URL, 'list-0'),
        holder: 'tab-a',
      });
      let b = await ask(stack, {
        query: inList(REALM_URL, 'list-0'),
        holder: 'tab-b',
      });
      assert.strictEqual(a.status, 200);
      assert.strictEqual(typeof a.json.hash, 'string');
      assert.strictEqual(a.json.hash, b.json.hash);
      assert.true(a.json.leaseMs > 0, 'it is told how long its lease runs');
      await settle();
      assert.strictEqual(await count(stack, 'live_queries'), 1);
      assert.strictEqual(await count(stack, 'invalidation_watches'), 1);
      assert.strictEqual(await count(stack, 'live_query_holders'), 2);
    });

    test('a query the rules refuse is answered with the reason, and nothing is kept for it', async function (assert) {
      await settle();
      let before = await count(stack, 'live_queries');
      let on = { module: rri(CARDS(REALM_URL)), name: 'Task' };
      let refused = await ask(stack, {
        query: { filter: { on, range: { points: { gt: 3 } } } },
        holder: 'tab-a',
      });
      assert.strictEqual(refused.status, 200);
      assert.strictEqual(refused.json.refused, 'filter-form');
      assert.strictEqual(typeof refused.json.message, 'string');
      assert.strictEqual(await count(stack, 'live_queries'), before);
    });

    test("the query's watch goes when its last holder's lease lapses, and not before", async function (assert) {
      await settle();
      let derivedFields = stack.realm.derivedFields;
      let leaseMs = derivedFields.liveQueryLeaseMs;
      derivedFields.liveQueryLeaseMs = 300;
      try {
        let query = inList(REALM_URL, 'list-1');
        let a = await ask(stack, { query, holder: 'tab-a' });
        await ask(stack, { query, holder: 'tab-b' });
        await settle();
        let url = `${REALM_URL}_live-query/${a.json.hash}`;
        let watched = async () =>
          (
            (await stack.dbAdapter.execute(
              `SELECT 1 FROM invalidation_watches WHERE owner_url = $1`,
              { bind: [url] },
            )) as unknown[]
          ).length > 0;
        assert.true(await watched(), 'the query is watched');

        // Only one holder renews, by its hash.
        await new Promise((resolve) => setTimeout(resolve, 200));
        let renewed = await ask(stack, { hash: a.json.hash, holder: 'tab-a' });
        assert.strictEqual(renewed.json.hash, a.json.hash);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await derivedFields.releaseLapsed();
        assert.true(await watched(), 'one holder still holds it');

        await new Promise((resolve) => setTimeout(resolve, 400));
        await derivedFields.releaseLapsed();
        await settle();
        assert.false(await watched(), 'its watch went with its last holder');
        let again = await ask(stack, { hash: a.json.hash, holder: 'tab-a' });
        assert.strictEqual(
          again.json.refused,
          'not-held',
          'a renewal after the lapse is told to register again',
        );
      } finally {
        derivedFields.liveQueryLeaseMs = leaseMs;
      }
    });
  });

  module('with derived fields off', function (hooks) {
    const REALM_URL = 'http://127.0.0.1:4465/live-query-leases-off/';
    let stack: Stack = setupStack(hooks, REALM_URL, false, world(REALM_URL));

    test('a realm without derived fields refuses every live query, and keeps nothing', async function (assert) {
      await open(stack);
      let answer = await ask(stack, {
        query: inList(REALM_URL, 'list-0'),
        holder: 'tab-a',
      });
      assert.strictEqual(answer.status, 200);
      assert.strictEqual(answer.json.refused, 'unavailable');
      assert.strictEqual(await count(stack, 'live_queries'), 0);
    });
  });
});
