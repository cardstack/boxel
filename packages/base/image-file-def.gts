import { ImageDef, contains, field } from './card-api';
import enumField from './enum';
import StringField from './string';
import type { CaptureSpec } from './card-api';
import { IMAGE_RENDITION_CAPTURES } from './file-formats/image-captures';
import {
  ColorProfileField,
  ExifMetadataField,
} from './file-formats/metadata-fields';
import type { ImageAnimation } from '@cardstack/runtime-common/file-extract/image';

export {
  rasterImageAttributes,
  type ImageAnimation,
  type RasterImageAttributes,
  type SerializedColorProfile,
} from '@cardstack/runtime-common/file-extract/image';

export { ImageDef };
export default ImageDef;

// Raster images, as distinct from vector ones. The split exists to make field
// legality explicit rather than to add a rendering layer: encoded pixels have a
// bit depth, a channel count, and possibly a camera behind them, while an SVG
// has none of those — so `SvgDef` extends `ImageDef` directly and everything
// that decodes to a pixel grid extends this.
//
// These fields live here, and not on `ImageDef` in `card-api`, on purpose.
// `card-api` statically imports FileDef's format templates, so anything it
// reaches lands in the dependency graph of every card in every realm. Attaching
// image metadata one level down means only realms that actually hold image
// files pay for the metadata field modules.
const ANIMATION_VALUES: ImageAnimation[] = ['animated', 'still'];

export class RasterImageDef extends ImageDef {
  static displayName = 'Raster Image';

  // The srcset renditions, merged over `ImageDef`'s `thumb` by
  // `getCaptures`. Declared here and not on `ImageDef` so vectors never
  // pay for them: srcset excludes SVG, and class placement is the only
  // exclusion lever the declaration system offers. See `image-captures` for
  // the boxes and the animated-file residual.
  static captures: Record<string, CaptureSpec> = IMAGE_RENDITION_CAPTURES;

  // What the camera recorded: body, lens, exposure, and where the shutter was
  // pressed. Empty for anything generated rather than photographed, which is
  // most images in most realms.
  @field exif = contains(ExifMetadataField);

  // How the pixels are encoded, read from the container's own header. See
  // `ExifMetadataField` for why this is a sibling of `exif` rather than nested
  // inside it.
  @field colorProfile = contains(ColorProfileField);

  // Whether the file holds more than one frame, read from the container:
  // `'animated'` or `'still'`. A rendition is a still of the first frame, so
  // `ImagePreview` offers srcset only where this rules animation out. Empty
  // when the format's reader couldn't tell within its read window, or when the
  // row predates the field. A string rather than a BooleanField because
  // BooleanField reads and serializes an unset value as `false`, which would
  // turn "unknown" into "still".
  @field animation = contains(
    enumField(StringField, { options: ANIMATION_VALUES }),
  );
}
