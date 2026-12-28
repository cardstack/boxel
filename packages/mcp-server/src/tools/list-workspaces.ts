// `boxel_list_workspaces`: the workspaces the signed-in user can open with
// this connection. A thin wrapper over `RealmAccess.listWorkspaces` (ADR 057
// §1.1): the realm server decides what the user may open and what the
// connection may do there, and the tool passes its answer, or its refusal,
// on (ADR 057 §1.2).

import type { McpTool } from '../types.ts';
import { isRealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult } from '../tool-results.ts';

export const LIST_WORKSPACES_TOOL_NAME = 'boxel_list_workspaces';

export const listWorkspacesTool: McpTool = {
  scope: 'boxel:read',
  differs:
    "No script call lists workspaces: a script runs in the one workspace the app hands it. Call this first to get each workspace's URL and whether you may write there.",
  definition: {
    name: LIST_WORKSPACES_TOOL_NAME,
    title: 'List workspaces',
    description:
      'The workspaces the signed-in user can open through this connection, ' +
      'in the order of their workspace list. Each has its URL, whether it is ' +
      "archived, and the connection's permission there: `read`, or `write`, " +
      'which includes reading. `truncated` is true when the list was cut ' +
      "short to fit the result's size limit. A workspace's URL ends in `/`, and its index " +
      'card, the card the workspace opens on, is at the URL followed by ' +
      '`index`. Takes no arguments.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: 'List workspaces',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(_args, caller, report, { realmAccess, limits }) {
    let outcome = await realmAccess.listWorkspaces({}, caller);
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    return boundedResult(
      { workspaces: outcome.workspaces },
      'workspaces',
      report,
      limits,
    );
  },
};
