import {
  isNode,
  executableExtensions,
  hasExecutableExtension,
} from './index.ts';
import type { FileRef } from './realm.ts';
import type { LocalPath } from './paths.ts';

export type ByteStream = ReadableStream<Uint8Array> | Uint8Array;

async function webStreamToBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  let reader = stream.getReader();
  let chunks: Uint8Array[] = [];
  let totalLength = 0;
  while (true) {
    let { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
      totalLength += value.length;
    }
  }
  let merged = new Uint8Array(totalLength);
  let offset = 0;
  for (let chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export async function webStreamToText(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  let decoder = new TextDecoder();
  let pieces: string[] = [];
  let reader = stream.getReader();
  while (true) {
    let { done, value } = await reader.read();
    if (done) {
      pieces.push(decoder.decode(undefined, { stream: false }));
      break;
    }
    if (value) {
      pieces.push(decoder.decode(value, { stream: true }));
    }
  }
  return pieces.join('');
}

export async function byteStreamToUint8Array(
  stream: ByteStream,
): Promise<Uint8Array> {
  if (stream instanceof Uint8Array) {
    return stream;
  }
  return await webStreamToBytes(stream);
}

export async function readFirstBytes(
  stream: ByteStream,
  n: number,
): Promise<Uint8Array> {
  if (stream instanceof Uint8Array) {
    return stream.slice(0, n);
  }
  let reader = stream.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < n) {
      let { done, value } = await reader.read();
      if (done || !value) {
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
    stream.cancel().catch(() => {});
  }
  if (chunks.length === 1) {
    return chunks[0]!.slice(0, n);
  }
  let merged = new Uint8Array(total);
  let offset = 0;
  for (let chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged.slice(0, n);
}

// Reads a prefix of `stream`, like `readFirstBytes`, but stops as soon as
// `decided` reports that the bytes read so far are enough. For readers that
// walk a file's structure (a GIF's frames, a PNG's chunks) and usually reach
// an answer long before `maxBytes`, this bounds the fetch by the answer rather
// than by the cap. `decided` sees the whole prefix read so far after each
// chunk arrives. The stream is cancelled either way, so an unread remainder
// never holds the connection open.
export async function readBytesUntil(
  stream: ByteStream,
  maxBytes: number,
  decided: (bytes: Uint8Array) => boolean,
): Promise<Uint8Array> {
  if (stream instanceof Uint8Array) {
    return stream.slice(0, maxBytes);
  }
  let reader = stream.getReader();
  let buffer = new Uint8Array(0);
  let total = 0;
  try {
    while (total < maxBytes) {
      let { done, value } = await reader.read();
      if (done || !value) {
        break;
      }
      if (total + value.length > buffer.length) {
        // Grow geometrically so a many-chunk read copies O(n) bytes overall.
        let grown = new Uint8Array(
          Math.max(total + value.length, buffer.length * 2),
        );
        grown.set(buffer.subarray(0, total));
        buffer = grown;
      }
      buffer.set(value, total);
      total += value.length;
      if (decided(buffer.subarray(0, Math.min(total, maxBytes)))) {
        break;
      }
    }
  } finally {
    reader.releaseLock();
    stream.cancel().catch(() => {});
  }
  return buffer.slice(0, Math.min(total, maxBytes));
}

export async function fileContentToText({
  content,
}: Pick<FileRef, 'content'>): Promise<string> {
  if (typeof content === 'string') {
    return content;
  }
  if (content instanceof Uint8Array) {
    let decoder = new TextDecoder();
    return decoder.decode(content);
  } else if (content instanceof ReadableStream) {
    return await webStreamToText(content);
  } else {
    if (!isNode) {
      throw new Error(`cannot handle node-streams when not in node`);
    }

    // we're in a node-only branch, so this code isn't relevant to the worker
    // build, but the worker build will try to resolve the buffer polyfill and
    // blow up since we don't include that library. So we're hiding from
    // webpack.
    const B = (globalThis as any)['Buffer'];

    const chunks: (typeof B)[] = []; // Buffer is available from globalThis when in the node env, however tsc can't type check this for the worker
    // the types for Readable have not caught up to the fact these are async generators
    for await (const chunk of content as any) {
      chunks.push(B.from(chunk));
    }
    return B.concat(chunks).toString('utf-8');
  }
}

export async function fileContentToBytes({
  content,
}: Pick<FileRef, 'content'>): Promise<Uint8Array> {
  if (content instanceof Uint8Array) {
    return content;
  }
  if (typeof content === 'string') {
    return new TextEncoder().encode(content);
  }
  if (content instanceof ReadableStream) {
    return await webStreamToBytes(content);
  }
  if (!isNode) {
    throw new Error(`cannot handle node-streams when not in node`);
  }

  // we're in a node-only branch, so this code isn't relevant to the worker
  // build, but the worker build will try to resolve the buffer polyfill and
  // blow up since we don't include that library. So we're hiding from
  // webpack.
  const B = (globalThis as any)['Buffer'];

  const chunks: (typeof B)[] = []; // Buffer is available from globalThis when in the node env, however tsc can't type check this for the worker
  // the types for Readable have not caught up to the fact these are async generators
  for await (const chunk of content as any) {
    chunks.push(B.from(chunk));
  }
  return new Uint8Array(B.concat(chunks));
}

// Whether a file's content is exactly `bytes`, compared as bytes. A streamed
// file is compared one chunk at a time, so the comparison holds a chunk of the
// file rather than all of it, and it stops reading at the first chunk that
// differs.
export async function fileContentEquals(
  { content }: Pick<FileRef, 'content'>,
  bytes: Uint8Array,
): Promise<boolean> {
  let offset = 0;
  let matchesNext = (chunk: Uint8Array | string): boolean => {
    let piece =
      typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
    if (offset + piece.length > bytes.length) {
      return false;
    }
    for (let i = 0; i < piece.length; i++) {
      if (piece[i] !== bytes[offset + i]) {
        return false;
      }
    }
    offset += piece.length;
    return true;
  };
  if (typeof content === 'string' || content instanceof Uint8Array) {
    return matchesNext(content) && offset === bytes.length;
  }
  if (content instanceof ReadableStream) {
    let reader = content.getReader();
    try {
      while (true) {
        let { done, value } = await reader.read();
        if (done) {
          return offset === bytes.length;
        }
        if (value && !matchesNext(value)) {
          return false;
        }
      }
    } finally {
      reader.releaseLock();
      content.cancel().catch(() => {});
    }
  }
  // A node stream. Returning from inside the loop destroys it, so a mismatch
  // does not leave the rest of the file open.
  for await (const chunk of content as AsyncIterable<Uint8Array | string>) {
    if (!matchesNext(chunk)) {
      return false;
    }
  }
  return offset === bytes.length;
}

export interface TextFileRef {
  content: string;
  lastModified: number;
  path: string;
  isShimmed?: true;
  // The byte length of the bytes `content` was decoded from, where the reader
  // counted them. Decoding can change the length, so it isn't derivable from
  // `content`.
  size?: number;
}

export async function readFileAsText(
  path: LocalPath,
  openFile: (path: string) => Promise<FileRef | undefined>,
  opts: { withFallbacks?: true } = {},
): Promise<TextFileRef | undefined> {
  let ref: FileRef | undefined;
  if (opts.withFallbacks) {
    ref = await getFileWithFallbacks(path, openFile, executableExtensions);
  } else {
    ref = await openFile(path);
  }
  if (!ref) {
    return;
  }
  return {
    content: await fileContentToText(ref),
    lastModified: ref.lastModified,
    path: ref.path,
    ...(Symbol.for('shimmed-module') in ref ? { isShimmed: true } : {}),
  };
}
// we bother with this because typescript is picky about allowing you to use
// explicit file extensions in your source code
export async function getFileWithFallbacks(
  path: LocalPath,
  openFile: (path: string) => Promise<FileRef | undefined>,
  fallbackExtensions: string[],
): Promise<FileRef | undefined> {
  let result = await openFile(path);
  if (result) {
    return result;
  }
  // Only skip fallbacks when the path already has an executable extension
  // (e.g., .gts, .ts, .js). A dot in the filename (like "hello.test")
  // must NOT prevent trying "hello.test.gts".
  if (hasExecutableExtension(path)) {
    return undefined;
  }

  for (let extension of fallbackExtensions) {
    result = await openFile(path + extension);
    if (result) {
      return result;
    }
  }
  return undefined;
}
