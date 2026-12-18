// `boxel_read_card`: one card, by its URL, with what a later write sends back
// and what the caller may do to it. A thin wrapper over `RealmAccess.readCard`
// (ADR 057 §1.1), followed by one `checkCapabilities` for `can`: the realm
// decides what the caller may read and what the card holds, and the tool
// passes its answer, or its refusal, on (ADR 057 §1.2).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../types.ts';
import {
  isCardError,
  isRealmRefusal,
  type JsonApiResource,
  type RealmAccess,
} from '../realm-access.ts';
import { cardOf } from '../card-results.ts';
import { refusedResult, toolResult } from '../tool-results.ts';

export const READ_CARD_TOOL_NAME = 'boxel_read_card';

// The operations `can` asks about: the ones the connector's write tools
// invoke on a card that exists.
export const CAN_OPERATIONS = ['update', 'delete'] as const;

export const readCardTool: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: READ_CARD_TOOL_NAME,
    title: 'Read a card',
    description:
      'One card, by its URL, as the realm serves it: its `id` (its URL), its ' +
      '`path` in its workspace, its `type` (the definition it adopts from), ' +
      'and its `attributes` and `relationships`, computed fields included. ' +
      '`etag` and `contentVersion` are the two versions of what you read: a ' +
      'write that changes the card sends one of them back, so it is refused ' +
      'if the card changed since. `etag` is left out where the realm gives ' +
      'none, as for a card that reads another workspace. `can` lists what you may do to the card ' +
      'now (`update`, `delete`); it is advisory, since each call is judged ' +
      'again when it is made. A card that failed to index is answered with ' +
      'its `error` instead of its fields: read its stored file with `fetch` ' +
      'to fix it. A card written moments ago may not be readable yet. Use ' +
      '`fetch` for a file that is not a card.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            "The card's URL, as a list, a search or a link gives it. A " +
            '`.json` ending names the same card.',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Read a card',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let { url } = args;
    if (typeof url !== 'string' || url === '') {
      return refusedResult(
        { refused: 'invalid-input', message: 'url must be a card URL' },
        report,
      );
    }
    return await readCard(url, caller, report, context);
  },
};

async function readCard<C extends McpCaller>(
  url: string,
  caller: C,
  report: McpCallReport,
  { realmAccess }: ToolContext<C>,
): Promise<CallToolResult> {
  let read = await realmAccess.readCard({ url }, caller);
  if (isRealmRefusal(read)) {
    return refusedResult(read, report);
  }
  if (isCardError(read)) {
    return toolResult({
      id: url,
      error: read.cardError,
      next:
        'This card failed to index. Read its stored file with `fetch`, fix ' +
        'what the error names, and read the card again.',
    });
  }
  let resource = Array.isArray(read.document.data)
    ? undefined
    : (read.document.data ?? undefined);
  let card =
    resource && resource.type === 'card' ? cardOf(resource) : undefined;
  if (!resource || !card) {
    // The path holds a file, which the realm answers with its metadata.
    return refusedResult(
      {
        refused: 'not-found',
        message: `${url} is a file, not a card`,
        next: 'Read it with `fetch`.',
      },
      report,
    );
  }
  let contentVersion = resource.meta?.version;
  let can = await canOf(realmAccess, caller, resource, card.id);
  return toolResult({
    ...card,
    ...(read.etag !== undefined ? { etag: read.etag } : {}),
    ...(typeof contentVersion === 'string' ? { contentVersion } : {}),
    ...(can ? { can } : {}),
  });
}

// What the caller may do to the card, from one capability check in its
// workspace. Advisory: left out where the check is refused or not served, so
// the read is never lost to it.
async function canOf<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  resource: JsonApiResource,
  target: string,
): Promise<string[] | undefined> {
  let realm = resource.meta?.realmURL;
  if (typeof realm !== 'string') {
    return undefined;
  }
  let answer = await realmAccess.checkCapabilities(
    {
      realm,
      checks: CAN_OPERATIONS.map((operation) => ({ target, operation })),
    },
    caller,
  );
  if (isRealmRefusal(answer)) {
    return undefined;
  }
  return answer.checks
    .filter(({ allowed }) => allowed)
    .map(({ operation }) => operation);
}
