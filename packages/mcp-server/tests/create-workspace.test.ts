// `boxel_create_workspace` with a fake `RealmAccess`: its definition, the
// endpoint it sends for a name or a given endpoint, its answer, its refusals
// (a retry's included), and a call whose outcome isn't known.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type CreateWorkspaceInput,
  type JsonApiDocument,
  type Outcome,
} from '../src/realm-access.ts';
import {
  CREATE_EXISTS_NEXT,
  CREATE_UNKNOWN_NEXT,
  CREATE_WORKSPACE_TOOL_NAME,
  MAX_ENDPOINT_LENGTH,
  MAX_NAME_LENGTH,
  createWorkspaceTool,
} from '../src/tools/create-workspace.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const WRITER: McpCaller = { scopes: ['boxel:read', 'boxel:write'] };
const SERVER = 'https://boxel.example/ada/';

function made({ endpoint, name }: CreateWorkspaceInput): JsonApiDocument {
  return {
    data: { type: 'realm', id: `${SERVER}${endpoint}/`, attributes: { name } },
  };
}

// One call of the tool, the realm answering `answer`, recording what each
// realm call was sent.
async function create(
  args: Record<string, unknown>,
  answer: (
    input: CreateWorkspaceInput,
  ) => Promise<Outcome<JsonApiDocument>> = async (input) => made(input),
) {
  let sent: CreateWorkspaceInput[] = [];
  let report: McpCallReport = {};
  let result = await createWorkspaceTool.call(args, WRITER, report, {
    realmAccess: realmAccessWith({
      async createWorkspace(input) {
        sent.push(input);
        return answer(input);
      },
    }),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Infinity,
  });
  return { result, sent, report, answer: answerOf(result) };
}

function answerOf(result: CallToolResult): Record<string, unknown> {
  let text = (result.content[0] as { text: string }).text;
  assert.deepEqual(result.structuredContent, JSON.parse(text));
  return result.structuredContent as Record<string, unknown>;
}

test('is served, needing boxel:write, and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(createWorkspaceTool));
  assert.equal(createWorkspaceTool.scope, 'boxel:write');
  let { definition } = createWorkspaceTool;
  assert.equal(definition.name, CREATE_WORKSPACE_TOOL_NAME);
  assert.deepEqual(definition.annotations, {
    title: 'Create workspace',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema.required, ['name']);
  assert.match(definition.description ?? '', /Safe to retry/);
});

test('creates a workspace and answers its URL, with no writeId', async () => {
  let { result, sent, report, answer } = await create({
    name: 'Team Notes',
    endpoint: 'team-notes',
  });
  assert.deepEqual(sent, [{ name: 'Team Notes', endpoint: 'team-notes' }]);
  assert.equal(result.isError, undefined);
  assert.deepEqual(answer, {
    saved: true,
    workspace: `${SERVER}team-notes/`,
    name: 'Team Notes',
    next:
      'Created. Pass its URL as `workspace` to the other tools; it opens on ' +
      `its index card, ${SERVER}team-notes/index.`,
  });
  assert.deepEqual(report, {}, 'no writeId, nothing refused');
});

test('makes the endpoint from the name, or from a given endpoint, as the host app does', async () => {
  for (let [args, endpoint] of [
    [{ name: 'Team Notes!' }, 'team-notes'],
    [{ name: '  Café   Ideas  ' }, 'cafe-ideas'],
    [{ name: "Ada's -- _Space_" }, 'adas-space'],
    [{ name: 'Straße' }, 'strasse'],
    [{ name: 'Łódź Notes' }, 'lodz-notes'],
    [{ name: 'Æsir Øresund' }, 'aesir-oresund'],
    [{ name: 'Notes', endpoint: 'My_Notes' }, 'my-notes'],
    [{ name: 'Notes', endpoint: 'notes-2026' }, 'notes-2026'],
    [{ name: 'Notes', endpoint: '   ' }, 'notes'],
  ] as const) {
    let first = await create(args);
    let again = await create(args);
    assert.equal(first.sent[0]?.endpoint, endpoint, JSON.stringify(args));
    assert.deepEqual(again.sent, first.sent, 'the same input, the same call');
  }
});

test('refuses input it can make no endpoint or name from, before any realm call', async () => {
  for (let args of [
    { name: '笔记' },
    { name: 'Notes', endpoint: '!!!' },
    { name: '   ' },
    {},
    { name: 'Notes', endpoint: 7 },
    { name: 'Notes', icon: 'x' },
    { name: 'Notes', endpoint: 'a'.repeat(MAX_ENDPOINT_LENGTH + 1) },
    { name: 'Notes', endpoint: 'a'.repeat(70_000) },
    { name: 'Notes', endpoint: '!'.repeat(70_000) },
    { name: 'n'.repeat(MAX_NAME_LENGTH + 1), endpoint: 'notes' },
  ]) {
    let { result, sent, report, answer } = await create(args);
    assert.equal(result.isError, true, JSON.stringify(args).slice(0, 80));
    assert.equal(answer.refused, 'invalid-input');
    // The refusal leaves the given text out, so a long one can't push it
    // over the result's size limit.
    assert.ok(JSON.stringify(answer).length < 1000, 'the refusal stays short');
    assert.equal(report.refused, 'invalid-input');
    assert.deepEqual(sent, [], 'nothing is sent');
  }
  let { answer } = await create({ name: '笔记' });
  assert.match(String(answer.next), /`endpoint`/);
  let longest = await create({
    name: 'Notes',
    endpoint: 'a'.repeat(MAX_ENDPOINT_LENGTH),
  });
  assert.equal(longest.answer.saved, true, 'an endpoint at the limit is sent');
  let longestName = await create({
    name: 'n'.repeat(MAX_NAME_LENGTH),
    endpoint: 'notes',
  });
  assert.equal(longestName.answer.saved, true, 'a name at the limit is sent');
});

test('a retry whose first attempt landed is refused as existing, telling the model to look', async () => {
  let existing = new Set<string>();
  let realm = async (input: CreateWorkspaceInput) => {
    if (existing.has(input.endpoint)) {
      return {
        refused: 'already-exists' as const,
        message: `realm '${SERVER}${input.endpoint}/' already exists on this server`,
      };
    }
    existing.add(input.endpoint);
    return made(input);
  };
  let first = await create({ name: 'Team Notes' }, realm);
  assert.equal(first.answer.saved, true);
  let retry = await create({ name: 'Team Notes' }, realm);
  assert.equal(retry.result.isError, true);
  assert.deepEqual(retry.answer, {
    refused: 'already-exists',
    message: `realm '${SERVER}team-notes/' already exists on this server`,
    next: CREATE_EXISTS_NEXT,
  });
  assert.equal(retry.report.refused, 'already-exists');
});

test('passes other refusals on, never claiming a save', async () => {
  let { answer } = await create({ name: 'Notes' }, async () => ({
    refused: 'ceiling-exceeded',
    message: 'This connection may only read.',
  }));
  assert.deepEqual(answer, {
    refused: 'ceiling-exceeded',
    message: 'This connection may only read.',
  });
  let unavailable = await create({ name: 'Notes' }, async () => ({
    refused: 'unavailable',
    message: 'The workspace could not be created. Try again.',
  }));
  assert.equal(unavailable.answer.next, CREATE_UNKNOWN_NEXT);
  assert.equal(unavailable.answer.saved, undefined);
});

test("answers saved: 'unknown' when the realm call threw or the call ran out of time", async () => {
  let { result, answer } = await create({ name: 'Notes' }, async () => {
    throw new Error('the connection dropped');
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(answer, { saved: 'unknown', next: CREATE_UNKNOWN_NEXT });
  assert.deepEqual(answerOf(createWorkspaceTool.timedOut!({})), {
    saved: 'unknown',
    next: CREATE_UNKNOWN_NEXT,
  });
});
