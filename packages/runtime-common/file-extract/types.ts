import type { ToolContext } from '../index.ts';

export type ByteStream = ReadableStream<Uint8Array> | Uint8Array;

// A FileDef's search doc and the attributes of its file-meta resource: the
// file's identity, plus whatever a subclass reads from its bytes.
export type SerializedFile<Extra extends object = {}> = {
  sourceUrl: string;
  url: string;
  name: string;
  contentType: string;
  contentHash?: string;
  contentSize?: number;
} & Extra;

// What every extract function is handed besides the file's URL and bytes.
export interface ExtractOptions {
  // The file's hash and size when the caller already knows them, so the base
  // extract needn't read the bytes to compute them.
  contentHash?: string;
  contentSize?: number;
  // The realm's configured file-size ceiling, which formats that parse their
  // bytes at index time (the 3D models) cap that work at.
  fileSizeLimitBytes?: number;
  // Owner-carrying context that index-time tool schema generation constructs
  // tool classes with (see SkillFrontmatterField.fromFrontmatter). Only the
  // browser's indexing path provides one.
  toolContext?: ToolContext;
}

// A file type's extract function, in the shape of a FileDef's static
// `extractAttributes`. It throws `FileContentMismatchError` when the bytes
// aren't the type's format, so the caller can fall back to a supertype.
export type ExtractFn = (
  url: string,
  getStream: () => Promise<ByteStream>,
  options?: ExtractOptions,
) => Promise<Record<string, any>>;
