// `boxel_list_workspaces` with a fake `RealmAccess`: its definition, the
// shape of its answer, and how it passes a refusal on.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { McpCallReport, McpCaller } from '../src/types.ts';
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
  });
  assert.strictEqual(seen.caller, READER, 'the caller is passed on as it is');
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, LIST);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(LIST) },
  ]);
  assert.deepEqual(report, {}, 'nothing to report of a plain read');
});

test('passes a refusal on as an error result, and reports its code', async () => {
  let refusal: RealmRefusal = {
    refused: 'not-found',
    message: 'this server keeps no workspace list for you',
  };
  let report: McpCallReport = {};
  let result = await listWorkspacesTool.call({}, READER, report, {
    realmAccess: answering(refusal),
  });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, refusal);
  assert.deepEqual(result.content, [
    { type: 'text', text: JSON.stringify(refusal) },
  ]);
  assert.equal(report.refused, 'not-found');
});
