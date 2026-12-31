import { computeContentHash } from '../content-hash.ts';
import { inferContentType } from '../infer-content-type.ts';
import { decodedLastSegmentOfIdentifier } from '../realm-identifiers.ts';
import { byteStreamToUint8Array } from './byte-stream.ts';
import type { ByteStream, SerializedFile } from './types.ts';

// The base FileDef's extract: the file's identity, which every file type's
// extract starts from.
export async function extractFileDefAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: { contentHash?: string; contentSize?: number } = {},
): Promise<SerializedFile> {
  let name = decodedLastSegmentOfIdentifier(url);
  let contentType = inferContentType(name);
  let contentHash: string | undefined = options.contentHash;
  let contentSize: number | undefined = options.contentSize;
  if (!contentHash || contentSize === undefined) {
    let bytes = await byteStreamToUint8Array(await getStream());
    if (!contentHash) {
      contentHash = computeContentHash(bytes);
    }
    if (contentSize === undefined) {
      contentSize = bytes.byteLength;
    }
  }

  return {
    sourceUrl: url,
    url,
    name,
    contentType,
    contentHash,
    contentSize,
  };
}
