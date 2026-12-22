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

// For a connection that may write.
export const MCP_WRITE_INSTRUCTIONS =
  'Boxel workspaces hold cards (.json) and their definitions (.gts). ' +
  'Start with boxel_list_workspaces; boxel_create_workspace makes a new one. ' +
  'Read boxel_docs topic boxel-mcp before the first write; boxel_docs with ' +
  'no input lists the other Boxel skills, and with query finds passages.';

// The instructions for a connection listed `tools`.
export function mcpInstructions(tools: readonly Tool[]): string {
  return tools.some((tool) => tool.annotations?.readOnlyHint !== true)
    ? MCP_WRITE_INSTRUCTIONS
    : MCP_READ_INSTRUCTIONS;
}

// The most characters the instructions may hold.
export const MCP_INSTRUCTIONS_MAX_CHARACTERS = 512;
