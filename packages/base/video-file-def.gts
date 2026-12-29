import VideoIcon from '@cardstack/boxel-icons/file-video';
import { NumberField, contains, field } from './card-api';
import { FileDef } from './file-api';
import { MediaEncodingField } from './file-formats/metadata-fields';
import type { FilePreviewComponent } from './file-formats/file-preview-stage';
import { VIDEO_FAMILY_CAPTURES } from './file-formats/video-captures';
import { VideoPreview } from './file-formats/video-preview';

export {
  videoAttributes,
  type SerializedVideoEncoding,
  type VideoAttributes,
} from '@cardstack/runtime-common/file-extract/video';

// The video family. Like `AudioDef` it sits directly under `FileDef` and keeps
// its metadata off `card-api`'s import graph, so only realms holding video pay
// for the field modules.
//
// Dimensions live here rather than on `MediaEncodingField` because they are the
// file's own shape, the same way `ImageDef` carries width and height — a
// consumer laying out a player asks the file how big it is, not how it was
// encoded.
export class VideoDef extends FileDef {
  static displayName = 'Video';
  static icon = VideoIcon;
  static acceptTypes = 'video/*';

  // The family renderer the shared shells mount through `FilePreviewStage`; the
  // mp4/mov/webm subclasses inherit it. Without it the video family fell through
  // to the generic file pane instead of a native player.
  static previewComponent: FilePreviewComponent = VideoPreview;

  @field duration = contains(NumberField);

  // As a player should lay it out: a quarter-turn rotation has already been
  // applied, so a phone video stored landscape reports its portrait shape.
  @field width = contains(NumberField);
  @field height = contains(NumberField);

  @field encoding = contains(MediaEncodingField);

  // The fitted poster frame: a capture-only decode of one deterministic
  // frame, keyed on the file's bytes and flagged useAsThumbnail, so the
  // fitted cell shows a real frame through the view model's thumbnail seam
  // with the current placeholder as the fallback.
  static captures = VIDEO_FAMILY_CAPTURES;
}

export default VideoDef;
