import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { IndexWriter, SupportedMimeType } from '@cardstack/runtime-common';
import {
  runOn,
  storeValues,
  valuesFor,
  type FilledValue,
} from '@cardstack/runtime-common/invalidation/watches';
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
} from './helpers/derived-fields-stack.ts';

// Values rules have filled: kept in `invalidation_watches`, put into the owner's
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
       FROM invalidation_watches WHERE owner_url = $1 ORDER BY field`,
    { bind: [`${stack.realmURL}${id}.json`] },
  )) as Record<string, unknown>[];
}

// The titles the index visits of `url` were handed, from when `stack.hold`
// started listing them. A card's HTML is rendered by a job of its own after
// each commit that changes its row, and a filled value asks for one too.
// Those visits are not the pass's, and nothing a test awaits waits for them,
// so they are left out.
function indexVisits(stack: Stack, url: string): unknown[] {
  return (stack.hold.rendered ?? [])
    .filter((r) => r.url === url && r.visitType === 'index')
    .map((r) => r.attributes.title);
}

// Waits until the realm's queue holds no waiting job, so that a card held
// next is held for the pass a test starts and for no job left from before.
async function queueIdle(stack: Stack): Promise<void> {
  let deadline = Date.now() + WAIT_MS;
  for (;;) {
    let [{ jobs }] = (await stack.dbAdapter.execute(
      `SELECT COUNT(*)::int AS jobs FROM jobs
        WHERE status = 'unfulfilled' AND args ->> 'realmURL' = $1`,
      { bind: [stack.realmURL] },
    )) as { jobs: number }[];
    if (jobs === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${jobs} job(s) to finish`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function ledgerUrls(stack: Stack, generation: number) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT urls FROM realm_index_commits
      WHERE realm_url = $1 AND generation = $2`,
    { bind: [stack.realmURL, generation] },
  )) as { urls: string[] | null }[];
  return found?.urls;
}

module(
  `${basename(import.meta.filename)} with derived fields on`,
  function (hooks) {
    let stack = setupStack(hooks, 'http://127.0.0.1:4462/watches/', true);

    test('a filled value is kept and is in the owner index row, in a commit that names no visited card', async function (assert) {
      let generation = await realmGeneration(stack);
      let before = await row(stack, 'Thing/1');
      assert.strictEqual(before.search_doc.total, undefined);

      let { stored, result } = await stack.realm.derivedFields.storeFilled([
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
      await stack.realm.derivedFields.storeFilled([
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
      let visits = () => indexVisits(stack, url);
      stack.hold.rendered = [];
      try {
        await queueIdle(stack);
        shut(stack);
        stack.hold.only = url;
        await save(stack, 'Thing/5', { attributes: { title: 'Held' } });
        let deadline = Date.now() + WAIT_MS;
        while (visits().at(-1) !== 'Held') {
          if (Date.now() > deadline) {
            throw new Error('the pass did not reach its visit');
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        await bounded(
          stack.realm.derivedFieldsSettled(),
          'derived fields to settle',
        );
        let seenBefore = visits().length;

        let { result } = await stack.realm.derivedFields.storeFilled([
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
          visits().length,
          seenBefore,
          'the pass did not visit the owner a second time',
        );
      } finally {
        stack.hold.rendered = undefined;
      }
    });

    test('a pass that began before its own write was patched does not visit the card again for the patch', async function (assert) {
      // The write's row patch and its index pass race: the patch runs in the
      // write path, the pass from the queue, and either can reach the index
      // first. Here the pass reads the file, then the patch commits naming the
      // card. The pass read the very bytes the patch was built from, so its
      // commit promotes its row rather than render the same file again.
      let url = `${stack.realmURL}Thing/7.json`;
      let visits = () => indexVisits(stack, url);
      let patchRows = IndexWriter.prototype.patchRows;
      let release!: () => void;
      let gate = new Promise<void>((r) => (release = r));
      IndexWriter.prototype.patchRows = async function (
        this: IndexWriter,
        realmURL,
        virtualNetwork,
        patches,
        opts,
      ) {
        if (patches.some((p) => p.url === url && p.visited !== false)) {
          await gate;
        }
        return patchRows.call(this, realmURL, virtualNetwork, patches, opts);
      };
      stack.hold.rendered = [];
      try {
        await queueIdle(stack);
        let generation = await realmGeneration(stack);
        shut(stack);
        stack.hold.only = url;
        await save(stack, 'Thing/7', { attributes: { title: 'Raced' } });
        let deadline = Date.now() + WAIT_MS;
        while (visits().at(-1) !== 'Raced') {
          if (Date.now() > deadline) {
            throw new Error('the pass did not reach its visit');
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        release();
        await bounded(
          stack.realm.derivedFieldsSettled(),
          'derived fields to settle',
        );
        let patch = stack.patchCalls.at(-1)!.result;
        assert.true(patch.committed, 'the patch committed under the pass');
        assert.deepEqual(
          patch.rows.map((r) => [r.url, r.outcome]),
          [[url, 'patched']],
        );
        assert.deepEqual(
          await ledgerUrls(stack, patch.generation),
          [url],
          'the patch names the card for a pass that read it before the write',
        );
        let seenBefore = visits().length;

        await open(stack);
        let indexed = await row(stack, 'Thing/7');
        assert.ok(indexed.generation > patch.generation, 'the pass committed');
        assert.strictEqual(indexed.search_doc.title, 'Raced');
        assert.strictEqual(
          visits().length,
          seenBefore,
          'the pass did not visit the card again',
        );
        let revisited = (await stack.dbAdapter.execute(
          `SELECT (result -> 'phaseTimings' ->> 'revisitCount')::int AS revisits
           FROM jobs
          WHERE job_type = 'incremental-index' AND status = 'resolved'
            AND args ->> 'realmURL' = $1
            AND (result ->> 'generation')::int > $2
            AND (result -> 'phaseTimings' ->> 'revisitCount')::int > 0`,
          { bind: [stack.realmURL, generation] },
        )) as { revisits: number }[];
        assert.deepEqual(revisited, [], 'no commit re-visited for the patch');
      } finally {
        release();
        IndexWriter.prototype.patchRows = patchRows;
        stack.hold.rendered = undefined;
      }
    });

    test('a value computed at an older generation does not replace a newer one', async function (assert) {
      let generation = await realmGeneration(stack);
      await stack.realm.derivedFields.storeFilled([
        filled(stack, 'Thing/3', 9, generation + 50),
      ]);
      let committed = await realmGeneration(stack);
      let older = await stack.realm.derivedFields.storeFilled([
        filled(stack, 'Thing/3', 3, generation + 10),
      ]);
      assert.deepEqual(older.stored, [], 'the older value was not kept');
      assert.false(older.result.committed);
      assert.strictEqual(await realmGeneration(stack), committed);
      assert.strictEqual((await row(stack, 'Thing/3')).search_doc.total, 9);
      assert.strictEqual((await watches(stack, 'Thing/3'))[0].value, 9);

      let newer = await stack.realm.derivedFields.storeFilled([
        filled(stack, 'Thing/3', 11, generation + 60),
      ]);
      assert.strictEqual(newer.stored.length, 1);
      assert.strictEqual((await row(stack, 'Thing/3')).search_doc.total, 11);
    });

    test('deleting the owner removes what was kept for it', async function (assert) {
      await stack.realm.derivedFields.storeFilled([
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
      await stack.realm.derivedFields.storeFilled([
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
  },
);

module(
  `${basename(import.meta.filename)} with derived fields off`,
  function (hooks) {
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

    test('a pass keeps the values the realm filled while it had derived fields on', async function (assert) {
      // A value kept from when the realm had derived fields on.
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
  },
);
