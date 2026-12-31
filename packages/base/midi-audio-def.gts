import KeyboardMusicIcon from '@cardstack/boxel-icons/keyboard-music';
import { extractMidiAttributes } from '@cardstack/runtime-common/file-extract/audio';
import { NumberField, contains, field } from './card-api';
import { FileDef, type ByteStream, type SerializedFile } from './file-api';
import { MidiMetadataField } from './file-formats/metadata-fields';
import { MidiPreview } from './file-formats/midi-preview';
import type { MidiMetadata } from './midi-meta-extractor';
import type { FilePreviewComponent } from './file-formats/file-preview-stage';

// MIDI extends `FileDef` rather than `AudioDef` on purpose.
//
// A Standard MIDI File is symbolic performance data: a list of which notes to
// play and when, with no sound until a synthesizer renders it. It therefore has
// none of what `AudioDef` declares — no sample rate, no bit depth, no channel
// layout, and no amplitude envelope to decode. Inheriting those would make every
// MIDI file advertise fields it can never fill.
//
// The taxonomy registry already models this as its own `music` family, distinct
// from `audio`, and this is the class that realizes that distinction.
export class MidiDef extends FileDef {
  static displayName = 'MIDI Sequence';
  static icon = KeyboardMusicIcon;
  static acceptTypes = '.mid,.midi,audio/midi,audio/x-midi';
  // The registry already models MIDI as its own `music` family; pin it so a
  // `.mid` served without a content type still routes there rather than to a
  // generic file profile.
  static fileFamily = 'music';

  // Derived by walking the tempo map to the last event, so a piece that changes
  // tempo reports the time it actually takes rather than an average.
  @field duration = contains(NumberField);

  @field midi = contains(MidiMetadataField);

  // The sequence has no sound to play and no waveform to draw, so its renderer
  // presents the symbolic performance instead: a pitch band and a fact summary.
  static previewComponent: FilePreviewComponent = MidiPreview;

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration?: number; midi?: MidiMetadata }>> {
    return extractMidiAttributes(url, getStream, options);
  }
}

export default MidiDef;
