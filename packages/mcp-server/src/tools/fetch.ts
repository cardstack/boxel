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
      '- `metadata.etag` is the version of what you read, which a write to the file sends back.',
      "- `metadata.truncated` is true when the text was cut to fit the result's size limit.",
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
    let { id } = args;
    if (typeof id !== 'string' || id === '') {
      return refusedResult(
        { refused: 'invalid-input', message: 'id must be a file or card URL' },
        report,
      );
    }
    return await fetchFile(id, caller, report, context);
  },
};

async function fetchFile<C extends McpCaller>(
  id: string,
  caller: C,
  report: McpCallReport,
  { realmAccess, limits }: ToolContext<C>,
): Promise<CallToolResult> {
  let file = await realmAccess.readFile(
    {
      url: id,
      maxBytes: Math.max(1, limits.resultBytes - RESULT_OVERHEAD_BYTES),
    },
    caller,
  );
  if (isRealmRefusal(file)) {
    return refusedResult(file, report);
  }
  // The URL the read resolved to: a card's URL resolves to its `.json`.
  let url = file.url;
  if (file.encoding === 'base64') {
    // A result carries no bytes of a binary file. A read cut at the size
    // limit carries no version, so the file's version is its content hash
    // from its metadata (`computeContentHashFromRanges` and
    // `computeContentHash` agree by design).
    let etag = file.version ?? (await contentHashOf(url, caller, realmAccess));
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
        ...(file.version !== undefined ? { etag: file.version } : {}),
        contentType: file.contentType,
        ...(file.size ? { size: file.size } : {}),
      },
    },
    'text',
    report,
    limits,
    file.truncated === true,
  );
}

// The content hash a file's metadata records, where the realm answers one.
async function contentHashOf<C extends McpCaller>(
  url: string,
  caller: C,
  realmAccess: ToolContext<C>['realmAccess'],
): Promise<string | undefined> {
  let read = await realmAccess.readCard({ url }, caller);
  if (isRealmRefusal(read) || !('document' in read) || !read.file) {
    return undefined;
  }
  let data = read.document.data;
  let hash =
    data && !Array.isArray(data) ? data.attributes?.contentHash : undefined;
  return typeof hash === 'string' ? hash : undefined;
}
