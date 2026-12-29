import {
  byteStreamToUint8Array,
  readBytesUntil,
  readFirstBytes,
} from './byte-stream.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import {
  extractAvifAnimated,
  extractAvifColorProfile,
  extractAvifDimensions,
} from './avif-meta-extractor.ts';
import type {
  ExifCapture,
  ExifLocation,
  ExifMetadata,
} from './exif-meta-extractor.ts';
import { extractExifFromJpeg } from './exif-meta-extractor.ts';
import {
  extractGifAnimated,
  gifAnimationVerdict,
  extractGifColorProfile,
  extractGifDimensions,
} from './gif-meta-extractor.ts';
import { isFinalAnimationVerdict } from './image-animation.ts';
import type { ImageColorProfile } from './image-color-profile.ts';
import {
  extractJpgColorProfile,
  extractJpgDimensions,
} from './jpg-meta-extractor.ts';
import {
  extractPngAnimated,
  pngAnimationVerdict,
  extractPngColorProfile,
  extractPngDimensions,
} from './png-meta-extractor.ts';
import { extractSvgDimensions } from './svg-meta-extractor.ts';
import {
  extractWebpAnimated,
  extractWebpColorProfile,
  extractWebpDimensions,
} from './webp-meta-extractor.ts';

export type ImageAnimation = 'animated' | 'still';

// A `CodedValueField` as it arrives over the wire: the format's own code plus
// the vocabulary that names it.
interface SerializedCodedValue {
  code: string;
  scheme: string;
}

// `ColorProfileField`'s wire shape. It differs from `ImageColorProfile` in one
// place — a color space travels as a coded value, while the per-format readers
// return the bare slug — so that the readers stay free of any knowledge about
// how the field is modeled.
export interface SerializedColorProfile extends Omit<
  ImageColorProfile,
  'colorSpace'
> {
  colorSpace?: SerializedCodedValue;
}

// The attributes a raster subclass's `extractAttributes` adds on top of the base
// file identity and dimensions. The two metadata groups are plain nested
// objects, which is how a contained FieldDef arrives over the wire.
export interface RasterImageAttributes {
  exif?: { capture?: ExifCapture; location?: ExifLocation };
  colorProfile?: SerializedColorProfile;
  animation?: ImageAnimation;
}

// Assemble the metadata attributes from whatever the format's readers could
// determine, and omit each one entirely when they determined nothing — an
// image with no EXIF and an unreadable header should add no attributes rather
// than empty ones. Animation follows the same rule: a still is a finding and is
// kept, while an undetermined answer adds nothing.
//
// EXIF's `ColorSpace` tag is folded in only as a fallback: the container header
// is the better authority, so it wins wherever it spoke.
export function rasterImageAttributes(
  exif: ExifMetadata | undefined,
  colorProfile: ImageColorProfile | undefined,
  animated?: boolean,
): RasterImageAttributes {
  let { colorSpace: exifColorSpace, ...cameraFacts } = exif ?? {};
  let { colorSpace: headerColorSpace, ...pixelFacts } = colorProfile ?? {};
  let colorSpace = headerColorSpace ?? exifColorSpace;
  let hasPixelFacts = Object.values(pixelFacts).some(
    (value) => value !== undefined,
  );
  return {
    ...(Object.keys(cameraFacts).length > 0 ? { exif: cameraFacts } : {}),
    ...(hasPixelFacts || colorSpace
      ? {
          colorProfile: {
            ...pixelFacts,
            ...(colorSpace
              ? { colorSpace: { code: colorSpace, scheme: 'color-space' } }
              : {}),
          },
        }
      : {}),
    ...(animated !== undefined
      ? { animation: animated ? 'animated' : 'still' }
      : {}),
  };
}

// IHDR is always PNG's first chunk and is fixed-length, so dimensions, bit
// depth, and color type live in the first 33 bytes. Whether the file animates
// is decided by the chunks between IHDR and the first IDAT, where an APNG's
// `acTL` must sit; the read stops as soon as that walk decides. Past the cap
// `animation` is left unset, and for a PNG unset keeps srcset — so an APNG
// with more than this many bytes of ancillary chunks ahead of its `acTL`
// renders from frozen renditions. Encoders conventionally write `acTL` right
// after IHDR, which keeps that to files with a large chunk inserted ahead of it.
const PNG_READ_WINDOW_BYTES = 65_536;

export async function extractPngAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{ width: number; height: number } & RasterImageAttributes>
> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readBytesUntil(
    await getStream(),
    PNG_READ_WINDOW_BYTES,
    (prefix) => isFinalAnimationVerdict(pngAnimationVerdict(prefix)),
  );
  let { width, height } = extractPngDimensions(bytes);

  return {
    ...base,
    width,
    height,
    // PNG carries no EXIF in IHDR. An `eXIf` chunk can appear anywhere
    // before IEND; the chunk walk here only looks for `acTL` and stops at
    // the first IDAT, so EXIF isn't read.
    ...rasterImageAttributes(
      undefined,
      extractPngColorProfile(bytes),
      extractPngAnimated(bytes),
    ),
  };
}

// JPEG SOF marker is typically within the first few KB, but can follow
// large EXIF/ICC segments. 64 KB covers virtually all real-world files.
//
// The same window is what makes EXIF readable: its APP1 segment precedes the
// frame header, so any file whose dimensions this pass can find has already had
// its EXIF stream past.
const JPEG_MAX_HEADER_BYTES = 65_536;

export async function extractJpgAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{ width: number; height: number } & RasterImageAttributes>
> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(await getStream(), JPEG_MAX_HEADER_BYTES);
  let { width, height } = extractJpgDimensions(bytes);

  return {
    ...base,
    width,
    height,
    ...rasterImageAttributes(
      extractExifFromJpeg(bytes),
      extractJpgColorProfile(bytes),
    ),
  };
}

// The dimensions and the global color table's size sit in the first 13 bytes
// (signature plus logical screen descriptor), but deciding whether the file
// animates means walking its blocks to a second frame or the trailer. The read
// stops as soon as the walk decides, so the cap bounds only a large still GIF
// or a huge first frame; past it `animation` is left unset, which the srcset
// gate treats as possibly animated.
const GIF_READ_WINDOW_BYTES = 1_048_576;

export async function extractGifAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{ width: number; height: number } & RasterImageAttributes>
> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readBytesUntil(
    await getStream(),
    GIF_READ_WINDOW_BYTES,
    (prefix) => isFinalAnimationVerdict(gifAnimationVerdict(prefix)),
  );
  let { width, height } = extractGifDimensions(bytes);

  return {
    ...base,
    width,
    height,
    // GIF has no EXIF.
    ...rasterImageAttributes(
      undefined,
      extractGifColorProfile(bytes),
      extractGifAnimated(bytes),
    ),
  };
}

// The RIFF header plus the first chunk's own header, which is where every WebP
// flavor states both its dimensions and whether it carries alpha.
const WEBP_HEADER_BYTES = 30;

export async function extractWebpAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{ width: number; height: number } & RasterImageAttributes>
> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(await getStream(), WEBP_HEADER_BYTES);
  let { width, height } = extractWebpDimensions(bytes);

  return {
    ...base,
    width,
    height,
    // WebP can carry EXIF in a trailing `EXIF` chunk, past the window this
    // header-only pass reads.
    ...rasterImageAttributes(
      undefined,
      extractWebpColorProfile(bytes),
      extractWebpAnimated(bytes),
    ),
  };
}

// The AVIF ispe box is typically within the first few KB, but can follow
// other ISOBMFF boxes. 64 KB covers virtually all real-world files.
const AVIF_MAX_HEADER_BYTES = 65_536;

export async function extractAvifAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<
  SerializedFile<{ width: number; height: number } & RasterImageAttributes>
> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(await getStream(), AVIF_MAX_HEADER_BYTES);
  let { width, height } = extractAvifDimensions(bytes);

  return {
    ...base,
    width,
    height,
    // AVIF stores EXIF as a separate metadata item elsewhere in the box tree;
    // the item-location walk that reaches it isn't part of this pass.
    ...rasterImageAttributes(
      undefined,
      extractAvifColorProfile(bytes),
      extractAvifAnimated(bytes),
    ),
  };
}

export async function extractSvgAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ width: number; height: number }>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await byteStreamToUint8Array(await getStream());
  let { width, height } = extractSvgDimensions(bytes);

  return {
    ...base,
    width,
    height,
  };
}
