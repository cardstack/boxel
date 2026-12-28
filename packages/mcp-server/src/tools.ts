// The server's own tools. Each names the scope it needs where it is defined
// (`McpTool.scope`, ADR 021 §1.3), and reaches Boxel only through the
// `RealmAccess` it is handed (ADR 057 §1.1), or, for `boxel_docs`, reads only
// the `docs` it is handed.

import { cardSchemaTool } from './tools/card-schema.ts';
import { docsTool } from './tools/docs.ts';
import { checkTool } from './tools/check.ts';
import { createWorkspaceTool } from './tools/create-workspace.ts';
import { createFilesTool } from './tools/create-files.ts';
import { createCardsTool } from './tools/create-cards.ts';
import { deleteTool } from './tools/delete.ts';
import { editFileTool } from './tools/edit-file.ts';
import { listFilesTool } from './tools/list-files.ts';
import { fetchTool } from './tools/fetch.ts';
import { invokeOperationTool } from './tools/invoke-operation.ts';
import { listWorkspacesTool } from './tools/list-workspaces.ts';
import { readCardTool } from './tools/read-card.ts';
import { searchCardsTool } from './tools/search-cards.ts';
import { searchTool } from './tools/search.ts';
import { uploadFileTool } from './tools/upload-file.ts';
import { updateCardsTool } from './tools/update-cards.ts';
import { viewTool } from './tools/view.ts';
import type { McpTool } from './types.ts';

export const MCP_TOOLS: readonly McpTool[] = [
  listWorkspacesTool,
  listFilesTool,
  searchCardsTool,
  searchTool,
  cardSchemaTool,
  viewTool,
  docsTool,
  readCardTool,
  fetchTool,
  checkTool,
  createWorkspaceTool,
  createFilesTool,
  createCardsTool,
  uploadFileTool,
  editFileTool,
  invokeOperationTool,
  updateCardsTool,
  deleteTool,
];
