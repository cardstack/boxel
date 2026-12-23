// The server's instructions: what an MCP client is told when it connects, in
// its `initialize` answer, and what Claude clients put in the model's context.
// OpenAI advises keeping them within 512 characters and Claude Code cuts them
// at 4,096, so they hold only what the model needs first: what Boxel holds,
// where to start, and the docs to read first.
//
// They are chosen for each connection from the tools it is listed: they name
// only tools it can call, and speak of writing only when one of those isn't
// read-only, since a model told it can save cards goes looking for a tool to
// do it.

import type { Tool } from '@modelcontextprotocol/sdk/types.js';

// For a connection that may only read.
export const MCP_READ_INSTRUCTIONS =
  'Boxel workspaces hold cards (.json) and their definitions (.gts). ' +
  'Start with boxel_list_workspaces. ' +
  'Read boxel_docs topic boxel-mcp first; boxel_docs with no input lists ' +
  'the other Boxel skills, and with query finds passages.';

// For a connection that may write: the write, check and fix loop too.
export const MCP_WRITE_INSTRUCTIONS =
  'Boxel workspaces hold cards (.json) and their definitions (.gts). ' +
  'Start with boxel_list_workspaces; boxel_create_workspace makes one. ' +
  'Read boxel_docs topic boxel-mcp first; boxel_docs with no input lists ' +
  'other skills, and with query finds passages. ' +
  'Each write is saved when its call returns; check it, fix what the ' +
  'check names with exact current text, and check again. The skills show ' +
  'scripts that loop; here, create many files in one call, put every ' +
  'change to one file in one call; ' +
  'never resend a saved write.';

// The instructions for a connection listed `tools`.
export function mcpInstructions(tools: readonly Tool[]): string {
  return tools.some((tool) => tool.annotations?.readOnlyHint !== true)
    ? MCP_WRITE_INSTRUCTIONS
    : MCP_READ_INSTRUCTIONS;
}

// The most characters the instructions may hold.
export const MCP_INSTRUCTIONS_MAX_CHARACTERS = 512;
