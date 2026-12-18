// The server's own tools. Each names the scope it needs where it is defined
// (`McpTool.scope`, ADR 021 §1.3), and reaches Boxel only through the
// `RealmAccess` it is handed (ADR 057 §1.1).

import { checkTool } from './tools/check.ts';
import { fetchTool } from './tools/fetch.ts';
import { listWorkspacesTool } from './tools/list-workspaces.ts';
import { readCardTool } from './tools/read-card.ts';
import { searchCardsTool } from './tools/search-cards.ts';
import { searchTool } from './tools/search.ts';
import type { McpTool } from './types.ts';

export const MCP_TOOLS: readonly McpTool[] = [
  listWorkspacesTool,
  searchCardsTool,
  searchTool,
  readCardTool,
  fetchTool,
  checkTool,
];
