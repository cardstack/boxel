// `boxel_card_schema` with a fake `RealmAccess`: its definition, the
// definition it asks for, the shape of its answer, and how it passes a
// refusal on.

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
  type ReadDefinitionInput,
} from '../src/realm-access.ts';
import {
  CARD_SCHEMA_TOOL_NAME,
  cardSchemaTool,
} from '../src/tools/card-schema.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };
const REALM = 'https://boxel.example/u/notes/';
const MODULE = `${REALM}pet`;

const STRING = { module: '@cardstack/base/string', name: 'default' };
const OWNER = { module: `${REALM}person`, name: 'Person' };

const FIELDS = [
  {
    name: 'firstName',
    type: 'contains',
    fieldOrCard: STRING,
    isPrimitive: true,
    isComputed: false,
  },
  {
    name: 'nickname',
    type: 'contains',
    fieldOrCard: STRING,
    isPrimitive: true,
    isComputed: true,
  },
  {
    name: 'vets',
    type: 'linksToMany',
    fieldOrCard: OWNER,
    isPrimitive: false,
    isComputed: false,
  },
];

// A definition read as the realm answers it.
const DEFINITION: JsonApiDocument = {
  data: {
    type: 'definition',
    id: `${MODULE}/Pet`,
    attributes: {
      module: MODULE,
      name: 'Pet',
      kind: 'card-def',
      displayName: 'Pet',
      fields: FIELDS,
      operations: [
        { name: 'named', base: 'query' },
        {
          name: 'rename',
          base: 'transform',
          params: { nickname: { type: 'string' } },
        },
        // Not a declaration the tool can describe, so it is left out.
        { name: 'broken' },
      ],
    },
  },
};

function answering(
  outcome: JsonApiDocument | RealmRefusal,
  seen: { input?: ReadDefinitionInput; caller?: McpCaller } = {},
): RealmAccess {
  return realmAccessWith({
    async readDefinition(input, caller) {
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
  return cardSchemaTool.call(args, READER, report, {
    realmAccess: access,
    limits,
    docs: NO_DOCS,
    deadline: Infinity,
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(cardSchemaTool));
  assert.equal(cardSchemaTool.scope, 'boxel:read');
  let { definition } = cardSchemaTool;
  assert.equal(definition.name, CARD_SCHEMA_TOOL_NAME);
  assert.equal(definition.name, 'boxel_card_schema');
  assert.equal(definition.title, 'Card schema');
  assert.deepEqual(definition.annotations, {
    title: 'Card schema',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['module', 'name']);
  assert.match(
    definition.description ?? '',
    /\.gts/,
    'points at the module for what a field means',
  );
  assert.match(definition.description ?? '', /Safe to call again/);
});

test("answers the type's fields, computed ones marked, as structured content and the same text", async () => {
  let seen: { input?: ReadDefinitionInput; caller?: McpCaller } = {};
  let report: McpCallReport = {};
  let result = await call(
    { module: MODULE, name: 'Pet' },
    answering(DEFINITION, seen),
    report,
  );
  assert.deepEqual(seen.input, { module: MODULE, name: 'Pet' });
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(result.isError, undefined);
  let expected = {
    module: MODULE,
    name: 'Pet',
    kind: 'card-def',
    displayName: 'Pet',
    operations: [
      { name: 'named', base: 'query' },
      {
        name: 'rename',
        base: 'transform',
        params: { nickname: { type: 'string' } },
      },
    ],
    fields: FIELDS,
    truncated: false,
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(expected) },
  ]);
  assert.deepEqual(report, { truncated: false });
});

test('passes the module and name on as the model spelled them, trimmed: the realm canonicalizes', async () => {
  let seen: { input?: ReadDefinitionInput } = {};
  await call(
    { module: ' @cardstack/base/string ', name: 'default ' },
    answering(DEFINITION, seen),
  );
  assert.deepEqual(seen.input, {
    module: '@cardstack/base/string',
    name: 'default',
  });
});

test('refuses a call that names no module or no name, without asking the realm', async () => {
  for (let args of [
    {},
    { name: 'Pet' },
    { module: MODULE },
    { module: '', name: 'Pet' },
    { module: MODULE, name: '  ' },
    { module: 7, name: 'Pet' },
  ] as Record<string, unknown>[]) {
    let asked = false;
    let report: McpCallReport = {};
    let result = await call(
      args,
      realmAccessWith({
        async readDefinition() {
          asked = true;
          return DEFINITION;
        },
      }),
      report,
    );
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(
      (result.structuredContent as unknown as RealmRefusal).refused,
      'invalid-input',
    );
    assert.equal(report.refused, 'invalid-input');
    assert.equal(asked, false, `${JSON.stringify(args)} reaches no realm`);
  }
});

test('passes refusals on with what to do next, and reports their codes', async () => {
  for (let refusal of [
    {
      refused: 'not-found',
      message: `${MODULE} exports no card, field or file type named Pat`,
    },
    {
      refused: 'unavailable',
      message: 'Definition not ready: the module is still being built',
      next: 'Call again in 5 seconds.',
    },
    {
      refused: 'rate-limited',
      message: 'Too many definitions built for this connection',
      retryAfterSeconds: 6,
    },
  ] as RealmRefusal[]) {
    let report: McpCallReport = {};
    let result = await call(
      { module: MODULE, name: 'Pat' },
      answering(refusal),
      report,
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, refusal);
    assert.equal(report.refused, refusal.refused);
  }
});

test('cuts fields over the size limit short, naming the fields it left out', async () => {
  let fields = Array.from({ length: 40 }, (_, i) => ({
    ...FIELDS[0],
    name: `field${i}`,
  }));
  let report: McpCallReport = {};
  let result = await call(
    { module: MODULE, name: 'Pet' },
    answering({
      data: {
        type: 'definition',
        attributes: { module: MODULE, name: 'Pet', kind: 'card-def', fields },
      },
    } as JsonApiDocument),
    report,
    { ...DEFAULT_LIMITS, resultBytes: 1500 },
  );
  let answer = result.structuredContent as {
    fields: { name: string }[];
    truncated: boolean;
    cut: string[];
  };
  assert.equal(answer.truncated, true);
  assert.deepEqual(
    [...answer.fields.map((field) => field.name), ...answer.cut],
    fields.map((field) => field.name),
  );
  assert.equal(report.truncated, true);
});
