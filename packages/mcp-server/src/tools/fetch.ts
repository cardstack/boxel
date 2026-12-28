// `fetch`: any file in a workspace, by its URL, as it is saved, shaped as
// ChatGPT's search/fetch convention shapes an item (`{ id, title, text, url,
// metadata }`), which deep research and company knowledge require. A thin
// wrapper over `RealmAccess.readFile` (ADR 057 §1.1), as a script's
// `realm.fs.readText` reads: a card's URL names its `.json` file, which is
// answered as saved, and `boxel_read_card` is the card as indexed, as
// `realm.cards.get` is. The realm decides what the caller may read (ADR 057
// §1.2).

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  McpCallReport,
  McpCaller,
  McpTool,
  ToolContext,
} from '../types.ts';
import { isRealmRefusal } from '../realm-access.ts';
import { entryOf, titleOf } from '../card-results.ts';
import { boundedTextResult } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';

export const FETCH_TOOL_NAME = 'fetch';

// What is left of the result's size limit for the rest of the result besides
// the text: the URLs, the title and the metadata.
const RESULT_OVERHEAD_BYTES = 2048;

export const fetchTool: McpTool = {
  scope: 'boxel:read',
  replaces: ['fs.readText', 'fs.exists'],
  differs:
    "Reads any file by its URL as it is saved, a card's `.json` file included, cut to fit a result, with its `etag`. " +
    'A binary file answers its metadata, not its bytes. A file that does not exist is refused `not-found`, which is how to ask whether it exists.',
  definition: {
    name: FETCH_TOOL_NAME,
    title: 'Fetch a file',
    description: [
      "Any file in a workspace, by its URL, as it is saved: a module, a Markdown document, an image, or a card's `.json` file.",
      'Rules:',
      "- A card's URL (`id`, as `search` gives it) reads its `.json` file.",
      "- `text` is the file's text. A binary file, such as an image, has no text, only `metadata`.",
      '- `metadata.etag` is the version of the whole file, which a write to the file sends back, also when the text is only part of it.',
      "- `metadata.truncated` is true when the text was cut to fit the result's size limit. Read on from `metadata.nextOffset`: call again with it as `offset`.",
      "- If a page's `metadata.etag` differs from the page before's, the file changed between them: read it again from `offset` 0.",
      '- `url` opens the file in the Boxel app.',
      '- For a card as the workspace indexed it, with its computed fields, its error and what you may do to it, use `boxel_read_card`.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: "The file's URL, or a card's.",
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description:
            'Where in the file to start reading, in bytes: 0, or the `metadata.nextOffset` of the page before.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Fetch a file',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async call(args, caller, report, context) {
    let { id, offset = 0 } = args;
    if (typeof id !== 'string' || id === '') {
      return refusedResult(
        { refused: 'invalid-input', message: 'id must be a file or card URL' },
        report,
      );
    }
    if (!(Number.isSafeInteger(offset) && (offset as number) >= 0)) {
      return refusedResult(
        {
          refused: 'invalid-input',
          message: 'offset must be a whole number of bytes',
        },
        report,
      );
    }
    return await fetchFile(id, offset as number, caller, report, context);
  },
};

async function fetchFile<C extends McpCaller>(
  id: string,
  offset: number,
  caller: C,
  report: McpCallReport,
  { realmAccess, limits }: ToolContext<C>,
): Promise<CallToolResult> {
  let file = await realmAccess.readFile(
    {
      url: id,
      maxBytes: Math.max(1, limits.resultBytes - RESULT_OVERHEAD_BYTES),
      ...(offset > 0 ? { offset } : {}),
    },
    caller,
  );
  if (isRealmRefusal(file)) {
    return refusedResult(file, report);
  }
  // The URL the read resolved to: a card's URL resolves to its `.json`.
  let url = file.url;
  // A read that took only part of a file the realm recorded no version for
  // carries none, so the version is the content hash from the file's
  // metadata (`computeContentHashFromRanges` and `computeContentHash` agree
  // by design). An index behind the file only costs an edit a
  // `version-conflict`.
  let etag =
    file.version ??
    (file.truncated || offset > 0
      ? await contentHashOf(url, file.size, caller, realmAccess)
      : undefined);
  if (file.encoding === 'base64') {
    // A result carries no bytes of a binary file.
    return toolResult({
      ...entryOf(url, titleOf(undefined, url)),
      text: '',
      metadata: {
        ...(etag !== undefined ? { etag } : {}),
        contentType: file.contentType,
        // A size of 0 is left out: a file's metadata can read 0 for a file
        // that holds bytes, so 0 says nothing the model can rely on.
        ...(file.size ? { size: file.size } : {}),
        binary: true,
      },
    });
  }
  return boundedTextResult(
    {
      ...entryOf(url, titleOf(undefined, url)),
      text: file.content,
      metadata: {
        ...(etag !== undefined ? { etag } : {}),
        contentType: file.contentType,
        ...(file.size ? { size: file.size } : {}),
      },
    },
    'text',
    report,
    limits,
    { alreadyCut: file.truncated === true, offset },
  );
}

// The content hash a file's metadata records, where the realm answers one
// and it was taken of a file as long as the one read (`size`, where the read
// knows it). A file replaced on disk can keep metadata indexed from what it
// was before, and a hash of that is no version of the file now. A recorded
// size of 0 says nothing: metadata the realm measures from the stream it
// hashed reads 0 for a file that holds bytes.
async function contentHashOf<C extends McpCaller>(
  url: string,
  size: number | undefined,
  caller: C,
  realmAccess: ToolContext<C>['realmAccess'],
): Promise<string | undefined> {
  let read = await realmAccess.readCard({ url }, caller);
  if (isRealmRefusal(read) || !('document' in read) || !read.file) {
    return undefined;
  }
  let data = read.document.data;
  let attributes = data && !Array.isArray(data) ? data.attributes : undefined;
  let hash = attributes?.contentHash;
  let indexedSize = attributes?.contentSize;
  if (
    size !== undefined &&
    typeof indexedSize === 'number' &&
    indexedSize > 0 &&
    indexedSize !== size
  ) {
    return undefined;
  }
  return typeof hash === 'string' ? hash : undefined;
}
