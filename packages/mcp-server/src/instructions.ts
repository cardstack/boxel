// The server's instructions: what an MCP client is told when it connects, in
// its `initialize` answer, and what Claude clients put in the model's context.
// OpenAI advises keeping them within 512 characters and Claude Code cuts them
// at 4,096, so they hold only what the model needs first: what Boxel holds,
// where to start, the docs to read before writing, and the write, check and
// fix loop. They name only tools the server serves.

export const MCP_INSTRUCTIONS =
  'Boxel workspaces hold cards (.json) and their definitions (.gts). ' +
  'Start with boxel_list_workspaces. ' +
  'Before you write, read boxel_docs topic boxel-mcp; boxel_docs with no ' +
  'input lists the other Boxel skills, and with query finds passages. ' +
  'Each write is saved when its call returns; check it, fix what the check ' +
  'names with exact current text, and check again. ' +
  'The skills show scripts that loop; here, send many cards in one batch ' +
  'call; never resend a saved write.';

// The most characters the instructions may hold.
export const MCP_INSTRUCTIONS_MAX_CHARACTERS = 512;
