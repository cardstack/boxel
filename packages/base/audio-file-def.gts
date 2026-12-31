import MusicIcon from '@cardstack/boxel-icons/music';
import type { BaseDefComponent } from './card-api';
import { Component, NumberField, contains, field } from './card-api';
import { FileDef } from './file-api';
import {
  MediaEncodingField,
  MediaTagsField,
  WaveformMetadataField,
} from './file-formats/metadata-fields';
import { markdownAudio } from './markdown-helpers';
import { AudioPreview } from './file-formats/audio-preview';
import type { FilePreviewComponent } from './file-formats/file-preview-stage';

export {
  audioAttributes,
  waveformFor,
  type AudioAttributes,
  type SerializedMediaEncoding,
  type SerializedMediaTags,
} from '@cardstack/runtime-common/file-extract/audio';

export class AudioDef extends FileDef {
  static displayName = 'Audio';
  static icon = MusicIcon;
  static acceptTypes = 'audio/*';
  // An audio file whose content type never arrived still presents as audio
  // rather than a generic file, so the family is pinned instead of left to
  // MIME/extension inference — matching how `ImageDef` pins its own family.
  // `previewKind` stays inferred, since a waveform is the same for every codec.
  static fileFamily = 'audio';

  @field duration = contains(NumberField);

  // How the stream is encoded, read from the container's own header.
  @field encoding = contains(MediaEncodingField);

  // What the track says about itself. Empty for anything untagged, which is most
  // audio that wasn't ripped or published.
  @field tags = contains(MediaTagsField);

  // The decoded amplitude envelope. Unlike every other field here this requires
  // a real decoder rather than a header read, so it carries its own status and
  // is the one audio fact that can legitimately be missing. MIDI deliberately
  // does not inherit it — a note sequence has no amplitude until something
  // synthesizes it.
  @field waveform = contains(WaveformMetadataField);

  // The four formats come from FileDef's shared shells; the family supplies only
  // the renderer that draws its waveform and mounts the player.
  static previewComponent: FilePreviewComponent = AudioPreview;

  // Markdown has no native audio syntax, but CommonMark passes raw HTML
  // through, so we emit an inline `<audio controls>` so the Spec preview,
  // docs, and downstream consumers render a real player rather than a bare
  // link — matching what ImageDef does for `<img>`.
  static markdown: BaseDefComponent = class Markdown extends Component<
    typeof AudioDef
  > {
    get text() {
      let model = this.args.model;
      if (!model) {
        return '';
      }
      let url = model.url ?? model.sourceUrl ?? '';
      let name = model.name ?? '';
      if (!url && !name) {
        return '';
      }
      return markdownAudio(name, url);
    }
    <template>{{this.text}}</template>
  };
}

export default AudioDef;
