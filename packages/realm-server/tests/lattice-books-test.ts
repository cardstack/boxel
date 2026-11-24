import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import type { TransformRunner } from '@cardstack/runtime-common/lattice/kernel';
import {
  bounded,
  field,
  save,
  setupStack,
  withDerived,
  type DerivedDeclarations,
  type Stack,
  type World,
} from './helpers/lattice-stack.ts';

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
    transform: `sum:${of}`,
    lag,
  });
  let byName = {
    Entry: define('Entry', { account: string(), amount: number() }),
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
  await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
}

async function post(stack: Stack, id: string, amount: number): Promise<void> {
  await save(stack, id, { attributes: { amount } }, { type: 'Entry' });
  await settle(stack);
}

module(
  `${basename(import.meta.filename)} levels that wait for a read`,
  function (hooks) {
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
      assert.true(statement.derived.figures.pending, 'the statement is due');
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
      let status = await await stack.realm.lattice.status();
      assert.deepEqual(
        [status.pending, status.behind],
        [1, 2],
        'the realm counts one field due and two behind',
      );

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
      status = await stack.realm.lattice.status();
      assert.deepEqual([status.pending, status.behind], [0, 0]);
    });
  },
);
