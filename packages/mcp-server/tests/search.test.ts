// `search` with a fake `RealmAccess`: its definition, the entry query it
// sends, the shape of its answer, and how it passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type JsonApiDocument,
  type RealmAccess,
  type RealmRefusal,
  type SearchEntriesInput,
} from '../src/realm-access.ts';
import { SEARCH_TOOL_NAME, searchTool } from '../src/tools/search.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';

function entry(id: string, type: 'card' | 'file-meta') {
  return {
    type: 'entry',
    id,
    relationships: { item: { data: { type, id } } },
  };
}

// A card with a title, a file with a name, and a card whose item isn't
// included.
const FOUND: JsonApiDocument = {
  data: [
    entry(`${REALM}Person/1`, 'card'),
    entry(`${REALM}notes/mango.md`, 'file-meta'),
    entry(`${REALM}Person/Untitled%20one`, 'card'),
  ],
  included: [
    {
      type: 'card',
      id: `${REALM}Person/1`,
      attributes: { cardTitle: 'Mango the dog' },
    },
    {
      type: 'file-meta',
      id: `${REALM}notes/mango.md`,
      attributes: { name: 'mango.md' },
    },
  ],
  meta: { page: { total: 3 } },
};

const RESULTS = [
  {
    id: `${REALM}Person/1`,
    title: 'Mango the dog',
    url: `${REALM}Person/1`,
    kind: 'card',
  },
  {
    id: `${REALM}notes/mango.md`,
    title: 'mango.md',
    url: `${REALM}notes/mango.md`,
    kind: 'file',
  },
  {
    id: `${REALM}Person/Untitled%20one`,
    title: 'Untitled one',
    url: `${REALM}Person/Untitled%20one`,
    kind: 'card',
  },
];

function answering(
  outcome: JsonApiDocument | RealmRefusal,
  seen: { input?: SearchEntriesInput; caller?: McpCaller } = {},
): RealmAccess {
  return realmAccessWith({
    async searchEntries(input, caller) {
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
  return searchTool.call(args, READER, report, {
    realmAccess: access,
    limits,
    docs: NO_DOCS,
    deadline: Infinity,
  });
}

test('is served as `search`, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(searchTool));
  assert.equal(SEARCH_TOOL_NAME, 'search');
  assert.equal(searchTool.scope, 'boxel:read');
  let { definition } = searchTool;
  assert.equal(definition.name, 'search');
  assert.equal(definition.title, 'Search');
  assert.deepEqual(definition.annotations, {
    title: 'Search',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['query']);
  let description = definition.description ?? '';
  assert.match(description, /written moments ago may be missing/);
  assert.match(
    description,
    /cards, specs, and files such as Markdown documents/,
    'it says that it finds files, not only cards',
  );
  assert.match(description, /whether it is a `card` or a `file` \(`kind`\)/);
});

test("searches the user's workspaces as the app's search box does, best match first", async () => {
  let seen: { input?: SearchEntriesInput; caller?: McpCaller } = {};
  await call({ query: '  mango ' }, answering(FOUND, seen));
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  let input = seen.input!;
  assert.equal(input.realms, undefined, 'no realms: the workspaces');
  let query = input.query as Record<string, any>;
  let anyOf = query.filter.every[0].any;
  assert.ok(
    anyOf.some((f: unknown) => JSON.stringify(f) === '{"matches":"mango"}'),
    'full text, with the text trimmed',
  );
  assert.ok(
    anyOf.some((f: any) => f.contains?.['item.cardTitle'] === 'mango'),
    'or a title holding the text',
  );
  assert.deepEqual(query.sort, [
    { by: 'item._matchRelevance', direction: 'desc' },
  ]);
  assert.deepEqual(query.page, { number: 0, size: 50 });
});

test('answers each result with its URL, its title, whether it is a card or a file, and the link that opens it, as structured content and the same text', async () => {
  let report: McpCallReport = {};
  let result = await call({ query: 'mango' }, answering(FOUND), report);
  assert.equal(result.isError, undefined);
  let whole = { results: RESULTS, truncated: false };
  assert.deepEqual(result.structuredContent, whole);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(whole) },
  ]);
  assert.deepEqual(report, { truncated: false });
});

test('refuses a query that is not some text, without searching', async () => {
  for (let query of [undefined, '', '   ', 7]) {
    let seen: { input?: SearchEntriesInput } = {};
    let report: McpCallReport = {};
    let result = await call({ query }, answering(FOUND, seen), report);
    assert.equal(result.isError, true);
    assert.equal(
      (result.structuredContent as unknown as RealmRefusal).refused,
      'invalid-input',
    );
    assert.equal(report.refused, 'invalid-input');
    assert.equal(seen.input, undefined);
  }
});

test('ranks results from several workspaces together, best match first, before keeping 50', async () => {
  // Each workspace answers its own best matches, joined workspace by
  // workspace: 60 weak matches from one, then the best match from another.
  let other = 'https://boxel.example/u/work/';
  let ranked = (id: string, relevance: number) => ({
    ...entry(id, 'card'),
    meta: { _matchRelevance: relevance },
  });
  let joined: JsonApiDocument = {
    data: [
      ...Array.from({ length: 60 }, (_, i) =>
        ranked(`${REALM}Note/${i}`, 0.1 - i * 0.001),
      ),
      ranked(`${other}Invoice/1`, 0.99),
      ranked(`${other}Invoice/2`, 0.05),
    ],
  };
  let result = await call({ query: 'invoice' }, answering(joined));
  let { results } = result.structuredContent as { results: { id: string }[] };
  assert.equal(results.length, 50);
  assert.equal(results[0].id, `${other}Invoice/1`);
  assert.equal(results[1].id, `${REALM}Note/0`);
  assert.ok(!results.some(({ id }) => id === `${other}Invoice/2`));
});

test('says when a workspace could not be searched', async () => {
  let result = await call(
    { query: 'mango' },
    answering({ ...FOUND, meta: { page: { total: 3 }, incomplete: true } }),
  );
  assert.deepEqual(result.structuredContent, {
    results: RESULTS,
    incomplete: true,
    truncated: false,
  });
});

test('answers at most 50 results', async () => {
  let many: JsonApiDocument = {
    data: Array.from({ length: 60 }, (_, i) =>
      entry(`${REALM}Person/${i}`, 'card'),
    ),
  };
  let result = await call({ query: 'person' }, answering(many));
  let { results } = result.structuredContent as { results: unknown[] };
  assert.equal(results.length, 50);
});

test('cuts results over the size limit short, and marks them truncated', async () => {
  let report: McpCallReport = {};
  let first = { results: [RESULTS[0]], truncated: true };
  let resultBytes = Buffer.byteLength(JSON.stringify(first), 'utf8');
  let result = await call({ query: 'mango' }, answering(FOUND), report, {
    ...DEFAULT_LIMITS,
    resultBytes,
  });
  assert.deepEqual(result.structuredContent, first);
  assert.deepEqual(report, { truncated: true });
});

test('passes a refusal on as an error result, and reports its code', async () => {
  let refusal: RealmRefusal = {
    refused: 'unavailable',
    message: 'The search could not be run. Try again.',
  };
  let report: McpCallReport = {};
  let result = await call({ query: 'mango' }, answering(refusal), report);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'unavailable');
});
