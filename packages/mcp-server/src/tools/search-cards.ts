// `boxel_search_cards`: the cards a card query finds, in the workspaces the
// signed-in user can open or in the realms the call names. A thin wrapper
// over `RealmAccess.searchCards` (ADR 057 §1.1): the realm server parses
// and runs the query, and decides which realms the caller may read (any the
// user may read, a public one such as the catalog included), and the tool
// passes its answer, or its refusal, on (ADR 057 §1.2). The page size is the
// connector's own: 50 cards unless the call asks for fewer or more, and at
// most 100, though the server would answer 500, so one page stays within a
// result's size limit (ADR 057 §1.5).

import type { McpTool } from '../types.ts';
import { isRealmRefusal, type RealmRefusal } from '../realm-access.ts';
import { boundedResult } from '../limits.ts';
import { refusedResult } from '../tool-results.ts';
import { cardOf, itemsOf, type ToolCard } from '../card-results.ts';

export const SEARCH_CARDS_TOOL_NAME = 'boxel_search_cards';

export const DEFAULT_CARDS_PAGE_SIZE = 50;
export const MAX_CARDS_PAGE_SIZE = 100;

const TITLE = 'Search cards';

export const searchCardsTool: McpTool = {
  scope: 'boxel:read',
  replaces: ['cards.search', 'entries.search'],
  differs:
    'Takes the same card query, in your workspaces or in the realms you name, the catalog included. ' +
    `A page holds ${DEFAULT_CARDS_PAGE_SIZE} cards unless \`size\` says otherwise, at most ${MAX_CARDS_PAGE_SIZE}, and over several realms each realm's count is in \`realmTotals\`. ` +
    'It finds cards, Specs included: to find a Spec in the catalog, name the catalog in `realms` and filter by the Spec type with `matches`, sorted by `_matchRelevance`. For files, use `search`.',
  definition: {
    name: SEARCH_CARDS_TOOL_NAME,
    title: TITLE,
    description: [
      'Find cards with a card query, when you know the card type or fields you want. It finds cards only: for free text, or to find a file, use `search`.',
      'Rules:',
      '- `query.filter` takes `type` (a card type as `{ module, name }`), `on` with `eq`, `contains` or `range` on fields, and `any`, `every` and `not` to combine filters.',
      '- `query.sort` is a list of `{ by, on?, direction? }`, where `by` is a field name and `direction` is `asc` or `desc`.',
      `- \`query.page\` is \`{ number, size }\`: pages start at 0 and hold ${DEFAULT_CARDS_PAGE_SIZE} cards unless \`size\` says otherwise, up to ${MAX_CARDS_PAGE_SIZE}. \`total\` is how many cards match in all.`,
      "- `realms` lists the realm URLs to search, any the user can read, a public one such as the catalog included. Left out, the user's workspaces are searched.",
      "- With several realms, `sort` and `page` apply within each realm, and the cards come realm by realm: a page holds up to `size` cards from each. `realmTotals` gives each realm's match count. To page through one realm, name it alone.",
      "- `incomplete` is true when a realm could not be searched. The other realms' cards still come.",
      '- `policyScopedRealms` lists realms you see only as much of as their policy shows you, which may be nothing.',
      '- Each card has its URL (`id`), its path in its realm, its card type, and its `attributes` and `relationships`.',
      "- `truncated` is true when the page was cut short to fit the result's size limit, and `cut` lists the URLs of the cards left out: read one with `boxel_read_card`, or ask for a smaller page. A card cut from a page of one is too large for any result: read its `.json` file with `fetch`, which cuts it to fit.",
      '- A card written moments ago may be missing until its workspace has indexed it.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'object',
          description: 'The card query: `filter`, `sort` and `page`.',
          properties: {
            filter: { type: 'object' },
            sort: { type: 'array', items: { type: 'object' } },
            page: {
              type: 'object',
              properties: {
                number: { type: 'integer', minimum: 0 },
                size: {
                  type: 'integer',
                  minimum: 1,
                  maximum: MAX_CARDS_PAGE_SIZE,
                },
              },
              additionalProperties: false,
            },
          },
        },
        realms: {
          type: 'array',
          items: { type: 'string' },
          description:
            "The realm URLs to search. Left out, the user's workspaces.",
        },
      },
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
    let input = searchInputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let outcome = await realmAccess.searchCards(input, caller);
    if (isRealmRefusal(outcome)) {
      return refusedResult(outcome, report);
    }
    let cards: ToolCard[] = itemsOf(outcome).flatMap(({ item }) => {
      let card = item ? cardOf(item) : undefined;
      return card ? [card] : [];
    });
    let meta = outcome.meta ?? {};
    let total = (meta.page as { total?: unknown } | undefined)?.total;
    return boundedResult<'cards', ToolCard>(
      {
        cards,
        total: typeof total === 'number' ? total : cards.length,
        ...searchMarksOf(meta),
      },
      'cards',
      report,
      limits,
      { cutAs: (card) => card.id },
    );
  },
};

// The call's arguments as `searchCards`' input, with the connector's page
// size, or the refusal of arguments that aren't shaped as the tool takes
// them. The query itself is the realm's to parse.
function searchInputOf(
  args: Record<string, unknown>,
):
  | { query: Record<string, unknown>; realms?: readonly string[] }
  | RealmRefusal {
  let { query = {}, realms } = args;
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    return invalid('`query` must be an object');
  }
  if (
    realms !== undefined &&
    (!Array.isArray(realms) ||
      !realms.every((realm) => typeof realm === 'string'))
  ) {
    return invalid('`realms` must be a list of realm URLs');
  }
  let { page = {}, ...rest } = query as Record<string, unknown>;
  if (typeof page !== 'object' || page === null || Array.isArray(page)) {
    return invalid('`query.page` must be an object');
  }
  let { size = DEFAULT_CARDS_PAGE_SIZE, ...pageRest } = page as Record<
    string,
    unknown
  >;
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 1 ||
    size > MAX_CARDS_PAGE_SIZE
  ) {
    return invalid(
      `\`query.page.size\` must be a whole number from 1 to ${MAX_CARDS_PAGE_SIZE}: a page holds at most ${MAX_CARDS_PAGE_SIZE} cards`,
    );
  }
  return {
    query: { ...rest, page: { ...pageRest, size } },
    ...(realms !== undefined ? { realms: realms as string[] } : {}),
  };
}

// What the search says of the realms it covered, as the `_federated-search`
// route answers it in `meta`: each realm's match count, whether a realm
// could not be searched, and the realms whose policy scoped what the caller
// sees. Each is passed on only when the search gives it.
export function searchMarksOf(meta: Record<string, unknown>): {
  realmTotals?: Record<string, number>;
  incomplete?: true;
  policyScopedRealms?: string[];
} {
  let { realmTotals, incomplete, policyScopedRealms } = meta;
  return {
    ...(realmTotals && typeof realmTotals === 'object'
      ? { realmTotals: realmTotals as Record<string, number> }
      : {}),
    ...(incomplete === true ? { incomplete } : {}),
    ...(Array.isArray(policyScopedRealms) && policyScopedRealms.length > 0
      ? { policyScopedRealms: policyScopedRealms as string[] }
      : {}),
  };
}

function invalid(message: string): RealmRefusal {
  return { refused: 'invalid-input', message };
}
