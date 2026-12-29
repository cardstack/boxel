import { readFirstBytes } from './byte-stream.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import {
  assertMp4Container,
  extractMp4VideoEncoding,
} from './mp4-meta-extractor.ts';
import { displayDimensions, type VideoEncoding } from './video-metadata.ts';
import {
  assertWebmContainer,
  extractWebmEncoding,
} from './webm-meta-extractor.ts';

// A `QuantityField` as it arrives over the wire.
interface SerializedQuantity {
  value: number;
  unit?: string;
}

// `MediaEncodingField`'s wire shape for a video container. Shared with audio
// because a container holds both streams and a file with sound has facts from
// each side to report.
export interface SerializedVideoEncoding {
  container?: string;
  videoCodec?: string;
  audioCodec?: string;
  frameRate?: SerializedQuantity;
}

export interface VideoAttributes {
  duration?: number;
  width?: number;
  height?: number;
  encoding?: SerializedVideoEncoding;
}

// Project a container reading onto the fields, applying rotation so the stored
// dimensions become the presented ones.
export function videoAttributes(
  encoding: VideoEncoding | undefined,
): VideoAttributes {
  if (!encoding) {
    return {};
  }
  let { width, height } = displayDimensions(encoding);
  let serialized: SerializedVideoEncoding = {
    ...(encoding.container === undefined
      ? {}
      : { container: encoding.container }),
    ...(encoding.videoCodec === undefined
      ? {}
      : { videoCodec: encoding.videoCodec }),
    ...(encoding.audioCodec === undefined
      ? {}
      : { audioCodec: encoding.audioCodec }),
    ...(encoding.frameRate === undefined
      ? {}
      : { frameRate: { value: encoding.frameRate, unit: 'fps' } }),
  };
  return {
    ...(encoding.durationSeconds === undefined
      ? {}
      : { duration: encoding.durationSeconds }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(Object.keys(serialized).length > 0 ? { encoding: serialized } : {}),
  };
}

// Everything read here lives in `moov`, whose size is governed by the track
// count and the sample tables rather than by the video's length. The bulk of the
// file is `mdat`, which is never touched.
//
// In a faststart file `moov` precedes `mdat` and sits within this window. In one
// written the other way round it is at the end, past the window, and the file
// indexes with identity only rather than pulling a whole video into memory to
// find it — a deliberate trade, since a long recording can be gigabytes.
const MP4_METADATA_WINDOW_BYTES = 4_194_304;

// The MP4 family's extract. `containerLabel` is what the container calls
// itself in the encoding it reports: the class's static `containerLabel`.
export async function extractMp4Attributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions,
  containerLabel: string,
): Promise<SerializedFile<VideoAttributes>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(
    await getStream(),
    MP4_METADATA_WINDOW_BYTES,
  );
  // Throws when the file isn't ISO BMFF at all, which is how the extractor
  // knows to fall back to the base FileDef.
  assertMp4Container(bytes);

  // No `moov` in the window (a non-faststart file keeps it at the end)
  // yields no encoding; the file keeps its MP4 type with identity only.
  let encoding = extractMp4VideoEncoding(bytes, containerLabel);

  return {
    ...base,
    ...videoAttributes(encoding),
  };
}

// Matroska writes Info and Tracks ahead of the Clusters that hold the frames, so
// everything read here is near the front of the file. A megabyte clears the
// SeekHead, Info, Tracks, and any Tags a normal encoder emits without reaching
// the media.
const WEBM_METADATA_WINDOW_BYTES = 1_048_576;

export async function extractWebmAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<VideoAttributes>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(
    await getStream(),
    WEBM_METADATA_WINDOW_BYTES,
  );
  assertWebmContainer(bytes);

  // Metadata past the window or a truncated tree yields no encoding; the
  // file keeps its WebM type with identity only.
  let encoding = extractWebmEncoding(bytes);

  return {
    ...base,
    ...videoAttributes(encoding),
  };
}
