// `boxel_list_workspaces` with a fake `RealmAccess`: its definition, the
// shape of its answer, and how it passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { NO_DOCS } from '../src/docs.ts';
import {
  realmAccessWith,
  type RealmAccess,
  type RealmRefusal,
  type WorkspaceList,
} from '../src/realm-access.ts';
import {
  LIST_WORKSPACES_TOOL_NAME,
  listWorkspacesTool,
} from '../src/tools/list-workspaces.ts';
import { MCP_TOOLS } from '../src/tools.ts';

const READER: McpCaller = { scopes: ['boxel:read'] };

const LIST: WorkspaceList = {
  workspaces: [
    {
      url: 'https://boxel.example/u/notes/',
      archived: false,
      permission: 'write',
    },
    {
      url: 'https://boxel.example/u/shared/',
      archived: true,
      permission: 'read',
    },
  ],
};

function answering(
  outcome: WorkspaceList | RealmRefusal,
  seen: { caller?: McpCaller } = {},
): RealmAccess {
  return realmAccessWith({
    async listWorkspaces(_input, caller) {
      seen.caller = caller;
      return outcome;
    },
  });
}

test('is served, needing boxel:read, read-only and honestly annotated', () => {
  assert.ok(MCP_TOOLS.includes(listWorkspacesTool));
  assert.equal(listWorkspacesTool.scope, 'boxel:read');
  let { definition } = listWorkspacesTool;
  assert.equal(definition.name, LIST_WORKSPACES_TOOL_NAME);
  assert.equal(definition.title, 'List workspaces');
  assert.deepEqual(definition.annotations, {
    title: 'List workspaces',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.deepEqual(definition.inputSchema, {
    type: 'object',
    properties: {},
    additionalProperties: false,
  });
  assert.match(definition.description ?? '', /index/);
});

test('answers the workspaces as structured content and as the same text', async () => {
  let seen: { caller?: McpCaller } = {};
  let report: McpCallReport = {};
  let result = await listWorkspacesTool.call({}, READER, report, {
    realmAccess: answering(LIST, seen),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Infinity,
  });
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(result.isError, undefined);
  let whole = { ...LIST, truncated: false };
  assert.deepEqual(result.structuredContent, whole);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(whole) },
  ]);
  assert.deepEqual(report, { truncated: false }, 'the whole list was answered');
});

test('cuts a list over the size limit short, and marks it truncated', async () => {
  let report: McpCallReport = {};
  // Room for the first workspace and the list's own keys, not the second.
  let first = { workspaces: [LIST.workspaces[0]], truncated: true };
  let resultBytes = Buffer.byteLength(JSON.stringify(first), 'utf8');
  let result = await listWorkspacesTool.call({}, READER, report, {
    realmAccess: answering(LIST),
    limits: { ...DEFAULT_LIMITS, resultBytes },
    docs: NO_DOCS,
    deadline: Infinity,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, first);
  assert.deepEqual(report, { truncated: true });
});

test('passes a refusal on as an error result, and reports its code', async () => {
  let refusal: RealmRefusal = {
    refused: 'not-found',
    message: 'this server keeps no workspace list for you',
  };
  let report: McpCallReport = {};
  let result = await listWorkspacesTool.call({}, READER, report, {
    realmAccess: answering(refusal),
    limits: DEFAULT_LIMITS,
    docs: NO_DOCS,
    deadline: Infinity,
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(refusal) },
  ]);
  assert.equal(report.refused, 'not-found');
});
