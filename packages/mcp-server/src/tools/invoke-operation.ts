// `boxel_invoke_operation`: runs one card operation, by its name, on one
// card, or on a card type for an operation that has no card to run on yet (a
// create, a saved search). A thin wrapper over `RealmAccess.runOperations`
// (ADR 057 §1.1) with one `invoke` entry: the realm decides whether the
// operation exists, whether the caller may run it, and runs it, and the tool
// passes its answer, or its refusal, on (ADR 057 §1.2).
//
// Before it sends the batch, the tool reads the target's definition to learn
// the operation's base, which says whether the batch is a read (`QUERY`,
// answered as it came back) or needs the realm's write authority (`POST`),
// and whether it writes, in which case it goes through the write core (ADR
// 070 §1.1). Where the definition can't be read (a policy-only caller), a
// built-in name keeps its own kind, and any other name is sent as a write,
// which the realm judges as it judges any. Where the card itself can't be
// read, as a policy that grants an operation without `read` leaves it, the
// batch is sent on the card's URL and the realm says which workspace ran it.
// A declared `query`, a saved search, never runs in a batch, so it goes
// through `RealmAccess.searchEntries` by its name instead, as the app runs
// one, and answers its cards.
//
// An operation can append, so a retry can write twice: the tool says so and
// is not annotated idempotent (ADR 070 §1.7). A `callApi` is refused by the
// realm for every call through `/mcp`, since it spends stored credentials no
// OAuth scope covers.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpCaller, McpTool, ToolContext } from '../types.ts';
import {
  isCardError,
  isRealmRefusal,
  type OperationsResults,
  type RealmAccess,
  type RealmRefusal,
  type TypeRef,
} from '../realm-access.ts';
import { cardOf, itemsOf, type ToolCard } from '../card-results.ts';
import { searchMarksOf } from './search-cards.ts';
import { isHttpURL } from '../paths.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import { boundedResult, longestFitting } from '../limits.ts';
import {
  droppedFieldsOf,
  saveThenCheck,
  writeTimedOut,
  type SaveAnswer,
  type SavedFile,
  writeURLRefusal,
} from '../write-core.ts';

export const INVOKE_OPERATION_TOOL_NAME = 'boxel_invoke_operation';

const TITLE = 'Run a card operation';

export const RETRY_WARNING =
  'Not safe to retry. If the answer was lost, read the target before running it again.';

// What each base needs, as the realm reads it (`requiredAccess` and `isWrite`
// in the realm's card operations): `read` travels as a `QUERY`; `write` as a
// `POST`; and `writes` marks a base that changes stored files, whose answer
// goes through the write core. A revert writes no entry the batch stages but
// commits files of its own under the batch's id, so it is checked as a write.
type Kind = { access: 'read' | 'write'; writes: boolean };

const READ: Kind = { access: 'read', writes: false };
const WRITE: Kind = { access: 'write', writes: true };
// The kind of an operation whose base isn't known: sent as a write, so the
// realm judges it at write, and counted as saving only what the realm says
// it saved.
const UNKNOWN: Kind = { access: 'write', writes: true };
const WRITE_ACCESS_ONLY: Kind = { access: 'write', writes: false };

export const BASE_KINDS: Readonly<Record<string, Kind>> = {
  read: READ,
  readSource: READ,
  query: READ,
  explain: READ,
  validate: READ,
  create: WRITE,
  update: WRITE,
  delete: WRITE,
  transform: WRITE,
  appendContainsMany: WRITE,
  appendLine: WRITE,
  revertHistory: WRITE,
  callApi: WRITE_ACCESS_ONLY,
  readHistory: WRITE_ACCESS_ONLY,
  readAtRevision: WRITE_ACCESS_ONLY,
  dryRunRevert: WRITE_ACCESS_ONLY,
};

// What the tool learned about the target before sending the batch.
interface Target {
  // The URL the batch is sent on: the workspace's, or, for a card the caller
  // can't read, the card's own, in whichever workspace holds it.
  workspace: string;
  // The card couldn't be read, so nothing is known of it but its URL.
  unread?: true;
  // The card or file's URL; absent for a type target.
  href?: string;
  // The type a type target names, which the entry names in
  // `data.meta.adoptsFrom`.
  type?: TypeRef;
  // The type a card target adopts from, where the card could be read, which
  // the built-in `update`'s patch names in `meta.adoptsFrom`.
  cardType?: TypeRef;
  // The operations the target's type declares, by name with their base,
  // where its definition could be read.
  definition?: { declared: Record<string, string> };
  // The kind of a file target, known from the read even with no definition.
  file?: true;
}

export const invokeOperationTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['operations.invoke'],
  differs:
    'Runs one operation on a card (`card`) or on a type (`type` with `workspace`), with its params in `payload`; `boxel_card_schema` lists them. ' +
    'Operations that send a request to a service outside Boxel are refused `forbidden`. ' +
    'Not safe to retry: read the target before running it again.',
  definition: {
    name: INVOKE_OPERATION_TOOL_NAME,
    title: TITLE,
    description: [
      "Runs one of a card's operations, by its name: an action the card's type declares (such as `addComment` or `archive`), or a built-in one every card has (`read`, `update`, `delete`, …).",
      'Rules:',
      "- Name the target with `card` (its URL), or, for an operation that runs on a type rather than a card (a create, a saved search), with `type` (`{ module, name }`, as a card's `type` gives it) and `workspace`.",
      "- `payload` holds a declared operation's params by name. `boxel_card_schema` lists a type's operations with their params. The built-in `update` and `create` take the card's `{ attributes, relationships }` instead, as a card's document gives them.",
      '- A saved search (an operation built on `query`) answers its `cards` and `total`, as `boxel_search_cards` does. Another operation that only reads answers its `result`; a long list of rows is cut to fit, with `truncated` and the ids `cut`. One that writes answers what was `saved` (and `deleted`, and any other `result` it gave), how its check went (`checks`), its `writeId` and what to do `next`, as the other write tools do.',
      "- Refused `not-found` for a name the target doesn't have: `next` lists the operations you may run on it.",
      '- Operations that send a request to a service outside Boxel are refused `forbidden`: no tool runs them.',
      `- ${RETRY_WARNING} An operation can append, so running it twice can write twice.`,
      '- Read `boxel_docs` topic `boxel-mcp` before the first write.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        card: {
          type: 'string',
          description:
            'The URL of the card (or file) the operation runs on, as a list, a search or a link gives it.',
        },
        type: {
          type: 'object',
          properties: {
            module: { type: 'string' },
            name: { type: 'string' },
          },
          required: ['module', 'name'],
          additionalProperties: false,
          description:
            'The card type the operation runs on, for one with no card to run on yet. Needs `workspace`.',
        },
        workspace: {
          type: 'string',
          description:
            'The URL of the workspace a `type` operation runs in, as `boxel_list_workspaces` gives it.',
        },
        name: {
          type: 'string',
          description: "The operation's name.",
        },
        payload: {
          type: 'object',
          description:
            "A declared operation's params, by name; for the built-in `update` or `create`, the card's `{ attributes, relationships }`.",
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: {
      title: TITLE,
      readOnlyHint: false,
      // An operation can delete or overwrite a card.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    let { realmAccess } = context;
    let target = await targetOf(realmAccess, caller, input);
    if (isRealmRefusal(target)) {
      return refusedResult(target, report);
    }
    let on = target.type ?? target.cardType;
    if (target.definition?.declared[input.name] === 'query' && on) {
      return await savedSearch(context, caller, report, target, on, input);
    }
    let kind = kindOf(target, input.name);
    let body = {
      'boxel:operations': [entryOf(target, input.name, input.payload)],
    };
    let send = async (
      mode: 'read' | 'write',
      writeId: string,
    ): Promise<OperationsResults | RealmRefusal> => {
      let outcome = await realmAccess.runOperations(
        { realm: target.workspace, mode, body, writeId },
        caller,
      );
      return isRealmRefusal(outcome) ? withAvailable(outcome, target) : outcome;
    };
    if (!kind.writes) {
      // A batch that writes nothing still carries an id, which the route
      // requires; it names no write, so no check is made by it.
      let answered = await send(kind.access, crypto.randomUUID());
      if (isRealmRefusal(answered)) {
        return refusedResult(answered, report);
      }
      return readResult(answered['atomic:results'][0] ?? null, report, context);
    }
    let refused = target.href
      ? writeURLRefusal(
          target.href,
          target.unread ? undefined : target.workspace,
        )
      : undefined;
    if (refused) {
      return refusedResult(refused, report);
    }
    return writeThrough(
      context,
      caller,
      report,
      target,
      input.name,
      (writeId) => send('write', writeId),
    );
  },
  // An operation that writes may have landed; one that hadn't been sent
  // wrote nothing (ADR 070 §1.5).
  timedOut: writeTimedOut,
};

interface Input {
  card?: string;
  type?: TypeRef;
  workspace?: string;
  name: string;
  payload?: Record<string, unknown>;
}

function inputOf(args: Record<string, unknown>): Input | RealmRefusal {
  let { card, type, workspace, name, payload, ...rest } = args;
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof name !== 'string' || name.trim() === '') {
    return invalid("`name` must be the operation's name.");
  }
  if (
    payload !== undefined &&
    (typeof payload !== 'object' || payload === null || Array.isArray(payload))
  ) {
    return invalid("`payload` must be an object of the operation's params.");
  }
  if ((card === undefined) === (type === undefined)) {
    return invalid(
      'Name the target with `card` (its URL) or with `type` and `workspace`, not both.',
    );
  }
  let common = {
    name: name.trim(),
    ...(payload ? { payload: payload as Record<string, unknown> } : {}),
  };
  if (card !== undefined) {
    if (typeof card !== 'string' || !isHttpURL(card)) {
      return invalid("`card` must be the card's URL.");
    }
    if (workspace !== undefined) {
      return invalid(
        "`workspace` goes with `type`; a card's workspace is the one holding it.",
      );
    }
    return { ...common, card };
  }
  let ref = type as { module?: unknown; name?: unknown } | null;
  if (
    typeof ref !== 'object' ||
    ref === null ||
    typeof ref.module !== 'string' ||
    ref.module === '' ||
    typeof ref.name !== 'string' ||
    ref.name === ''
  ) {
    return invalid(
      "`type` must be `{ module, name }`, as a card's `type` gives it.",
    );
  }
  if (typeof workspace !== 'string' || !isHttpURL(workspace)) {
    return invalid(
      '`workspace` must be the URL of the workspace the operation runs in.',
    );
  }
  return {
    ...common,
    type: { module: ref.module, name: ref.name },
    workspace: workspace.endsWith('/') ? workspace : `${workspace}/`,
  };
}

// The target, with its workspace and, where they can be read, its type's
// operations. A card is read for its workspace and type. A policy can grant
// an operation on a card without its `read`, so a card the read refuses
// (`forbidden`, or `not-found` as a policy answers a caller it denies) is
// still sent the batch, on its own URL, as the HTTP route would be, and the
// realm decides (ADR 057 §1.2).
async function targetOf<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  input: Input,
): Promise<Target | RealmRefusal> {
  if (input.type) {
    let definition = await definitionOf(realmAccess, caller, input.type);
    if (isRealmRefusal(definition)) {
      return definition;
    }
    return { workspace: input.workspace!, type: input.type, definition };
  }
  let read = await realmAccess.readCard({ url: input.card! }, caller);
  if (isRealmRefusal(read)) {
    if (read.refused !== 'forbidden' && read.refused !== 'not-found') {
      return read;
    }
    let href = input.card!.replace(/\.json$/, '');
    return { workspace: href, href, unread: true };
  }
  if (read.realm === undefined) {
    return {
      refused: 'not-found',
      message: `No workspace on this server holds ${input.card}.`,
    };
  }
  let href = read.url ?? input.card!.replace(/\.json$/, '');
  if (isCardError(read) || read.projected) {
    // No type to read: the batch is judged by the realm.
    return { workspace: read.realm, href };
  }
  if (read.file) {
    return { workspace: read.realm, href, file: true };
  }
  let data = read.document.data;
  let type =
    data && !Array.isArray(data)
      ? cardOf({ ...data, id: href })?.type
      : undefined;
  let definition = type
    ? await definitionOf(realmAccess, caller, type)
    : undefined;
  if (isRealmRefusal(definition)) {
    return definition;
  }
  return {
    workspace: read.realm,
    href,
    ...(type ? { cardType: type, definition } : {}),
  };
}

async function definitionOf<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  type: TypeRef,
): Promise<Target['definition'] | RealmRefusal> {
  let read = await realmAccess.readDefinition(type, caller);
  // A definition the realm can't produce just now is told as it is, so the
  // model calls again rather than having the operation sent as a write.
  if (isRealmRefusal(read) && read.refused === 'unavailable') {
    return read;
  }
  if (isRealmRefusal(read) || !read.data || Array.isArray(read.data)) {
    return undefined;
  }
  let { operations } = read.data.attributes ?? {};
  let declared: Record<string, string> = {};
  if (Array.isArray(operations)) {
    for (let operation of operations) {
      let { name, base } = (operation ?? {}) as Record<string, unknown>;
      if (typeof name === 'string' && typeof base === 'string') {
        declared[name] = base;
      }
    }
  }
  return { declared };
}

// What the operation needs, from its base: a declared one's, or the
// built-in's of the same name. Where neither is known (the definition
// couldn't be read, or names nothing by that name), it is sent as a write, so
// the realm judges it at write and the answer says what may have been saved.
function kindOf(target: Target, name: string): Kind {
  return BASE_KINDS[baseOf(target, name)] ?? UNKNOWN;
}

// A declared operation's base, or the name itself: a built-in's, or one the
// definition couldn't say.
function baseOf(target: Target, name: string): string {
  return target.definition ? (target.definition.declared[name] ?? name) : name;
}

// A saved search, a declared `query`, which the realm never runs in a batch.
// It is run by its name through the search route, on the type that declares
// it, in the target's workspace, as the app runs one, and answered with its
// cards as `boxel_search_cards` answers them. The realm resolves the
// declaration and fills it with the params; a query has no card to run on.
async function savedSearch<C extends McpCaller>(
  { realmAccess, limits }: ToolContext<C>,
  caller: C,
  report: Parameters<McpTool['call']>[2],
  target: Target,
  on: TypeRef,
  input: Input,
): Promise<CallToolResult> {
  let outcome = await realmAccess.searchEntries(
    {
      query: {
        operation: input.name,
        on,
        ...(input.payload ? { params: input.payload } : {}),
        fields: { entry: ['item'] },
      },
      realms: [target.workspace],
    },
    caller,
  );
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
}

function entryOf(
  target: Target,
  name: string,
  payload: Record<string, unknown> | undefined,
): Record<string, unknown> {
  let data: Record<string, unknown> | undefined = payload
    ? { ...payload }
    : undefined;
  let meta =
    typeof data?.meta === 'object' && data.meta !== null
      ? (data.meta as Record<string, unknown>)
      : {};
  if (target.type) {
    data = { ...data, meta: { ...meta, adoptsFrom: target.type } };
  } else if (
    data &&
    name === 'update' &&
    !target.definition?.declared.update &&
    target.cardType
  ) {
    // The built-in `update` takes a card document, which names the card's
    // type; a payload that names one of its own keeps it.
    data = { ...data, meta: { adoptsFrom: target.cardType, ...meta } };
  }
  return {
    op: 'invoke',
    'boxel:name': name,
    ...(target.href ? { href: target.href } : {}),
    ...(data ? { data } : {}),
  };
}

// A read's answer: the entry's result as the realm answered it, with a
// list of rows (`data`) cut to fit the size limit, each row cut named by its
// id, since a declared query's page size isn't the model's to shrink.
function readResult(
  result: unknown,
  report: Parameters<McpTool['call']>[2],
  { limits }: Pick<ToolContext<McpCaller>, 'limits'>,
): CallToolResult {
  let { data, ...rest } = (result ?? {}) as { data?: unknown };
  if (!Array.isArray(data)) {
    return toolResult({ result });
  }
  let rows: unknown[] = data;
  let bounded = (count: number) => ({
    result: { ...rest, data: rows.slice(0, count) },
    ...(count < rows.length
      ? {
          truncated: true,
          cut: rows.slice(count).map((row) => {
            let id = (row as { id?: unknown } | null)?.id;
            return typeof id === 'string' ? id : '(a row with no id)';
          }),
        }
      : {}),
  });
  let count = longestFitting(
    rows.length,
    (count) =>
      Buffer.byteLength(JSON.stringify(bounded(count)), 'utf8') <=
      limits.resultBytes,
  );
  report.truncated = count < rows.length;
  return toolResult(bounded(count));
}

// A batch that writes, through the write core, in the workspace the realm
// says ran it: what the realm says it saved is what the answer lists, each
// file by its path in the workspace with the version a later write names;
// what it deleted is listed in `deleted`; and any other answer, such as one
// an `output` projected, is passed on as `result`.
function writeThrough<C extends McpCaller>(
  context: ToolContext<C>,
  caller: C,
  report: Parameters<McpTool['call']>[2],
  target: Target,
  name: string,
  send: (writeId: string) => Promise<OperationsResults | RealmRefusal>,
): Promise<CallToolResult> {
  return saveThenCheck(context, caller, report, {
    workspace: target.workspace,
    kind: 'card',
    files: [],
    async save(writeId) {
      let answered = await send(writeId);
      if (isRealmRefusal(answered)) {
        return answered;
      }
      return writeAnswerOf(answered, target, baseOf(target, name));
    },
  });
}

// What the model is told after a write whose answer doesn't name what it
// saved, where its base isn't known to write.
const MAY_HAVE_SAVED_NEXT =
  "The realm's answer doesn't say what this saved, so it may have saved. Read the target before running it again.";

// The same, for a create that answered no card.
const NAMED_NOTHING_NEXT =
  "Saved, but the realm's answer doesn't name the card. Search the workspace for it before running this again.";

// What the model is told after a revert that changed nothing.
const NOTHING_REVERTED_NEXT =
  'Nothing was reverted; `result.history` says why.';

function writeAnswerOf(
  { 'atomic:results': results, realm: workspace }: OperationsResults,
  target: Target,
  // The operation's base. One not known to write was sent as a write only to
  // be safe, so a card it answers with is counted as saved only where the
  // answer is the realm's receipt of a save.
  base: string,
): SaveAnswer {
  let writes = BASE_KINDS[base]?.writes === true;
  let pathOf = (url: string) =>
    url.startsWith(workspace) ? url.slice(workspace.length) : url;
  // A write answers a file by the id the realm serves it at: a card's
  // without its `.json`, a file's as it is named. Every other write tool
  // names the file it wrote, so a card is named by its `.json` file.
  let fileOf = (id: string) =>
    isFile(target, id) ? pathOf(id) : `${pathOf(id)}.json`;
  let saved: SavedFile[] = [];
  let deleted: string[] = [];
  let others: unknown[] = [];
  // A history operation answers `history`, never a card: a revert names the
  // files it changed, each by its path in the workspace, and one that
  // changed nothing says why in its `kind`.
  let history: Record<string, unknown> | undefined;
  let visit = (result: unknown) => {
    if (Array.isArray(result)) {
      result.forEach(visit);
      return;
    }
    let answered = (result as { history?: unknown } | null)?.history;
    if (answered && typeof answered === 'object') {
      history = answered as Record<string, unknown>;
      let changes = history.kind === 'reverted' ? history.changes : undefined;
      for (let change of Array.isArray(changes) ? changes : []) {
        let { path, action } = (change ?? {}) as {
          path?: unknown;
          action?: unknown;
        };
        if (typeof path === 'string') {
          if (action === 'delete') {
            deleted.push(path);
          } else {
            saved.push({ path });
          }
        }
      }
      others.push(result);
      return;
    }
    let data = (result as { data?: unknown } | null)?.data as
      | { id?: unknown; meta?: { version?: unknown } }
      | null
      | undefined;
    if (data === null && target.href) {
      // A delete answers `null`: nothing is left to describe.
      deleted.push(fileOf(target.href));
      return;
    }
    if (typeof data?.id !== 'string' || (!writes && !isReceipt(result))) {
      others.push(result);
      return;
    }
    let version = data.meta?.version;
    saved.push({
      path: fileOf(data.id),
      ...(typeof version === 'string' ? { contentVersion: version } : {}),
      ...droppedFieldsOf(data.meta),
    });
    // A plain write answers the resource it saved with its id, type and
    // version alone. Anything more is an answer an `output` projected, which
    // is kept as well.
    if (!isReceipt(result)) {
      others.push(result);
    }
  };
  results.forEach(visit);
  // An answer can name nothing it wrote, such as an `output` that projects
  // no id. A base known to write wrote the card it ran on all the same,
  // except a create, which wrote a card its answer didn't name, and a
  // history operation, whose answer says what it changed. Anything else may
  // or may not have saved.
  let named = saved.length > 0 || deleted.length > 0;
  let next: string | undefined;
  if (!named && history) {
    next = NOTHING_REVERTED_NEXT;
  } else if (!named && writes && base !== 'create' && target.href) {
    saved.push({ path: fileOf(target.href) });
  } else if (!named) {
    next = writes ? NAMED_NOTHING_NEXT : MAY_HAVE_SAVED_NEXT;
  }
  return {
    saved,
    workspace,
    ...(next ? { next } : {}),
    more: {
      ...(deleted.length > 0 ? { deleted } : {}),
      ...(others.length > 0
        ? { result: others.length === 1 ? others[0] : others }
        : {}),
    },
  };
}

// Whether an entry's answer is only the receipt of a save: `{ data }` whose
// resource holds its id (or `lid`), type and `meta`, and nothing else, as
// the realm answers a write.
function isReceipt(result: unknown): boolean {
  let keys = Object.keys(result as object);
  if (keys.length !== 1 || keys[0] !== 'data') {
    return false;
  }
  return Object.keys((result as { data: object }).data).every((key) =>
    ['id', 'lid', 'type', 'meta'].includes(key),
  );
}

// Whether a write's id names a file rather than a card: the target's, where
// the read said it is a file. A target the caller couldn't read is known by
// its URL only, so one whose name ends in an extension other than `.json` is
// taken for a file.
function isFile(target: Target, id: string): boolean {
  if (id !== target.href) {
    return false;
  }
  if (target.unread) {
    let name = id.slice(id.lastIndexOf('/') + 1);
    return /\.[^.]+$/.test(name) && !name.endsWith('.json');
  }
  return target.file === true;
}

// A refusal for a name the target doesn't have says which names it does,
// among those the caller may run, where the realm listed them: the HTTP
// route's caller is told the same list, in the refusal's `meta.available`.
// An operation declared on `callApi` is left out, since every call through
// `/mcp` that runs one is refused.
function withAvailable(refusal: RealmRefusal, target: Target): RealmRefusal {
  let { available: listed, ...rest } = refusal;
  let available = listed?.filter(
    (name) => target.definition?.declared[name] !== 'callApi',
  );
  if (rest.reason !== 'unknown-operation' || !available?.length) {
    return rest;
  }
  return {
    ...rest,
    next: `Run one of the operations you may run on it: ${available.join(', ')}.`,
  };
}

function invalid(message: string): RealmRefusal {
  return { refused: 'invalid-input', message };
}
