// `boxel_read_card`: one card, by its URL, with what a later write sends back
// and what the caller may do to it. A thin wrapper over `RealmAccess.readCard`
// (ADR 057 §1.1), followed by one `checkCapabilities` for `can`: the realm
// decides what the caller may read and what the card holds, and the tool
// passes its answer, or its refusal, on (ADR 057 §1.2). With `afterWrite`,
// the write it names is checked first (`checkWrites`), so the card is read
// once its write has indexed and the answer says how that went.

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
  type RealmAccess,
} from '../realm-access.ts';
import { cardOf } from '../card-results.ts';
import { resultTextBytes } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';
import { WRITE_CHECK_BUDGET_MS } from '../write-core.ts';
import { checkWrites, type WriteCheck } from '../write-check.ts';

export const READ_CARD_TOOL_NAME = 'boxel_read_card';

// The operations `can` asks about: the ones the connector's write tools
// invoke on a card that exists.
export const CAN_OPERATIONS = ['update', 'delete'] as const;

// How long a read after a write waits for the write's check: the budget for
// reading card data back.
export const AFTER_WRITE_BUDGET_MS = WRITE_CHECK_BUDGET_MS.card;

export const readCardTool: McpTool = {
  scope: 'boxel:read',
  replaces: ['cards.get', 'operations.capabilities'],
  differs:
    'Reads a card by its URL, and answers its `etag` and `contentVersion` for a later write. `can` says whether you may `update` or `delete` that one card, and is advisory; it asks about no other operation. ' +
    "Instead of reading again until a new card indexes, pass the write's writeId as `afterWrite`. A card that failed to index answers its `error` rather than failing.",
  definition: {
    name: READ_CARD_TOOL_NAME,
    title: 'Read a card',
    description: [
      'One card, by its URL, as the workspace indexed it: its `id` (its URL), its `path` in its workspace, its `type` (the definition it adopts from), and its `attributes` and `relationships`, computed fields included.',
      'Rules:',
      '- `etag` and `contentVersion` are the versions of what you read. A write to the card sends one back, and is refused if the card changed since.',
      '- `etag` is left out where the realm gives none, as for a card that reads another workspace.',
      '- `can` lists what you may do to the card now (`update`, `delete`). It is advisory: each call is judged again when it is made.',
      '- A card that failed to index answers its `error` instead of its fields. Read its file with `fetch`, fix it, and read the card again.',
      '- A workspace may reshape what a read of its cards answers. Then `projected` is true, and `card` is the card as the workspace gave it, which may lack any of the members above.',
      '- A card too large for a result is refused `result-too-large`, with its `contentVersion`. Read its `.json` file with `fetch`, a page at a time; to update it, send that `contentVersion`.',
      `- After writing the card, pass the writeId the write answered as \`afterWrite\`. The read waits up to ${AFTER_WRITE_BUDGET_MS / 1000} seconds for the write to index, and \`check\` says how it went, as \`boxel_check\` answers it.`,
      "- For a file, or a card's `.json` file as it is saved, use `fetch`.",
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            "The card's URL, as a list, a search or a link gives it. A " +
            '`.json` ending names the same card.',
        },
        afterWrite: {
          type: 'string',
          minLength: 1,
          description:
            "The writeId a write to the card's workspace answered with, to read the card " +
            'once that write has indexed.',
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
    let { url, afterWrite } = args;
    if (typeof url !== 'string' || url === '') {
      return refusedResult(
        { refused: 'invalid-input', message: 'url must be a card URL' },
        report,
      );
    }
    if (
      afterWrite !== undefined &&
      (typeof afterWrite !== 'string' || afterWrite === '')
    ) {
      return refusedResult(
        {
          refused: 'invalid-input',
          message: 'afterWrite must be the writeId a write answered with',
        },
        report,
      );
    }
    let check =
      afterWrite === undefined
        ? undefined
        : await checkOf(url, afterWrite, caller, context);
    return await readCard(url, caller, report, context, check);
  },
};

async function readCard<C extends McpCaller>(
  url: string,
  caller: C,
  report: McpCallReport,
  { realmAccess, limits }: ToolContext<C>,
  check: AfterWriteCheck | undefined,
): Promise<CallToolResult> {
  let checked = check ? { check } : {};
  let read = await realmAccess.readCard({ url }, caller);
  if (isRealmRefusal(read)) {
    return refusedResult(read, report);
  }
  if (isCardError(read)) {
    return boundedCardAnswer(
      {
        id: cardURLOf(read, url),
        error: read.cardError,
        next:
          'This card failed to index. Read its stored file with `fetch`, ' +
          'fix what the error names, and read the card again.',
        ...checked,
      },
      report,
      limits,
    );
  }
  if (read.file) {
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
  let resource = Array.isArray(read.document.data)
    ? undefined
    : (read.document.data ?? undefined);
  let card = resource && !read.projected ? cardOf(resource) : undefined;
  if (!resource || !card) {
    // A card the workspace's `read` operation reshaped, which may lack any
    // member an ordinary card has: answered as the realm gave it (ADR 057
    // §1.2), and named by its URL.
    let id = cardURLOf(read, url);
    // Asked in the realm that answered, never one the reshaped document
    // names.
    let can = await canOf(realmAccess, caller, read.realm, id);
    return boundedCardAnswer(
      {
        id,
        ...(read.projected ? { projected: true } : {}),
        card: read.document.data ?? null,
        ...(read.etag !== undefined ? { etag: read.etag } : {}),
        ...(can ? { can } : {}),
        ...checked,
      },
      report,
      limits,
    );
  }
  let contentVersion = resource.meta?.version;
  let realm = resource.meta?.realmURL;
  let can = await canOf(
    realmAccess,
    caller,
    read.realm ?? (typeof realm === 'string' ? realm : undefined),
    card.id,
  );
  return boundedCardAnswer(
    {
      ...card,
      ...(read.etag !== undefined ? { etag: read.etag } : {}),
      ...(typeof contentVersion === 'string' ? { contentVersion } : {}),
      ...(can ? { can } : {}),
      ...checked,
    },
    report,
    limits,
  );
}

// What a read after a write says of the write: its check as `boxel_check`
// answers it, or, where it couldn't be checked, only what to do next.
type AfterWriteCheck = WriteCheck | { next: string };

// The check of the write `writeId` names, within the read's budget. The write
// is looked for in the workspace that holds the card, which the realm finds
// from the card's URL, so the connector keeps nothing between calls (ADR 057
// §1.8). A check the realm refuses still leaves the read to answer: the check
// says only why it is missing.
async function checkOf<C extends McpCaller>(
  url: string,
  writeId: string,
  caller: C,
  { realmAccess }: ToolContext<C>,
): Promise<AfterWriteCheck> {
  let check = await checkWrites(
    realmAccess,
    caller,
    { workspace: url, writeIds: [writeId] },
    { budgetMs: AFTER_WRITE_BUDGET_MS },
  );
  if (isRealmRefusal(check)) {
    return {
      next: `The write couldn't be checked (${check.message}). Call \`boxel_check\` with the card's workspace and this writeId to try again.`,
    };
  }
  return check;
}

// A card's answer, or its error, within the size limit. A check whose
// findings would take it over keeps its result and leaves the findings to
// `boxel_check`, which cuts them to fit, with `truncated` set on the check and
// on the call's report. The card itself is never cut: one still too large is
// refused `result-too-large` here, pointing at its file, which `fetch` reads
// in pages, since the handler's own refusal asks for a narrower query or fewer
// fields, which this tool doesn't take. The refusal keeps the card's
// `contentVersion`, so a model can still update a card it can't read whole. The
// limit is the connector's, so this
// is not a decision the realm makes (ADR 057 §1.2, §1.5).
function boundedCardAnswer(
  value: Record<string, unknown> & { check?: AfterWriteCheck },
  report: McpCallReport,
  { resultBytes }: { resultBytes: number },
): CallToolResult {
  let { check } = value;
  let result = toolResult(value);
  if (
    check &&
    'errors' in check &&
    check.errors &&
    resultTextBytes(result) > resultBytes
  ) {
    let { errors: _errors, ...rest } = check;
    report.truncated = true;
    result = toolResult({
      ...value,
      check: {
        ...rest,
        truncated: true,
        next: `${rest.next} The errors didn't fit beside the card: call \`boxel_check\` with the card's workspace and this writeId to list them.`,
      },
    });
  }
  if (resultTextBytes(result) > resultBytes) {
    report.refused = 'result-too-large';
    let { contentVersion } = value;
    return {
      isError: true,
      ...toolResult({
        refused: 'result-too-large',
        message: `The card was larger than the connector's limit of ${resultBytes} bytes.`,
        next: `Read its file with \`fetch\` (id \`${value.id}.json\`) a page at a time. To update it, send this \`contentVersion\`.`,
        ...(contentVersion !== undefined ? { contentVersion } : {}),
      }),
    };
  }
  return result;
}

// The card's URL, as the realm that answered names it and as a read that
// indexed answers it, with no `.json`: the resolved URL the access gives,
// else the one the call sent.
function cardURLOf(read: { url?: string }, url: string): string {
  return (read.url ?? url).replace(/\.json$/, '');
}

// What the caller may do to the card, from one capability check in its
// workspace. Advisory: left out where the check is refused or not served, so
// the read is never lost to it.
async function canOf<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  realm: string | undefined,
  target: string,
): Promise<string[] | undefined> {
  if (realm === undefined) {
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
