import {
  extensionOfIdentifier,
  nameWithoutExtension,
} from '../file-name-extension.ts';
import { byteStreamToUint8Array } from './byte-stream.ts';
import { EXCERPT_MAX_LENGTH, truncateExcerpt } from './excerpt.ts';
import { FileContentMismatchError } from './file-content-mismatch-error.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import {
  extractHtmlExcerpt,
  extractHtmlMetadata,
  type HtmlDocumentMetadata,
} from './html-meta-extractor.ts';

// The plain-text family's extract. `textExtensions` are the extensions the
// class reads as text (the class's static `textExtensions`); any other is a
// mismatch rather than read.
export async function extractTextFileAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions | undefined,
  textExtensions: readonly string[],
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    lineCount: number;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (!textExtensions.includes(extension)) {
    throw new FileContentMismatchError(
      `Expected text file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let text = new TextDecoder().decode(bytes);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');

  return {
    ...base,
    title: fallbackTitle || 'Untitled text file',
    excerpt: truncateExcerpt(text.trim()),
    content: text,
    // A trailing newline shouldn't inflate the count, and empty content is
    // zero lines rather than one.
    lineCount: text ? text.replace(/\n$/, '').split('\n').length : 0,
  };
}

// The TypeScript family's extract. `validExtensions` are the extensions the
// class accepts (the class's static `validExtensions`).
export async function extractTsFileAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions | undefined,
  validExtensions: Set<string>,
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    lineCount: number;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (!validExtensions.has(extension)) {
    throw new FileContentMismatchError(
      `Expected ${[...validExtensions].join(' or ')} file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let source = new TextDecoder().decode(bytes);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');

  return {
    ...base,
    title: fallbackTitle,
    excerpt: truncateExcerpt(source.replace(/\s+/g, ' ').trim()),
    content: source,
    // Normalize CRLF/CR to LF first so the count is the same across newline
    // styles (and matches the fitted projection); a trailing newline
    // shouldn't inflate the count, and empty content is zero lines.
    lineCount: source
      ? source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length
      : 0,
  };
}

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

// 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
export function kindOf(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

// The top-level entry count: object keys, array items, or 0 for a scalar root.
function entryCount(value: unknown): number {
  let kind = kindOf(value);
  if (kind === 'array') {
    return (value as unknown[]).length;
  }
  if (kind === 'object') {
    return Object.keys(value as object).length;
  }
  return 0;
}

export async function extractJsonFileAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    rootType: string;
    keyCount: number;
    lineCount: number;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (extension !== '.json') {
    throw new FileContentMismatchError(
      `Expected .json file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let text = new TextDecoder().decode(bytes);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');

  // Parse once for the structural facts; invalid JSON keeps its content and
  // reports an empty root rather than failing the whole file.
  let rootType: string;
  let keyCount: number;
  try {
    let parsed = JSON.parse(text) as JsonValue;
    rootType = kindOf(parsed);
    keyCount = entryCount(parsed);
  } catch {
    rootType = '';
    keyCount = 0;
  }

  return {
    ...base,
    title: fallbackTitle || 'Untitled JSON',
    excerpt: truncateExcerpt(text.trim()),
    content: text,
    rootType,
    keyCount,
    // Normalize CRLF/CR to LF first so the count is the same across newline
    // styles; a trailing newline shouldn't inflate the count, and empty
    // content is zero lines.
    lineCount: text
      ? text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length
      : 0,
  };
}

export function parseCsv(text: string): string[][] {
  let rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    let ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        i++;
      } else if (ch === ',') {
        row.push(field);
        field = '';
        i++;
      } else if (ch === '\r') {
        row.push(field);
        field = '';
        rows.push(row);
        row = [];
        if (i + 1 < text.length && text[i + 1] === '\n') {
          i += 2;
        } else {
          i++;
        }
      } else if (ch === '\n') {
        row.push(field);
        field = '';
        rows.push(row);
        row = [];
        i++;
      } else {
        field += ch;
        i++;
      }
    }
  }

  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

export async function extractCsvFileAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    content: string;
    columns: string[];
    columnCount: number;
    rowCount: number;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (extension !== '.csv') {
    throw new FileContentMismatchError(
      `Expected .csv file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let csvText = new TextDecoder().decode(bytes);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');
  let rows = parseCsv(csvText);
  let columns = rows.length > 0 ? rows[0] : [];
  let columnCount = columns.length;
  let rowCount = rows.length > 0 ? rows.length - 1 : 0; // exclude header row

  return {
    ...base,
    title: fallbackTitle,
    excerpt: truncateExcerpt(csvText.trim()),
    content: csvText,
    columns,
    columnCount,
    rowCount,
  };
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

export async function extractHtmlFileAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{
    title: string;
    excerpt: string;
    htmlMetadata: HtmlDocumentMetadata;
  }>
> {
  let extension = extensionOfIdentifier(url);
  if (!HTML_EXTENSIONS.has(extension)) {
    throw new FileContentMismatchError(
      `Expected HTML file extension, got "${extension || 'none'}"`,
    );
  }

  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);
  let bytes = await memoizedStream();
  let text = new TextDecoder().decode(bytes);
  let htmlMetadata = extractHtmlMetadata(text);
  let fallbackTitle = nameWithoutExtension(base.name ?? '');

  return {
    ...base,
    // `||`, not `??`: a file named bare `.html` leaves an empty-string
    // fallback title, which must not persist as the title.
    title: (htmlMetadata.documentTitle ?? fallbackTitle) || 'Untitled page',
    excerpt: extractHtmlExcerpt(text, EXCERPT_MAX_LENGTH),
    htmlMetadata,
  };
}
