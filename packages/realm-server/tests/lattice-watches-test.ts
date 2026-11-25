import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { SupportedMimeType } from '@cardstack/runtime-common';
import {
  runOn,
  storeValues,
  valuesFor,
  type FilledValue,
} from '@cardstack/runtime-common/lattice/watches';
import {
  WAIT_MS,
  bounded,
  open,
  realmGeneration,
  row,
  save,
  setupStack,
  shut,
  type Stack,
} from './helpers/lattice-stack.ts';

// Values rules have filled: kept in `lattice_watches`, put into the owner's
// index row in one commit, and merged back into the rows a pass stages, which
// are built from files that do not hold them.

function filled(
  stack: Stack,
  id: string,
  value: unknown,
  computedGeneration: number,
): FilledValue {
  return {
    ownerUrl: `${stack.realmURL}${id}.json`,
    field: 'total',
    ruleId: `${stack.realmURL}cards/Thing.total`,
    fingerprint: 'f1',
    keyValue: 'k1',
    value,
    computedGeneration,
  };
}

async function watches(stack: Stack, id: string) {
  return (await stack.dbAdapter.execute(
    `SELECT field, value, computed_generation::int AS computed_generation,
            pending_since, rule_id, key_value
       FROM lattice_watches WHERE owner_url = $1 ORDER BY field`,
    { bind: [`${stack.realmURL}${id}.json`] },
  )) as Record<string, unknown>[];
}

async function ledgerUrls(stack: Stack, generation: number) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT urls FROM realm_index_commits
      WHERE realm_url = $1 AND generation = $2`,
    { bind: [stack.realmURL, generation] },
  )) as { urls: string[] | null }[];
  return found?.urls;
}

module(`${basename(import.meta.filename)} with Lattice on`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4462/watches/', true);

  test('a filled value is kept and is in the owner index row, in a commit that names no visited card', async function (assert) {
    let generation = await realmGeneration(stack);
    let before = await row(stack, 'Thing/1');
    assert.strictEqual(before.search_doc.total, undefined);

    let { stored, result } = await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/1', 7, generation),
    ]);
    assert.strictEqual(stored.length, 1);
    assert.true(result.committed);
    assert.strictEqual(result.generation, generation + 1);
    assert.deepEqual(result.rows, [
      {
        url: `${stack.realmURL}Thing/1.json`,
        outcome: 'patched',
        types: before.types,
        old: { total: null },
      },
    ]);

    let after = await row(stack, 'Thing/1');
    assert.strictEqual(after.search_doc.total, 7);
    assert.strictEqual(after.pristine_doc.attributes.total, 7);
    assert.strictEqual(after.search_doc.title, before.search_doc.title);
    assert.strictEqual(after.generation, generation + 1);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    assert.deepEqual(
      await ledgerUrls(stack, generation + 1),
      [],
      'the commit is in the ledger and names no card for a pass to visit again',
    );
    assert.deepEqual(await watches(stack, 'Thing/1'), [
      {
        field: 'total',
        value: 7,
        computed_generation: generation,
        pending_since: null,
        rule_id: `${stack.realmURL}cards/Thing.total`,
        key_value: 'k1',
      },
    ]);
    assert.deepEqual(
      await valuesFor(runOn(stack.dbAdapter), stack.realmURL, [
        `${stack.realmURL}Thing/1.json`,
        `${stack.realmURL}Thing/2.json`,
      ]),
      new Map([[`${stack.realmURL}Thing/1.json`, { total: 7 }]]),
    );
  });

  test('an incremental pass of the owner keeps the filled value', async function (assert) {
    await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/2', 12, await realmGeneration(stack)),
    ]);
    let patched = await row(stack, 'Thing/2');
    assert.strictEqual(patched.search_doc.total, 12);

    await save(
      stack,
      'Thing/2',
      { attributes: { title: 'Saved again' } },
      { waitForIndex: true },
    );
    await open(stack);
    let indexed = await row(stack, 'Thing/2');
    assert.ok(indexed.generation > patched.generation, 'a pass committed');
    assert.strictEqual(indexed.search_doc.title, 'Saved again');
    assert.strictEqual(indexed.search_doc.total, 12);
    assert.strictEqual(indexed.pristine_doc.attributes.total, 12);
  });

  test('a pass in flight on the owner is not made to visit it again, and still promotes the filled value', async function (assert) {
    let url = `${stack.realmURL}Thing/5.json`;
    let titles = () =>
      stack.hold.seen.filter((s) => s.url === url).map((s) => s.title);
    shut(stack);
    stack.hold.only = url;
    await save(stack, 'Thing/5', { attributes: { title: 'Held' } });
    let deadline = Date.now() + WAIT_MS;
    while (titles().at(-1) !== 'Held') {
      if (Date.now() > deadline) {
        throw new Error('the pass did not reach its visit');
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    let seenBefore = titles().length;

    let { result } = await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/5', 30, await realmGeneration(stack)),
    ]);
    assert.true(result.committed, 'the value was committed under the pass');
    assert.strictEqual((await row(stack, 'Thing/5')).search_doc.total, 30);

    await open(stack);
    let indexed = await row(stack, 'Thing/5');
    assert.ok(indexed.generation > result.generation, 'the pass committed');
    assert.strictEqual(indexed.search_doc.title, 'Held');
    assert.strictEqual(
      indexed.search_doc.total,
      30,
      'the row the pass built from the file carries the filled value',
    );
    assert.strictEqual(indexed.pristine_doc.attributes.total, 30);
    assert.strictEqual(
      titles().length,
      seenBefore,
      'the pass did not visit the owner a second time',
    );
  });

  test('a value computed at an older generation does not replace a newer one', async function (assert) {
    let generation = await realmGeneration(stack);
    await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/3', 9, generation + 50),
    ]);
    let committed = await realmGeneration(stack);
    let older = await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/3', 3, generation + 10),
    ]);
    assert.deepEqual(older.stored, [], 'the older value was not kept');
    assert.false(older.result.committed);
    assert.strictEqual(await realmGeneration(stack), committed);
    assert.strictEqual((await row(stack, 'Thing/3')).search_doc.total, 9);
    assert.strictEqual((await watches(stack, 'Thing/3'))[0].value, 9);

    let newer = await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/3', 11, generation + 60),
    ]);
    assert.strictEqual(newer.stored.length, 1);
    assert.strictEqual((await row(stack, 'Thing/3')).search_doc.total, 11);
  });

  test('deleting the owner removes what was kept for it', async function (assert) {
    await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/20', 4, await realmGeneration(stack)),
    ]);
    assert.strictEqual((await watches(stack, 'Thing/20')).length, 1);
    let response = await bounded(
      stack.realm.handle(
        new Request(`${stack.realmURL}Thing/20`, {
          method: 'DELETE',
          headers: { Accept: SupportedMimeType.CardJson },
        }),
      ),
      'the DELETE to answer',
    );
    assert.strictEqual(response?.status, 204);
    await open(stack);
    assert.deepEqual(await watches(stack, 'Thing/20'), []);
  });

  // Last in the module: it empties the realm's index.
  test('a from-scratch index of an emptied index puts the filled values back', async function (assert) {
    assert.timeout(WAIT_MS);
    await stack.realm.lattice.storeFilled([
      filled(stack, 'Thing/4', 21, await realmGeneration(stack)),
    ]);
    assert.strictEqual((await row(stack, 'Thing/4')).search_doc.total, 21);
    await open(stack);

    // What a crash leaves of an unlogged index: no rows at all, the realm's
    // own `realm.json` row included.
    await stack.dbAdapter.execute(
      `DELETE FROM boxel_index WHERE realm_url = $1`,
      { bind: [stack.realmURL] },
    );
    await bounded(stack.realm.fullIndex(), 'the from-scratch index');
    await open(stack);

    let rebuilt = await row(stack, 'Thing/4');
    assert.strictEqual(rebuilt.search_doc.title, 'Thing 4');
    assert.strictEqual(rebuilt.search_doc.total, 21);
    assert.strictEqual(rebuilt.pristine_doc.attributes.total, 21);
    assert.strictEqual(
      (await row(stack, 'Thing/6')).search_doc.total,
      undefined,
      'a card with nothing kept for it has no filled value',
    );
  });
});

module(`${basename(import.meta.filename)} with Lattice off`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4462/watches-off/', false);

  test('a pass merges nothing into the rows of a realm that has filled nothing', async function (assert) {
    let before = await row(stack, 'Thing/2');
    await save(
      stack,
      'Thing/2',
      { attributes: { title: 'Saved' } },
      { waitForIndex: true },
    );
    await open(stack);
    let indexed = await row(stack, 'Thing/2');
    assert.ok(indexed.generation > before.generation, 'a pass committed');
    assert.strictEqual(indexed.search_doc.title, 'Saved');
    assert.strictEqual(indexed.search_doc.total, undefined);
    assert.strictEqual(indexed.pristine_doc.attributes.total, undefined);
  });

  test('a pass keeps the values the realm filled while it had Lattice on', async function (assert) {
    // A value kept from when the realm had Lattice on.
    await storeValues(runOn(stack.dbAdapter), stack.realmURL, [
      filled(stack, 'Thing/1', 7, 1),
    ]);
    let before = await row(stack, 'Thing/1');
    await save(
      stack,
      'Thing/1',
      { attributes: { title: 'Saved' } },
      { waitForIndex: true },
    );
    await open(stack);
    let indexed = await row(stack, 'Thing/1');
    assert.ok(indexed.generation > before.generation, 'a pass committed');
    assert.strictEqual(indexed.search_doc.title, 'Saved');
    assert.strictEqual(indexed.search_doc.total, 7);
    assert.strictEqual(indexed.pristine_doc.attributes.total, 7);
  });
});
