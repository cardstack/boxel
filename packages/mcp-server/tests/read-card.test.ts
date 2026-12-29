// `boxel_read_card` with a fake `RealmAccess`: its definition, the shape of
// its answer, `can`, a card in an error state, how it passes a refusal on, and
// a read after a write (`afterWrite`).

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { NO_DOCS } from '../src/docs.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  realmAccessWith,
  type CapabilityQuestion,
  type CardRead,
  type IndexingErrorsInput,
  type JsonApiDocument,
  type JsonApiResource,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import {
  AFTER_WRITE_BUDGET_MS,
  READ_CARD_TOOL_NAME,
  readCardTool,
} from '../src/tools/read-card.ts';
import { MCP_TOOLS } from '../src/tools.ts';
import { CHECK_NEXT } from '../src/write-check.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';
const CARD = `${REALM}Person/mango`;

const READ: CardRead = {
  document: {
    data: {
      id: CARD,
      type: 'card',
      attributes: {
        firstName: 'Mango',
        // A computed field, as the realm serializes it.
        cardTitle: 'Mango',
      },
      relationships: {
        friend: { links: { self: `${REALM}Person/van-gogh` } },
      },
      meta: {
        adoptsFrom: { module: '../person', name: 'Person' },
        realmURL: REALM,
        version: 'content-hash-1',
      },
    },
  },
  etag: 'W/"index-1"',
};

function answering(
  read: CardRead | RealmRefusal,
  {
    allowed = ['update'],
    capabilities,
    indexing,
    seen = {},
  }: {
    allowed?: string[];
    capabilities?: RealmRefusal;
    // What the realm reports on a write, for a read after one.
    indexing?: JsonApiDocument | RealmRefusal;
    seen?: {
      caller?: McpCaller;
      realm?: string;
      checks?: CapabilityQuestion[];
      asked?: IndexingErrorsInput[];
      // The realm calls, in the order they were made.
      calls?: string[];
    };
  } = {},
): RealmAccess {
  return realmAccessWith({
    async readCard(_input, caller) {
      seen.caller = caller;
      seen.calls = [...(seen.calls ?? []), 'readCard'];
      return read;
    },
    async indexingErrors(input) {
      seen.asked = [...(seen.asked ?? []), input];
      seen.calls = [...(seen.calls ?? []), 'indexingErrors'];
      if (!indexing) {
        throw new Error('the realm was asked about a write');
      }
      return indexing;
    },
    async checkCapabilities({ realm, checks = [] }) {
      seen.realm = realm;
      seen.checks = checks;
      if (capabilities) {
        return capabilities;
      }
      return {
        checks: checks.map(({ target, operation }) => ({
          target,
          operation,
          allowed: allowed.includes(operation),
        })),
      };
    },
  });
}

async function call(
  args: Record<string, unknown>,
  realmAccess: RealmAccess,
  report: McpCallReport = {},
) {
  return await readCardTool.call(args, READER, report, {
    realmAccess,
    docs: NO_DOCS,
    deadline: Infinity,
    limits: DEFAULT_LIMITS,
  });
}

// What the realm reports on writes asked about together, as
// `indexingErrors` with `touchedBy` as a list does: one outcome for each.
function reportOn(
  touchedBy: string | string[] | undefined,
  outcome: string,
  data: JsonApiResource[] = [],
): JsonApiDocument {
  return {
    data,
    meta: {
      transientRenderRetriesExhausted: 0,
      writes: [touchedBy ?? []]
        .flat()
        .map((id) => ({ touchedBy: id, outcome })),
    },
  };
}

function finding(url: string, message = `${url} is broken`): JsonApiResource {
  return { type: 'indexing-error', id: url, attributes: { url, message } };
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(readCardTool));
  assert.equal(readCardTool.scope, 'boxel:read');
  let { definition } = readCardTool;
  assert.equal(definition.name, READ_CARD_TOOL_NAME);
  assert.equal(definition.title, 'Read a card');
  assert.deepEqual(definition.annotations, {
    title: 'Read a card',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['url']);
  assert.deepEqual(Object.keys(definition.inputSchema.properties ?? {}), [
    'url',
    'afterWrite',
  ]);
});

test('answers the card with its fields, computed ones included, its two versions and what the caller may do', async () => {
  let seen: {
    caller?: McpCaller;
    realm?: string;
    checks?: CapabilityQuestion[];
  } = {};
  let result = await call({ url: CARD }, answering(READ, { seen }));
  assert.equal(result.isError, undefined);
  let expected = {
    id: CARD,
    path: 'Person/mango',
    type: { module: 'https://boxel.example/u/notes/person', name: 'Person' },
    attributes: { firstName: 'Mango', cardTitle: 'Mango' },
    relationships: {
      friend: { links: { self: `${REALM}Person/van-gogh` } },
    },
    etag: 'W/"index-1"',
    contentVersion: 'content-hash-1',
    can: ['update'],
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(expected) },
  ]);
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(seen.realm, REALM, "the check asks in the card's workspace");
  assert.deepEqual(seen.checks, [
    { target: CARD, operation: 'update' },
    { target: CARD, operation: 'delete' },
  ]);
});

test('can leaves out what the caller may not do, and is empty when they may do nothing', async () => {
  let both = await call(
    { url: CARD },
    answering(READ, { allowed: ['update', 'delete'] }),
  );
  assert.deepEqual((both.structuredContent as { can: string[] }).can, [
    'update',
    'delete',
  ]);
  let none = await call({ url: CARD }, answering(READ, { allowed: [] }));
  assert.deepEqual((none.structuredContent as { can: string[] }).can, []);
});

test('a capability check that is refused leaves can out and keeps the read', async () => {
  let result = await call(
    { url: CARD },
    answering(READ, {
      capabilities: {
        refused: 'not-implemented',
        message: 'checkCapabilities is not supported by this server',
      },
    }),
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as Record<string, unknown>;
  assert.equal(value.id, CARD);
  assert.equal('can' in value, false);
});

test('a card in an error state is answered with its error, not refused', async () => {
  let report: McpCallReport = {};
  let result = await call(
    { url: CARD },
    answering({
      cardError: {
        status: 500,
        title: 'Card Error',
        message: 'firstName is not a field of Person',
      },
    }),
    report,
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as {
    id: string;
    error: unknown;
    next: string;
  };
  assert.equal(value.id, CARD);
  assert.deepEqual(value.error, {
    status: 500,
    title: 'Card Error',
    message: 'firstName is not a field of Person',
  });
  assert.match(value.next, /fetch/);
  assert.equal(report.refused, undefined);
});

test('a card that failed to index is named by its URL, even when it was asked for by its .json file', async () => {
  let result = await call(
    { url: `${CARD}.json` },
    answering({ cardError: { status: 500, message: 'broken' } }),
    {},
  );
  let value = result.structuredContent as Record<string, unknown>;
  assert.equal(value.id, CARD);
  assert.equal('path' in value, false);
});

test('a card its workspace reshaped is answered as the workspace gave it, though it has no id or type', async () => {
  let report: McpCallReport = {};
  let result = await call(
    { url: `${CARD}.json` },
    answering({
      // A projection is held only to a `data` object, so it needn't fit
      // `JsonApiResource`.
      document: {
        data: { type: 'card', at: 'Asia/Jakarta' },
      } as unknown as JsonApiDocument,
      etag: '"v1"',
      projected: true,
    }),
    report,
  );
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    id: CARD,
    projected: true,
    card: { type: 'card', at: 'Asia/Jakarta' },
    etag: '"v1"',
  });
  assert.equal(report.refused, undefined);
});

test('a reshaped card keeps every member the workspace gave it, and what may be done to it is asked where the card was read', async () => {
  let data = {
    id: CARD,
    type: 'card',
    attributes: { firstName: 'Mango' },
    summary: 'a person',
    meta: { realmURL: 'https://elsewhere.example/other/' },
  };
  let seen: { realm?: string } = {};
  let result = await call(
    { url: CARD },
    answering(
      { document: { data }, projected: true, url: CARD, realm: REALM },
      { seen },
    ),
    {},
  );
  let value = result.structuredContent as Record<string, unknown>;
  assert.deepEqual(value.card, data);
  assert.equal(value.projected, true);
  assert.deepEqual(value.can, ['update']);
  assert.equal(seen.realm, REALM, 'not the realm the document names');
  assert.equal('attributes' in value, false);
});

test('a reshaped or broken card is named by the URL the realm resolved, not the spelling the call sent', async () => {
  let asSent = CARD.replace(/^https:/, 'http:');
  let reshaped = await call(
    { url: asSent },
    answering({
      document: { data: { type: 'card', id: CARD } },
      projected: true,
      url: CARD,
      realm: REALM,
    }),
    {},
  );
  assert.equal((reshaped.structuredContent as { id: string }).id, CARD);
  let broken = await call(
    { url: `${asSent}.json` },
    answering({
      cardError: { status: 500, message: 'broken' },
      url: `${CARD}.json`,
      realm: REALM,
    }),
    {},
  );
  assert.equal((broken.structuredContent as { id: string }).id, CARD);
});

test('a URL that holds a file is not a card, and the model is pointed at fetch', async () => {
  let report: McpCallReport = {};
  let result = await call(
    { url: `${REALM}photo.png` },
    answering({
      document: {
        data: {
          id: `${REALM}photo.png`,
          type: 'file-meta',
          attributes: { name: 'photo.png', contentType: 'image/png' },
        },
      },
      file: true,
    }),
    report,
  );
  assert.equal(result.isError, true);
  let value = result.structuredContent as { refused: string; next: string };
  assert.equal(value.refused, 'not-found');
  assert.match(value.next, /fetch/);
  assert.equal(report.refused, 'not-found');
});

test("the realm's refusal is passed on with its code and message", async () => {
  let refusal: RealmRefusal = {
    refused: 'forbidden',
    message: 'you may not read this workspace',
  };
  let report: McpCallReport = {};
  let result = await call({ url: CARD }, answering(refusal), report);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.equal(report.refused, 'forbidden');
});

test('a call without a URL is invalid input', async () => {
  for (let args of [{}, { url: '' }, { url: 7 }]) {
    let result = await call(args, answering(READ));
    assert.equal(result.isError, true);
    assert.equal(
      (result.structuredContent as { refused: string }).refused,
      'invalid-input',
    );
  }
});

test('after a write, checks the write first within its budget, then answers the card with the check', async () => {
  let seen: { asked?: IndexingErrorsInput[]; calls?: string[] } = {};
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(READ, { indexing: reportOn('w1', 'clean'), seen }),
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as Record<string, unknown>;
  assert.equal(value.id, CARD);
  assert.equal(value.etag, 'W/"index-1"');
  assert.deepEqual(value.check, {
    indexed: true,
    checks: 'ok',
    next: CHECK_NEXT.ok,
    writes: [{ writeId: 'w1', checks: 'ok' }],
  });
  assert.deepEqual(
    seen.calls?.slice(0, 2),
    ['indexingErrors', 'readCard'],
    'the card is read once its write is checked',
  );
  let [asked] = seen.asked ?? [];
  assert.equal(
    asked.realm,
    CARD,
    'the write is asked about in the workspace that holds the card',
  );
  assert.deepEqual(asked.touchedBy, ['w1']);
  assert.ok(
    (asked.waitMs ?? 0) < AFTER_WRITE_BUDGET_MS,
    'the realm waits within the read budget',
  );
});

test('after a write that broke something, the check lists the errors beside the card', async () => {
  let broken = finding(`${REALM}Person/van-gogh`);
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(READ, { indexing: reportOn('w1', 'errors', [broken]) }),
  );
  let { check } = result.structuredContent as {
    check: { checks: string; errors: JsonApiResource[]; next: string };
  };
  assert.equal(check.checks, 'errors');
  assert.deepEqual(check.errors, [broken]);
  assert.equal(check.next, CHECK_NEXT.errors);
});

test('after a write still indexing, the card is read and the check says pending', async () => {
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(READ, { indexing: reportOn('w1', 'pending') }),
  );
  let value = result.structuredContent as {
    id: string;
    check: { indexed: boolean; checks: string; next: string };
  };
  assert.equal(value.id, CARD);
  assert.equal(value.check.indexed, false);
  assert.equal(value.check.checks, 'pending');
  assert.equal(value.check.next, CHECK_NEXT.pending);
});

test("a writeId no indexing in the card's workspace carries still reads the card, and the check says it hasn't started", async () => {
  let result = await call(
    { url: CARD, afterWrite: 'elsewhere' },
    answering(READ, { indexing: reportOn('elsewhere', 'no-index-pass') }),
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as {
    id: string;
    check: { checks: string; next: string; writes: unknown[] };
  };
  assert.equal(value.id, CARD);
  assert.equal(value.check.checks, 'pending');
  assert.deepEqual(value.check.writes, [
    { writeId: 'elsewhere', checks: 'pending', cause: 'not-started' },
  ]);
  assert.equal(value.check.next, CHECK_NEXT['not-started']);
});

test('a check the realm refuses still reads the card, and says the check can be tried again', async () => {
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(READ, {
      indexing: { refused: 'unavailable', message: 'the realm is busy' },
    }),
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as {
    id: string;
    check: Record<string, unknown>;
  };
  assert.equal(value.id, CARD);
  assert.deepEqual(Object.keys(value.check), ['next']);
  assert.match(value.check.next as string, /the realm is busy/);
  assert.match(value.check.next as string, /boxel_check/);
});

test('a card that failed to index after a write carries the check with its error', async () => {
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(
      { cardError: { status: 500, message: 'firstName is not a field' } },
      { indexing: reportOn('w1', 'errors', [finding(CARD)]) },
    ),
  );
  let value = result.structuredContent as {
    error: unknown;
    check: { checks: string; errors: JsonApiResource[] };
  };
  assert.deepEqual(value.error, {
    status: 500,
    message: 'firstName is not a field',
  });
  assert.equal(value.check.checks, 'errors');
  assert.deepEqual(value.check.errors, [finding(CARD)]);
});

test("errors that don't fit beside the card are left to boxel_check, and the card is kept whole", async () => {
  let many = Array.from({ length: 400 }, (_, n) =>
    finding(`${REALM}Card/${n}`, 'x'.repeat(200)),
  );
  let report: McpCallReport = {};
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(READ, { indexing: reportOn('w1', 'errors', many) }),
    report,
  );
  let value = result.structuredContent as {
    attributes: unknown;
    check: Record<string, unknown>;
  };
  assert.deepEqual(value.attributes, {
    firstName: 'Mango',
    cardTitle: 'Mango',
  });
  assert.equal(value.check.checks, 'errors');
  assert.equal('errors' in value.check, false);
  assert.equal(value.check.truncated, true);
  assert.match(value.check.next as string, /boxel_check/);
  assert.ok(
    JSON.stringify(result.structuredContent).length <=
      DEFAULT_LIMITS.resultBytes,
  );
  assert.equal(report.truncated, true, "the call's report says it was cut");
});

test('a card too large for a result is refused with its contentVersion, and the model is pointed at its file, which fetch reads in pages', async () => {
  let data = READ.document.data as JsonApiResource;
  let large: CardRead = {
    ...READ,
    document: {
      data: {
        ...data,
        attributes: {
          ...data.attributes,
          notes: 'x'.repeat(DEFAULT_LIMITS.resultBytes),
        },
      },
    },
  };
  let report: McpCallReport = {};
  let result = await call({ url: `${CARD}.json` }, answering(large), report);
  assert.equal(result.isError, true);
  let value = result.structuredContent as {
    refused: string;
    next: string;
    contentVersion?: string;
    etag?: string;
  };
  assert.equal(value.refused, 'result-too-large');
  assert.match(value.next, /`fetch`/);
  assert.ok(value.next.includes(`${CARD}.json`), value.next);
  assert.equal(
    value.contentVersion,
    'content-hash-1',
    'the version an update sends, though the card is not answered',
  );
  assert.equal('etag' in value, false, "the index's etag no edit takes");
  assert.equal(report.refused, 'result-too-large');
});

test("errors that don't fit beside a card that failed to index are left to boxel_check, and its error is kept", async () => {
  let many = Array.from({ length: 40 }, (_, n) =>
    finding(`${REALM}Card/${n}`, 'x'.repeat(2000)),
  );
  let report: McpCallReport = {};
  let result = await call(
    { url: CARD, afterWrite: 'w1' },
    answering(
      { cardError: { status: 500, title: 'Card Error', message: 'broken' } },
      { indexing: reportOn('w1', 'errors', many) },
    ),
    report,
  );
  assert.equal(result.isError, undefined);
  let value = result.structuredContent as {
    error: unknown;
    check: Record<string, unknown>;
  };
  assert.deepEqual(value.error, {
    status: 500,
    title: 'Card Error',
    message: 'broken',
  });
  assert.equal(value.check.checks, 'errors');
  assert.equal('errors' in value.check, false);
  assert.equal(value.check.truncated, true);
  assert.equal(report.truncated, true);
  assert.ok(
    JSON.stringify(result.structuredContent).length <=
      DEFAULT_LIMITS.resultBytes,
  );
});

test('an afterWrite that is not a writeId is invalid input', async () => {
  for (let afterWrite of ['', 7, null]) {
    let result = await call({ url: CARD, afterWrite }, answering(READ));
    assert.equal(result.isError, true);
    assert.equal(
      (result.structuredContent as { refused: string }).refused,
      'invalid-input',
    );
  }
});
