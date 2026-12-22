// `boxel_update_cards`: named fields and links on up to 200 cards of one
// workspace, in one batch that lands whole or not at all (T12). Each update
// names the version of the card it was computed from (`contentVersion`), and
// the batch asks the realm to enforce them (`boxel:enforceBaseVersions`): if
// any card has moved, nothing is written and the refusal names every moved
// card with the version it holds now (ADR 070 §1.8).
//
// The realm takes an update only as a patch that names the card's type, which
// the model doesn't send, so the tool first reads every card's type from its
// stored file. A card's type never changes, so the read can't go stale before
// the write. The write is then saved through the write core (`saveThenCheck`,
// ADR 070 §1.1), which checks its indexing within its budget.
//
// A retry after the first attempt landed names versions the cards have moved
// from, so the realm refuses it, and the tool needs no request keys (ADR 070
// §1.7).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../types.ts';
import {
  isRealmRefusal,
  type JsonApiResource,
  type OperationsResults,
  type RealmRefusal,
} from '../realm-access.ts';
import { refusedResult } from '../tool-results.ts';
import {
  saveThenCheck,
  writeTargets,
  writeTimedOut,
  type SavedFile,
} from '../write-core.ts';

export const UPDATE_CARDS_TOOL_NAME = 'boxel_update_cards';

// The most cards one call updates.
export const MAX_UPDATES = 200;

// How many cards' stored files are read at once for their types.
const READS_AT_ONCE = 20;

// What the model is told when a card has moved since it read it.
export const STALE_NEXT =
  'Nothing was written. Re-read the cards in `stale` with `boxel_read_card`, ' +
  'reconcile your changes with what they hold now, and send the whole call ' +
  'again with their new `contentVersion`s. If you were retrying, your earlier ' +
  'attempt may have landed.';

// A relationship as the model sends it: a link to set, or `null` to clear.
type Relationship = { links: { self: string | null } } | null;

export interface CardUpdate {
  // The card's path in the workspace, without `.json`.
  path: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, Relationship>;
  contentVersion: string;
}

interface UpdateCardsInput {
  workspace: string;
  updates: CardUpdate[];
}

export const updateCardsTool: McpTool = {
  scope: 'boxel:write',
  definition: {
    name: UPDATE_CARDS_TOOL_NAME,
    title: 'Update cards',
    description: [
      'Changes named fields and links on existing cards in one workspace: up to 200 cards in one call, saved together or not at all.',
      'Rules:',
      "- Send every update in one call, never one call per card. Put all of one card's changes in one entry.",
      "- Each entry names the card's `path` in the workspace (as `boxel_read_card` gives it, such as `Pet/rex`) and the `contentVersion` you read it at.",
      "- Only the fields you name change. A nested object merges into what the card holds; an array replaces the card's whole array. A card's type can't change.",
      '- Set a link with `{ "links": { "self": "<card URL>" } }`, and clear it with `null`.',
      '- Send a list of links in full, one key per link: `field.0`, `field.1`, and so on. They replace the whole list; `field: null` clears it.',
      '- If any card changed since you read it, nothing is saved, and the answer is refused `version-conflict` with every such card in `stale` and its current `contentVersion`. Re-read those cards, reconcile, and send the call again.',
      "- The answer says what was `saved`, with each card's new `contentVersion`, apart from `checks`: how indexing went, including cards that use these. Follow `next`; fix `errors` at most three rounds, then show the user.",
      '- Safe to retry: a retry after the update was saved is refused `version-conflict`. Read the cards before updating them again.',
      'To create a card, or replace a card file whole, use another tool. Read `boxel_docs` topic `boxel-mcp` before the first write.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          minLength: 1,
          description:
            'The URL of the workspace, as `boxel_list_workspaces` gives it.',
        },
        updates: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_UPDATES,
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                minLength: 1,
                description:
                  "The card's path in the workspace, such as `Pet/rex`. A `.json` ending names the same card.",
              },
              attributes: {
                type: 'object',
                description: 'The fields to change, by name.',
              },
              relationships: {
                type: 'object',
                description:
                  'The links to change, by field name: `{ "links": { "self": "<card URL>" } }` to set, `null` to clear. A list of links goes in full as `field.0`, `field.1`, ….',
              },
              contentVersion: {
                type: 'string',
                minLength: 1,
                description:
                  "The card's version as you read it: `boxel_read_card`'s `contentVersion`, or `saved[].contentVersion` from this tool's last update of the card.",
              },
            },
            required: ['path', 'contentVersion'],
            additionalProperties: false,
          },
          description: 'One entry per card.',
        },
      },
      required: ['workspace', 'updates'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Update cards',
      readOnlyHint: false,
      // It overwrites the fields it names.
      destructiveHint: true,
      // A repeat of a saved update is refused, so it changes nothing more.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    return await updateCards(input, caller, report, context);
  },
  timedOut: writeTimedOut,
};

async function updateCards<C extends McpCaller>(
  { workspace, updates }: UpdateCardsInput,
  caller: C,
  report: McpCallReport,
  context: ToolContext<C>,
): Promise<CallToolResult> {
  let { realmAccess } = context;
  // The paths are checked before the cards are read, so nothing is sent for
  // a path no write names.
  let files = updates.map(({ path }) => ({ path: `${path}.json` }));
  let targets = writeTargets(workspace, files);
  if (isRealmRefusal(targets)) {
    return refusedResult(targets, report);
  }
  // Compared as resolved URLs, so every spelling of one card is caught.
  let seen = new Map<string, number>();
  for (let [index, url] of targets.urls.entries()) {
    let first = seen.get(url);
    if (first !== undefined) {
      return refusedResult(
        {
          refused: 'invalid-input',
          message: `Entries ${first} and ${index} of \`updates\` name the same card, ${updates[index].path}; put all of a card's changes in one entry.`,
          next: 'Nothing was written. Fix the call and send it again.',
        },
        report,
      );
    }
    seen.set(url, index);
  }
  let cardURLs = targets.urls.map((url) => url.slice(0, -'.json'.length));
  let types = await typesOf(context, caller, targets.urls, updates);
  if (isRealmRefusal(types)) {
    return refusedResult(types, report);
  }
  let entries = updates.map((update, index) => ({
    op: 'invoke',
    'boxel:name': 'update',
    href: cardURLs[index],
    data: patchOf(update, types[index]),
  }));
  let pathOf = new Map(
    cardURLs.map((url, index) => [url, updates[index].path]),
  );
  return await saveThenCheck(context, caller, report, {
    workspace: targets.workspace,
    kind: 'card',
    files: files.map(({ path }, index) => ({
      path,
      bytes: Buffer.byteLength(JSON.stringify(entries[index].data), 'utf8'),
    })),
    async save(writeId) {
      let written = await realmAccess.runOperations(
        {
          realm: targets.workspace,
          mode: 'write',
          body: {
            'boxel:enforceBaseVersions': true,
            'boxel:operations': entries,
          },
          writeId,
        },
        caller,
      );
      if (isRealmRefusal(written)) {
        return written.stale
          ? {
              ...written,
              stale: written.stale.map((card) => ({
                path: pathOf.get(card.url) ?? card.url,
                ...card,
              })),
              next: STALE_NEXT,
            }
          : written;
      }
      return savedOf(written, updates);
    },
  });
}

// Each card's type, from its stored `.json` file, in the order the updates
// name them, or the first refusal of a read. The stored file is read rather
// than the card as indexed, so a card that failed to index can still be
// updated, which is often how it is fixed. Nothing is written either way.
async function typesOf<C extends McpCaller>(
  { realmAccess, limits }: ToolContext<C>,
  caller: C,
  fileURLs: readonly string[],
  updates: readonly CardUpdate[],
): Promise<unknown[] | RealmRefusal> {
  let types: unknown[] = [];
  for (let start = 0; start < fileURLs.length; start += READS_AT_ONCE) {
    let reads = await Promise.all(
      fileURLs
        .slice(start, start + READS_AT_ONCE)
        .map((url) =>
          realmAccess.readFile(
            { url, maxBytes: limits.writeBytes.card },
            caller,
          ),
        ),
    );
    for (let [offset, read] of reads.entries()) {
      let { path } = updates[start + offset];
      if (isRealmRefusal(read)) {
        return {
          ...read,
          message: `${path}: ${read.message}`,
          next: read.next ?? 'Nothing was written.',
        };
      }
      let type = read.truncated ? undefined : storedTypeOf(read.content);
      if (type === undefined) {
        return {
          refused: 'invalid-input',
          message: read.truncated
            ? `${path} is larger than a card may be.`
            : `${path} is not a card.`,
          next: 'Nothing was written. Update only cards; edit other files with another tool.',
        };
      }
      types.push(type);
    }
  }
  return types;
}

// The type a card's stored document names, or undefined for a file that is
// not a card document.
function storedTypeOf(content: string): unknown {
  try {
    let { data } = JSON.parse(content) as { data?: JsonApiResource };
    return data?.meta?.adoptsFrom ?? undefined;
  } catch {
    return undefined;
  }
}

// The patch the realm applies: the fields and links the update names, the
// card's own type, and the version it was computed from.
function patchOf(update: CardUpdate, type: unknown): JsonApiResource {
  let relationships = update.relationships
    ? Object.fromEntries(
        Object.entries(update.relationships).map(([field, link]) => [
          field,
          link ?? { links: { self: null } },
        ]),
      )
    : undefined;
  return {
    type: 'card',
    ...(update.attributes ? { attributes: update.attributes } : {}),
    ...(relationships ? { relationships } : {}),
    meta: { adoptsFrom: type, baseVersion: update.contentVersion },
  } as JsonApiResource;
}

// Each card saved, by the path the update named it, with the version it now
// holds, which a later update of it names.
function savedOf(
  written: OperationsResults,
  updates: readonly CardUpdate[],
): SavedFile[] {
  return updates.map(({ path }, index) => {
    let version = (
      written['atomic:results'][index] as {
        data?: { meta?: { version?: unknown } };
      }
    )?.data?.meta?.version;
    return {
      path,
      ...(typeof version === 'string' ? { contentVersion: version } : {}),
    };
  });
}

function inputOf(
  args: Record<string, unknown>,
): UpdateCardsInput | RealmRefusal {
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
    next: 'Nothing was written. Fix the call and send it again.',
  });
  let { workspace, updates, ...rest } = args;
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace.length === 0) {
    return invalid('`workspace` must be the URL of the workspace.');
  }
  if (
    !Array.isArray(updates) ||
    updates.length === 0 ||
    updates.length > MAX_UPDATES
  ) {
    return invalid(`\`updates\` must hold from 1 to ${MAX_UPDATES} entries.`);
  }
  let parsed: CardUpdate[] = [];
  for (let [index, update] of (updates as unknown[]).entries()) {
    let entry = updateOf(update, index);
    if (isRealmRefusal(entry)) {
      return {
        ...entry,
        next: 'Nothing was written. Fix the call and send it again.',
      };
    }
    parsed.push(entry);
  }
  return { workspace, updates: parsed };
}

function updateOf(value: unknown, index: number): CardUpdate | RealmRefusal {
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message: `Entry ${index} of \`updates\`: ${message}`,
  });
  if (!isObject(value)) {
    return invalid('must be an object.');
  }
  let { path, attributes, relationships, contentVersion, ...rest } = value;
  if (Object.keys(rest).length > 0) {
    return invalid(`unknown members: ${Object.keys(rest).join(', ')}.`);
  }
  let cardPath =
    typeof path === 'string' && path.endsWith('.json')
      ? path.slice(0, -'.json'.length)
      : path;
  if (typeof cardPath !== 'string' || cardPath.length === 0) {
    return invalid("`path` must be the card's path in the workspace.");
  }
  if (typeof contentVersion !== 'string' || contentVersion.length === 0) {
    return invalid(
      "`contentVersion` must be the card's version as you read it.",
    );
  }
  if (attributes !== undefined && !isObject(attributes)) {
    return invalid('`attributes` must be an object of fields.');
  }
  if (relationships !== undefined) {
    if (!isObject(relationships)) {
      return invalid('`relationships` must be an object of links.');
    }
    for (let [field, link] of Object.entries(relationships)) {
      if (!isLink(link)) {
        return invalid(
          `relationship ${field} must be \`{ "links": { "self": "<card URL>" } }\` or \`null\`.`,
        );
      }
    }
  }
  if (attributes === undefined && relationships === undefined) {
    return invalid(
      'name at least one field in `attributes` or `relationships`.',
    );
  }
  return {
    path: cardPath,
    ...(attributes ? { attributes } : {}),
    ...(relationships
      ? { relationships: relationships as Record<string, Relationship> }
      : {}),
    contentVersion,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLink(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  if (!isObject(value) || !isObject(value.links)) {
    return false;
  }
  let { self } = value.links;
  return self === null || (typeof self === 'string' && self.length > 0);
}
