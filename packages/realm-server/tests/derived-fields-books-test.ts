import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { performance } from 'perf_hooks';
import {
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import type { TransformRunner } from '@cardstack/runtime-common/invalidation/kernel';
import { parseSearchEntryQueryFromPayload } from '@cardstack/runtime-common/search-entry';
import { createJWT } from './helpers/index.ts';
import {
  bounded,
  field,
  open,
  save,
  setupStack,
  shut,
  withDerived,
  type DerivedDeclarations,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// A set of books, as the app that found these faults has them: entries, an
// account whose balance is their sum and refreshes at once, and three levels
// above it that each wait for a read: a statement over accounts, a quarter
// over statements and a year over quarters.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

const FRESH = { 'x-boxel-fresh-read': 'true' };

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: DerivedDeclarations,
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
  let sumOf = (type: string, by: string, of: string, lag: unknown) => ({
    query: { type, filter: { eq: { [by]: '$this.key' } }, select: [of] },
    transform: { $bxl: `sum:${of}` },
    lag,
  });
  let byName = {
    Entry: define('Entry', {
      account: string(),
      amount: number(),
      // No plain field, so a write of it is left to the card's index pass.
      booked: field('@cardstack/base/date'),
    }),
    Account: define(
      'Account',
      { key: string(), statement: string(), balance: number() },
      { balance: sumOf('Entry', 'account', 'amount', 0) },
    ),
    Statement: define(
      'Statement',
      { key: string(), quarter: string(), figures: number() },
      { figures: sumOf('Account', 'statement', 'balance', 'on-read') },
    ),
    Quarter: define(
      'Quarter',
      { key: string(), year: string(), figures: number() },
      { figures: sumOf('Statement', 'quarter', 'figures', 'on-read') },
    ),
    Year: define(
      'Year',
      { key: string(), ytd: number() },
      { ytd: sumOf('Quarter', 'year', 'figures', 'on-read') },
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
      'Year/2026.json': card('Year', { key: '2026' }),
      'Quarter/q1.json': card('Quarter', { key: 'q1', year: '2026' }),
      'Quarter/q2.json': card('Quarter', { key: 'q2', year: '2026' }),
      'Statement/jan.json': card('Statement', { key: 'jan', quarter: 'q1' }),
      'Statement/apr.json': card('Statement', { key: 'apr', quarter: 'q2' }),
      'Account/cash-jan.json': card('Account', {
        key: 'cash-jan',
        statement: 'jan',
      }),
      'Account/cash-apr.json': card('Account', {
        key: 'cash-apr',
        statement: 'apr',
      }),
      'Entry/1.json': card('Entry', { account: 'cash-jan', amount: 10 }),
      'Entry/2.json': card('Entry', { account: 'cash-jan', amount: 5 }),
      'Entry/3.json': card('Entry', { account: 'cash-apr', amount: 7 }),
    },
  };
}

const transforms: TransformRunner = (source, rows) => {
  if (source.startsWith('sum:')) {
    let name = source.slice(4);
    return rows.reduce((sum, row) => sum + (Number(row[name]) || 0), 0);
  }
  throw new Error(`no transform named ${source}`);
};

interface Derived {
  pending: boolean;
  behind?: true;
  lag: string;
}

async function read(
  stack: Stack,
  id: string,
  headers: Record<string, string> = {},
): Promise<{
  attributes: Record<string, any>;
  derived: Record<string, Derived>;
  annotations: Record<string, any>;
}> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        headers: { Accept: SupportedMimeType.CardJson, ...headers },
      }),
    ),
    `the GET of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(`GET of ${id} answered ${response?.status}`);
  }
  let { data } = await response.json();
  let annotations = (data.meta?.annotations ?? {}) as Record<string, any>;
  return {
    attributes: data.attributes,
    annotations,
    derived: Object.fromEntries(
      Object.entries((annotations.fields ?? {}) as Record<string, any>).flatMap(
        ([name, kinds]) => (kinds.derived ? [[name, kinds.derived]] : []),
      ),
    ),
  };
}

async function settle(stack: Stack): Promise<void> {
  await bounded(
    Promise.resolve(stack.realm.incrementalIndexing()),
    'indexing to settle',
  );
  await bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');
}

// Creates an entry with a field that is no plain one, as a card a browser
// tab saves has (the host adds `cardInfo` on a card's first save): the patch
// leaves it to the card's index pass. Answers the new card's id.
async function create(
  stack: Stack,
  account: string,
  amount: number,
  headers: Record<string, string> = {},
): Promise<string> {
  let response = await bounded(
    stack.realm.handle(
      new Request(stack.realmURL, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
          ...headers,
        },
        body: JSON.stringify({
          data: {
            type: 'card',
            attributes: {
              account,
              amount,
              booked: '2026-04-01',
            },
            meta: {
              adoptsFrom: { module: `${stack.realmURL}cards`, name: 'Entry' },
            },
          },
        }),
      }),
    ),
    'the POST to answer',
  );
  if (response?.status !== 201) {
    throw new Error(`POST answered ${response?.status}`);
  }
  return (await response.json()).data.id.slice(stack.realmURL.length);
}

const median = (values: number[]) => {
  let sorted = [...values].sort((a, b) => a - b);
  let mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

async function post(stack: Stack, id: string, amount: number): Promise<void> {
  await save(stack, id, { attributes: { amount } }, { type: 'Entry' });
  await settle(stack);
}

module(basename(import.meta.filename), function () {
  module('levels that wait for a read', function (hooks) {
    let stack = setupStack(hooks, 'http://127.0.0.1:4461/books/', true, {
      ...world('http://127.0.0.1:4461/books/'),
      transforms,
    });

    test('a field above a due field says it is behind, at every level, until a fresh read', async function (assert) {
      await settle(stack);
      let year = await read(stack, 'Year/2026', FRESH);
      assert.strictEqual(year.attributes.ytd, 22, 'the year as it starts');

      await post(stack, 'Entry/1', 110);

      let statement = await read(stack, 'Statement/jan');
      assert.deepEqual(
        [statement.derived.figures.pending, statement.derived.figures.behind],
        [false, true],
        'the statement is due, and only a fresh read refreshes it, so it is behind and not pending',
      );
      let quarter = await read(stack, 'Quarter/q1');
      assert.deepEqual(
        [
          quarter.attributes.figures,
          quarter.derived.figures.pending,
          quarter.derived.figures.behind,
        ],
        [15, false, true],
        'the quarter holds its old value, is not due, and says it is behind',
      );
      year = await read(stack, 'Year/2026');
      assert.deepEqual(
        [
          year.attributes.ytd,
          year.derived.ytd.pending,
          year.derived.ytd.behind,
        ],
        [22, false, true],
        'so does the year, two levels up, after one posting and no read',
      );
      let other = await read(stack, 'Quarter/q2');
      assert.strictEqual(
        other.derived.figures.behind,
        undefined,
        'a quarter that reads no due statement is not behind',
      );
      let status = await await stack.realm.derivedFields.status();
      assert.deepEqual(
        [status.pending, status.behind],
        [0, 3],
        'the realm owes no refresh and counts the due statement and the two fields above it as behind',
      );

      stack.events.length = 0;
      year = await read(stack, 'Year/2026', FRESH);
      assert.deepEqual(
        [
          year.attributes.ytd,
          year.derived.ytd.pending,
          year.derived.ytd.behind,
        ],
        [122, false, undefined],
        'a fresh read of the year brings it up and it is behind nothing',
      );
      await settle(stack);
      // The last event naming each card after the read leaves a tab that
      // holds it not behind: either it carries the card's states, and they
      // say so, or it is a commit of the card's values, and the tab reads it.
      let lastWord = (id: string) =>
        stack.events
          .filter((event) =>
            (
              (event as { invalidations?: string[] }).invalidations ?? []
            ).includes(`${stack.realmURL}${id}`),
          )
          .map(
            (event) =>
              (event as { derivedStates?: any }).derivedStates?.[
                `${stack.realmURL}${id}`
              ] ?? 'read',
          )
          .at(-1);
      for (let [id, field] of [
        ['Year/2026', 'ytd'],
        ['Quarter/q1', 'figures'],
      ]) {
        let word = lastWord(id);
        let behindNothing =
          word === 'read' ||
          (word?.[field]?.pending === false && !word?.[field]?.behind);
        assert.true(
          behindNothing,
          `the last event naming ${id} leaves it behind nothing: ${JSON.stringify(word)}`,
        );
      }
      quarter = await read(stack, 'Quarter/q1');
      assert.deepEqual(
        [
          quarter.attributes.figures,
          quarter.derived.figures.pending,
          quarter.derived.figures.behind,
        ],
        [115, false, undefined],
        'nor is the quarter beneath it',
      );
      status = await stack.realm.derivedFields.status();
      assert.deepEqual([status.pending, status.behind], [0, 0]);
    });

    test("a create holds no read of the card that reads it, and holds its writer's read of the new card only", async function (assert) {
      await settle(stack);
      let headers = {
        Authorization: `Bearer ${createJWT(stack.realm, '@writer:localhost', ['read', 'write'])}`,
      };
      let balance = async () =>
        (await read(stack, 'Account/cash-apr', headers)).attributes.balance;
      let was = (await balance()) as number;
      let times: number[] = [];
      // Every index pass is held, so a read that waited for one would not
      // answer.
      shut(stack);
      for (let n = 1; n <= 9; n++) {
        await create(stack, 'cash-apr', 1, headers);
        let answered = performance.now();
        while ((await balance()) !== was + n) {
          if (performance.now() - answered > 10_000) {
            throw new Error('the account did not read the new entry');
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        times.push(performance.now() - answered);
      }
      assert.strictEqual(
        await balance(),
        was + 9,
        'the account holds every entry, with every pass still held',
      );
      console.log(
        `# DERIVED FIELDS create answer to owner GET with the new value, pass held: median ${median(times).toFixed(1)}ms over ${times.length} creates (min ${Math.min(...times).toFixed(1)}, max ${Math.max(...times).toFixed(1)})`,
      );
      let id = await create(stack, 'cash-apr', 1, headers);
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      let own = read(stack, id, headers);
      let waited = await Promise.race([
        own.then(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 500)),
      ]);
      assert.true(
        waited,
        'the new card itself, with a member its row does not hold yet, waits for its pass',
      );
      await open(stack);
      await own;
    });

    test('a fresh read sent the instant a create is answered includes it', async function (assert) {
      await settle(stack);
      let was = (await read(stack, 'Year/2026', FRESH)).attributes
        .ytd as number;
      for (let n = 1; n <= 5; n++) {
        await create(stack, 'cash-jan', 3);
        // Nothing is waited for between the answer and the read.
        let year = await read(stack, 'Year/2026', FRESH);
        assert.strictEqual(
          year.attributes.ytd,
          was + 3 * n,
          `the year read after create ${n} includes it`,
        );
      }
      await settle(stack);
    });

    test('a fresh read says how many fields it refreshed, on that response only', async function (assert) {
      await settle(stack);
      await read(stack, 'Year/2026', FRESH);
      await post(stack, 'Entry/2', 6);
      let fresh = await read(stack, 'Year/2026', FRESH);
      assert.deepEqual(
        fresh.annotations.card?.freshRead,
        { refreshed: 3 },
        'the statement, the quarter and the year were refreshed',
      );
      let again = await read(stack, 'Year/2026', FRESH);
      assert.deepEqual(
        again.annotations.card?.freshRead,
        { refreshed: 0 },
        'with nothing due, a second one refreshes nothing and says so',
      );
      let plain = await read(stack, 'Year/2026');
      assert.strictEqual(
        plain.annotations.card,
        undefined,
        'a read that did not ask says nothing of it',
      );
    });

    test("a search's page carries each card's field states, from one lookup", async function (assert) {
      await settle(stack);
      await read(stack, 'Year/2026', FRESH);
      await post(stack, 'Entry/1', 40);
      let search = (name: string) =>
        bounded(
          stack.realm.searchEntries(
            parseSearchEntryQueryFromPayload({
              filter: {
                'item.on': { module: `${stack.realmURL}cards`, name },
              },
              fields: { entry: ['item'] },
            }),
          ),
          `the search over ${name}`,
        );
      // The write's index pass and the renders that follow it read the kept
      // values as well, in this process. They are let finish, so that what
      // is counted below is the search's own.
      for (let end = Date.now() + 20_000; ; ) {
        let [{ jobs }] = (await stack.dbAdapter.execute(
          `SELECT COUNT(*)::int AS jobs FROM jobs WHERE status = 'unfulfilled'`,
        )) as { jobs: number }[];
        if (jobs === 0) {
          break;
        }
        if (Date.now() > end) {
          throw new Error(`timed out waiting for ${jobs} job(s) to finish`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      let lookups = 0;
      let execute = stack.dbAdapter.execute.bind(stack.dbAdapter);
      stack.dbAdapter.execute = (async (sql: string, opts?: any) => {
        if (sql.includes('invalidation_watches')) {
          lookups++;
        }
        return await execute(sql, opts);
      }) as typeof stack.dbAdapter.execute;
      let quarters, entries;
      try {
        quarters = await search('Quarter');
        assert.strictEqual(lookups, 1, 'one lookup for the page');
        lookups = 0;
        entries = await search('Entry');
        assert.strictEqual(lookups, 1, 'and one for a page with none');
      } finally {
        stack.dbAdapter.execute = execute;
      }
      let cards = [...quarters.data, ...(quarters.included ?? [])].filter(
        (resource: any) => resource.type === 'card',
      ) as any[];
      let derived = Object.fromEntries(
        cards.map((card) => [
          card.id.slice(stack.realmURL.length),
          card.meta?.annotations?.fields?.figures?.derived,
        ]),
      );
      assert.deepEqual(
        derived,
        {
          'Quarter/q1': { pending: false, behind: true, lag: 'on-read' },
          'Quarter/q2': { pending: false, lag: 'on-read' },
        },
        'each quarter of the page says how its derived field stands',
      );
      assert.false(
        JSON.stringify(entries).includes('annotations'),
        'a page of cards with no derived field is answered as it was',
      );
      await read(stack, 'Year/2026', FRESH);
    });

    test('a create and a delete are announced with the card and its types when the patch commits, before any index pass', async function (assert) {
      await settle(stack);
      let entryType = `${stack.realmURL}cards/Entry`;
      let announced = (id: string) =>
        stack.events.filter(
          (event) =>
            event.eventName === 'index' &&
            event.indexType === 'incremental' &&
            !('realmWide' in event) &&
            (event.invalidations ?? []).includes(`${stack.realmURL}${id}`),
        ) as { invalidatedTypes?: string[] }[];
      let visits = stack.hold.visits;
      shut(stack);
      stack.events.length = 0;
      let id = await create(stack, 'cash-apr', 2);
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
      let [created] = announced(id);
      assert.ok(created, 'the new card is named in an event');
      assert.true(
        created?.invalidatedTypes?.includes(entryType),
        `with its type, which a live search over entries runs again for: ${JSON.stringify(created?.invalidatedTypes)}`,
      );
      await open(stack);

      shut(stack);
      stack.events.length = 0;
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}${id}`, {
            method: 'DELETE',
            headers: {
              Accept: SupportedMimeType.CardJson,
              [SKIP_INDEX_WAIT_HEADER]: 'true',
            },
          }),
        ),
        'the DELETE to answer',
      );
      assert.strictEqual(response?.status, 204);
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      let [removed] = announced(id);
      assert.ok(removed, 'the removed card is named in an event');
      assert.true(
        removed?.invalidatedTypes?.includes(entryType),
        `with its type: ${JSON.stringify(removed?.invalidatedTypes)}`,
      );
      await open(stack);
    });

    test('one atomic request that adds cards, and one that removes them, is each one commit announced in one event', async function (assert) {
      await settle(stack);
      let atomic = async (operations: unknown[]) => {
        let response = await bounded(
          stack.realm.handle(
            new Request(`${stack.realmURL}_atomic`, {
              method: 'POST',
              headers: {
                Accept: SupportedMimeType.JSONAPI,
                'Content-Type': SupportedMimeType.JSONAPI,
              },
              body: JSON.stringify({ 'atomic:operations': operations }),
            }),
          ),
          'the atomic request to answer',
        );
        return {
          status: response?.status,
          body: (await response?.json()) as {
            'atomic:results'?: {
              data: { id: string };
              meta: { removed?: true };
            }[];
          },
        };
      };
      let ids = ['Entry/batch-1', 'Entry/batch-2', 'Entry/batch-3'];
      let urls = ids.map((id) => `${stack.realmURL}${id}`);
      // The events sent as rows committed that name any of the three cards.
      let atCommit = () =>
        stack.events.filter(
          (event) =>
            event.eventName === 'index' &&
            event.indexType === 'incremental' &&
            !('realmWide' in event) &&
            event.atRowCommit === true &&
            event.invalidations.some((url) => urls.includes(url)),
        ) as {
          invalidations: string[];
          invalidatedTypes?: string[];
          removed?: string[];
        }[];
      let entryType = `${stack.realmURL}cards/Entry`;
      let visits = stack.hold.visits;

      shut(stack);
      stack.events.length = 0;
      let added = await atomic(
        ids.map((id) => ({
          op: 'add',
          href: `${id}.json`,
          data: {
            type: 'card',
            attributes: {
              account: 'cash-apr',
              amount: 1,
              booked: '2026-04-01',
            },
            meta: {
              adoptsFrom: { module: `${stack.realmURL}cards`, name: 'Entry' },
            },
          },
        })),
      );
      assert.strictEqual(added.status, 201);
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
      assert.strictEqual(atCommit().length, 1, 'the adds are announced once');
      assert.strictEqual(
        atCommit()[0]?.removed,
        undefined,
        'with no card said to be removed',
      );
      assert.deepEqual(
        atCommit()[0]
          ?.invalidations.filter((url) => urls.includes(url))
          .sort(),
        urls,
        'in an event that names all three',
      );
      assert.true(atCommit()[0]?.invalidatedTypes?.includes(entryType));
      await open(stack);
      await settle(stack);

      shut(stack);
      stack.events.length = 0;
      visits = stack.hold.visits;
      let removed = await atomic(
        ids.map((id) => ({ op: 'remove', href: `${id}.json` })),
      );
      assert.strictEqual(removed.status, 201);
      assert.deepEqual(
        removed.body['atomic:results'],
        urls.map((url) => ({
          data: { id: `${url}.json` },
          meta: { removed: true },
        })),
        'each removal is reported',
      );
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
      assert.strictEqual(
        atCommit().length,
        1,
        'the removals are announced once',
      );
      assert.deepEqual(
        [...(atCommit()[0]?.removed ?? [])].sort(),
        urls,
        'and the event says which cards were removed, so a tab lets go of them unread',
      );
      assert.deepEqual(
        atCommit()[0]
          ?.invalidations.filter((url) => urls.includes(url))
          .sort(),
        urls,
        'in an event that names all three',
      );
      assert.true(atCommit()[0]?.invalidatedTypes?.includes(entryType));
      await open(stack);
      await settle(stack);
      for (let id of ids) {
        let response = await bounded(
          stack.realm.handle(
            new Request(`${stack.realmURL}${id}`, {
              headers: { Accept: SupportedMimeType.CardJson },
            }),
          ),
          `the GET of ${id} to answer`,
        );
        assert.strictEqual(response?.status, 404, `${id} is gone`);
      }

      let missing = await atomic([
        { op: 'remove', href: 'Entry/batch-1.json' },
      ]);
      assert.strictEqual(
        missing.status,
        404,
        'a remove of a card that is not there is refused',
      );
    });
  });
});
