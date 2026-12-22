// The server's instructions: what an MCP client is told when it connects, in
// its `initialize` answer, and what Claude clients put in the model's context.
// OpenAI advises keeping them within 512 characters and Claude Code cuts them
// at 4,096, so they hold only what the model needs first: what Boxel holds,
// where to start, and the docs to read first. They name only tools the server
// serves, and speak of writing only when a tool that isn't read-only is
// served: a model told it can save cards goes looking for a tool to do it.

export const MCP_INSTRUCTIONS =
  'Boxel workspaces hold cards (.json) and their definitions (.gts). ' +
  'Start with boxel_list_workspaces; boxel_create_workspace makes a new one. ' +
  'Read boxel_docs topic boxel-mcp before the first write; boxel_docs with ' +
  'no input lists ' +
  'the other Boxel skills, and with query finds passages.';

// The most characters the instructions may hold.
export const MCP_INSTRUCTIONS_MAX_CHARACTERS = 512;
