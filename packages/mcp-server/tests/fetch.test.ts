// `fetch` with a fake `RealmAccess`: a card, a module's text, an image's
// metadata, a card in an error state, text cut to the size limit, and how it
// passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  realmAccessWith,
  type CardRead,
  type RealmAccess,
  type RealmRefusal,
  type SourceFile,
} from '../src/realm-access.ts';
import { FETCH_TOOL_NAME, fetchTool } from '../src/tools/fetch.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import { noWrites } from '../src/write-log.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';
const CARD = `${REALM}Person/mango`;
const MODULE = `${REALM}person.gts`;
const IMAGE = `${REALM}photo.png`;

const CARD_RESOURCE = {
  id: CARD,
  type: 'card',
  attributes: { firstName: 'Mango', cardTitle: 'Mango' },
  meta: {
    adoptsFrom: { module: '../person', name: 'Person' },
    realmURL: REALM,
    version: 'content-hash-1',
  },
};

const MODULE_SOURCE = `import { CardDef } from '@cardstack/base/card-api';
export class Person extends CardDef {
  static displayName = "Person";
}
`;

function fileMeta(url: string, name: string, contentType: string): CardRead {
  return {
    document: {
      data: {
        id: url,
        type: 'file-meta',
        attributes: {
          name,
          contentType,
          contentSize: 2048,
          contentHash: `hash-of-${name}`,
        },
        meta: { realmURL: REALM },
      },
    },
  };
}

function answering(
  cards: Record<string, CardRead | RealmRefusal>,
  files: Record<string, SourceFile | RealmRefusal> = {},
  seen: { fileReads: { url: string; maxBytes?: number }[] } = {
    fileReads: [],
  },
): RealmAccess {
  return realmAccessWith({
    async readCard({ url }) {
      return (
        cards[url] ?? { refused: 'not-found', message: `no card at ${url}` }
      );
    },
    async readFile({ url, maxBytes }) {
      seen.fileReads.push({ url, maxBytes });
      return (
        files[url] ?? { refused: 'not-found', message: `no file at ${url}` }
      );
    },
  });
}

async function call(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
  resultBytes = DEFAULT_LIMITS.resultBytes,
) {
  return await fetchTool.call(args, READER, report, {
    realmAccess,
    writes: noWrites(),
    limits: { ...DEFAULT_LIMITS, resultBytes },
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(fetchTool));
  assert.equal(fetchTool.scope, 'boxel:read');
  let { definition } = fetchTool;
  assert.equal(definition.name, FETCH_TOOL_NAME);
  assert.equal(definition.title, 'Fetch a card or file');
  assert.equal(definition.annotations?.readOnlyHint, true);
  assert.equal(definition.annotations?.destructiveHint, false);
  assert.deepEqual(definition.inputSchema.required, ['id']);
});

test('a card is its JSON, titled by its title, with both versions in its metadata', async () => {
  let result = await call(
    { id: CARD },
    answering({
      [CARD]: { document: { data: CARD_RESOURCE }, etag: 'W/"index-1"' },
    }),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: CARD,
    title: 'Mango',
    url: CARD,
    text: JSON.stringify(CARD_RESOURCE),
    metadata: { etag: 'W/"index-1"', contentVersion: 'content-hash-1' },
  });
});

test('a module is its text, with its version as its etag and its media type', async () => {
  let seen = { fileReads: [] as { url: string; maxBytes?: number }[] };
  let result = await call(
    { id: MODULE },
    answering(
      { [MODULE]: fileMeta(MODULE, 'person.gts', 'text/x-glimmer') },
      {
        [MODULE]: {
          url: MODULE,
          content: MODULE_SOURCE,
          contentType: 'text/x-glimmer',
          version: 'content-hash-2',
        },
      },
      seen,
    ),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: MODULE,
    title: 'person.gts',
    url: MODULE,
    text: MODULE_SOURCE,
    metadata: {
      etag: 'content-hash-2',
      contentType: 'text/x-glimmer',
    },
  });
  assert.equal(seen.fileReads.length, 1);
  assert.ok(
    (seen.fileReads[0].maxBytes ?? Infinity) < DEFAULT_LIMITS.resultBytes,
    'the read is bounded below the size limit',
  );
});

test('an image is its metadata alone, its content hash as its etag, and its bytes are never read', async () => {
  let seen = { fileReads: [] as { url: string; maxBytes?: number }[] };
  let result = await call(
    { id: IMAGE },
    answering({ [IMAGE]: fileMeta(IMAGE, 'photo.png', 'image/png') }, {}, seen),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: IMAGE,
    title: 'photo.png',
    url: IMAGE,
    text: '',
    metadata: {
      etag: 'hash-of-photo.png',
      contentType: 'image/png',
      size: 2048,
      binary: true,
    },
  });
  assert.equal(seen.fileReads.length, 0);
});

test('an SVG image is text, and is read', async () => {
  let url = `${REALM}logo.svg`;
  let svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  let result = await call(
    { id: url },
    answering(
      { [url]: fileMeta(url, 'logo.svg', 'image/svg+xml') },
      {
        [url]: {
          url,
          content: svg,
          contentType: 'image/svg+xml',
          version: 'svg-1',
        },
      },
    ),
  );
  let value = result.structuredContent as {
    text: string;
    metadata: Record<string, unknown>;
  };
  assert.equal(value.text, svg);
  assert.equal(value.metadata.etag, 'svg-1');
  assert.equal('binary' in value.metadata, false);
});

test('a file the read answers as base64 is its metadata alone, with its version as its etag', async () => {
  let url = `${REALM}data.bin`;
  let result = await call(
    { id: url },
    answering(
      { [url]: fileMeta(url, 'data.bin', 'application/x-thing') },
      {
        [url]: {
          url,
          content: 'AAEC',
          encoding: 'base64',
          contentType: 'application/x-thing',
          version: 'v',
        },
      },
    ),
  );
  let value = result.structuredContent as {
    text: string;
    metadata: Record<string, unknown>;
  };
  assert.equal(value.text, '');
  assert.equal(value.metadata.binary, true);
  assert.equal(value.metadata.contentType, 'application/x-thing');
  assert.equal(value.metadata.etag, 'v');
});

test('a card in an error state is its stored file, with the error in its metadata', async () => {
  let stored = JSON.stringify({ data: { attributes: { firstNme: 'Mango' } } });
  let result = await call(
    { id: CARD },
    answering(
      {
        [CARD]: {
          cardError: { status: 500, message: 'firstNme is not a field' },
        },
      },
      {
        [CARD]: {
          url: `${CARD}.json`,
          content: stored,
          contentType: 'application/json',
          version: 'content-hash-3',
        },
      },
    ),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: CARD,
    title: 'mango',
    url: CARD,
    text: stored,
    metadata: {
      etag: 'content-hash-3',
      contentType: 'application/json',
      error: { status: 500, message: 'firstNme is not a field' },
    },
  });
});

test('a file the card read does not know is still read', async () => {
  let url = `${REALM}notes/readme.md`;
  let result = await call(
    { id: url },
    answering(
      {},
      {
        [url]: {
          url,
          content: '# Notes\n',
          contentType: 'text/markdown',
          version: 'v1',
        },
      },
    ),
  );
  assert.equal(result.isError, undefined);
  assert.equal(
    (result.structuredContent as { text: string }).text,
    '# Notes\n',
  );
});

test('text over the size limit is cut to fit, between characters, and marked truncated', async () => {
  // Quotes and newlines take two bytes each once escaped, and the emoji four
  // in UTF-8, so a cut by length alone would not fit.
  let content = 'line "one" 🙂\n'.repeat(400);
  let limit = 2000;
  let report: McpCallReport = {};
  let result = await call(
    { id: MODULE },
    answering(
      { [MODULE]: fileMeta(MODULE, 'person.gts', 'text/x-glimmer') },
      {
        [MODULE]: {
          url: MODULE,
          content,
          contentType: 'text/x-glimmer',
          version: 'v',
        },
      },
    ),
    report,
    limit,
  );
  let value = result.structuredContent as {
    text: string;
    metadata: { truncated?: boolean };
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= limit,
    'within the limit',
  );
  assert.ok(value.text.length > 0 && content.startsWith(value.text));
  assert.ok(!/[\uD800-\uDBFF]$/.test(value.text), 'no half of a character');
  assert.equal(value.metadata.truncated, true);
  assert.equal(report.truncated, true);
});

test('a read the realm already cut is marked truncated, though it fits', async () => {
  let report: McpCallReport = {};
  let result = await call(
    { id: MODULE },
    answering(
      { [MODULE]: fileMeta(MODULE, 'person.gts', 'text/x-glimmer') },
      {
        [MODULE]: {
          url: MODULE,
          content: 'export',
          contentType: 'text/x-glimmer',
          truncated: true,
          size: 90_000,
        },
      },
    ),
    report,
  );
  let { metadata } = result.structuredContent as {
    metadata: Record<string, unknown>;
  };
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.size, 90_000);
  assert.equal('etag' in metadata, false, 'part of a file has no version');
  assert.equal(report.truncated, true);
});

test("the realm's refusal is passed on with its code and message", async () => {
  let refusal: RealmRefusal = {
    refused: 'forbidden',
    message: 'you may not read this workspace',
  };
  let report: McpCallReport = {};
  let result = await call({ id: CARD }, answering({ [CARD]: refusal }), report);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'forbidden');
});

test('nothing at the URL is not found', async () => {
  let result = await call({ id: `${REALM}nothing` }, answering({}));
  assert.equal(result.isError, true);
  assert.equal(
    (result.structuredContent as { refused: string }).refused,
    'not-found',
  );
});

test('a call without an id is invalid input', async () => {
  for (let args of [{}, { id: '' }, { id: 3 }]) {
    let result = await call(args, answering({}));
    assert.equal(
      (result.structuredContent as { refused: string }).refused,
      'invalid-input',
    );
  }
});
