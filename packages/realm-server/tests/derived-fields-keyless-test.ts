import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import type { ChangeFact } from '@cardstack/runtime-common/invalidation/match';
import { TypeSizes } from '@cardstack/runtime-common/invalidation/type-sizes';
import {
  bounded,
  field,
  save,
  setupStack,
  withDerived,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// A rule with no equality on its owner reads the whole queried type at each
// refresh. Asked for at once, it runs at once while that type is small, and
// is held to once a second once the type reaches the size the refresher
// takes as large. These tests move that size down to a handful of cards, so
// the crossing can be made with one create or one delete.

const realmURL = 'http://127.0.0.1:4461/keyless/';
const desk = `${realmURL}Desk/main.json`;

function world(): World {
  let cards = `${realmURL}cards`;
  let string = () => field('@cardstack/base/string');
  let number = () =>
    field('@cardstack/base/number', { serializerName: 'number' } as any);
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: Record<string, unknown>,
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
  return {
    byName: {
      Person: define('Person', { name: string(), status: string() }),
      Desk: define(
        'Desk',
        { key: string(), inTheBuilding: number() },
        {
          inTheBuilding: {
            query: { type: 'Person', filter: { eq: { status: 'in' } } },
            lag: 0,
          },
        },
      ),
    },
    fileSystem: {
      'Desk/main.json': card('Desk', { key: 'main' }),
      ...Object.fromEntries(
        [1, 2, 3, 4, 5].map((n) => [
          `Person/${n}.json`,
          card('Person', { name: `Person ${n}`, status: 'out' }),
        ]),
      ),
    },
  };
}

function card(name: string, attributes: Record<string, unknown>) {
  return {
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  };
}

async function deskWatch(stack: Stack) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, pending_since IS NOT NULL AS pending
       FROM invalidation_watches WHERE owner_url = $1 AND field = 'inTheBuilding'`,
    { bind: [desk] },
  )) as { value: unknown; pending: boolean }[];
  return found;
}

async function inside(stack: Stack): Promise<number> {
  let [{ count }] = (await stack.dbAdapter.execute(
    `SELECT COUNT(*)::int AS count FROM boxel_index
      WHERE realm_url = $1 AND type = 'instance' AND is_deleted IS NOT TRUE
        AND search_doc->>'status' = 'in'`,
    { bind: [realmURL] },
  )) as { count: number }[];
  return count;
}

async function add(stack: Stack, id: string, status: string): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${realmURL}_atomic`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': SupportedMimeType.JSONAPI,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
        },
        body: JSON.stringify({
          'atomic:operations': [
            {
              op: 'add',
              href: `${id}.json`,
              data: card('Person', { name: id, status }).data,
            },
          ],
        }),
      }),
    ),
    `the create of ${id}`,
  );
  if (!response || response.status >= 300) {
    throw new Error(`the create of ${id} answered ${response?.status}`);
  }
  await response.text();
}

async function remove(stack: Stack, id: string): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${realmURL}${id}`, {
        method: 'DELETE',
        headers: {
          Accept: SupportedMimeType.CardJson,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
        },
      }),
    ),
    `the DELETE of ${id}`,
  );
  if (!response || response.status !== 204) {
    throw new Error(`DELETE of ${id} answered ${response?.status}`);
  }
}

async function until(
  what: string,
  check: () => Promise<boolean>,
  ms = 10_000,
): Promise<void> {
  let end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

module(basename(import.meta.filename), function () {
  module('rules without a key', function (hooks) {
    let stack = setupStack(hooks, realmURL, true, world());
    let searches = 0;
    let status = (id: string, value: string) =>
      save(stack, id, { attributes: { status: value } }, { type: 'Person' });
    let settle = () =>
      bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
    let refresher = () => stack.realm.derivedFields.refresher!;
    let lagShown = async () =>
      (await stack.realm.derivedFields.fieldStates(desk))?.inTheBuilding?.lag;
    // Settled, nothing due and no period waiting.
    let quiet = () =>
      until('the desk to be current', async () => {
        await settle();
        return !(await deskWatch(stack)).pending && refresher().timers === 0;
      });

    hooks.before(async function () {
      refresher().onQuery = (ruleId) => {
        if (ruleId.endsWith('.inTheBuilding')) {
          searches++;
        }
      };
      await bounded(
        stack.realm.derivedFields.reconcile(),
        'the first reconcile',
      );
    });
    hooks.beforeEach(async function () {
      refresher().typeSizes.smallTypeRows = 2000;
      await quiet();
      searches = 0;
    });

    test('on a small type a rule with no key asked for at once runs in the write that moved it', async function (assert) {
      assert.strictEqual(
        refresher().typeSizes.rowsOf(`${realmURL}cards/Person`),
        5,
        'the queried type was counted',
      );
      await status('Person/1', 'in');
      await settle();
      let watch = await deskWatch(stack);
      assert.false(watch.pending, 'current once the write has settled');
      assert.strictEqual(watch.value, await inside(stack));
      assert.strictEqual(refresher().timers, 0, 'no period was started');
      assert.strictEqual(searches, 1, 'one search');
      assert.strictEqual(await lagShown(), 'immediate');
    });

    test('on a type that has reached the size taken as large it is held to once a second', async function (assert) {
      refresher().typeSizes.smallTypeRows = 5;
      await status('Person/2', 'in');
      await settle();
      assert.true((await deskWatch(stack)).pending, 'due, waiting its second');
      assert.strictEqual(refresher().timers, 1, 'one timer');
      assert.strictEqual(searches, 0, 'nothing ran at the write');
      assert.strictEqual(await lagShown(), '1s');
      let started = Date.now();
      await until('the period to pass', async () => {
        await settle();
        return !(await deskWatch(stack)).pending;
      });
      let took = Date.now() - started;
      assert.true(took < 2500, `refreshed ${took} ms after the write`);
      assert.strictEqual((await deskWatch(stack)).value, await inside(stack));
      assert.strictEqual(searches, 1, 'one search');
    });

    test('a create that makes the type large is refreshed within the second, and the next write is held', async function (assert) {
      refresher().typeSizes.smallTypeRows = 6;
      await status('Person/3', 'in');
      await settle();
      assert.false((await deskWatch(stack)).pending, 'at once below the size');
      assert.strictEqual(searches, 1);

      await add(stack, 'Person/6', 'in');
      await settle();
      assert.strictEqual(
        refresher().typeSizes.rowsOf(`${realmURL}cards/Person`),
        6,
        'the create was counted',
      );
      assert.strictEqual(await lagShown(), '1s', 'held from the create on');
      await until('the create to be refreshed', async () => {
        await settle();
        return !(await deskWatch(stack)).pending;
      });
      assert.strictEqual(
        (await deskWatch(stack)).value,
        await inside(stack),
        'the create is in the value',
      );
      assert.strictEqual(searches, 2, 'one refresh for the create');

      await quiet();
      await status('Person/3', 'out');
      await settle();
      assert.true((await deskWatch(stack)).pending, 'the next write is held');
      assert.strictEqual(refresher().timers, 1);
      await quiet();
      assert.strictEqual((await deskWatch(stack)).value, await inside(stack));
      assert.strictEqual(searches, 3, 'one refresh a write, no more');
    });

    test('a delete that makes the type small runs the field it left due at once, and its period finds nothing left', async function (assert) {
      refresher().typeSizes.smallTypeRows = 6;
      assert.strictEqual(
        refresher().typeSizes.rowsOf(`${realmURL}cards/Person`),
        6,
      );
      await status('Person/4', 'in');
      await settle();
      assert.true((await deskWatch(stack)).pending, 'held at six');
      assert.strictEqual(refresher().timers, 1);

      await remove(stack, 'Person/6');
      await settle();
      let watch = await deskWatch(stack);
      assert.false(watch.pending, 'refreshed with the delete, not a second on');
      assert.strictEqual(watch.value, await inside(stack));
      assert.strictEqual(await lagShown(), 'immediate');
      assert.strictEqual(searches, 1, 'the write and the delete, one search');

      // The timer the held write started fires and finds nothing due.
      await until('the old period to pass', async () => {
        await settle();
        return refresher().timers === 0;
      });
      await settle();
      assert.strictEqual(searches, 1, 'the period ran no search');
      assert.false((await deskWatch(stack)).pending);
    });

    test('a burst of writes at once is refreshed once a drain, not once a write', async function (assert) {
      let writes = [1, 2, 3, 4, 5].flatMap((n) => [
        [`Person/${n}`, 'in'],
        [`Person/${n}`, 'out'],
        [`Person/${n}`, 'in'],
        [`Person/${n}`, 'out'],
      ]);
      await Promise.all(writes.map(([id, value]) => status(id, value)));
      await settle();
      let watch = await deskWatch(stack);
      assert.false(watch.pending);
      assert.strictEqual(watch.value, await inside(stack));
      assert.true(
        searches < writes.length,
        `${searches} searches for ${writes.length} writes`,
      );
    });
  });

  module('sizes', function () {
    let type = 'http://x/cards/Person';
    let fact = (url: string, kind: ChangeFact['kind']): ChangeFact => ({
      url,
      types: [type],
      kind,
      changed: [],
    });
    let counted = (rows: number) => {
      let sizes = new TypeSizes();
      let rule = {
        queriedType: type,
        holdable: true,
        lagHeld: false,
      } as never;
      return sizes
        .count((async () => [{ type, rows }]) as never, 'http://x/', [rule])
        .then(() => sizes);
    };

    test('a change handed twice is counted once', async function (assert) {
      let sizes = await counted(10);
      sizes.note([fact('a', 'create'), fact('a', 'create')]);
      assert.strictEqual(sizes.rowsOf(type), 11);
      sizes.note([fact('b', 'delete'), fact('b', 'delete')]);
      assert.strictEqual(sizes.rowsOf(type), 10);
      sizes.note([fact('a', 'delete')]);
      assert.strictEqual(sizes.rowsOf(type), 9, 'a create then its delete');
      sizes.note([fact('b', 'create')]);
      assert.strictEqual(sizes.rowsOf(type), 10, 'a delete then a create back');
      sizes.note([fact('c', 'update'), fact('d', 'refresh')]);
      assert.strictEqual(sizes.rowsOf(type), 10, 'updates move nothing');
    });

    test('a type not yet counted is taken as large', async function (assert) {
      let sizes = new TypeSizes();
      let rule = {
        id: 'r',
        queriedType: type,
        holdable: true,
        lagHeld: false,
        lag: { kind: 'zero', ms: 0 },
      } as never;
      let [applied] = sizes.apply(new Map([['r', rule]])).values();
      assert.true(applied.lagHeld);
      assert.deepEqual(applied.lag, { kind: 'period', ms: 1000 });
    });
  });
});
