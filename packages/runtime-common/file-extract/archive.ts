import { extensionOfIdentifier } from '../file-name-extension.ts';
import { FileContentMismatchError } from './file-content-mismatch-error.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import { extractZipListing } from './zip-archive.ts';

// The attributes a ZIP subclass's `extractAttributes` adds on top of the base
// file identity. Each entry arrives as a plain nested object, which is how a
// contained FieldDef is carried over the wire.
export interface SerializedArchiveEntry {
  path: string;
  size?: number;
  compressedSize?: number;
  modifiedAt?: string;
}

export interface ZipAttributes {
  archiveContents?: SerializedArchiveEntry[];
  uncompressedSize?: number;
  compressedSize?: number;
  truncatedListing?: boolean;
}

export async function extractZipAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<ZipAttributes>> {
  let extension = extensionOfIdentifier(url);
  if (extension !== '.zip') {
    throw new FileContentMismatchError(
      `Expected a .zip file extension, got "${extension || 'none'}"`,
    );
  }

  let base = await extractFileDefAttributes(url, getStream, options);
  let listing = await extractZipListing(await getStream());
  if (!listing) {
    // No readable central directory means the bytes aren't a ZIP (or are
    // corrupt beyond recognition) — a valid *empty* archive still carries an
    // EOCD record and reads as an empty listing, so it doesn't land here. Fall
    // back to the base FileDef rather than mislabeling a mis-extensioned file
    // as an empty archive, matching how the other extractors (PNG, MP4, …)
    // reject content that doesn't match the format.
    throw new FileContentMismatchError(
      `"${base.name ?? url}" has no readable ZIP central directory`,
    );
  }

  return {
    ...base,
    archiveContents: listing.entries.map((entry) => ({
      path: entry.path,
      size: entry.uncompressedSize,
      compressedSize: entry.compressedSize,
      ...(entry.modifiedAt ? { modifiedAt: entry.modifiedAt } : {}),
    })),
    uncompressedSize: listing.uncompressedSize,
    compressedSize: listing.compressedSize,
    truncatedListing: listing.truncated,
  };
}
