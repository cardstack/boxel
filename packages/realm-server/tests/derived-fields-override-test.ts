import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import {
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import {
  installTransformPool,
  removeTransformPool,
} from '../derived-fields/transform-pool.ts';
import {
  bounded,
  field,
  save,
  setupStack,
  withDerived,
  type Stack,
  type World,
  bxl,
} from './helpers/derived-fields-stack.ts';

// A save that writes a derived field, sent as an agent or a script would
// send it: a PATCH or POST whose attributes name the field. The realm,
// worker, index writer and search are the real ones.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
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
  let ofList = { type: 'Item', filter: { eq: { list: '$this.key' } } };
  let byName = {
    Item: define('Item', { list: string(), amount: number() }),
    List: define(
      'List',
      {
        key: string(),
        note: string(),
        board: string(),
        total: number(),
        count: number(),
        slow: number(),
      },
      {
        total: {
          query: { ...ofList, select: ['amount'] },
          transform: bxl`map(.amount) | add`,
          lag: 0,
        },
        count: { query: ofList, lag: 0 },
        // Refreshed at most once a minute, so it starts with no value.
        slow: { query: ofList, lag: '60s' },
      },
    ),
    // Reads the lists' totals, so it follows a total that is written over.
    Board: define(
      'Board',
      { key: string(), grand: number() },
      {
        grand: {
          query: {
            type: 'List',
            filter: { eq: { board: '$this.key' } },
            select: ['total'],
          },
          transform: bxl`map(.total) | add`,
          lag: 0,
        },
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
  return {
    byName,
    fileSystem: {
      'Board/x.json': card('Board', { key: 'x' }),
      'List/a.json': card('List', { key: 'a', board: 'x', note: 'first' }),
      'List/b.json': card('List', { key: 'b', board: 'x' }),
      'Item/a1.json': card('Item', { list: 'a', amount: 10 }),
      'Item/a2.json': card('Item', { list: 'a', amount: 20 }),
      'Item/b1.json': card('Item', { list: 'b', amount: 5 }),
    },
  };
}

interface Watch {
  value: unknown;
  pending: boolean;
  overridden: boolean;
}

async function watch(stack: Stack, id: string, name: string): Promise<Watch> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, overridden, pending_since IS NOT NULL AS pending
       FROM invalidation_watches
      WHERE realm_url = $1 AND owner_url = $2 AND field = $3`,
    { bind: [stack.realmURL, `${stack.realmURL}${id}.json`, name] },
  )) as unknown as Watch[];
  if (!found) {
    throw new Error(`no watch for ${id}.${name}`);
  }
  return found;
}

async function read(stack: Stack, id: string) {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        headers: { Accept: SupportedMimeType.CardJson },
      }),
    ),
    `the GET of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(`GET of ${id} answered ${response?.status}`);
  }
  let { data } = await response.json();
  let fields = (data.meta?.annotations?.fields ?? {}) as Record<string, any>;
  return {
    attributes: data.attributes as Record<string, any>,
    derived: Object.fromEntries(
      Object.entries(fields).map(([name, entry]) => [name, entry.derived]),
    ) as Record<string, Record<string, unknown>>,
  };
}

module(basename(import.meta.filename), function (hooks) {
  hooks.before(function () {
    installTransformPool();
  });
  let realmURL = 'http://127.0.0.1:4463/override/';
  let stack = setupStack(hooks, realmURL, true, world(realmURL));
  hooks.before(async function () {
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
  });
  hooks.after(async function () {
    await removeTransformPool();
  });

  let settle = () =>
    bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
  let list = (id: string, attributes: Record<string, unknown>) =>
    save(
      stack,
      `List/${id}`,
      { attributes },
      { type: 'List', waitForIndex: true },
    );
  let item = (id: string, attributes: Record<string, unknown>) =>
    save(
      stack,
      `Item/${id}`,
      { attributes },
      { type: 'Item', waitForIndex: true },
    );
  let stored = (id: string) =>
    JSON.parse(readFileSync(join(stack.realm.dir!, `${id}.json`), 'utf8')).data
      .attributes;

  test('a save that writes the value the server holds changes nothing', async function (assert) {
    assert.strictEqual((await watch(stack, 'List/a', 'total')).value, 30);
    let commits = stack.patchCalls.length;
    await list('a', { total: 30 });
    await settle();
    assert.deepEqual(await watch(stack, 'List/a', 'total'), {
      value: 30,
      pending: false,
      overridden: false,
    });
    assert.strictEqual(stack.patchCalls.length, commits, 'no row was patched');
    assert.deepEqual((await read(stack, 'List/a')).derived.total, {
      pending: false,
      lag: 'immediate',
    });
    // And it is still filled.
    await item('a1', { amount: 11 });
    await settle();
    assert.strictEqual((await watch(stack, 'List/a', 'total')).value, 31);
    await item('a1', { amount: 10 });
    await settle();
  });

  test('a save that leaves the field out, or sends it with other fields unchanged, is an ordinary save', async function (assert) {
    await list('a', { note: 'second' });
    await settle();
    assert.false((await watch(stack, 'List/a', 'total')).overridden);
    await list('a', { note: 'third', total: 30 });
    await settle();
    assert.false((await watch(stack, 'List/a', 'total')).overridden);
    assert.strictEqual((await read(stack, 'List/a')).attributes.note, 'third');
  });

  test('a save that writes another value stores it, and the field stops being filled and says so', async function (assert) {
    await list('a', { total: 99 });
    await settle();
    assert.deepEqual(await watch(stack, 'List/a', 'total'), {
      value: 99,
      pending: false,
      overridden: true,
    });
    let card = await read(stack, 'List/a');
    assert.strictEqual(card.attributes.total, 99);
    assert.deepEqual(card.derived.total, {
      pending: false,
      lag: 'immediate',
      overridden: true,
    });
    assert.deepEqual(card.derived.count, { pending: false, lag: 'immediate' });
    assert.false('total' in stored('List/a'), 'the file holds no copy');
    // What reads the field follows the written value.
    assert.strictEqual((await watch(stack, 'Board/x', 'grand')).value, 104);

    // A change that would have moved it leaves it, and still moves the
    // field beside it.
    await item('a1', { amount: 1000 });
    await settle();
    assert.deepEqual(await watch(stack, 'List/a', 'total'), {
      value: 99,
      pending: false,
      overridden: true,
    });
    assert.strictEqual((await watch(stack, 'List/a', 'count')).value, 2);
    assert.strictEqual((await read(stack, 'List/a')).attributes.total, 99);

    // Writing the same value again, or leaving it out, keeps it written over.
    await list('a', { total: 99 });
    await list('a', { note: 'fourth' });
    await settle();
    assert.true((await watch(stack, 'List/a', 'total')).overridden);
    assert.strictEqual((await read(stack, 'List/a')).attributes.total, 99);
  });

  test('a save that clears the field resumes filling, and the field is due until it is', async function (assert) {
    assert.true((await watch(stack, 'List/a', 'total')).overridden);
    let events = stack.events.length;
    await list('a', { total: null });
    await settle();
    assert.deepEqual(await watch(stack, 'List/a', 'total'), {
      value: 1020,
      pending: false,
      overridden: false,
    });
    assert.deepEqual((await read(stack, 'List/a')).derived.total, {
      pending: false,
      lag: 'immediate',
    });
    assert.strictEqual((await read(stack, 'List/a')).attributes.total, 1020);
    assert.strictEqual((await watch(stack, 'Board/x', 'grand')).value, 1025);
    assert.true(
      stack.events.length > events,
      'the realm said the card changed',
    );
    // Clearing a field that was not written over changes nothing.
    let commits = stack.patchCalls.length;
    await list('a', { total: null });
    await settle();
    assert.strictEqual(stack.patchCalls.length, commits);
    assert.false((await watch(stack, 'List/a', 'total')).overridden);
  });

  test('a field with no value yet says it was never computed, until its first refresh', async function (assert) {
    let before = await read(stack, 'List/b');
    assert.deepEqual(before.derived.slow, {
      pending: true,
      lag: '60s',
      neverComputed: true,
    });
    assert.notStrictEqual(
      typeof before.attributes.slow,
      'number',
      'it is empty',
    );
    assert.deepEqual(before.derived.count, {
      pending: false,
      lag: 'immediate',
    });
    await bounded(
      stack.realm.derivedFields.readFresh(`${realmURL}List/b.json`),
      'the fresh read',
    );
    let after = await read(stack, 'List/b');
    assert.deepEqual(after.derived.slow, { pending: false, lag: '60s' });
    assert.strictEqual(after.attributes.slow, 1);
  });

  test('a value of the wrong kind is not taken', async function (assert) {
    await list('b', { total: 'lots' });
    await settle();
    assert.deepEqual(await watch(stack, 'List/b', 'total'), {
      value: 5,
      pending: false,
      overridden: false,
    });
  });

  test('a new card may carry a value for a derived field', async function (assert) {
    let response = await bounded(
      stack.realm.handle(
        new Request(realmURL, {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.CardJson,
            'Content-Type': SupportedMimeType.CardJson,
          },
          body: JSON.stringify({
            data: {
              type: 'card',
              attributes: { key: 'c', board: 'x', total: 7 },
              meta: {
                adoptsFrom: { module: `${realmURL}cards`, name: 'List' },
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
    assert.deepEqual(await watch(stack, id, 'total'), {
      value: 7,
      pending: false,
      overridden: true,
    });
    assert.strictEqual((await watch(stack, id, 'count')).value, 0);
    assert.true(existsSync(join(stack.realm.dir!, `${id}.json`)));
    assert.false('total' in stored(id));
    assert.strictEqual((await read(stack, id)).attributes.total, 7);
  });

  test('a batch update that merges and names a derived field follows the rule a PATCH does', async function (assert) {
    let merge = async (attributes: Record<string, unknown>) => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${realmURL}_atomic?update=merge`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.JSONAPI,
              'Content-Type': SupportedMimeType.JSONAPI,
            },
            body: JSON.stringify({
              'atomic:operations': [
                {
                  op: 'update',
                  href: 'List/b.json',
                  data: {
                    type: 'card',
                    attributes,
                    meta: {
                      adoptsFrom: { module: rri('../cards'), name: 'List' },
                    },
                  },
                },
              ],
            }),
          }),
        ),
        'the batch to answer',
      );
      assert.strictEqual(response?.status, 201);
      await response!.text();
      await settle();
    };
    let filled = (await watch(stack, 'List/b', 'total')).value as number;
    let grand = (await watch(stack, 'Board/x', 'grand')).value as number;

    // The value the server holds: nothing changes.
    let commits = stack.patchCalls.length;
    await merge({ total: filled });
    assert.deepEqual(await watch(stack, 'List/b', 'total'), {
      value: filled,
      pending: false,
      overridden: false,
    });
    assert.strictEqual(stack.patchCalls.length, commits, 'no row was patched');

    // Another value is stored and stops the field being filled.
    await merge({ total: 77 });
    assert.deepEqual(await watch(stack, 'List/b', 'total'), {
      value: 77,
      pending: false,
      overridden: true,
    });
    assert.false('total' in stored('List/b'), 'the file holds no copy');
    assert.strictEqual(stored('List/b').key, 'b', 'the merge kept the rest');
    assert.strictEqual(
      (await watch(stack, 'Board/x', 'grand')).value,
      grand - filled + 77,
    );

    // A merge of another field leaves it written over.
    await merge({ note: 'merged' });
    assert.true((await watch(stack, 'List/b', 'total')).overridden);
    assert.strictEqual((await read(stack, 'List/b')).attributes.total, 77);
    assert.strictEqual(stored('List/b').note, 'merged');

    // Clearing it resumes filling.
    await merge({ total: null });
    assert.deepEqual(await watch(stack, 'List/b', 'total'), {
      value: filled,
      pending: false,
      overridden: false,
    });
    assert.strictEqual((await watch(stack, 'Board/x', 'grand')).value, grand);
  });
});
