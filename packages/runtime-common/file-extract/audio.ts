import { byteStreamToUint8Array, readFirstBytes } from './byte-stream.ts';
import { FileContentMismatchError } from './file-content-mismatch-error.ts';
import { extractFileDefAttributes } from './file-def.ts';
import type { ByteStream, ExtractOptions, SerializedFile } from './types.ts';
import type { AudioEncoding, MediaTags } from './audio-metadata.ts';
import {
  WAVEFORM_ALGORITHM,
  WAVEFORM_ALGORITHM_SIDE_INFO,
  WAVEFORM_BAR_COUNT,
  decodeSkipReason,
  extractAudioWaveform,
} from './audio-waveform.ts';
import type { DecodeBudget, WaveformMetadata } from './audio-waveform.ts';
import {
  FLAC_METADATA_WINDOW_BYTES,
  extractFlacDuration,
  extractFlacEncoding,
  extractFlacTags,
} from './flac-meta-extractor.ts';
import {
  extractM4aDurationFromStream,
  extractM4aEncoding,
  extractM4aTags,
} from './m4a-meta-extractor.ts';
import {
  extractMidiMetadata,
  type MidiMetadata,
} from './midi-meta-extractor.ts';
import {
  extractMp3Duration,
  extractMp3Encoding,
  extractMp3EnvelopeFromStream,
  extractMp3Tags,
} from './mp3-meta-extractor.ts';
import {
  extractOggDurationFromStream,
  extractOggEncoding,
  extractOggTags,
} from './ogg-meta-extractor.ts';
import { extractWavFromStream } from './wav-meta-extractor.ts';

// A `CodedValueField` as it arrives over the wire.
interface SerializedCodedValue {
  code: string;
  scheme: string;
}

// A `QuantityField` as it arrives over the wire.
interface SerializedQuantity {
  value: number;
  unit?: string;
  displayText?: string;
}

// `MediaEncodingField`'s wire shape. It differs from `AudioEncoding` in that a
// rate travels as a Quantity and a channel mode as a CodedValue, so the per-format
// readers stay free of any knowledge about how the fields are modeled.
export interface SerializedMediaEncoding {
  container?: string;
  audioCodec?: string;
  sampleRate?: SerializedQuantity;
  bitrate?: SerializedQuantity;
  bitDepth?: number;
  channels?: number;
  channelMode?: SerializedCodedValue;
  isVariableBitrate?: boolean;
}

// `MediaTagsField`'s wire shape: as `MediaTags`, but with the scheme wrapped.
export type SerializedMediaTags = Omit<MediaTags, 'scheme'> & {
  scheme?: SerializedCodedValue;
};

// The attributes a sampled-audio subclass's `extractAttributes` adds on top of
// the base file identity and duration.
export interface AudioAttributes {
  encoding?: SerializedMediaEncoding;
  tags?: SerializedMediaTags;
  waveform?: WaveformMetadata;
}

// Bitrates read in the thousands and sample rates in the tens of thousands, so
// both get a unit and let QuantityField's own formatting add the separators.
function kilo(value: number | undefined, unit: string) {
  return value === undefined ? undefined : { value, unit };
}

// Assemble the audio metadata attributes from whatever a format's readers could
// determine, omitting each one entirely when they determined nothing — an
// untagged file should add no `tags` attribute rather than an empty object.
export function audioAttributes(
  encoding: AudioEncoding | undefined,
  tags: MediaTags | undefined,
  waveform?: WaveformMetadata,
): AudioAttributes {
  let serializedEncoding: SerializedMediaEncoding | undefined;
  if (encoding) {
    let { sampleRateHz, bitrateBps, channelMode, ...rest } = encoding;
    serializedEncoding = {
      ...rest,
      ...(sampleRateHz === undefined
        ? {}
        : { sampleRate: kilo(sampleRateHz, 'Hz') }),
      ...(bitrateBps === undefined ? {} : { bitrate: kilo(bitrateBps, 'bps') }),
      ...(channelMode === undefined
        ? {}
        : { channelMode: { code: channelMode, scheme: 'channel-mode' } }),
    };
  }

  let serializedTags: SerializedMediaTags | undefined;
  if (tags) {
    let { scheme, ...rest } = tags;
    serializedTags = {
      ...rest,
      ...(scheme === undefined
        ? {}
        : { scheme: { code: scheme, scheme: 'tag-scheme' } }),
    };
  }

  return {
    ...(serializedEncoding ? { encoding: serializedEncoding } : {}),
    ...(serializedTags ? { tags: serializedTags } : {}),
    // A skipped or failed decode is still worth persisting: it's the difference
    // between "no waveform yet" and "this file cannot produce one".
    ...(waveform ? { waveform } : {}),
  };
}

// Produce a waveform, or an honest reason for not having one.
//
// This is the fallback path, for the formats that still need a real decoder:
// FLAC, Ogg, and M4A. WAV reads its envelope straight from PCM and MP3 reads
// quantizer gains out of frame side info, so neither comes through here.
//
// The decode needs the whole file rather than a header window, so it asks for a
// second stream — which the extract runner satisfies by re-fetching and
// buffering. That is a real cost, so the budget check comes first and a file
// over it never triggers the extra read at all, rather than being fetched and
// then rejected.
export async function waveformFor(
  getStream: () => Promise<ByteStream>,
  budget: DecodeBudget,
): Promise<WaveformMetadata> {
  let skip = decodeSkipReason(budget);
  if (skip) {
    return { decodeStatus: 'skipped', decodeError: skip };
  }
  try {
    let bytes = await byteStreamToUint8Array(await getStream());
    // The container's stated rate sizes the decoding context, so the decode
    // isn't resampled before analysis.
    return await extractAudioWaveform(bytes, {
      sampleRateHz: budget.sampleRateHz,
    });
  } catch (error) {
    // A stream that won't re-read is not a reason to fail the whole extract; the
    // header-derived facts are already gathered.
    return {
      decodeStatus: 'failed',
      decodeError:
        error instanceof Error
          ? error.message
          : `Could not read audio bytes: ${String(error)}`,
    };
  }
}

// The encoding read needs only STREAMINFO, 42 bytes in — but the tag read needs
// the VORBIS_COMMENT block, which sits behind whatever other metadata blocks the
// encoder wrote. See `FLAC_METADATA_WINDOW_BYTES` for why that is much further.
export async function extractFlacAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(
    await getStream(),
    FLAC_METADATA_WINDOW_BYTES,
  );
  let { duration } = extractFlacDuration(bytes);

  // Bound before the waveform call so the decode budget can be predicted from
  // the sample rate and channel count the container already stated.
  let encoding = extractFlacEncoding(bytes);

  return {
    ...base,
    duration,
    ...audioAttributes(
      encoding,
      extractFlacTags(bytes),
      await waveformFor(getStream, {
        durationSeconds: duration,
        sampleRateHz: encoding?.sampleRateHz,
        channels: encoding?.channels,
        contentSize: base.contentSize,
      }),
    ),
  };
}

export async function extractM4aAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
  // Duration lives in the small `moov` box; the bulk of an M4A file is the
  // `mdat` media payload, which we never need. Walk the container off the
  // stream, retaining only `moov` and discarding `mdat`, so even a long
  // recording is parsed with a few KB resident rather than the whole file.
  // The base extract derives the hash/size from `options` (supplied by the
  // indexer) without re-reading, so when those are present the stream is
  // consumed exactly once — by this walk.
  let base = await extractFileDefAttributes(url, getStream, options);
  // The same walk hands back the `moov` box, which is all the encoding and tag
  // readers need — so this costs one stream rather than two.
  let { duration, moov } = await extractM4aDurationFromStream(
    await getStream(),
  );

  // Bound before the waveform call so the decode budget can be predicted from
  // the sample rate and channel count the container already stated.
  let encoding = extractM4aEncoding(moov);

  return {
    ...base,
    duration,
    ...audioAttributes(
      encoding,
      extractM4aTags(moov),
      await waveformFor(getStream, {
        durationSeconds: duration,
        sampleRateHz: encoding?.sampleRateHz,
        channels: encoding?.channels,
        contentSize: base.contentSize,
      }),
    ),
  };
}

// ID3v2 tags can be large (embedded artwork). 1 MB covers virtually all
// real-world files while still bounding worst-case memory at extract time.
const MP3_MAX_HEADER_BYTES = 1_048_576;

export async function extractMp3Attributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(await getStream(), MP3_MAX_HEADER_BYTES);
  let { duration } = extractMp3Duration(bytes);

  return {
    ...base,
    duration,
    ...audioAttributes(
      extractMp3Encoding(bytes),
      extractMp3Tags(bytes),
      await readMp3Waveform(getStream),
    ),
  };
}

// MP3 never needs a decoder for its envelope. Every frame's side info states
// a quantizer gain per granule, which is an amplitude scale readable by
// walking frame headers — and because frames are self-delimiting, the walk
// streams: it keeps a rolling buffer of a few frames and discards what it has
// passed, so neither decoded audio nor the encoded file is ever fully
// resident.
//
// That matters most here: float PCM costs roughly twenty times the encoded
// size for a 128 kbps stream, making MP3 the worst case for a full decode by a
// wide margin. This path is flat in memory regardless of duration, so it runs
// with no size ceiling at all.
//
// Falling back to a real decode when the side-info walk finds nothing would
// reintroduce exactly the cost this avoids, so a file that yields no frames
// reports the failure instead.
async function readMp3Waveform(
  getStream: () => Promise<ByteStream>,
): Promise<WaveformMetadata> {
  try {
    let envelope = await extractMp3EnvelopeFromStream(
      await getStream(),
      WAVEFORM_BAR_COUNT,
    );
    if (!envelope) {
      return {
        decodeStatus: 'failed',
        decodeError: 'No readable MPEG frames to derive an envelope from',
      };
    }
    return {
      decodeStatus: 'ok',
      algorithm: WAVEFORM_ALGORITHM_SIDE_INFO,
      barsJson: JSON.stringify(envelope.bars),
      barCount: envelope.bars.length,
      ...(envelope.durationSeconds === undefined
        ? {}
        : { durationSeconds: envelope.durationSeconds }),
      ...(envelope.sampleRateHz === undefined
        ? {}
        : { sampleRateHz: envelope.sampleRateHz }),
      // A quantizer scale carries no calibrated amplitude, so the envelope is
      // normalized to its own loudest bar and the absolute figures are left
      // unset rather than reported on a scale that isn't comparable with a
      // decoded one.
    };
  } catch (error) {
    return {
      decodeStatus: 'failed',
      decodeError:
        error instanceof Error
          ? error.message
          : `Could not read audio bytes: ${String(error)}`,
    };
  }
}

export async function extractOggAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
  // OGG duration needs the first page (codec id / sample rate) and the final
  // page's granule position — the head and tail of the file, never the audio
  // payload in between. Stream the container keeping only a small head buffer
  // and a rolling tail window, so even a long recording is parsed with
  // ~64 KB resident rather than the whole file. The base extract derives the
  // hash/size from `options` (supplied by the indexer) without re-reading, so
  // when those are present the stream is consumed exactly once — by this walk.
  let base = await extractFileDefAttributes(url, getStream, options);
  // One walk yields duration and the head the metadata readers need, so this
  // costs a single stream rather than the two a separate header read would.
  let { duration, head } = await extractOggDurationFromStream(
    await getStream(),
  );

  // Bound before the waveform call so the decode budget can be predicted from
  // the sample rate and channel count the container already stated.
  let encoding = extractOggEncoding(head);

  return {
    ...base,
    duration,
    ...audioAttributes(
      encoding,
      extractOggTags(head),
      await waveformFor(getStream, {
        durationSeconds: duration,
        sampleRateHz: encoding?.sampleRateHz,
        channels: encoding?.channels,
        contentSize: base.contentSize,
      }),
    ),
  };
}

// Everything comes from one pass over one stream.
//
// WAV is the only audio format here that needs no decoder at all: the `data`
// chunk already holds the samples. The buffered path used to read a header
// window, then take a second stream, buffer the entire file, and hand it to
// Web Audio — which allocated a float copy roughly twice the file's size to
// recover samples the file already contained.
//
// Streaming the container instead keeps only a bounded header buffer and one
// chunk of payload at a time, so memory is flat in the file's duration, and it
// costs one fetch rather than two. The envelope is true RMS over real samples,
// so unlike MP3's side-info proxy it needs no normalization and its peak and
// RMS figures mean what they say.
export async function extractWavAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let result = await extractWavFromStream(
    await getStream(),
    WAVEFORM_BAR_COUNT,
  );

  if (result.duration === undefined) {
    // No `fmt `/`data` pair means this isn't a WAVE container, which is how
    // the extractor knows to fall back to the base FileDef.
    throw new FileContentMismatchError(
      'WAV file is missing a fmt chunk with a non-zero byte rate, or a data chunk',
    );
  }

  return {
    ...base,
    duration: result.duration,
    ...audioAttributes(
      result.encoding,
      result.tags,
      result.envelope
        ? {
            decodeStatus: 'ok',
            algorithm: WAVEFORM_ALGORITHM,
            barsJson: JSON.stringify(result.envelope.bars),
            barCount: result.envelope.bars.length,
            durationSeconds: Math.round(result.duration * 1000) / 1000,
            ...(result.encoding?.sampleRateHz === undefined
              ? {}
              : { sampleRateHz: result.encoding.sampleRateHz }),
            ...(result.encoding?.channels === undefined
              ? {}
              : { channelCount: result.encoding.channels }),
            peakAmplitude: result.envelope.peak,
            rmsAmplitude: result.envelope.rms,
          }
        : {
            decodeStatus: 'failed',
            decodeError: 'No PCM payload to derive an envelope from',
          },
    ),
  };
}

// MIDI files are small — note events, not samples — so the whole file fits well
// inside a single bounded read. A megabyte is a very long sequence; anything
// larger is padding or corruption, and the walk's own event cap bounds the rest.
const MIDI_MAX_BYTES = 1_048_576;

export async function extractMidiAttributes(
  url: string,
  getStream: () => Promise<ByteStream>,
  options: ExtractOptions = {},
): Promise<SerializedFile<{ duration?: number; midi?: MidiMetadata }>> {
  let base = await extractFileDefAttributes(url, getStream, options);
  let bytes = await readFirstBytes(await getStream(), MIDI_MAX_BYTES);
  // Throws FileContentMismatchError when the file isn't SMF, which is how the
  // extractor knows to fall back to the base FileDef.
  let midi = extractMidiMetadata(bytes);

  return {
    ...base,
    ...(midi.durationSeconds === undefined
      ? {}
      : { duration: midi.durationSeconds }),
    midi,
  };
}
