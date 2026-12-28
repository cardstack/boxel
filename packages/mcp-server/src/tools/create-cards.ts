// `boxel_create_cards`: new cards in one workspace, all or nothing. A thin
// wrapper over `RealmAccess.runOperations` (ADR 057 §1.1), through the write
// core (`saveThenCheck`, ADR 070): the cards go as one `/_operations` batch of
// creates, each at the path the call names (`boxel:creationPath`) and known
// inside the batch by that path (its `lid`), so the cards of one call link to
// each other by path. What was saved is read from the realm's answer.
//
// A retry is refused `already-exists`, since every card names its path
// (ADR 070 §1.7). The one exception is a caller the realm ACL won't let read
// the workspace, whom a realm policy admits: the realm names the cards such a
// caller creates (`mintIds`), and refuses a batch that names their paths.
// Such a batch writes nothing, so when the realm won't list the workspace to
// the caller either, the tool sends it once more without paths, and answers
// each card's path with the one it asked for. A retry of that
// call creates the cards again, which its description says, and an outcome
// that isn't known says to look for the cards by type, since reading the
// paths the call named won't find them.

import type {
  JsonApiResource,
  OperationsResults,
  Outcome,
  RealmAccess,
  RealmRefusal,
} from '../realm-access.ts';
import { isRealmRefusal } from '../realm-access.ts';
import type { McpCaller, McpTool } from '../types.ts';
import { refusedResult } from '../tool-results.ts';
import {
  droppedFieldsOf,
  saveThenCheck,
  writeTimedOut,
  type SavedFile,
} from '../write-core.ts';

export const CREATE_CARDS_TOOL_NAME = 'boxel_create_cards';

// The most cards one call creates.
export const MAX_CREATED_CARDS = 50;

const TITLE = 'Create cards';

// What the model is told when a send the realm names the cards of may or may
// not have saved them: at paths the call didn't name, so reading those finds
// nothing.
export const MINTED_UNKNOWN_NEXT =
  "The cards may have been saved at paths the workspace chose, not the ones you named. Search for them by type before retrying, and don't create them again unless the user agrees.";

interface CardInput {
  // The card's file in the workspace, ending `.json`.
  file: string;
  type: { module: string; name: string };
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
}

export const createCardsTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['fs.writeText'],
  differs:
    `Creates up to ${MAX_CREATED_CARDS} cards of types that exist in one call, all or nothing, each from its \`path\`, \`type\`, \`attributes\` and \`relationships\` rather than the whole \`.json\` text. ` +
    'Cards in the call link to each other by path, with `{ "lid": "<path>" }`. ' +
    'Some workspaces choose the paths of new cards: each saved card then gives the path you asked for as `requested`.',
  definition: {
    name: CREATE_CARDS_TOOL_NAME,
    title: TITLE,
    description: [
      `Creates new cards in one workspace, up to ${MAX_CREATED_CARDS} in one call, all or nothing: if the workspace refuses one card, none is saved. Send all the cards you mean to create in one call, never one call per card.`,
      'Use it for cards of types that exist. Use `boxel_create_files` for `.gts` and other files, or when a new card type and its cards must be saved together.',
      'Each card names its `path` in the workspace (such as `Person/ada.json`), its `type` (`module` and `name`, as `boxel_card_schema` and `boxel_read_card` give them), and its `attributes` and `relationships`.',
      'Rules:',
      "- Read `boxel_card_schema` for each type first and send only the fields it lists: an attribute or relationship the type doesn't declare isn't saved, and the answer names it under the card's `droppedAttributes` or `droppedRelationships`.",
      '- To link to a card created in the same call, set the relationship\'s `data` to `{ "lid": "<its path>" }`, or for a field of many links, to a list of them. To link to a card that exists, set `links.self` to its URL.',
      '- The answer lists what was `saved`, each card with its `path` and `contentVersion`, apart from how indexing went (`checks`, `errors`, `next`). Never send a saved card again.',
      "- A card at a path that holds one already is refused `already-exists`: if you were retrying, your earlier call saved it. Read it; don't create it again. To change a card that exists, use `boxel_edit_file`.",
      '- Some workspaces choose the paths of the cards you create. Then each saved card gives the path you asked for as `requested`, and calling again creates the cards again: read them before retrying.',
      '- Fix `errors` at most three rounds, then show the user.',
      '- Read `boxel_docs` topic `boxel-mcp` for how writing works.',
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
        cards: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_CREATED_CARDS,
          description: 'The cards to create.',
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                minLength: 1,
                description:
                  "The card's path in the workspace, such as `Person/ada.json`.",
              },
              type: {
                type: 'object',
                description: 'The card type the card adopts from.',
                properties: {
                  module: { type: 'string', minLength: 1 },
                  name: { type: 'string', minLength: 1 },
                },
                required: ['module', 'name'],
                additionalProperties: false,
              },
              attributes: {
                type: 'object',
                description: "The card's field values.",
              },
              relationships: {
                type: 'object',
                description:
                  'Its links to other cards, by field: `{ "data": { "lid": "<path>" } }` for a card in this call, `{ "links": { "self": "<url>" } }` for one that exists, and `{ "data": [{ "lid": "<path>" }, …] }` for a field of many links.',
              },
            },
            required: ['path', 'type'],
            additionalProperties: false,
          },
        },
      },
      required: ['workspace', 'cards'],
      additionalProperties: false,
    },
    annotations: {
      title: TITLE,
      readOnlyHint: false,
      // It only creates: a card at a path that holds one is refused.
      destructiveHint: false,
      // A retry from a caller whose cards the workspace names creates them
      // again (ADR 070 §1.7).
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { workspace, cards } = input;
    let { realmAccess } = context;
    return await saveThenCheck(context, caller, report, {
      workspace,
      kind: 'card',
      unknownNext: () =>
        report.choosesPaths ? MINTED_UNKNOWN_NEXT : undefined,
      files: cards.map((card) => ({
        path: card.file,
        bytes: Buffer.byteLength(
          JSON.stringify(
            { data: resourceOf(card, card.relationships) },
            null,
            2,
          ),
          'utf8',
        ),
      })),
      async save(writeId) {
        let send = (namesPaths: boolean) =>
          realmAccess.runOperations(
            {
              realm: rootOf(workspace),
              mode: 'write',
              body: batchOf(cards, namesPaths),
              writeId,
            },
            caller,
          );
        let named = await send(true);
        if (
          !hiddenRefusal(named) ||
          (await mayRead(realmAccess, caller, workspace))
        ) {
          return savedOf(named, cards, workspace, true);
        }
        // Refused before anything was written, from a caller the realm ACL
        // won't let read the workspace, as the realm refuses a batch that
        // names its cards' paths from a caller whose cards it names itself:
        // `not-found`, since it tells such a caller nothing of what the
        // workspace holds. Sent again without them: refused the same way, the
        // caller may not create these cards at all, and the first refusal
        // says so in the terms of the call they made. Not sent once the call
        // has been answered, as the write core sends nothing then either.
        if (Date.now() >= context.deadline) {
          return named;
        }
        report.choosesPaths = true;
        let minted = await send(false);
        if (hiddenRefusal(minted)) {
          return named;
        }
        return savedOf(minted, cards, workspace, false);
      },
    });
  },
  timedOut: (report) =>
    writeTimedOut(
      report,
      report.choosesPaths ? MINTED_UNKNOWN_NEXT : undefined,
    ),
};

// Each card as one create in the batch. With `namesPaths`, each is created at
// its path and known in the batch by it; without, the realm names it, so it
// is known by its place in the call (`card-0`), the one-segment name a `lid`
// it mints from must be.
function batchOf(
  cards: readonly CardInput[],
  namesPaths: boolean,
): Record<string, unknown> {
  let lids = new Map(
    cards.map((card, index) => [
      card.file,
      namesPaths ? card.file : `card-${index}`,
    ]),
  );
  return {
    'boxel:operations': cards.map((card) => ({
      op: 'invoke',
      'boxel:name': 'create',
      ...(namesPaths
        ? { 'boxel:creationPath': card.file.slice(0, -'.json'.length) }
        : {}),
      data: {
        ...resourceOf(card, linkedBy(card.relationships, lids)),
        lid: lids.get(card.file),
      },
    })),
  };
}

function resourceOf(
  { type, attributes }: CardInput,
  relationships: Record<string, unknown> | undefined,
): JsonApiResource {
  return {
    type: 'card',
    ...(attributes ? { attributes } : {}),
    ...(relationships ? { relationships } : {}),
    meta: { adoptsFrom: type },
  };
}

// The relationships with each link to a card of this call (`data.lid`, its
// path, with or without `.json`) naming that card as the batch knows it. A
// `lid` naming no card of the call is left as written, for the realm to
// refuse. A field of many links sent as a list (`data: [...]`) goes as one
// `field.N` relationship per link, the one way the batch takes a `lid` in
// such a field.
function linkedBy(
  relationships: Record<string, unknown> | undefined,
  lids: ReadonlyMap<string, string>,
): Record<string, unknown> | undefined {
  if (!relationships) {
    return undefined;
  }
  let link = (data: unknown): unknown => {
    if (!isRecord(data) || typeof data.lid !== 'string') {
      return data;
    }
    let lid = lids.get(fileOf(data.lid));
    return lid === undefined ? data : { type: 'card', ...data, lid };
  };
  return Object.fromEntries(
    Object.entries(relationships).flatMap(([field, relationship]) => {
      if (!isRecord(relationship) || relationship.data === undefined) {
        return [[field, relationship]];
      }
      if (Array.isArray(relationship.data)) {
        return relationship.data.map((data, index) => [
          `${field}.${index}`,
          { data: link(data) },
        ]);
      }
      return [[field, { ...relationship, data: link(relationship.data) }]];
    }),
  );
}

// A refusal the realm gives a caller it won't tell why: `not-found` to one
// its ACL won't let read the workspace, `forbidden` to others.
function hiddenRefusal(
  outcome: Outcome<OperationsResults>,
): outcome is RealmRefusal {
  return (
    isRealmRefusal(outcome) &&
    (outcome.refused === 'not-found' || outcome.refused === 'forbidden')
  );
}

// Whether the realm ACL lets the caller read the workspace: the realm names
// the cards it creates only for a caller it doesn't, and keeps its file tree
// to callers it does, refusing anyone else's listing as `not-found` or
// `forbidden`, so listing the workspace's top folder tells the two apart. A
// listing refused for any other reason says nothing, and is read as a caller
// who names their own paths.
async function mayRead<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  workspace: string,
): Promise<boolean> {
  let listing = await realmAccess.listDirectory(
    { url: rootOf(workspace) },
    caller,
  );
  return (
    !isRealmRefusal(listing) ||
    (listing.refused !== 'not-found' && listing.refused !== 'forbidden')
  );
}

// What the batch saved, card by card in the order the call named them. Each
// is at the path the call named, or, where the realm named the card, at the
// path its id gives in the workspace, with the path the call asked for.
function savedOf(
  outcome: Outcome<OperationsResults>,
  cards: readonly CardInput[],
  workspace: string,
  namesPaths: boolean,
): Outcome<SavedFile[]> {
  if (isRealmRefusal(outcome)) {
    return outcome;
  }
  let root = rootOf(workspace);
  return outcome['atomic:results'].map((result, index) => {
    // Each result is the card's resource identity, under `data`.
    let data = isRecord(result) && isRecord(result.data) ? result.data : {};
    let { id, meta } = data;
    let version = isRecord(meta) ? meta.version : undefined;
    let requested = cards[index].file;
    let path =
      !namesPaths && typeof id === 'string' && id.startsWith(root)
        ? `${id
            .slice(root.length)
            .split('/')
            .map((segment) => decodeURIComponent(segment))
            .join('/')}.json`
        : requested;
    return {
      path,
      ...(typeof version === 'string' ? { contentVersion: version } : {}),
      ...(namesPaths ? {} : { requested }),
      ...droppedFieldsOf(meta),
    };
  });
}

// The workspace's URL, ending in `/`.
function rootOf(workspace: string): string {
  let root = new URL(workspace);
  root.search = '';
  root.hash = '';
  if (!root.pathname.endsWith('/')) {
    root.pathname = `${root.pathname}/`;
  }
  return root.href;
}

function fileOf(path: string): string {
  return path.endsWith('.json') ? path : `${path}.json`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inputOf(
  args: Record<string, unknown>,
): { workspace: string; cards: CardInput[] } | RealmRefusal {
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  let { workspace, cards, ...rest } = args;
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace.length === 0) {
    return invalid('workspace must be the URL of the workspace to write to.');
  }
  if (
    !Array.isArray(cards) ||
    cards.length === 0 ||
    cards.length > MAX_CREATED_CARDS
  ) {
    return invalid(`cards must hold from 1 to ${MAX_CREATED_CARDS} cards.`);
  }
  let parsed: CardInput[] = [];
  let files = new Set<string>();
  for (let [index, card] of cards.entries()) {
    let at = `cards[${index}]`;
    if (!isRecord(card)) {
      return invalid(`${at} must be an object.`);
    }
    let { path, type, attributes, relationships, ...other } = card;
    if (Object.keys(other).length > 0) {
      return invalid(
        `${at} has unknown members: ${Object.keys(other).join(', ')}.`,
      );
    }
    if (typeof path !== 'string' || path.length === 0) {
      return invalid(
        `${at} must name its path in the workspace, such as \`Person/ada.json\`.`,
      );
    }
    if (
      !isRecord(type) ||
      typeof type.module !== 'string' ||
      type.module.length === 0 ||
      typeof type.name !== 'string' ||
      type.name.length === 0
    ) {
      return invalid(
        `${at}.type must be the card type's \`module\` and \`name\`.`,
      );
    }
    if (attributes !== undefined && !isRecord(attributes)) {
      return invalid(`${at}.attributes must be an object.`);
    }
    if (relationships !== undefined && !isRecord(relationships)) {
      return invalid(`${at}.relationships must be an object.`);
    }
    let file = fileOf(path);
    if (files.has(file)) {
      return invalid(`${at} names ${file}, as another card does.`);
    }
    files.add(file);
    parsed.push({
      file,
      type: { module: type.module, name: type.name },
      ...(attributes ? { attributes } : {}),
      ...(relationships ? { relationships } : {}),
    });
  }
  return { workspace, cards: parsed };
}
