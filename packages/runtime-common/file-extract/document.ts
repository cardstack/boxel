import { byteStreamToUint8Array } from './byte-stream.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import { extractDocxMetadata } from './docx-meta-extractor.ts';
import { extractOfficeMetadata } from './office-extract.ts';
import type { OfficeMetadata } from './ooxml.ts';
import { extractPdfMetadata, type DocumentInfo } from './pdf-meta-extractor.ts';
import { extractPptxMetadata } from './pptx-meta-extractor.ts';
import { extractXlsxMetadata } from './xlsx-meta-extractor.ts';

export async function extractDocxAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ officeMetadata?: OfficeMetadata }>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  return extractOfficeMetadata(base, getStream, options, extractDocxMetadata);
}

export async function extractPptxAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ officeMetadata?: OfficeMetadata }>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  return extractOfficeMetadata(base, getStream, options, extractPptxMetadata);
}

export async function extractXlsxAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ officeMetadata?: OfficeMetadata }>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  return extractOfficeMetadata(base, getStream, options, extractXlsxMetadata);
}

// A PDF over this size is not read for metadata: the Info dictionary and page
// tree are tiny, but reaching them means scanning the file (and inflating its
// object streams), and a large PDF's bytes are mostly page content this never
// needs. The page viewer still works — the browser streams the file itself — so
// only the inspector's page/title facts are skipped.
const PDF_METADATA_MAX_BYTES = 32 * 1024 * 1024;

export async function extractPdfAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ documentInfo?: DocumentInfo }>> {
  // Buffer the file at most once: the base extract may read the stream to
  // compute the content hash/size, and the metadata sniff needs the same
  // bytes — so both go through one memoized read rather than each re-fetching
  // the file.
  let bytesPromise: Promise<Uint8Array> | undefined;
  let memoizedStream = async () => {
    bytesPromise ??= byteStreamToUint8Array(await getStream());
    return bytesPromise;
  };

  let base = await extractFileDefAttributes(url, memoizedStream, options);

  // A known oversize file skips the read entirely rather than buffering it to
  // then reject it.
  if (
    options.contentSize !== undefined &&
    options.contentSize > PDF_METADATA_MAX_BYTES
  ) {
    return base;
  }

  let bytes: Uint8Array;
  try {
    bytes = await memoizedStream();
  } catch {
    // A stream that won't read is not a reason to fail the whole extract; the
    // base file identity is already gathered.
    return base;
  }

  if (bytes.byteLength > PDF_METADATA_MAX_BYTES) {
    return base;
  }

  // A non-PDF throws `FileContentMismatchError` here, which propagates so the
  // extract framework falls back to a plain FileDef rather than indexing a
  // broken document. A real PDF with no Info dictionary (or an encrypted one)
  // returns a partial result instead, which adds no attribute when empty.
  let parsed = await extractPdfMetadata(bytes);

  return {
    ...base,
    ...(Object.keys(parsed).length > 0 ? { documentInfo: parsed } : {}),
  };
}
