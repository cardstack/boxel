// `boxel_read_card` with a fake `RealmAccess`: its definition, the shape of
// its answer, `can`, a card in an error state, and how it passes a refusal
// on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import {
  realmAccessWith,
  type CapabilityQuestion,
  type CardRead,
  type RealmAccess,
  type RealmRefusal,
} from '../src/realm-access.ts';
import { READ_CARD_TOOL_NAME, readCardTool } from '../src/tools/read-card.ts';
import { MCP_TOOLS } from '../src/tools.ts';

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
    seen = {},
  }: {
    allowed?: string[];
    capabilities?: RealmRefusal;
    seen?: {
      caller?: McpCaller;
      realm?: string;
      checks?: CapabilityQuestion[];
    };
  } = {},
): RealmAccess {
  return realmAccessWith({
    async readCard(_input, caller) {
      seen.caller = caller;
      return read;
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
    limits: DEFAULT_LIMITS,
  });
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
