import { byteStreamToUint8Array } from './byte-stream.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import {
  extractFontMetadata,
  type FontMetadata,
} from './font-meta-extractor.ts';

// A font over this size is not read for metadata: the tables that carry
// identity are tiny, but locating them can require buffering the whole file,
// and a large CJK face's outline data can run to tens of megabytes. The live
// specimen still renders — the browser streams the face itself — so the only
// thing skipped is the inspector's name/glyph facts.
const FONT_METADATA_MAX_BYTES = 24 * 1024 * 1024;

export async function extractFontAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ fontMetadata?: FontMetadata }>> {
  let base = await extractFileDefAttributes(url, getStream, options);

  // A known oversize file skips the read entirely rather than buffering it to
  // then reject it.
  if (
    options.contentSize !== undefined &&
    options.contentSize > FONT_METADATA_MAX_BYTES
  ) {
    return base;
  }

  let bytes: Uint8Array;
  try {
    bytes = await byteStreamToUint8Array(await getStream());
  } catch {
    // A stream that won't read is not a reason to fail the whole extract; the
    // base file identity is already gathered.
    return base;
  }

  if (bytes.byteLength > FONT_METADATA_MAX_BYTES) {
    return base;
  }

  // A non-font throws `FileContentMismatchError` here, which propagates so the
  // extract framework falls back to a plain FileDef rather than indexing a
  // broken font. A real font with unreadable tables (a WOFF2) returns an empty
  // result instead, which adds no attribute rather than an empty object.
  let parsed = await extractFontMetadata(bytes);

  return {
    ...base,
    ...(Object.keys(parsed).length > 0 ? { fontMetadata: parsed } : {}),
  };
}
