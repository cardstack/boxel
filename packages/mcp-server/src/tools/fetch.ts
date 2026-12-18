// `fetch`: any card or file, by its URL, as ChatGPT's search/fetch convention
// shapes an item (`{ id, title, text, url, metadata }`), which deep research
// and company knowledge require. A thin wrapper over `RealmAccess.readCard`,
// and over `readFile` where the URL holds a file (ADR 057 §1.1): the card
// read says which the URL names, the file read whether a file is text, and the
// realm decides what the caller may read (ADR 057 §1.2).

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
  type CardError,
  type JsonApiResource,
} from '../realm-access.ts';
import { entryOf, titleOf } from '../card-results.ts';
import { boundedTextResult } from '../limits.ts';
import { refusedResult, toolResult } from '../tool-results.ts';

export const FETCH_TOOL_NAME = 'fetch';

// The media types that are binary whatever their bytes, whose bytes are never
// read: a result carries no bytes of a binary file, and its metadata already
// says what it is. Any other file is read, and the read says whether it is
// text. An SVG image is text.
const BINARY_MEDIA =
  /^(image\/(?!svg\+xml$)|audio\/|video\/|font\/)|^application\/(octet-stream|pdf|zip|gzip|wasm)$/;

// What is left of the result's size limit for the rest of the result besides
// the text: the URLs, the title and the metadata.
const RESULT_OVERHEAD_BYTES = 2048;

export const fetchTool: McpTool = {
  scope: 'boxel:read',
  definition: {
    name: FETCH_TOOL_NAME,
    title: 'Fetch a card or file',
    description:
      'Any card or file in a workspace, by its URL (`id`, as `search` gives ' +
      "it). `text` is a card's JSON or a file's text; a binary file, such " +
      'as an image, has no text, only `metadata`. `url` opens the item in ' +
      'the Boxel app. `metadata.etag` is the version of what you read, ' +
      "which a write sends back, and a card's `metadata.contentVersion` is " +
      "its stored file's. `metadata.truncated` is true when the text was cut " +
      "to fit the result's size limit. A card that failed to index is " +
      'answered with its stored file and `metadata.error`. Use ' +
      "`boxel_read_card` for a card's fields and what you may do to it.",
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: "The card's or file's URL.",
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: {
      title: 'Fetch a card or file',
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
        { refused: 'invalid-input', message: 'id must be a card or file URL' },
        report,
      );
    }
    return await fetchItem(id, caller, report, context);
  },
};

async function fetchItem<C extends McpCaller>(
  id: string,
  caller: C,
  report: McpCallReport,
  context: ToolContext<C>,
): Promise<CallToolResult> {
  let read = await context.realmAccess.readCard({ url: id }, caller);
  if (isRealmRefusal(read)) {
    // A file the index holds no card or metadata for is still read.
    if (read.refused === 'not-found') {
      return await fetchFile(id, caller, report, context);
    }
    return refusedResult(read, report);
  }
  if (isCardError(read)) {
    return await fetchFile(id, caller, report, context, { error: read });
  }
  let resource = Array.isArray(read.document.data)
    ? undefined
    : (read.document.data ?? undefined);
  if (!resource || typeof resource.id !== 'string') {
    return await fetchFile(id, caller, report, context);
  }
  if (resource.type !== 'card') {
    return await fetchFile(id, caller, report, context, { meta: resource });
  }
  let contentVersion = resource.meta?.version;
  return boundedTextResult(
    {
      ...entryOf(resource.id, titleOf(resource, resource.id)),
      text: JSON.stringify(resource),
      metadata: {
        ...(read.etag !== undefined ? { etag: read.etag } : {}),
        ...(typeof contentVersion === 'string' ? { contentVersion } : {}),
      },
    },
    'text',
    report,
    context.limits,
  );
}

// A file: its text, read up to what the result can hold, or, for a binary
// file, its metadata alone. `meta` is the file's metadata document where the
// card read answered one; `error` the card error of a card whose stored file
// this is.
async function fetchFile<C extends McpCaller>(
  id: string,
  caller: C,
  report: McpCallReport,
  { realmAccess, limits }: ToolContext<C>,
  found: { meta?: JsonApiResource; error?: CardError } = {},
): Promise<CallToolResult> {
  let attributes = found.meta?.attributes ?? {};
  let metaType = attributes.contentType;
  // A size of 0 is left out: a file's indexed metadata can read 0 for a file
  // that holds bytes, so 0 says nothing the model can rely on.
  let size =
    typeof attributes.contentSize === 'number' && attributes.contentSize > 0
      ? attributes.contentSize
      : undefined;
  let url = typeof found.meta?.id === 'string' ? found.meta.id : id;
  let title = titleOf(found.meta, url);
  let error = found.error ? { error: found.error.cardError } : {};
  let metadataOnly = (
    contentType: unknown,
    etag: unknown,
    extra: { size?: number } = {},
  ) =>
    toolResult({
      ...entryOf(url, title),
      text: '',
      metadata: {
        ...(typeof etag === 'string' ? { etag } : {}),
        ...(typeof contentType === 'string' ? { contentType } : {}),
        ...(typeof size === 'number' ? { size } : {}),
        ...extra,
        binary: true,
      },
    });
  if (typeof metaType === 'string' && BINARY_MEDIA.test(metaType)) {
    // The indexed metadata's content hash is the version a read of the whole
    // file answers (`computeContentHashFromRanges` and `computeContentHash`
    // agree by design), so the bytes needn't be read for it.
    return metadataOnly(metaType, attributes.contentHash);
  }
  let file = await realmAccess.readFile(
    {
      url,
      maxBytes: Math.max(1, limits.resultBytes - RESULT_OVERHEAD_BYTES),
    },
    caller,
  );
  if (isRealmRefusal(file)) {
    return refusedResult(file, report);
  }
  if (file.encoding === 'base64') {
    return metadataOnly(file.contentType, file.version, {
      ...(file.size !== undefined ? { size: file.size } : {}),
    });
  }
  // The URL the read resolved to, where the card read named none: a name
  // with no extension, say.
  let fileURL = found.meta || found.error ? url : file.url;
  return boundedTextResult(
    {
      ...entryOf(fileURL, titleOf(found.meta, fileURL)),
      text: file.content,
      metadata: {
        ...(file.version !== undefined ? { etag: file.version } : {}),
        contentType: file.contentType,
        ...(file.size !== undefined ? { size: file.size } : {}),
        ...error,
      },
    },
    'text',
    report,
    limits,
    file.truncated === true,
  );
}
