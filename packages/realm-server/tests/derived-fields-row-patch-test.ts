import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, readFileSync } from 'fs';
import { basename, join } from 'path';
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
import type { Definition, FieldDefinition } from '@cardstack/runtime-common';
import {
  compoundDefinitions,
  storedValues,
} from '@cardstack/runtime-common/invalidation/stored-values';
import { rowIsRight } from '@cardstack/runtime-common/invalidation/read-gate';
import {
  WAIT_MS,
  bounded,
  cardDefKey,
  field,
  open,
  outcomesOf,
  realmGeneration,
  row,
  save,
  setupStack,
  shut,
  thing,
  withDerived,
  withheld,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';
import { recordedRows } from './helpers/derived-fields-pass-forms.ts';

// The row patch: the stored fields a write changed reach the card's index row
// in a small commit of their own, ahead of the card's index pass.

const median = (values: number[]) => {
  let sorted = [...values].sort((a, b) => a - b);
  let mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

module(basename(import.meta.filename), function () {
  module('with derived fields on', function (hooks) {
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

    test('a number emptied loses its key in the search doc and is null in the card resource before the pass, and the pass leaves it so', async function (assert) {
      await save(stack, 'Thing/2', { attributes: { count: 7 } });
      await open(stack);
      assert.strictEqual((await row(stack, 'Thing/2')).search_doc.count, 7);
      shut(stack);
      let [outcome] = await outcomesOf(stack, () =>
        save(stack, 'Thing/2', { attributes: { count: null } }),
      );
      let patched = await row(stack, 'Thing/2');
      assert.false('count' in patched.search_doc, 'the search doc has no key');
      assert.strictEqual(patched.pristine_doc.attributes.count, null);
      assert.deepEqual(
        outcome.cards[0].leftOut,
        [],
        'nothing is left to the pass',
      );
      assert.strictEqual(outcome.cards[0].row, 'patched');
      await open(stack);
      let indexed = await row(stack, 'Thing/2');
      assert.ok(indexed.generation > patched.generation, 'the pass committed');
      // A real pass gives an empty number no key, as the patch does (the
      // stack's Beane games record it); this one's stand-in render writes a
      // null, which every search reads the same way.
      let { count, ...rest } = indexed.search_doc;
      let empty = count === undefined || count === null;
      assert.true(empty, 'no number');
      assert.deepEqual(
        rest,
        patched.search_doc,
        'the pass built the search doc the patch left',
      );
      assert.deepEqual(
        indexed.pristine_doc.attributes,
        patched.pristine_doc.attributes,
      );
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

      let later = await stack.realm.derivedFields.onWrite(second);
      assert.strictEqual(later.cards[0].row, 'patched');
      assert.strictEqual(
        (await row(stack, 'Thing/2')).search_doc.title,
        'Second',
      );

      let generation = await realmGeneration(stack);
      let earlier = await stack.realm.derivedFields.onWrite(first);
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

      let outcome = await stack.realm.derivedFields.onWrite(write);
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

    test("a write with a field the patch leaves to the pass holds its writer's read of that card until the pass and no read of another, and one patched in full holds none", async function (assert) {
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
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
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
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      let reading = get('Thing/6');
      assert.true(await held(reading, 750), 'the read is held for the pass');
      // Another card is not: the pass brings nothing a read of it shows.
      let other = get('Thing/7');
      assert.false(
        await held(other, 2_000),
        'a read of another card is not held for it',
      );
      await open(stack);
      assert.strictEqual((await reading).due, '2027-03-03');
    });

    test('a field the patch leaves to the pass holds no read when the write left it empty and the document it replaced had nothing for it', async function (assert) {
      let headers = {
        Authorization: `Bearer ${createJWT(stack.realm, '@writer:localhost', ['read', 'write'])}`,
      };
      let get = (id: string) =>
        bounded(
          stack.realm.handle(
            new Request(`${stack.realmURL}${id}`, {
              headers: { Accept: SupportedMimeType.CardJson, ...headers },
            }),
          ),
          `the GET of ${id} to answer`,
        ).then(async (response) => (await response!.json()).data.attributes);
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
      // A card whose file has no date at all.
      let { due: _due, ...withoutDue } = thing(19).data.attributes;
      await stack.realm.write(
        'Thing/19.json',
        JSON.stringify({ data: { ...thing(19).data, attributes: withoutDue } }),
      );

      // A client that sends every field sends the date it never set as null,
      // and a date is a field the patch leaves to the pass.
      shut(stack);
      let [outcome] = await outcomesOf(stack, () =>
        save(
          stack,
          'Thing/19',
          { attributes: { title: 'Sent whole', due: null } },
          { headers },
        ),
      );
      assert.deepEqual(
        outcome.cards[0].leftOut.map((left) => left.field),
        ['due'],
        'the date is left to the pass',
      );
      let reading = get('Thing/19');
      assert.false(await held(reading, 2_000), 'the read is not held');
      assert.strictEqual((await reading).title, 'Sent whole');
      await open(stack);

      // A date that was set and is now emptied still holds it: the row has a
      // date the pass takes away.
      await save(
        stack,
        'Thing/19',
        { attributes: { due: '2027-04-04' } },
        { waitForIndex: true },
      );
      shut(stack);
      await save(
        stack,
        'Thing/19',
        { attributes: { title: 'Date taken away', due: null } },
        { headers },
      );
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      let emptied = get('Thing/19');
      assert.true(await held(emptied, 750), 'the read is held for the pass');
      await open(stack);
      assert.strictEqual((await emptied).due, null);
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
      assert.deepEqual(outcome.cards[0].changedPaths, [
        'due',
        'title',
        'owner',
      ]);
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
      assert.strictEqual(
        stack.patchCalls.length,
        calls + 1,
        'one patch commit',
      );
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
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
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
      // The second save's own pass follows the held one: with derived fields on a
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
      assert.deepEqual(built.types, [
        `${stack.realmURL}cards/Thing`,
        cardDefKey,
      ]);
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
      assert.deepEqual(
        await found(before.search_doc.title),
        [],
        'and not found',
      );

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

  // Hand-built definitions of card and compound types in one module.
  const string = () => field('@cardstack/base/string');
  const number = () => field('@cardstack/base/number');
  const boolean = () => field('@cardstack/base/boolean');
  function typesIn(cards: string) {
    let of = (
      name: string,
      type: FieldDefinition['type'],
      over: Partial<FieldDefinition> = {},
    ): FieldDefinition => ({
      type,
      isPrimitive: false,
      isComputed: false,
      fieldOrCard: { module: rri(cards), name },
      ...over,
    });
    let define = (
      name: string,
      kind: Definition['type'],
      fields: Record<string, FieldDefinition>,
    ): Definition => {
      let names = Object.keys(fields);
      return {
        type: kind,
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
        fieldDefs: Object.fromEntries(
          names.map((n, i) => [`f${i}`, fields[n]]),
        ),
      };
    };
    return { of, define };
  }

  // The card type the recorded rows were made with: see
  // `helpers/derived-fields-pass-forms.ts`.
  function shapes(cards: string): Record<string, Definition> {
    let { of, define } = typesIn(cards);
    let many = (kind: () => FieldDefinition) =>
      ({ ...kind(), type: 'containsMany' }) as FieldDefinition;
    return {
      Leaf: define('Leaf', 'field-def', {
        s: string(),
        n: number(),
        b: boolean(),
      }),
      Outer: define('Outer', 'field-def', {
        label: string(),
        inner: of('Leaf', 'contains'),
        inners: of('Leaf', 'containsMany'),
        tags: many(string),
      }),
      Shape: define('Shape', 'card-def', {
        name: string(),
        one: of('Leaf', 'contains'),
        many: of('Leaf', 'containsMany'),
        nested: of('Outer', 'contains'),
        nestedMany: of('Outer', 'containsMany'),
        strings: many(string),
        numbers: many(number),
        flags: many(boolean),
      }),
    };
  }

  module('forms', function () {
    const cards = 'http://derived-fields-row-patch-forms/cards';
    const cardURL = 'http://derived-fields-row-patch-forms/Shape/1';
    let patchOf = async (
      byName: Record<string, Definition>,
      type: string,
      attributes: Record<string, unknown>,
      typed: string[] = [],
    ) =>
      storedValues(
        byName[type],
        { attributes, typed },
        { attributes: Object.keys(attributes).sort(), relationships: [] },
        cardURL,
        await compoundDefinitions(
          byName[type],
          async (ref) => byName[ref.name],
        ),
      );

    for (let [name, recorded] of Object.entries(recordedRows)) {
      test(`the patch writes what a real index pass wrote, field by field: ${name}`, async function (assert) {
        let patch = await patchOf(shapes(cards), 'Shape', recorded.document);
        assert.deepEqual(patch.leftOut, [], 'every field is patched');
        for (let fieldName of Object.keys(recorded.document)) {
          assert.deepEqual(
            patch.searchDoc[fieldName],
            recorded.searchDoc[fieldName],
            `${fieldName} in the search doc`,
          );
          assert.deepEqual(
            patch.attributes[fieldName],
            recorded.attributes[fieldName],
            `${fieldName} in the card resource`,
          );
        }
      });
    }

    test('a shape with no form here is left to the pass, and named', async function (assert) {
      let { of, define } = typesIn(cards);
      let byName: Record<string, Definition> = {
        ...shapes(cards),
        Dated: define('Dated', 'field-def', {
          s: string(),
          on: field('@cardstack/base/date'),
        }),
        Summed: define('Summed', 'field-def', {
          n: number(),
          twice: { ...number(), isComputed: true },
        }),
        Linked: define('Linked', 'field-def', {
          s: string(),
          to: of('Shape', 'linksTo'),
        }),
        Holder: define('Holder', 'card-def', {
          dated: of('Dated', 'contains'),
          summed: of('Summed', 'containsMany'),
          linked: of('Linked', 'contains'),
          unknown: of('Nowhere', 'contains'),
          deep: of('Deeper', 'contains'),
          leaves: of('Leaf', 'containsMany'),
          leaf: of('Leaf', 'contains'),
          dates: { ...field('@cardstack/base/date'), type: 'containsMany' },
          strings: { ...string(), type: 'containsMany' },
        }),
        Deeper: define('Deeper', 'field-def', {
          label: string(),
          dated: of('Dated', 'containsMany'),
        }),
      };
      let reasons = async (
        attributes: Record<string, unknown>,
        typed: string[] = [],
      ) => {
        let patch = await patchOf(byName, 'Holder', attributes, typed);
        assert.deepEqual(patch.patched, [], 'nothing is patched');
        assert.deepEqual(patch.searchDoc, {});
        assert.deepEqual(patch.attributes, {});
        return Object.fromEntries(
          patch.leftOut.map((left) => [left.field, left.reason]),
        );
      };
      assert.deepEqual(
        await reasons({
          dated: { s: 'a', on: '2027-01-01' },
          summed: [{ n: 1, twice: 2 }],
          linked: { s: 'a' },
          unknown: { s: 'a' },
          deep: { label: 'a', dated: [] },
          dates: ['2027-01-01'],
        }),
        {
          dated: 'dated.on is not a stored string, number or boolean',
          summed: 'summed.twice is not a stored value',
          linked: 'linked.to is not a stored value',
          unknown: 'the type of unknown is not known',
          deep: 'deep.dated.on is not a stored string, number or boolean',
          dates: 'not a stored string, number or boolean',
        },
        'a leaf of another type, a computed, a link and a type not found',
      );
      assert.deepEqual(
        await reasons({
          leaves: [{ s: 'a' }, null],
          leaf: { s: 1 },
          strings: ['a', 2],
        }),
        {
          leaves: 'leaves.1 is empty',
          leaf: 'leaf.s is not a string',
          strings: 'strings.1 is not a string',
        },
        'a value the declared type does not hold',
      );
      assert.deepEqual(await reasons({ leaves: 'a', leaf: [] }), {
        leaves: 'leaves is not a list',
        leaf: 'leaf is not a compound value',
      });
      assert.deepEqual(
        await reasons({ leaves: [{ s: 'a' }], leaf: { s: 'a' } }, [
          'leaves.0',
          'leaf',
        ]),
        {
          leaves: 'the document names a type of its own for it',
          leaf: 'the document names a type of its own for it',
        },
        'a field the document gives a subtype',
      );
    });
  });

  // A game holds its box score as a list of compounds, and a player's season
  // counts the games whose list names the player.
  function boxScores(realmURL: string): World {
    let cards = `${realmURL}cards`;
    let { of, define } = typesIn(cards);
    let card = (name: string, attributes: Record<string, unknown>) => ({
      data: {
        type: 'card' as const,
        attributes,
        meta: { adoptsFrom: { module: rri('../cards'), name } },
      },
    });
    let line = (player: string, ab: number) => ({ player, team: 'ASH', ab });
    return {
      byName: {
        BoxLine: define('BoxLine', 'field-def', {
          player: string(),
          team: string(),
          ab: number(),
        }),
        Game: define('Game', 'card-def', {
          season: string(),
          lines: of('BoxLine', 'containsMany'),
        }),
        PlayerSeason: withDerived(
          define('PlayerSeason', 'card-def', {
            playerId: string(),
            games: number(),
          }),
          {
            games: {
              query: {
                type: 'Game',
                filter: { eq: { 'lines.player': '$this.playerId' } },
              },
              lag: 0,
            },
          },
        ),
      },
      fileSystem: {
        'Game/1.json': card('Game', {
          season: '2031',
          lines: [line('p1', 3), line('p2', 4)],
        }),
        'Game/2.json': card('Game', { season: '2031', lines: [line('p1', 2)] }),
        'PlayerSeason/p1.json': card('PlayerSeason', { playerId: 'p1' }),
        'PlayerSeason/p2.json': card('PlayerSeason', { playerId: 'p2' }),
        'PlayerSeason/p3.json': card('PlayerSeason', { playerId: 'p3' }),
      },
    };
  }

  module('of a list of compounds', function (hooks) {
    const realmURL = 'http://127.0.0.1:4461/row-patch-compounds/';
    let stack = setupStack(hooks, realmURL, true, boxScores(realmURL));
    let games = async (player: string) =>
      (await row(stack, `PlayerSeason/${player}`)).search_doc.games;

    test('a changed list of compounds is in the row before the pass, what is keyed by a value inside it is refreshed before the pass, and the pass leaves the row as the patch wrote it', async function (assert) {
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      assert.deepEqual(
        [await games('p1'), await games('p2'), await games('p3')],
        [2, 1, 0],
        'each season counts its games to begin with',
      );
      let visits = stack.hold.visits;
      shut(stack);
      let lines = [
        { player: 'p1', team: 'ASH', ab: 3 },
        { player: 'p3', team: 'ASH', ab: 5 },
      ];
      let [outcome] = await outcomesOf(stack, () =>
        save(stack, 'Game/1', { attributes: { lines } }, { type: 'Game' }),
      );
      assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
      let patched = await row(stack, 'Game/1');
      assert.deepEqual(patched.search_doc.lines, lines);
      assert.deepEqual(patched.pristine_doc.attributes.lines, lines);
      assert.deepEqual(outcome.cards[0].leftOut, []);
      assert.strictEqual(outcome.cards[0].row, 'patched');
      assert.deepEqual(
        [await games('p1'), await games('p2'), await games('p3')],
        [2, 0, 1],
        'the seasons the change concerns were refreshed from the patched row',
      );

      await open(stack);
      assert.ok(stack.hold.visits > visits, 'the pass has run');
      let indexed = await row(stack, 'Game/1');
      assert.deepEqual(indexed.search_doc, patched.search_doc);
      assert.deepEqual(
        indexed.pristine_doc.attributes,
        patched.pristine_doc.attributes,
      );
      assert.deepEqual(
        [await games('p1'), await games('p2'), await games('p3')],
        [2, 0, 1],
      );
    });

    test('a list emptied is null in the search doc and an empty list in the card resource, and nothing keyed by it finds the card', async function (assert) {
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      shut(stack);
      let [outcome] = await outcomesOf(stack, () =>
        save(stack, 'Game/2', { attributes: { lines: [] } }, { type: 'Game' }),
      );
      let patched = await row(stack, 'Game/2');
      assert.strictEqual(patched.search_doc.lines, null);
      assert.deepEqual(patched.pristine_doc.attributes.lines, []);
      assert.deepEqual(outcome.cards[0].leftOut, []);
      assert.strictEqual(
        await games('p1'),
        1,
        'one game fewer, before the pass',
      );
      await open(stack);
    });
  });

  module('read gate', function () {
    test('a field left to the pass that is empty or missing in both documents leaves the row right, and one that held something does not', function (assert) {
      let emptyInfo = {
        attributes: { title: 'Played', cardInfo: { name: null, notes: null } },
        relationships: { 'cardInfo.theme': { links: { self: null } } },
      };
      let left = [{ field: 'cardInfo', reason: 'a markdown leaf' }];
      assert.true(
        rowIsRight({
          row: 'patched',
          leftOut: left,
          before: {},
          after: emptyInfo,
        }),
        'sent empty where the file had nothing',
      );
      assert.true(
        rowIsRight({
          row: 'patched',
          leftOut: left,
          before: emptyInfo,
          after: { attributes: { title: 'Reset' } },
        }),
        'left out of a document that replaced one where it was empty',
      );
      assert.false(
        rowIsRight({
          row: 'patched',
          leftOut: left,
          before: { attributes: { cardInfo: { notes: 'Kept by hand' } } },
          after: { attributes: { title: 'Reset' } },
        }),
        'taken away where it held something',
      );
      assert.false(
        rowIsRight({
          row: 'patched',
          leftOut: [{ field: 'label', reason: 'an empty number' }],
          before: {},
          after: emptyInfo,
        }),
        'a computed field neither document names',
      );
      assert.false(
        rowIsRight({ row: 'patched', leftOut: left }),
        'without the documents every left-out field counts',
      );
    });
  });

  module('with derived fields off', function (hooks) {
    let stack = setupStack(
      hooks,
      'http://127.0.0.1:4461/row-patch-off/',
      false,
    );

    test('the row changes only when the pass runs, and no patch is made', async function (assert) {
      let generation = await realmGeneration(stack);
      shut(stack);
      await save(stack, 'Thing/1', { attributes: { title: 'Unpatched' } });
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      assert.strictEqual(
        stack.patchCalls.length,
        0,
        'patchRows was not called',
      );
      assert.strictEqual(
        (await row(stack, 'Thing/1')).search_doc.title,
        'Thing 1',
      );
      assert.strictEqual(await realmGeneration(stack), generation);
      await open(stack);
      assert.strictEqual(
        stack.patchCalls.length,
        0,
        'patchRows was not called',
      );
      assert.strictEqual(
        (await row(stack, 'Thing/1')).search_doc.title,
        'Unpatched',
      );
    });
  });

  // `_atomic?update=merge`: an update names the fields it changes and keeps the
  // rest of the stored card, as a PATCH does. Without the parameter an update
  // replaces the card's document. The same with derived fields on and off; with it on,
  // the row patch takes a merged update as it takes a PATCH.
  async function batch(
    stack: Stack,
    realmURL: string,
    operations: unknown[],
    merge: boolean,
  ): Promise<{ status: number; body: any }> {
    let response = await bounded(
      stack.realm.handle(
        new Request(`${realmURL}_atomic${merge ? '?update=merge' : ''}`, {
          method: 'POST',
          headers: {
            Accept: SupportedMimeType.JSONAPI,
            'Content-Type': SupportedMimeType.JSONAPI,
          },
          body: JSON.stringify({ 'atomic:operations': operations }),
        }),
      ),
      'the batch to answer',
    );
    let text = await response!.text();
    return { status: response!.status, body: text ? JSON.parse(text) : null };
  }

  const adoptsThing = {
    adoptsFrom: { module: rri('../cards'), name: 'Thing' },
  };

  for (let on of [true, false]) {
    module(
      `a batch that merges, with derived fields ${on ? 'on' : 'off'}`,
      function (hooks) {
        let realmURL = `http://127.0.0.1:4461/merge-${on ? 'on' : 'off'}/`;
        let stack = setupStack(hooks, realmURL, on);
        let file = (id: string) => {
          let path = join(stack.realm.dir!, `${id}.json`);
          return existsSync(path)
            ? JSON.parse(readFileSync(path, 'utf8')).data
            : undefined;
        };
        let update = (id: string, resource: Record<string, unknown>) => ({
          op: 'update',
          href: `${id}.json`,
          data: { type: 'card', ...resource, meta: adoptsThing },
        });

        test('an update that asks to merge replaces the fields it names and keeps the rest, and one that does not replaces the document', async function (assert) {
          let merged = await batch(
            stack,
            realmURL,
            [update('Thing/1', { attributes: { title: 'Merged' } })],
            true,
          );
          assert.strictEqual(merged.status, 201);
          let one = file('Thing/1');
          assert.deepEqual(
            [one.attributes.title, one.attributes.count, one.attributes.done],
            ['Merged', 1, false],
            'the named attribute is replaced and the others kept',
          );
          assert.strictEqual(one.attributes.due, '2026-01-01');
          assert.strictEqual(
            one.relationships?.owner?.links?.self,
            '../Person/1',
            'a relationship the update does not name is kept',
          );

          let relinked = await batch(
            stack,
            realmURL,
            [
              update('Thing/1', {
                relationships: { owner: { links: { self: '../Person/2' } } },
              }),
            ],
            true,
          );
          assert.strictEqual(relinked.status, 201);
          one = file('Thing/1');
          assert.strictEqual(
            one.relationships.owner.links.self,
            '../Person/2',
            'a named relationship is replaced',
          );
          assert.deepEqual(
            [one.attributes.title, one.attributes.count],
            ['Merged', 1],
            'and the attributes are kept',
          );

          let replaced = await batch(
            stack,
            realmURL,
            [update('Thing/2', { attributes: { title: 'Replaced' } })],
            false,
          );
          assert.strictEqual(replaced.status, 201);
          let two = file('Thing/2');
          assert.strictEqual(two.attributes.title, 'Replaced');
          assert.notStrictEqual(
            two.attributes.count,
            2,
            'without the merge the fields left out are not kept',
          );
          assert.notOk(
            two.relationships?.owner?.links?.self,
            'nor is the relationship left out',
          );

          await open(stack);
          let indexed = await row(stack, 'Thing/1');
          assert.deepEqual(
            [indexed.search_doc.title, indexed.search_doc.count],
            ['Merged', 1],
          );
          assert.strictEqual(
            indexed.search_doc.owner?.id,
            `${realmURL}Person/2`,
          );
          assert.notStrictEqual(
            (await row(stack, 'Thing/2')).search_doc.count,
            2,
          );
          if (!on) {
            assert.strictEqual(stack.patchCalls.length, 0, 'no patch is made');
          }
        });

        test('a merge of a card that does not exist is refused as an update of one is', async function (assert) {
          let missing = update('Thing/missing', {
            attributes: { title: 'No' },
          });
          let merged = await batch(stack, realmURL, [missing], true);
          let plain = await batch(stack, realmURL, [missing], false);
          assert.strictEqual(merged.status, 404);
          assert.deepEqual(merged, plain, 'the same refusal');
          assert.strictEqual(
            file('Thing/missing'),
            undefined,
            'nothing written',
          );
        });

        test('a batch that adds, merges and removes is all or nothing', async function (assert) {
          let add = {
            op: 'add',
            href: 'Thing/new1.json',
            data: thing(100).data,
          };
          let merge3 = update('Thing/3', { attributes: { title: 'Landed' } });
          for (let refused of [
            // A remove of nothing is refused.
            [add, merge3, { op: 'remove', href: 'Thing/nope.json' }],
            // And so is a merge of a card that is not there, after an add.
            [add, update('Thing/missing2', { attributes: { title: 'No' } })],
          ]) {
            let answer = await batch(stack, realmURL, refused, true);
            assert.strictEqual(answer.status, 404);
            assert.strictEqual(
              file('Thing/new1'),
              undefined,
              'the add is undone',
            );
            assert.strictEqual(file('Thing/3').attributes.title, 'Thing 3');
            assert.ok(file('Thing/4'), 'the remove is undone');
          }
          await open(stack);
          assert.strictEqual(
            (await row(stack, 'Thing/3')).search_doc.title,
            'Thing 3',
          );

          let answer = await batch(
            stack,
            realmURL,
            [add, merge3, { op: 'remove', href: 'Thing/4.json' }],
            true,
          );
          assert.true(
            answer.status < 300,
            `the batch answered ${answer.status}`,
          );
          assert.strictEqual(file('Thing/new1').attributes.title, 'Thing 100');
          assert.deepEqual(
            [
              file('Thing/3').attributes.title,
              file('Thing/3').attributes.count,
            ],
            ['Landed', 3],
          );
          assert.strictEqual(file('Thing/4'), undefined);
          await open(stack);
          assert.strictEqual(
            (await row(stack, 'Thing/new1')).search_doc.title,
            'Thing 100',
          );
          assert.strictEqual(
            (await row(stack, 'Thing/3')).search_doc.title,
            'Landed',
          );
          let [four] = (await stack.dbAdapter.execute(
            `SELECT is_deleted FROM boxel_index WHERE url = $1 AND type = 'instance'`,
            { bind: [`${realmURL}Thing/4.json`] },
          )) as { is_deleted: boolean | null }[];
          let gone = !four || four.is_deleted === true;
          assert.true(gone, 'the removed card is gone');
        });

        if (on) {
          test('the row patch takes a merged update as it takes a PATCH: the fields it named, with their old and new values', async function (assert) {
            shut(stack);
            let [merged] = await outcomesOf(stack, async () => {
              let answer = await batch(
                stack,
                realmURL,
                [update('Thing/5', { attributes: { count: 55, done: true } })],
                true,
              );
              assert.strictEqual(answer.status, 201);
            });
            let [patched] = await outcomesOf(stack, () =>
              save(stack, 'Thing/6', { attributes: { count: 66, done: true } }),
            );
            let card = (outcome: typeof merged) => {
              let { url: _url, ...rest } = outcome.cards[0] as any;
              return rest;
            };
            assert.deepEqual(card(merged), {
              kind: 'update',
              type: `${realmURL}cards/Thing`,
              changedPaths: ['count', 'done'],
              oldValues: { count: 5, done: false },
              newValues: { count: 55, done: true },
              leftOut: [],
              row: 'patched',
            });
            assert.deepEqual(
              card(patched),
              {
                ...card(merged),
                newValues: { count: 66, done: true },
                oldValues: { count: 6, done: false },
              },
              'as a PATCH of the same fields',
            );
            // Before the pass, the row holds the merge and what it kept.
            let five = await row(stack, 'Thing/5');
            assert.deepEqual(
              [
                five.search_doc.count,
                five.search_doc.done,
                five.search_doc.title,
              ],
              [55, true, 'Thing 5'],
            );
            await open(stack);
            assert.deepEqual(
              (await row(stack, 'Thing/5')).search_doc,
              five.search_doc,
            );
          });
        }
      },
    );
  }

  // A patch commit must cost about the same whatever the size of the realm. The
  // rows are put straight into the index at the width of a real card row, and
  // each patch goes through the index writer as the write path sends it.
  module('cost', function (hooks) {
    const realmURL = 'http://derived-fields-row-patch-cost/';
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
          `# DERIVED FIELDS row patch: median ${medians[size].toFixed(2)} ms over ${PATCHES} one-row patch commits at ${size} rows`,
        );
      }
      assert.ok(
        medians[10000] < medians[1000] * 2 + 3,
        `10,000 rows: ${medians[10000].toFixed(2)} ms; 1,000 rows: ${medians[1000].toFixed(2)} ms`,
      );
    });
  });
});
