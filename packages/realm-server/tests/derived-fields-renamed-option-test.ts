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
  row,
  save,
  setupStack,
  withDerived,
  type World,
  bxl,
} from './helpers/derived-fields-stack.ts';

// `rollupVia` is the earlier name of `deriveVia`. A definition recorded
// before the rename carries a derived field's declaration under the old name,
// and the realm fills that field as it fills one recorded under the new name.
// The realm, worker, index writer and search are the real ones.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

// The definition with each declaration moved to `rollupVia`, as recorded
// before the rename.
function recordedBeforeRename(definition: Definition): Definition {
  let fieldDefs = Object.fromEntries(
    Object.entries(definition.fieldDefs).map(([id, def]) => {
      let { deriveVia, ...rest } = def;
      return [id, deriveVia ? { ...rest, rollupVia: deriveVia } : def];
    }),
  );
  return { ...definition, fieldDefs };
}

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let list = withDerived(
    {
      type: 'card-def',
      codeRef: { module: rri(cards), name: 'List' },
      displayName: 'List',
      fields: { key: 'f0', total: 'f1' },
      fieldDefs: { f0: string(), f1: number() },
    },
    {
      total: {
        query: {
          type: 'Item',
          filter: { eq: { list: '$this.key' } },
          select: ['amount'],
        },
        transform: bxl`map(.amount) | add`,
        lag: 0,
      },
    },
  );
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  return {
    byName: {
      Item: {
        type: 'card-def',
        codeRef: { module: rri(cards), name: 'Item' },
        displayName: 'Item',
        fields: { list: 'f0', amount: 'f1' },
        fieldDefs: { f0: string(), f1: number() },
      },
      List: recordedBeforeRename(list),
    },
    fileSystem: {
      'List/a.json': card('List', { key: 'a' }),
      'Item/a1.json': card('Item', { list: 'a', amount: 10 }),
      'Item/a2.json': card('Item', { list: 'a', amount: 20 }),
    },
  };
}

module(basename(import.meta.filename), function (hooks) {
  hooks.before(function () {
    installTransformPool();
  });
  let realmURL = 'http://127.0.0.1:4465/renamed-option/';
  let stack = setupStack(hooks, realmURL, true, world(realmURL));
  hooks.before(async function () {
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
  });
  hooks.after(async function () {
    await removeTransformPool();
  });

  test('a field declared with rollupVia is lowered and filled, and follows a save', async function (assert) {
    assert.true(
      JSON.stringify(world(realmURL).byName.List).includes('rollupVia'),
      'the definition holds the declaration under rollupVia',
    );
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 30);
    await save(
      stack,
      'Item/a1',
      { attributes: { amount: 11 } },
      { type: 'Item', waitForIndex: true },
    );
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
    assert.strictEqual((await row(stack, 'List/a')).search_doc.total, 31);
  });
});
