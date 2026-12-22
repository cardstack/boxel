// `boxel_search_cards` with a fake `RealmAccess`: its definition, the input
// it sends, the shape of its answer, and how it passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type JsonApiDocument,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
  type SearchCardsInput,
} from '../src/realm-access.ts';
import {
  SEARCH_CARDS_TOOL_NAME,
  searchCardsTool,
} from '../src/tools/search-cards.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';

function cardResource(path: string, firstName: string) {
  return {
    type: 'card',
    id: `${REALM}${path}`,
    attributes: { firstName, cardTitle: firstName },
    relationships: {
      friend: { links: { self: './2' } },
    },
    meta: {
      adoptsFrom: { module: '../person', name: 'Person' },
      realmURL: REALM,
    },
  };
}

// An entry search's answer: one entry per card, each naming its card in
// `included`.
const FOUND: JsonApiDocument = {
  data: ['Person/1', 'Person/2'].map((path) => ({
    type: 'entry',
    id: `${REALM}${path}`,
    relationships: {
      item: { data: { type: 'card', id: `${REALM}${path}` } },
    },
  })),
  included: [cardResource('Person/1', 'Ann'), cardResource('Person/2', 'Bo')],
  meta: { page: { total: 7 } },
};

const CARDS = [
  {
    id: `${REALM}Person/1`,
    path: 'Person/1',
    type: { module: `${REALM}person`, name: 'Person' },
    attributes: { firstName: 'Ann', cardTitle: 'Ann' },
    relationships: { friend: { links: { self: './2' } } },
  },
  {
    id: `${REALM}Person/2`,
    path: 'Person/2',
    type: { module: `${REALM}person`, name: 'Person' },
    attributes: { firstName: 'Bo', cardTitle: 'Bo' },
    relationships: { friend: { links: { self: './2' } } },
  },
];

function answering(
  outcome: JsonApiDocument | RealmRefusal,
  seen: { input?: SearchCardsInput; caller?: McpCaller } = {},
): RealmAccess {
  return realmAccessWith({
    async searchCards(input, caller) {
      seen.input = input;
      seen.caller = caller;
      return outcome;
    },
  });
}

async function call(
  args: Record<string, unknown>,
  access: RealmAccess,
  report: McpCallReport = {},
  limits = DEFAULT_LIMITS,
) {
  return searchCardsTool.call(args, READER, report, {
    realmAccess: access,
    limits,
    docs: NO_DOCS,
    deadline: Infinity,
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(searchCardsTool));
  assert.equal(searchCardsTool.scope, 'boxel:read');
  let { definition } = searchCardsTool;
  assert.equal(definition.name, SEARCH_CARDS_TOOL_NAME);
  assert.equal(definition.title, 'Search cards');
  assert.deepEqual(definition.annotations, {
    title: 'Search cards',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('says a card written moments ago may be missing, and how pages work', () => {
  let description = searchCardsTool.definition.description ?? '';
  assert.match(description, /written moments ago may be missing/);
  assert.match(description, /hold 50 cards/);
  assert.match(description, /up to 100/);
  assert.match(description, /catalog/);
});

test('asks for pages of 50 when the query names no size, and passes the realms on', async () => {
  let seen: { input?: SearchCardsInput; caller?: McpCaller } = {};
  let filter = { type: { module: `${REALM}person`, name: 'Person' } };
  await call(
    { query: { filter, page: { number: 2 } }, realms: [REALM] },
    answering(FOUND, seen),
  );
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.deepEqual(seen.input, {
    query: { filter, page: { number: 2, size: 50 } },
    realms: [REALM],
  });

  await call({}, answering(FOUND, seen));
  assert.deepEqual(
    seen.input,
    { query: { page: { size: 50 } } },
    'with no realms named, none are sent, so the workspaces are searched',
  );
});

test('passes a page size of up to 100 on, and refuses a larger one without searching', async () => {
  let seen: { input?: SearchCardsInput } = {};
  await call({ query: { page: { size: 100 } } }, answering(FOUND, seen));
  assert.deepEqual(seen.input, { query: { page: { size: 100 } } });

  for (let size of [101, 500, 0, 2.5, '10']) {
    let report: McpCallReport = {};
    let searched: { input?: SearchCardsInput } = {};
    let result = await call(
      { query: { page: { size } } },
      answering(FOUND, searched),
      report,
    );
    assert.equal(result.isError, true, `size ${size} is refused`);
    let answer = result.structuredContent as unknown as RealmRefusal;
    assert.equal(answer.refused, 'invalid-input');
    assert.match(answer.message, /at most 100 cards/);
    assert.equal(report.refused, 'invalid-input');
    assert.equal(searched.input, undefined, 'nothing was searched');
  }
});

test('refuses arguments that are not shaped as the tool takes them', async () => {
  for (let args of [
    { query: 'Person' },
    { query: [] },
    { realms: REALM },
    { realms: [1] },
    { query: { page: [] } },
  ]) {
    let result = await call(args, answering(FOUND));
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(
      (result.structuredContent as unknown as RealmRefusal).refused,
      'invalid-input',
    );
  }
});

test('answers each card with its URL, path, type and fields, and the total', async () => {
  let report: McpCallReport = {};
  let result = await call({}, answering(FOUND), report);
  assert.equal(result.isError, undefined);
  let whole = { cards: CARDS, total: 7, truncated: false };
  assert.deepEqual(result.structuredContent, whole);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(whole) },
  ]);
  assert.deepEqual(report, { truncated: false });
});

test("keeps a module in its canonical form, and leaves out the path of a card that doesn't name its realm", async () => {
  let base = {
    type: 'card',
    id: `${REALM}Spec/1`,
    attributes: {},
    meta: { adoptsFrom: { module: '@cardstack/base/spec', name: 'Spec' } },
  };
  let result = await call(
    {},
    answering({
      data: [
        {
          type: 'entry',
          id: base.id,
          relationships: { item: { data: { type: 'card', id: base.id } } },
        },
      ],
      included: [base],
      meta: { page: { total: 1 } },
    }),
  );
  assert.deepEqual(result.structuredContent, {
    cards: [
      {
        id: base.id,
        type: { module: '@cardstack/base/spec', name: 'Spec' },
        attributes: {},
        relationships: {},
      },
    ],
    total: 1,
    truncated: false,
  });
});

test('cuts a page over the size limit short, marks it truncated, and names the cards cut', async () => {
  let report: McpCallReport = {};
  let first = {
    cards: [CARDS[0]],
    total: 7,
    truncated: true,
    cut: [`${REALM}Person/2`],
  };
  let resultBytes = Buffer.byteLength(JSON.stringify(first), 'utf8');
  let result = await call({}, answering(FOUND), report, {
    ...DEFAULT_LIMITS,
    resultBytes,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, first);
  assert.deepEqual(report, { truncated: true });
});

test('names a card too large to answer even alone, instead of answering nothing', async () => {
  let large = cardResource('Person/1', 'Ann');
  large.attributes.firstName = 'x'.repeat(70_000);
  let document: JsonApiDocument = {
    ...FOUND,
    data: (FOUND.data as JsonApiResource[]).slice(0, 1),
    included: [large],
    meta: { page: { total: 1 } },
  };
  let report: McpCallReport = {};
  let result = await call(
    { query: { page: { size: 1 } } },
    answering(document),
    report,
  );
  assert.deepEqual(result.structuredContent, {
    cards: [],
    total: 1,
    truncated: true,
    cut: [`${REALM}Person/1`],
  });
  assert.match(
    searchCardsTool.definition.description ?? '',
    /`cut` lists the URLs of the cards left out/,
  );
});

test("passes on what the search says of its realms: each realm's count, a realm it couldn't search, and the realms its policy scoped", async () => {
  let other = 'https://boxel.example/u/work/';
  let document: JsonApiDocument = {
    ...FOUND,
    meta: {
      page: { total: 7 },
      realmTotals: { [REALM]: 7, [other]: 0 },
      incomplete: true,
      policyScopedRealms: [other],
    },
  };
  let result = await call({ realms: [REALM, other] }, answering(document));
  assert.deepEqual(result.structuredContent, {
    cards: CARDS,
    total: 7,
    realmTotals: { [REALM]: 7, [other]: 0 },
    incomplete: true,
    policyScopedRealms: [other],
    truncated: false,
  });
  let description = searchCardsTool.definition.description ?? '';
  assert.match(
    description,
    /With several realms, `sort` and `page` apply within each realm/,
  );
  assert.match(
    description,
    /`incomplete` is true when a realm could not be searched/,
  );
  assert.match(description, /`policyScopedRealms` lists realms/);
});

test('passes a refusal on as an error result, and reports its code', async () => {
  let refusal: RealmRefusal = {
    refused: 'forbidden',
    message: `Insufficient permissions to read realms: ${REALM}`,
  };
  let report: McpCallReport = {};
  let result = await call({ realms: [REALM] }, answering(refusal), report);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'forbidden');
});
