// `fetch` with a fake `RealmAccess`: a card's `.json` file as saved, a
// module's text, an image's metadata, text cut to the size limit, and how it
// passes a refusal on. It reads the file, never the card the index holds.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { NO_DOCS } from '../src/docs.ts';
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

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';
const CARD = `${REALM}Person/mango`;
const MODULE = `${REALM}person.gts`;
const IMAGE = `${REALM}photo.png`;

const MODULE_SOURCE = `import { CardDef } from '@cardstack/base/card-api';
export class Person extends CardDef {
  static displayName = "Person";
}
`;

function fileMeta(
  url: string,
  name: string,
  contentType: string,
  contentSize = 2048,
): CardRead {
  return {
    document: {
      data: {
        id: url,
        type: 'file-meta',
        attributes: {
          name,
          contentType,
          contentSize,
          contentHash: `hash-of-${name}`,
        },
        meta: { realmURL: REALM },
      },
    },
    file: true,
  };
}

interface Seen {
  fileReads: { url: string; maxBytes?: number; offset?: number }[];
  cardReads: string[];
}

function seeing(): Seen {
  return { fileReads: [], cardReads: [] };
}

// The realm's files, by URL, and the index's entries, which only a binary
// file cut at the size limit asks for, for its content hash.
function answering(
  files: Record<string, SourceFile | RealmRefusal>,
  cards: Record<string, CardRead | RealmRefusal> = {},
  seen: Seen = seeing(),
): RealmAccess {
  return realmAccessWith({
    async readCard({ url }) {
      seen.cardReads.push(url);
      return (
        cards[url] ?? { refused: 'not-found', message: `no card at ${url}` }
      );
    },
    async readFile({ url, maxBytes, offset }) {
      seen.fileReads.push({ url, maxBytes, offset });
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
    docs: NO_DOCS,
    deadline: Infinity,
    limits: { ...DEFAULT_LIMITS, resultBytes },
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(fetchTool));
  assert.equal(fetchTool.scope, 'boxel:read');
  let { definition } = fetchTool;
  assert.equal(definition.name, FETCH_TOOL_NAME);
  assert.equal(definition.title, 'Fetch a file');
  assert.equal(definition.annotations?.readOnlyHint, true);
  assert.equal(definition.annotations?.destructiveHint, false);
  assert.deepEqual(definition.inputSchema.required, ['id']);
});

test("a card's URL is its .json file as saved, and the index isn't asked", async () => {
  let stored = JSON.stringify({
    data: {
      attributes: { firstName: 'Mango' },
      meta: { adoptsFrom: { module: '../person', name: 'Person' } },
    },
  });
  let seen = seeing();
  let result = await call(
    { id: CARD },
    answering(
      {
        [CARD]: {
          url: `${CARD}.json`,
          content: stored,
          contentType: 'application/json',
          version: 'content-hash-1',
        },
      },
      {},
      seen,
    ),
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: `${CARD}.json`,
    title: 'mango.json',
    url: `${CARD}.json`,
    text: stored,
    metadata: { etag: 'content-hash-1', contentType: 'application/json' },
  });
  assert.deepEqual(seen.cardReads, [], 'the card the index holds is not read');
});

test('a module is its text, with its version as its etag and its media type', async () => {
  let seen = seeing();
  let result = await call(
    { id: MODULE },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: MODULE_SOURCE,
          contentType: 'text/x-glimmer',
          version: 'content-hash-2',
        },
      },
      {},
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

test('an image is its metadata alone, with its version as its etag', async () => {
  let seen = seeing();
  let result = await call(
    { id: IMAGE },
    answering(
      {
        [IMAGE]: {
          url: IMAGE,
          content: 'iVBORw0KGgo=',
          encoding: 'base64',
          contentType: 'image/png',
          version: 'hash-of-photo.png',
          size: 2048,
        },
      },
      {},
      seen,
    ),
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
  assert.deepEqual(seen.cardReads, []);
});

test('an image cut at the size limit takes its etag from its metadata', async () => {
  let result = await call(
    { id: IMAGE },
    answering(
      {
        [IMAGE]: {
          url: IMAGE,
          content: 'iVBORw0KGgo=',
          encoding: 'base64',
          contentType: 'image/png',
          truncated: true,
          size: 90_000,
        },
      },
      { [IMAGE]: fileMeta(IMAGE, 'photo.png', 'image/png', 90_000) },
    ),
  );
  let { metadata } = result.structuredContent as {
    metadata: Record<string, unknown>;
  };
  assert.equal(metadata.etag, 'hash-of-photo.png');
  assert.equal(metadata.size, 90_000);
  assert.equal(metadata.binary, true);
});

test('an SVG image is text, and is read', async () => {
  let url = `${REALM}logo.svg`;
  let svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>';
  let result = await call(
    { id: url },
    answering({
      [url]: {
        url,
        content: svg,
        contentType: 'image/svg+xml',
        version: 'svg-1',
      },
    }),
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
    answering({
      [url]: {
        url,
        content: 'AAEC',
        encoding: 'base64',
        contentType: 'application/x-thing',
        version: 'v',
      },
    }),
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

test('a card that failed to index is still its file as saved', async () => {
  let stored = JSON.stringify({ data: { attributes: { firstNme: 'Mango' } } });
  let result = await call(
    { id: CARD },
    answering(
      {
        [CARD]: {
          url: `${CARD}.json`,
          content: stored,
          contentType: 'application/json',
          version: 'content-hash-3',
        },
      },
      {
        [CARD]: {
          cardError: { status: 500, message: 'firstNme is not a field' },
        },
      },
    ),
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as {
    text: string;
    metadata: Record<string, unknown>;
  };
  assert.equal(value.text, stored);
  assert.equal(value.metadata.etag, 'content-hash-3');
  assert.equal('error' in value.metadata, false, 'the index is not asked');
});

test('a Markdown file is its text', async () => {
  let url = `${REALM}notes/readme.md`;
  let result = await call(
    { id: url },
    answering({
      [url]: {
        url,
        content: '# Notes\n',
        contentType: 'text/markdown',
        version: 'v1',
      },
    }),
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
    answering({
      [MODULE]: {
        url: MODULE,
        content,
        contentType: 'text/x-glimmer',
        version: 'v',
      },
    }),
    report,
    limit,
  );
  let value = result.structuredContent as {
    text: string;
    metadata: { truncated?: boolean; etag?: string; nextOffset?: number };
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(value), 'utf8') <= limit,
    'within the limit',
  );
  assert.ok(value.text.length > 0 && content.startsWith(value.text));
  assert.ok(!/[\uD800-\uDBFF]$/.test(value.text), 'no half of a character');
  assert.equal(value.metadata.truncated, true);
  assert.equal(report.truncated, true);
  assert.equal(value.metadata.etag, 'v', "the whole file's version");
  assert.equal(
    value.metadata.nextOffset,
    Buffer.byteLength(value.text, 'utf8'),
    'the next page starts at the byte after the text, not its length',
  );
});

test('a read the realm already cut is marked truncated, though it fits, and reads on from its offset', async () => {
  let report: McpCallReport = {};
  let seen = seeing();
  let result = await call(
    { id: MODULE, offset: 40_000 },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: 'export é',
          contentType: 'text/x-glimmer',
          version: 'whole',
          truncated: true,
          size: 90_000,
        },
      },
      {},
      seen,
    ),
    report,
  );
  let { metadata } = result.structuredContent as {
    metadata: Record<string, unknown>;
  };
  assert.equal(seen.fileReads[0].offset, 40_000, 'the read starts there');
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.size, 90_000);
  assert.equal(metadata.etag, 'whole', "every page carries the file's version");
  assert.equal(metadata.nextOffset, 40_009, 'é is two bytes');
  assert.equal(report.truncated, true);
});

test("a page of a file the realm recorded no version for takes the hash its metadata records, and a whole read doesn't ask", async () => {
  let seen = seeing();
  let meta = fileMeta(MODULE, 'person.gts', 'text/x-glimmer', 90_000);
  let realmAccess = answering(
    {
      [MODULE]: {
        url: MODULE,
        content: 'export',
        contentType: 'text/x-glimmer',
        truncated: true,
        size: 90_000,
      },
    },
    { [MODULE]: meta },
    seen,
  );
  let result = await call({ id: MODULE, offset: 40_000 }, realmAccess);
  let { metadata } = result.structuredContent as {
    metadata: Record<string, unknown>;
  };
  assert.equal(metadata.etag, 'hash-of-person.gts');
  assert.deepEqual(seen.cardReads, [MODULE]);

  // The last page is not cut, but holds only part of the file all the same.
  let last = await call(
    { id: MODULE, offset: 80_000 },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: 'the end',
          contentType: 'text/x-glimmer',
          size: 90_000,
        },
      },
      { [MODULE]: meta },
    ),
  );
  assert.equal(
    (last.structuredContent as { metadata: Record<string, unknown> }).metadata
      .etag,
    'hash-of-person.gts',
  );

  // Metadata indexed from a file of another length hashed what the file was.
  let stale = await call(
    { id: MODULE, offset: 40_000 },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: 'export',
          contentType: 'text/x-glimmer',
          truncated: true,
          size: 90_000,
        },
      },
      { [MODULE]: fileMeta(MODULE, 'person.gts', 'text/x-glimmer') },
    ),
  );
  assert.equal(
    'etag' in
      (stale.structuredContent as { metadata: Record<string, unknown> })
        .metadata,
    false,
    'no etag from a stale hash',
  );

  // A recorded size of 0 is unknown, not a file of another length.
  let unmeasured = await call(
    { id: MODULE, offset: 40_000 },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: 'export',
          contentType: 'text/x-glimmer',
          truncated: true,
          size: 90_000,
        },
      },
      { [MODULE]: fileMeta(MODULE, 'person.gts', 'text/x-glimmer', 0) },
    ),
  );
  assert.equal(
    (unmeasured.structuredContent as { metadata: Record<string, unknown> })
      .metadata.etag,
    'hash-of-person.gts',
  );

  let whole = seeing();
  await call(
    { id: MODULE },
    answering(
      {
        [MODULE]: {
          url: MODULE,
          content: MODULE_SOURCE,
          contentType: 'text/x-glimmer',
          version: 'v',
        },
      },
      {},
      whole,
    ),
  );
  assert.deepEqual(whole.cardReads, []);
});

test('the last page of a file has no nextOffset', async () => {
  let result = await call(
    { id: MODULE, offset: 40_000 },
    answering({
      [MODULE]: {
        url: MODULE,
        content: 'the end',
        contentType: 'text/x-glimmer',
        version: 'whole',
      },
    }),
  );
  let { text, metadata } = result.structuredContent as {
    text: string;
    metadata: Record<string, unknown>;
  };
  assert.equal(text, 'the end');
  assert.equal(metadata.etag, 'whole');
  assert.equal('nextOffset' in metadata, false);
  assert.equal('truncated' in metadata, false);
});

test('an offset that is not a whole number of bytes is invalid input', async () => {
  for (let offset of [-1, 1.5, '10']) {
    let result = await call({ id: MODULE, offset }, answering({}));
    assert.equal(result.isError, true);
    assert.equal(
      (result.structuredContent as { refused: string }).refused,
      'invalid-input',
    );
  }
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
