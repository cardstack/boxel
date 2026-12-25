// `boxel_delete`: removes one card or file in a workspace (T16), refused if
// it changed since the model read it, through the write core
// (`saveThenCheck`, ADR 070 §1.1), so the answer says what was removed apart
// from how indexing took it, including cards that used what was removed.
//
// The model may hold either of a card's two versions, as the read tools give
// them: the card's `etag` from `boxel_read_card`, which card `DELETE` checks
// `If-Match` against, or its file's content hash (`contentVersion`, or
// `fetch`'s `metadata.etag`), which source `DELETE` checks. Both routes
// remove a card the same way, the `delete` its type declares included. So
// the tool reads the card at the path once: the card's own `etag` is removed
// with `deleteCard`, its content hash with `deleteFile` on the card's
// `.json`, and every other version with `deleteFile` on the path. The read
// only picks the route; the realm checks the version under the removal's
// write lock and refuses it `version-conflict` when it has moved, so a version that
// went stale since the read is refused either way.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../types.ts';
import {
  isRealmRefusal,
  type CardDocument,
  type RealmRefusal,
} from '../realm-access.ts';
import { refusedResult } from '../tool-results.ts';
import { decodedSegments } from '../paths.ts';
import {
  saveThenCheck,
  writeTargets,
  writeTimedOut,
  type SavedFile,
} from '../write-core.ts';

export const DELETE_TOOL_NAME = 'boxel_delete';

// What the model is told when what it would remove is no longer there, or
// has moved, as it has after a retry whose first attempt landed (W5).
export const DELETE_RETRY_NEXT: Partial<
  Record<RealmRefusal['refused'], string>
> = {
  'not-found':
    "Check the path with `boxel_list_files`. If you were retrying, your earlier attempt removed it; don't delete it again.",
  'version-conflict':
    "It changed since you read it: read it again before deciding to delete it. If you were retrying, your earlier attempt may have removed it; don't delete it again.",
};

interface DeleteInput {
  workspace: string;
  path: string;
  etag: string;
}

export const deleteTool: McpTool = {
  scope: 'boxel:write',
  replaces: ['fs.delete'],
  differs:
    "Removes one card or file a call, by its path. The runner compares a text file with what the script last read; here, you send the `etag` you read (`boxel_read_card`'s `etag` or `contentVersion`, or `fetch`'s `metadata.etag`), and what changed since is refused `version-conflict`. " +
    'The app asks the user before a script deletes; here, delete only what the user asked to remove.',
  definition: {
    name: DELETE_TOOL_NAME,
    title: 'Delete a card or file',
    description: [
      'Removes one card or file from a workspace, such as a card (`Pet/rex`), a card definition (.gts) or an image.',
      'Rules:',
      '- One path per call. The removal is final: there is no undo, so delete only what the user asked to remove.',
      "- `etag` is the version you read: `boxel_read_card`'s `etag` or `contentVersion` for a card, or `fetch`'s `metadata.etag` for any file. What changed since is refused `version-conflict`, and nothing is removed: read it again. When `fetch` gives no `etag`, use `boxel_read_card`'s for a card; for any other file, tell the user to remove it in Boxel.",
      '- The answer says what was removed (`saved[].path`) apart from `checks`: how indexing went, including cards that used a definition you removed. Follow `next`; fix `errors` at most three rounds, then show the user.',
      '- A card type may define its own delete, such as marking the card withdrawn, which keeps the card: read the card again to see.',
      '- Safe to retry: a retry after the removal landed is refused `version-conflict` or `not-found`, and removes nothing more.',
      'Folders and whole workspaces are not removed here. Read `boxel_docs` topic `boxel-mcp` before the first write.',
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
        path: {
          type: 'string',
          minLength: 1,
          description:
            "The card's or file's path in the workspace, such as `Pet/rex`, `person.gts` or `images/logo.png`.",
        },
        etag: {
          type: 'string',
          minLength: 1,
          description:
            "The version you read: `boxel_read_card`'s `etag` or `contentVersion`, or `fetch`'s `metadata.etag`.",
        },
      },
      required: ['workspace', 'path', 'etag'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Delete a card or file',
      readOnlyHint: false,
      destructiveHint: true,
      // A repeat of a landed removal is refused, so it removes nothing more.
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let input = inputOf(args);
    if (isRealmRefusal(input)) {
      return refusedResult(input, report);
    }
    return await deleteOne(input, caller, report, context);
  },
  timedOut: writeTimedOut,
};

async function deleteOne<C extends McpCaller>(
  { workspace, path, etag }: DeleteInput,
  caller: C,
  report: McpCallReport,
  context: ToolContext<C>,
): Promise<CallToolResult> {
  let { realmAccess } = context;
  // The path is checked before the card is read, so nothing is sent for a
  // path no write names.
  let targets = writeTargets(workspace, [{ path }]);
  if (isRealmRefusal(targets)) {
    return refusedResult(targets, report);
  }
  let root = targets.workspace;
  let relative = (url: string | undefined) =>
    url?.startsWith(root)
      ? decodedSegments(url.slice(root.length)).join('/')
      : undefined;
  // Which version of the card at the path the model holds. A read refused
  // `unavailable` is answered as it is, since the removal would be refused
  // `version-conflict` for a version it never checked. Any other refusal (a
  // caller who may write but not read, say), a file, a card that failed to
  // index, or another version leaves the removal to `deleteFile`, which the
  // realm decides.
  let read = await realmAccess.readCard({ url: targets.urls[0] }, caller);
  if (isRealmRefusal(read) && read.refused === 'unavailable') {
    return refusedResult(read, report);
  }
  let cardRead =
    !isRealmRefusal(read) && 'document' in read && !read.file
      ? read
      : undefined;
  // The card's own validator is sent as the realm gave it, quotes included,
  // since card `DELETE` compares quotes.
  let cardEtag =
    cardRead?.etag !== undefined && sameValidator(cardRead.etag, etag)
      ? cardRead.etag
      : undefined;
  // The card's content hash names its `.json`, which `deleteFile` is sent by
  // name: the bare path resolves to a module of the same name first.
  let cardFile: string | undefined;
  if (
    cardEtag === undefined &&
    cardRead &&
    contentVersionOf(cardRead) === etag
  ) {
    let cardPath = relative(cardRead.url);
    let file =
      cardPath === undefined
        ? undefined
        : writeTargets(root, [{ path: `${cardPath}.json` }]);
    if (file && !isRealmRefusal(file)) {
      cardFile = file.urls[0];
    }
  }
  return await saveThenCheck(context, caller, report, {
    workspace: root,
    kind: cardEtag !== undefined ? 'card' : 'source',
    files: [{ path, bytes: 0 }],
    async save(writeId, [target]) {
      let removed: string | undefined;
      if (cardEtag !== undefined) {
        let done = await realmAccess.deleteCard(
          { url: target, ifMatch: cardEtag, writeId },
          caller,
        );
        if (isRealmRefusal(done)) {
          return withRetryNext(done);
        }
        let cardPath = relative(cardRead?.url);
        removed = cardPath === undefined ? undefined : `${cardPath}.json`;
      } else {
        let done = await realmAccess.deleteFile(
          { url: cardFile ?? target, ifMatch: etag, writeId },
          caller,
        );
        if (isRealmRefusal(done)) {
          return withRetryNext(done);
        }
        removed = relative(done.url);
      }
      let saved: SavedFile =
        removed === undefined || removed === path
          ? { path }
          : { path: removed, requested: path };
      return [saved];
    },
  });
}

// A refusal of the removal with what to do next, where the realm says
// nothing more, for the refusals a retry whose first attempt landed meets.
// Not `refusalWithNext`: the write core words the refusal through that
// itself, and would put `UNKNOWN_NEXT` before an `unavailable` one twice.
function withRetryNext(refusal: RealmRefusal): RealmRefusal {
  let next = refusal.next ?? DELETE_RETRY_NEXT[refusal.refused];
  return next ? { ...refusal, next } : refusal;
}

// The content hash of the card's stored file, as `boxel_read_card` gives it
// (`contentVersion`).
function contentVersionOf(read: CardDocument): string | undefined {
  let data = read.document.data;
  let version = data && !Array.isArray(data) ? data.meta?.version : undefined;
  return typeof version === 'string' ? version : undefined;
}

// Whether two validators name the same version, as the realm compares them:
// quotes and a `W/` prefix aside.
function sameValidator(a: string, b: string): boolean {
  let bare = (value: string) =>
    value
      .trim()
      .replace(/^W\//, '')
      .replace(/^"(.*)"$/, '$1');
  return bare(a) === bare(b);
}

function inputOf(args: Record<string, unknown>): DeleteInput | RealmRefusal {
  let { workspace, path, etag, ...rest } = args;
  let invalid = (message: string): RealmRefusal => ({
    refused: 'invalid-input',
    message,
  });
  if (Object.keys(rest).length > 0) {
    return invalid(`Unknown arguments: ${Object.keys(rest).join(', ')}.`);
  }
  if (typeof workspace !== 'string' || workspace === '') {
    return invalid('workspace must be the URL of the workspace.');
  }
  if (typeof path !== 'string' || path === '') {
    return invalid("path must be the card's or file's path in the workspace.");
  }
  if (typeof etag !== 'string' || etag === '') {
    return invalid('etag must be the version you read.');
  }
  // The realm reads `*` as "whatever is there", which would remove the file
  // without checking that it is the one the model read.
  if (etag.split(',').some((token) => token.trim() === '*')) {
    return {
      refused: 'invalid-input',
      message: '`*` is not a version; etag must be the version you read.',
      next: 'Read the card or file, then call the tool again with the etag that read gave.',
    };
  }
  return { workspace, path, etag };
}
