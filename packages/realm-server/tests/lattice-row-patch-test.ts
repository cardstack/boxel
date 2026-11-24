import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { performance } from 'perf_hooks';

import {
  IndexWriter,
  rri,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { PgAdapter } from '@cardstack/postgres';
import {
  closeTestPgAdapter,
  createJWT,
  createTestPgAdapter,
  prepareTestDB,
} from './helpers/index.ts';
import {
  WAIT_MS,
  bounded,
  cardDefKey,
  open,
  outcomesOf,
  realmGeneration,
  row,
  save,
  setupStack,
  shut,
  thing,
  withheld,
} from './helpers/lattice-stack.ts';

// The row patch: the stored fields a write changed reach the card's index row
// in a small commit of their own, ahead of the card's index pass.

const median = (values: number[]) => {
  let sorted = [...values].sort((a, b) => a - b);
  let mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

module(`${basename(import.meta.filename)} with Lattice on`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4461/row-patch/', true);

  test('a written field is in the index row before the index pass runs, and the pass leaves it as the patch wrote it', async function (assert) {
    let before = await row(stack, 'Thing/1');
    let generation = await realmGeneration(stack);
    let visits = stack.hold.visits;
    shut(stack);
    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/1', {
        attributes: { title: 'Patched', count: 41, done: true },
      }),
    );
    assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
    let patched = await row(stack, 'Thing/1');
    assert.deepEqual(
      [
        patched.search_doc.title,
        patched.search_doc.count,
        patched.search_doc.done,
      ],
      ['Patched', 41, true],
      'the search doc holds the written values',
    );
    assert.deepEqual(
      [
        patched.pristine_doc.attributes.title,
        patched.pristine_doc.attributes.count,
        patched.pristine_doc.attributes.done,
      ],
      ['Patched', 41, true],
      'the card resource holds the written values',
    );
    assert.strictEqual(
      patched.search_doc.due,
      before.search_doc.due,
      'a field the write did not change is as it was',
    );
    assert.strictEqual(patched.generation, generation + 1);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    assert.true(outcome.committed);
    assert.strictEqual(outcome.generation, generation + 1);
    assert.deepEqual(outcome.cards, [
      {
        url: `${stack.realmURL}Thing/1.json`,
        kind: 'update',
        type: `${stack.realmURL}cards/Thing`,
        changedPaths: ['count', 'done', 'title'],
        oldValues: { count: 1, done: false, title: 'Thing 1' },
        newValues: { count: 41, done: true, title: 'Patched' },
        leftOut: [],
        row: 'patched',
      },
    ]);

    await open(stack);
    assert.ok(stack.hold.visits > visits, 'the pass has run');
    let indexed = await row(stack, 'Thing/1');
    assert.ok(indexed.generation > patched.generation, 'the pass committed');
    assert.deepEqual(
      indexed.search_doc,
      patched.search_doc,
      'the pass built the search doc the patch left',
    );
    assert.deepEqual(
      indexed.pristine_doc.attributes,
      patched.pristine_doc.attributes,
      'the pass built the attributes the patch left',
    );
    assert.strictEqual(indexed.last_modified, patched.last_modified);
  });

  test('two writes to one card whose patches commit in reverse order end at the second write', async function (assert) {
    shut(stack);
    let [first, second] = await withheld(stack, async () => {
      await save(stack, 'Thing/2', { attributes: { title: 'First' } });
      await save(stack, 'Thing/2', { attributes: { title: 'Second' } });
    });
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Thing 2',
    );

    let later = await stack.realm.lattice.onWrite(second);
    assert.strictEqual(later.cards[0].row, 'patched');
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Second',
    );

    let generation = await realmGeneration(stack);
    let earlier = await stack.realm.lattice.onWrite(first);
    assert.strictEqual(earlier.cards[0].row, 'superseded');
    assert.false(earlier.committed);
    assert.deepEqual(
      earlier.cards[0].oldValues,
      { title: 'Second' },
      'the old values are still reported',
    );
    let held = await row(stack, 'Thing/2');
    assert.strictEqual(held.search_doc.title, 'Second');
    assert.strictEqual(held.pristine_doc.attributes.title, 'Second');
    assert.strictEqual(await realmGeneration(stack), generation);

    await open(stack);
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Second',
    );
  });

  test('a pass that commits the new content before the patch arrives: the patch changes nothing and still reports old values', async function (assert) {
    let [write] = await withheld(stack, () =>
      save(
        stack,
        'Thing/3',
        { attributes: { title: 'By the pass' } },
        { waitForIndex: true },
      ),
    );
    await open(stack);
    let indexed = await row(stack, 'Thing/3');
    assert.strictEqual(indexed.search_doc.title, 'By the pass');
    let generation = await realmGeneration(stack);

    let outcome = await stack.realm.lattice.onWrite(write);
    assert.false(outcome.committed);
    assert.strictEqual(outcome.cards[0].row, 'unchanged');
    assert.deepEqual(outcome.cards[0].oldValues, { title: 'By the pass' });
    assert.deepEqual(outcome.cards[0].newValues, { title: 'By the pass' });
    assert.deepEqual(
      await row(stack, 'Thing/3'),
      indexed,
      'the row is as it was',
    );
    assert.strictEqual(await realmGeneration(stack), generation);
  });

  test("a write with a field the patch leaves to the pass holds its writer's read until the pass, and one patched in full does not", async function (assert) {
    let headers = {
      Authorization: `Bearer ${createJWT(stack.realm, '@writer:localhost', ['read', 'write'])}`,
    };
    let get = async (id: string) => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}${id}`, {
            headers: { Accept: SupportedMimeType.CardJson, ...headers },
          }),
        ),
        `the GET of ${id} to answer`,
      );
      return (await response!.json()).data.attributes;
    };
    let held = async (work: Promise<unknown>, ms: number) => {
      let timer: ReturnType<typeof setTimeout>;
      let waited = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), ms);
      });
      try {
        return await Promise.race([work.then(() => false), waited]);
      } finally {
        clearTimeout(timer!);
      }
    };

    shut(stack);
    await save(
      stack,
      'Thing/6',
      { attributes: { title: 'In full' } },
      { headers },
    );
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    let full = get('Thing/6');
    assert.false(await held(full, 2_000), 'a patched write holds no read');
    assert.strictEqual((await full).title, 'In full');
    await open(stack);

    shut(stack);
    await save(
      stack,
      'Thing/6',
      { attributes: { due: '2027-03-03', title: 'With a date' } },
      { headers },
    );
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    let reading = get('Thing/6');
    assert.true(await held(reading, 750), 'the read is held for the pass');
    // Another card is held too, as it is with Lattice off: the writer has a
    // write in flight that the index does not show in full.
    let other = get('Thing/7');
    assert.true(await held(other, 250), 'and so is a read of another card');
    await open(stack);
    assert.strictEqual((await reading).due, '2027-03-03');
    await other;
  });

  test('a field of a type outside the allowlist is not patched, and a link to one card is patched by id', async function (assert) {
    shut(stack);
    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/4', {
        attributes: { due: '2027-02-02', title: 'With a date' },
        relationships: { owner: { links: { self: '../Person/2' } } },
      }),
    );
    let patched = await row(stack, 'Thing/4');
    assert.strictEqual(patched.search_doc.title, 'With a date');
    assert.strictEqual(patched.search_doc.due, '2026-01-01', 'not patched');
    assert.strictEqual(patched.pristine_doc.attributes.due, '2026-01-01');
    assert.deepEqual(patched.search_doc.owner, {
      id: `${stack.realmURL}Person/2`,
    });
    assert.deepEqual(patched.pristine_doc.relationships.owner, {
      links: { self: '../Person/2' },
    });
    assert.deepEqual(outcome.cards[0].leftOut, [
      { field: 'due', reason: 'not a stored string, number or boolean' },
    ]);
    assert.deepEqual(outcome.cards[0].changedPaths, ['due', 'title', 'owner']);
    assert.deepEqual(outcome.cards[0].newValues, {
      title: 'With a date',
      owner: { id: `${stack.realmURL}Person/2` },
    });

    await open(stack);
    let indexed = await row(stack, 'Thing/4');
    assert.strictEqual(
      indexed.search_doc.due,
      '2027-02-02',
      'the pass fills it',
    );
    assert.deepEqual(indexed.search_doc.owner, patched.search_doc.owner);
  });

  test('twenty cards written in one batch are one patch commit', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let calls = stack.patchCalls.length;
    let [outcome, ...rest] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}_atomic`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.JSONAPI,
              'Content-Type': SupportedMimeType.JSONAPI,
            },
            body: JSON.stringify({
              'atomic:operations': Array.from({ length: 20 }, (_, i) => ({
                op: 'update',
                href: `Thing/${i + 1}.json`,
                data: thing(i + 1, { title: `Batch ${i + 1}` }).data,
              })),
            }),
          }),
        ),
        'the batch to answer',
      );
      if (!response || response.status >= 300) {
        throw new Error(
          `the batch answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
        );
      }
      await response.text();
    });
    assert.deepEqual(rest, [], 'one write was handled');
    assert.strictEqual(stack.patchCalls.length, calls + 1, 'one patch commit');
    assert.strictEqual(stack.patchCalls.at(-1)!.patches, 20);
    assert.strictEqual(outcome.cards.length, 20);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    let titles = (await stack.dbAdapter.execute(
      `SELECT count(*)::int AS n FROM boxel_index
        WHERE realm_url = $1 AND type = 'instance' AND generation = $2
          AND search_doc ->> 'title' LIKE 'Batch %'`,
      { bind: [stack.realmURL, generation + 1] },
    )) as { n: number }[];
    assert.strictEqual(titles[0].n, 20, 'all twenty rows carry the commit');
    let [ledger] = (await stack.dbAdapter.execute(
      `SELECT jsonb_array_length(urls)::int AS n FROM realm_index_commits
        WHERE realm_url = $1 AND generation = $2`,
      { bind: [stack.realmURL, generation + 1] },
    )) as { n: number }[];
    assert.strictEqual(ledger?.n, 20, 'the ledger names the patched cards');
  });

  test('the generation moves by one a patch', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    for (let i = 1; i <= 3; i++) {
      await outcomesOf(stack, () =>
        save(stack, 'Thing/0', { attributes: { count: 100 + i } }),
      );
      assert.strictEqual(await realmGeneration(stack), generation + i);
      assert.strictEqual(
        (await row(stack, 'Thing/0')).search_doc.count,
        100 + i,
      );
    }
    let [meta] = (await stack.dbAdapter.execute(
      `SELECT rm.generation::int AS generation
         FROM realm_meta rm JOIN realm_generations rg
           ON rg.realm_url = rm.realm_url AND rg.current_generation = rm.generation
        WHERE rm.realm_url = $1`,
      { bind: [stack.realmURL] },
    )) as { generation: number }[];
    assert.strictEqual(
      meta?.generation,
      generation + 3,
      'the type summary is still read at the current generation',
    );
  });

  test('a pass in flight that staged the old content visits the card again once the patch has committed', async function (assert) {
    let url = `${stack.realmURL}Thing/5.json`;
    let titles = () =>
      stack.hold.seen.filter((s) => s.url === url).map((s) => s.title);
    // Only this card's visits are held, so the pass below is the only thing
    // waiting.
    shut(stack);
    stack.hold.only = url;
    await save(stack, 'Thing/5', { attributes: { title: 'Old' } });
    // The pass has read the file and is inside its visit, holding `Old`.
    let deadline = Date.now() + WAIT_MS;
    while (titles().at(-1) !== 'Old') {
      if (Date.now() > deadline) {
        throw new Error('the pass did not reach its visit');
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    let seenBefore = titles().length;

    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/5', { attributes: { title: 'Written' } }),
    );
    assert.strictEqual(outcome.cards[0].row, 'patched');
    let patched = await row(stack, 'Thing/5');
    assert.strictEqual(patched.search_doc.title, 'Written');
    assert.strictEqual(titles().length, seenBefore, 'no new visit has begun');

    await open(stack);
    let indexed = await row(stack, 'Thing/5');
    assert.strictEqual(indexed.search_doc.title, 'Written');
    assert.strictEqual(indexed.pristine_doc.attributes.title, 'Written');
    assert.ok(indexed.generation > patched.generation, 'the pass committed');
    // The second save's own pass follows the held one: with Lattice on a
    // write is never settled by a pass that may have read the card before it.
    let after = titles().slice(seenBefore - 1);
    assert.deepEqual(
      after.slice(0, 2),
      ['Old', 'Written'],
      'the pass that staged the old content visited the card once more',
    );
    assert.true(
      after.slice(2).every((title) => title === 'Written'),
      'and no later visit read the old content',
    );
    let revisited = (await stack.dbAdapter.execute(
      `SELECT (result -> 'phaseTimings' ->> 'revisitCount')::int AS revisits,
              (result -> 'phaseTimings' ->> 'validationRounds')::int AS rounds
         FROM jobs
        WHERE job_type = 'incremental-index' AND status = 'resolved'
          AND args ->> 'realmURL' = $1
          AND (result ->> 'generation')::int > $2
          AND (result -> 'phaseTimings' ->> 'revisitCount')::int > 0`,
      { bind: [stack.realmURL, patched.generation] },
    )) as { revisits: number; rounds: number }[];
    assert.deepEqual(
      revisited,
      [{ revisits: 1, rounds: 1 }],
      'its commit found the patch as a peer commit and re-visited',
    );
  });

  test('a POST builds the new card a row from its stored fields, a DELETE marks the row deleted, and the passes that follow leave what a pass alone would', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let created: string | undefined;
    let [made] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(stack.realmURL, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.CardJson,
              'Content-Type': SupportedMimeType.CardJson,
              [SKIP_INDEX_WAIT_HEADER]: 'true',
            },
            body: JSON.stringify({
              data: {
                ...thing(77).data,
                meta: {
                  adoptsFrom: {
                    module: `${stack.realmURL}cards`,
                    name: 'Thing',
                  },
                },
              },
            }),
          }),
        ),
        'the POST to answer',
      );
      if (!response || response.status !== 201) {
        throw new Error(
          `POST answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
        );
      }
      created = (await response.json()).data.id;
    });
    assert.strictEqual(made.cards.length, 1);
    assert.strictEqual(made.cards[0].url, `${created}.json`);
    assert.strictEqual(made.cards[0].kind, 'create');
    assert.strictEqual(made.cards[0].row, 'created');
    assert.deepEqual(made.cards[0].changedPaths, [
      'count',
      'done',
      'due',
      'title',
      'owner',
    ]);
    assert.true(made.committed);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    // The row holds the stored fields this can give a search-doc form, and
    // nothing a render would add. No pass has run.
    let id = created!.slice(stack.realmURL.length);
    let built = await whole(id);
    assert.deepEqual(built.search_doc, {
      id: created,
      title: 'Thing 77',
      count: 77,
      done: false,
      owner: { id: `${stack.realmURL}Person/1` },
    });
    assert.deepEqual(built.types, [`${stack.realmURL}cards/Thing`, cardDefKey]);
    assert.deepEqual(built.pristine_doc.attributes, {
      title: 'Thing 77',
      count: 77,
      done: false,
    });
    assert.strictEqual(built.pristine_doc.id, created);
    assert.strictEqual(built.generation, generation + 1);
    assert.false(Boolean(built.is_deleted));
    assert.false(built.has_error);
    assert.strictEqual(built.display_names, null, 'nothing rendered it');
    assert.deepEqual(await found('Thing 77'), [created], 'a search finds it');
    let [ledger] = (await stack.dbAdapter.execute(
      `SELECT urls FROM realm_index_commits
        WHERE realm_url = $1 AND generation = $2`,
      { bind: [stack.realmURL, generation + 1] },
    )) as { urls: string[] }[];
    assert.deepEqual(
      ledger?.urls,
      [`${created}.json`],
      'the ledger names the card, so a pass in flight visits it again',
    );

    let before = await row(stack, 'Thing/20');
    let [removed] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}Thing/20`, {
            method: 'DELETE',
            headers: { Accept: SupportedMimeType.CardJson },
          }),
        ),
        'the DELETE to answer',
      );
      if (!response || response.status !== 204) {
        throw new Error(`DELETE answered ${response?.status}`);
      }
    });
    assert.true(removed.committed);
    assert.deepEqual(removed.cards, [
      {
        url: `${stack.realmURL}Thing/20.json`,
        kind: 'delete',
        type: `${stack.realmURL}cards/Thing`,
        changedPaths: ['count', 'done', 'due', 'title', 'owner'],
        oldValues: {
          count: before.search_doc.count,
          done: false,
          due: '2026-01-01',
          title: before.search_doc.title,
          owner: before.search_doc.owner,
        },
        newValues: {},
        leftOut: [],
        row: 'removed',
      },
    ]);
    assert.strictEqual(await realmGeneration(stack), generation + 2);
    let gone = await whole('Thing/20');
    assert.true(Boolean(gone.is_deleted), 'the row is marked deleted');
    assert.strictEqual(gone.generation, generation + 2);
    assert.deepEqual(await found(before.search_doc.title), [], 'and not found');

    // The passes land. The new card's row is what a pass builds for any
    // card: the same columns filled as one that was never built early.
    await open(stack);
    let after = await whole(id);
    let other = await whole('Thing/1');
    assert.deepEqual(after.search_doc, {
      id: created,
      title: 'Thing 77',
      count: 77,
      done: false,
      due: '2026-01-01',
      owner: { id: `${stack.realmURL}Person/1` },
    });
    assert.deepEqual(
      Object.keys(after.search_doc).sort(),
      Object.keys(other.search_doc).sort(),
    );
    assert.deepEqual(after.types, other.types);
    assert.deepEqual(after.display_names, other.display_names);
    assert.deepEqual(after.deps, other.deps);
    assert.deepEqual(
      Object.keys(after.pristine_doc).sort(),
      Object.keys(other.pristine_doc).sort(),
    );
    assert.strictEqual(after.pristine_doc.attributes.due, '2026-01-01');
    assert.true(after.generation > generation + 2, 'the pass committed');
    let still = await whole('Thing/20');
    assert.true(Boolean(still.is_deleted), 'the deleted card stays deleted');
  });

  // Every column of a card's instance row that the tests here look at.
  async function whole(id: string) {
    let [found] = (await stack.dbAdapter.execute(
      `SELECT search_doc, pristine_doc, types, deps, display_names,
              is_deleted, has_error, generation::int AS generation
         FROM boxel_index WHERE url = $1 AND type = 'instance'`,
      { bind: [`${stack.realmURL}${id}.json`] },
    )) as any[];
    if (!found) {
      throw new Error(`no index row for ${id}`);
    }
    return found;
  }

  // The ids of the cards a search by title finds.
  async function found(title: string): Promise<string[]> {
    let { cards } = await new IndexQueryEngine(
      stack.dbAdapter,
      stack.definitionLookup,
      stack.virtualNetwork,
    ).searchCards(new URL(stack.realmURL), {
      filter: {
        on: { module: rri(`${stack.realmURL}cards`), name: 'Thing' },
        eq: { title },
      },
    });
    return cards.map((card) => String(card.id));
  }

  test("a new card in a batch is given its row by the batch's one commit", async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let [outcome] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}_atomic`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.JSONAPI,
              'Content-Type': SupportedMimeType.JSONAPI,
            },
            body: JSON.stringify({
              'atomic:operations': [
                { op: 'add', href: 'Thing/new.json', data: thing(99).data },
              ],
            }),
          }),
        ),
        'the batch to answer',
      );
      await response?.text();
    });
    assert.strictEqual(outcome.cards[0].kind, 'create');
    assert.strictEqual(outcome.cards[0].row, 'created');
    assert.true(outcome.committed);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    assert.strictEqual((await row(stack, 'Thing/new')).search_doc.count, 99);
    await open(stack);
    assert.strictEqual((await row(stack, 'Thing/new')).search_doc.count, 99);
  });
});

module(`${basename(import.meta.filename)} with Lattice off`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4461/row-patch-off/', false);

  test('the row changes only when the pass runs, and no patch is made', async function (assert) {
    let generation = await realmGeneration(stack);
    shut(stack);
    await save(stack, 'Thing/1', { attributes: { title: 'Unpatched' } });
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    assert.strictEqual(stack.patchCalls.length, 0, 'patchRows was not called');
    assert.strictEqual(
      (await row(stack, 'Thing/1')).search_doc.title,
      'Thing 1',
    );
    assert.strictEqual(await realmGeneration(stack), generation);
    await open(stack);
    assert.strictEqual(stack.patchCalls.length, 0, 'patchRows was not called');
    assert.strictEqual(
      (await row(stack, 'Thing/1')).search_doc.title,
      'Unpatched',
    );
  });
});

// A patch commit must cost about the same whatever the size of the realm. The
// rows are put straight into the index at the width of a real card row, and
// each patch goes through the index writer as the write path sends it.
module(`${basename(import.meta.filename)} cost`, function (hooks) {
  const realmURL = 'http://lattice-row-patch-cost/';
  const typeKey = `${realmURL}order/Order`;
  const PATCHES = 30;
  let adapter: PgAdapter;

  hooks.before(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
  });
  hooks.after(async function () {
    await closeTestPgAdapter(adapter);
  });

  async function seed(n: number) {
    await adapter.execute(`DELETE FROM boxel_index WHERE realm_url = $1`, {
      bind: [realmURL],
    });
    await adapter.execute(
      `INSERT INTO boxel_index
         (url, file_alias, realm_url, generation, type, pristine_doc, search_doc,
          deps, types, is_deleted, has_error, indexed_at, last_modified,
          resource_created_at, display_names)
       SELECT url, url, $1::text, 1, 'instance',
              jsonb_build_object('id', url, 'type', 'card', 'attributes', attrs,
                'meta', jsonb_build_object('adoptsFrom',
                  jsonb_build_object('module', $1::text || 'order', 'name', 'Order'))),
              attrs || jsonb_build_object('id', url),
              '[]'::jsonb, $2::jsonb, false, false, 1700000000, 1700000000,
              1700000000, '["Order"]'::jsonb
         FROM (
           SELECT $1::text || 'Order/' || g || '.json' AS url,
                  jsonb_build_object(
                    'amount', g, 'title', 'Order ' || g,
                    'notes', (SELECT string_agg(md5(g::text || ':' || i), ' ')
                                FROM generate_series(1, 48) i)) AS attrs
             FROM generate_series(0, $3::int - 1) g
         ) s`,
      { bind: [realmURL, JSON.stringify([typeKey, cardDefKey]), n] },
    );
    await adapter.execute(`VACUUM ANALYZE boxel_index`);
  }

  async function timePatches(size: number, vn: VirtualNetwork) {
    let writer = new IndexWriter(adapter);
    let times: number[] = [];
    // Two patches first, so the realm's generation row and its type
    // watermarks exist before anything is timed.
    for (let i = -2; i < PATCHES; i++) {
      let n = (((i + 2) * 104729) % size) + 0;
      let start = performance.now();
      let result = await writer.patchRows(new URL(realmURL), vn, [
        {
          url: `${realmURL}Order/${n}.json`,
          searchDoc: { amount: -1 - i - size },
          attributes: { amount: -1 - i - size },
          readBack: ['amount'],
        },
      ]);
      let took = performance.now() - start;
      if (!result.committed || result.rows[0]?.outcome !== 'patched') {
        throw new Error(`patch ${i} at ${size} rows did not commit`);
      }
      if (i >= 0) {
        times.push(took);
      }
    }
    return median(times);
  }

  test('a patch commit costs about the same at 1,000 and 10,000 rows', async function (assert) {
    assert.timeout(5 * 60 * 1000);
    let vn = new VirtualNetwork();
    let medians: Record<number, number> = {};
    for (let size of [1000, 10000]) {
      await seed(size);
      medians[size] = await timePatches(size, vn);
      console.log(
        `# LATTICE row patch: median ${medians[size].toFixed(2)} ms over ${PATCHES} one-row patch commits at ${size} rows`,
      );
    }
    assert.ok(
      medians[10000] < medians[1000] * 2 + 3,
      `10,000 rows: ${medians[10000].toFixed(2)} ms; 1,000 rows: ${medians[1000].toFixed(2)} ms`,
    );
  });
});
