// `search`: free text across the signed-in user's workspaces, as ChatGPT's
// `search`/`fetch` convention names it, which its deep research and company
// knowledge need. A thin wrapper over `RealmAccess.searchEntries` (ADR 057
// §1.1), with no realms named, so the realm server searches the
// workspaces the user can open through this connection. The text is
// matched as the app's search box matches it: full text (`matches`), or a
// card's or file's title containing it, ranked by how well it matches
// (`_matchRelevance`). Cards, files and specs are all found. Each result is
// the item's URL, its title, whether it is a card or a file, and the link
// that opens it in the Boxel app, both as `structuredContent` and as the
// same JSON in a text item.

import type { McpTool } from '../types.ts';
import { isRealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult } from '../tool-results.ts';
import { entryOf, itemsOf, titleOf } from '../card-results.ts';

export const SEARCH_TOOL_NAME = 'search';

export const MAX_SEARCH_RESULTS = 50;

const TITLE = 'Search';

export const searchTool: McpTool = {
  scope: 'boxel:read',
  replaces: ['entries.search'],
  differs:
    `Matches text, not a card query, across your workspaces, and answers up to ${MAX_SEARCH_RESULTS} cards, specs and files, best match first, each with a link that opens it in the app. ` +
    "It doesn't search the catalog or any realm outside your workspaces. For a card query, or a Spec in the catalog, use `boxel_search_cards`.",
  definition: {
    name: SEARCH_TOOL_NAME,
    title: TITLE,
    description: [
      "Search the user's Boxel workspaces for anything that matches some text: cards, specs, and files such as Markdown documents. Search here to find a file.",
      'Rules:',
      `- Answers at most ${MAX_SEARCH_RESULTS} results, best match first, each with its URL (\`id\`), its title, whether it is a \`card\` or a \`file\` (\`kind\`), and a \`url\` that opens it in the Boxel app.`,
      '- To read a result as it is saved, pass its `id` to `fetch`. For a card as the workspace indexed it, with its computed fields, pass its `id` to `boxel_read_card`.',
      '- `incomplete` is true when a workspace could not be searched. The results of the others still come.',
      '- To find cards by their type or fields, or in a realm that is not a workspace of the user (such as the catalog), use `boxel_search_cards`.',
      '- A card written moments ago may be missing until its workspace has indexed it.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          description: 'The text to search for.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: {
      title: TITLE,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, { realmAccess, limits }) {
    let text = typeof args.query === 'string' ? args.query.trim() : '';
    if (text === '') {
      return refusedResult(
        {
          refused: 'invalid-input',
          message: '`query` must be some text to search for',
        },
        report,
      );
    }
    let outcome = await realmAccess.searchEntries(
      { query: entryQueryFor(text) },
      caller,
    );
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    // Each workspace answers its own best matches, and the realm server
    // joins them workspace by workspace, so the results are ranked here:
    // best first across all of them, a tie keeping that order.
    let results = itemsOf(outcome)
      .sort(
        (a, b) => (b.relevance ?? -Infinity) - (a.relevance ?? -Infinity) || 0,
      )
      .slice(0, MAX_SEARCH_RESULTS)
      .map(({ id, item, kind }) => entryOf(id, titleOf(item, id), kind));
    return boundedResult(
      {
        results,
        ...(outcome.meta?.incomplete === true ? { incomplete: true } : {}),
      },
      'results',
      report,
      limits,
    );
  },
};

// The entry query for the text: what the app's search box sends
// (`host/app/utils/search/query-builder.ts`), full text or a title holding
// the text, over cards and files, best match first, answering each result's
// title alone and no rendering. A card's document is indexed as a file too,
// so that row is left out, as the app leaves it out, and each card is found
// once.
function entryQueryFor(text: string): Record<string, unknown> {
  return {
    filter: {
      every: [
        {
          any: [
            { matches: text },
            { contains: { 'item._title': text } },
            { contains: { 'item.cardTitle': text } },
          ],
        },
        { eq: { 'item._isCardInstanceFile': false } },
      ],
    },
    sort: [{ by: 'item._matchRelevance', direction: 'desc' }],
    page: { number: 0, size: MAX_SEARCH_RESULTS },
    scope: 'all',
    fields: { entry: ['item.cardTitle', 'item.name'] },
  };
}
