import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import {
  installTransformPool,
  removeTransformPool,
} from '../derived-fields/transform-pool.ts';
import {
  bounded,
  field,
  open,
  row,
  save,
  setupStack,
  withDerived,
  type Stack,
  type World,
  bxl,
} from './helpers/derived-fields-stack.ts';
import { realmConfigCardJSON } from './helpers/index.ts';

// The realm's switch, `derivedFields` in `realm.json`, turned off and on
// again through writes of that file. Off, the fields are no longer filled
// and keep the last value they were filled with; on again, they are brought
// up to date with what was written meanwhile. The realm, worker, index
// writer and search are the real ones.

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
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  return {
    byName: {
      Item: define('Item', { list: string(), amount: number() }),
      List: define(
        'List',
        { key: string(), note: string(), total: number() },
        {
          total: {
            query: { ...ofList, select: ['amount'] },
            transform: bxl`map(.amount) | add`,
            lag: 0,
          },
        },
      ),
    },
    fileSystem: {
      'List/a.json': card('List', { key: 'a', note: 'first' }),
      'List/b.json': card('List', { key: 'b' }),
      'Item/a1.json': card('Item', { list: 'a', amount: 10 }),
      'Item/a2.json': card('Item', { list: 'a', amount: 20 }),
      'Item/b1.json': card('Item', { list: 'b', amount: 5 }),
    },
  };
}

async function watch(stack: Stack, id: string) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, pending_since IS NOT NULL AS pending,
            computed_generation IS NOT NULL AS computed
       FROM invalidation_watches
      WHERE realm_url = $1 AND owner_url = $2 AND field = 'total'`,
    { bind: [stack.realmURL, `${stack.realmURL}${id}.json`] },
  )) as { value: unknown; pending: boolean; computed: boolean }[];
  if (!found) {
    throw new Error(`no watch for ${id}.total`);
  }
  return found;
}

module(basename(import.meta.filename), function (hooks) {
  hooks.before(function () {
    installTransformPool();
  });
  let realmURL = 'http://127.0.0.1:4464/switch/';
  let stack = setupStack(hooks, realmURL, true, world(realmURL));
  hooks.before(async function () {
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
  });
  hooks.after(async function () {
    await removeTransformPool();
  });

  let settle = () =>
    bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
  // Writes `realm.json` with the switch as given, waits for its index pass,
  // and reads the switch, as the realm's next request would.
  async function turn(on: boolean) {
    await stack.realm.write(
      'realm.json',
      realmConfigCardJSON({
        name: 'derived-field switch',
        config: { derivedFields: on },
      }),
    );
    await open(stack);
    // A reading that finds the realm's settings dropped answers with the
    // last one and reads them again behind it.
    let started = Date.now();
    while ((await stack.realm.derivedFieldsEnabled()) !== on) {
      assert(
        Date.now() - started < 10_000,
        `the switch reads ${on ? 'on' : 'off'}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await settle();
  }
  function assert(condition: boolean, message: string) {
    if (!condition) {
      throw new Error(message);
    }
  }
  let saveOf = (
    type: string,
    id: string,
    attributes: Record<string, unknown>,
  ) =>
    save(stack, `${type}/${id}`, { attributes }, { type, waitForIndex: true });

  hooks.afterEach(async function () {
    if (!(await stack.realm.derivedFieldsEnabled())) {
      await turn(true);
    }
  });

  test('with the switch off, a save of an owner keeps its filled value in the row, and turned on again the field follows what was written meanwhile', async function (assert) {
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 30);
    await turn(false);

    // The owner's index pass builds its row from the file, which holds no
    // total.
    await saveOf('List', 'a', { note: 'saved while off' });
    let saved = await row(stack, 'List/a');
    assert.strictEqual(saved.search_doc.note, 'saved while off');
    assert.strictEqual(saved.search_doc.total, 30, 'the row keeps the value');
    assert.strictEqual(
      saved.pristine_doc.attributes.total,
      30,
      "and so does the row's document",
    );

    // An input written while off moves nothing.
    await saveOf('Item', 'a1', { amount: 11 });
    await settle();
    assert.strictEqual((await watch(stack, 'List/a')).value, 30);
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 30);

    await turn(true);
    assert.deepEqual(
      await watch(stack, 'List/a'),
      { value: 31, pending: false, computed: true },
      'turned on, the field takes up the write made while it was off',
    );
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 31);

    await saveOf('Item', 'a1', { amount: 10 });
    await settle();
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 30);
  });

  test('turned on again, a field whose row lost its value is filled again though the value has not moved', async function (assert) {
    assert.strictEqual((await row(stack, 'List/b')).search_doc.total, 5);
    await turn(false);
    // What a pass that rebuilt the row without the kept values left behind.
    await stack.dbAdapter.execute(
      `UPDATE boxel_index
          SET search_doc = search_doc - 'total',
              pristine_doc = jsonb_set(pristine_doc, '{attributes}',
                (pristine_doc -> 'attributes') - 'total')
        WHERE url = $1 AND type = 'instance'`,
      { bind: [`${stack.realmURL}List/b.json`] },
    );
    assert.strictEqual(
      (await row(stack, 'List/b')).search_doc.total,
      undefined,
    );
    assert.strictEqual(
      (await watch(stack, 'List/b')).value,
      5,
      'the watch still holds the value',
    );

    await turn(true);
    assert.strictEqual(
      (await row(stack, 'List/b')).search_doc.total,
      5,
      'the row holds the value again',
    );
    assert.strictEqual(
      (await row(stack, 'List/b')).pristine_doc.attributes.total,
      5,
    );
    assert.deepEqual(await watch(stack, 'List/b'), {
      value: 5,
      pending: false,
      computed: true,
    });
  });

  test('with the switch on, a reconcile marks nothing whose row holds its value', async function (assert) {
    let { markDiffering, runOn } =
      await import('@cardstack/runtime-common/invalidation/watches');
    assert.strictEqual(
      await markDiffering(runOn(stack.dbAdapter), stack.realmURL),
      0,
    );
  });
});
