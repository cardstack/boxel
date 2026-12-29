import File3dIcon from '@cardstack/boxel-icons/file-3d';
import { FileDef, contains, field } from './card-api';
import { Model3dMetadataField } from './file-formats/metadata-fields';
import { Model3DPreview } from './file-formats/model3d-preview';
import { MODEL3D_FAMILY_CAPTURES } from './file-formats/model3d-captures';

const EXTENSION_RE = new RegExp('\\.[^/.]+$');

export {
  model3dAttributes,
  type SerializedModel3d,
} from '@cardstack/runtime-common/file-extract/model3d';

// Re-exported for a leaf that wants to strip an extension off a file name.
export { EXTENSION_RE };

// The 3D model family. Like the audio/video families it sits directly under
// `FileDef` and supplies just two things — its icon and its live renderer —
// inheriting the four shared format shells (atom, fitted, embedded, isolated)
// and their chrome. The family's metadata lands on the `model3d` field, which
// the isolated shell renders in its `3D model` inspector section; the fitted
// hero fact reads `model3d.triangles`. Leaves (StlDef, ThreeMfDef) add only
// their `extractAttributes`, projecting each format's header facts onto that one
// field via `model3dAttributes`.
export class ThreeDModelDef extends FileDef {
  static displayName = '3D Model';
  static icon = File3dIcon;

  static previewComponent = Model3DPreview;

  // The fitted rendered still: a capture-only WebGL render with a stable
  // default camera, keyed on the file's bytes and flagged useAsThumbnail, so
  // the fitted cell shows the model through the view model's thumbnail seam
  // with the cube glyph as the fallback.
  static captures = MODEL3D_FAMILY_CAPTURES;

  @field model3d = contains(Model3dMetadataField);
}

export default ThreeDModelDef;
