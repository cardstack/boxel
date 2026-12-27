// The limits each tool call is held to (`Limits`): its result's size, its
// time, and its connection's rate. The handler applies the size and time
// limits, and takes each call's token from its connection's `call` bucket
// through the `takeCall` whoever mounts it passes, since that counts the
// buckets; the mounter takes the prerender pool's buckets, from the same
// configuration, where it runs each call's procedures.
//
// Results are kept within what MCP clients accept: Claude Code refuses a
// result over 25k tokens and warns at 10k, and claude.ai cuts one at about
// 150k characters. Calls finish within Codex's default tool timeout of 60 s,
// the shortest of the clients'. JSON with URLs runs at about 3 bytes a token,
// so 60,000 bytes is about 20k tokens, and 55 s leaves room under 60 s for
// the answer to reach the client. A result's images are held apart from its
// text: Claude's API refuses an image over 5 MB, and a client sending one
// breaks the model's turn, so images are kept to 5,000,000 base64 characters,
// about 3.75 MB of image.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { toolResult } from './tool-results.ts';
import type { Limits, McpCallReport } from './types.ts';

// The values a server starts with. The rate buckets are conservative: a
// model working at its usual pace stays well inside `call`, and the buckets
// for work that reaches the prerender pool are tighter, since every replica's
// renders share that pool. A tool that renders or loads a definition names
// its bucket on its procedure's descriptor (`limits.bucket`), as the capture
// `boxel_view` runs names `capture`, or takes it from its work
// (`WorkLimits.take`) when only the work can tell it needs one, as a
// definition read takes `definition-miss` on a cache miss.
export const DEFAULT_LIMITS: Limits = {
  resultBytes: 60_000,
  imageBytes: 5_000_000,
  callTimeoutMs: 55_000,
  // The realm's defaults (`runtime-common/constants.ts`).
  writeBytes: {
    card: 512 * 1024,
    file: 5 * 1024 * 1024,
    audio: 20 * 1024 * 1024,
    video: 50 * 1024 * 1024,
  },
  rate: {
    call: { burst: 60, refillPerMinute: 60 },
    capture: { burst: 5, refillPerMinute: 10 },
    'prerender-module': { burst: 5, refillPerMinute: 10 },
    'definition-miss': { burst: 5, refillPerMinute: 10 },
    // A model rarely makes more than one or two workspaces, and can't
    // delete one, so a loop stops after five.
    'create-workspace': { burst: 5, refillPerMinute: 1 },
  },
};

// The most bytes of a file a read takes for a result held to
// `resultBytes`: a binary file is answered as base64, a third longer than
// its bytes, and 1 KiB is left for the rest of the result (its URL, its media
// type). A read that names no `maxBytes` is cut there, so it takes no more
// of a file than can be answered.
export function readBytesWithin(resultBytes: number): number {
  return Math.floor(((resultBytes - 1024) * 3) / 4);
}

// The size of a result as the size limit counts it: the bytes, in UTF-8, of
// its JSON value, the one copy a client reads. A result with no structured
// content is counted by its text items.
export function resultTextBytes(result: CallToolResult): number {
  if (result.structuredContent !== undefined) {
    return utf8Bytes(JSON.stringify(result.structuredContent));
  }
  let bytes = 0;
  for (let item of result.content ?? []) {
    if (item.type === 'text') {
      bytes += utf8Bytes(item.text);
    }
  }
  return bytes;
}

// The size of a result's images as the image limit counts it: the
// characters of their base64 data, all its image items together.
export function resultImageBytes(result: CallToolResult): number {
  let bytes = 0;
  for (let item of result.content ?? []) {
    if (item.type === 'image') {
      bytes += item.data.length;
    }
  }
  return bytes;
}

// A tool's result with its list (`value[list]`) cut to as many of its first
// items as keep the result within the size limit, and `truncated` saying
// whether any were cut, on the result and on the call's report. With
// `cutAs`, the items cut are named in `cut`, each as `cutAs` names it (a
// card by its URL), so none is left out without a word: an item too large
// to answer even alone is named there. The rest of the value is kept as it
// is, so a value too large without any of the list is left for the handler
// to refuse.
export function boundedResult<K extends string, T>(
  value: Record<string, unknown> & Record<K, readonly T[]>,
  list: K,
  report: McpCallReport,
  { resultBytes }: Pick<Limits, 'resultBytes'>,
  { cutAs }: { cutAs?: (item: T) => string } = {},
): CallToolResult {
  let items = value[list];
  let withItems = (count: number) => ({
    ...value,
    [list]: items.slice(0, count),
    truncated: count < items.length,
    ...(cutAs && count < items.length
      ? { cut: items.slice(count).map(cutAs) }
      : {}),
  });
  let fits = (count: number) =>
    utf8Bytes(JSON.stringify(withItems(count))) <= resultBytes;
  let count = longestFitting(items.length, fits);
  let bounded = withItems(count);
  // Another part of the answer may have been cut before this list.
  report.truncated ||= bounded.truncated;
  return toolResult(bounded);
}

// A tool's result with its text (`value[text]`), a page of its source read
// from byte `offset`, cut to as long a start as keeps the result within the
// size limit. Where it was cut, the result's `metadata` sets `truncated` and
// `nextOffset`, the byte the next page starts at, and the call's report sets
// `truncated`. `alreadyCut` says the text already stops short of its
// source's end (a read that stopped at its `maxBytes`), so the result says
// so even where it fits. The text is cut between characters, never inside
// one, and escaping is counted: a text of quotes or newlines takes more of
// the limit than its length. `metadata.etag` stays on a cut page: it is the
// version of the whole source, which an edit by exact text names.
export function boundedTextResult<K extends string>(
  value: Record<string, unknown> &
    Record<K, string> & { metadata: Record<string, unknown> },
  text: K,
  report: McpCallReport,
  { resultBytes }: Pick<Limits, 'resultBytes'>,
  {
    alreadyCut = false,
    offset = 0,
  }: { alreadyCut?: boolean; offset?: number } = {},
): CallToolResult {
  let characters = Array.from(value[text]);
  let withLength = (count: number) => {
    let truncated = alreadyCut || count < characters.length;
    let kept =
      count < characters.length
        ? characters.slice(0, count).join('')
        : value[text];
    return {
      ...value,
      [text]: kept,
      metadata: truncated
        ? {
            ...value.metadata,
            truncated,
            nextOffset: offset + utf8Bytes(kept),
          }
        : value.metadata,
    };
  };
  let fits = (count: number) =>
    utf8Bytes(JSON.stringify(withLength(count))) <= resultBytes;
  let count = longestFitting(characters.length, fits);
  let bounded = withLength(count);
  report.truncated = alreadyCut || count < characters.length;
  return toolResult(bounded);
}

// The largest count, up to `total`, that `fits`, found by halving: `fits` holds
// for every count below one it holds for, as a shorter start of a list or a
// text takes no more room. 0 when nothing fits.
export function longestFitting(
  total: number,
  fits: (count: number) => boolean,
) {
  if (fits(total)) {
    return total;
  }
  let low = 0;
  let high = total - 1;
  while (low < high) {
    let middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}
