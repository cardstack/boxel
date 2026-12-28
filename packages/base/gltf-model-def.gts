import File3dIcon from '@cardstack/boxel-icons/file-3d';
import {
  extractGlbModelAttributes,
  extractGltfModelAttributes,
} from '@cardstack/runtime-common/file-extract/model3d';
import type { ByteStream, SerializedFile } from './file-api';
import { ThreeDModelDef, type SerializedModel3d } from './three-d-model-def';

// The JSON form (`.gltf`). Its buffers and textures may be external or embedded
// as base64; the header read here needs neither.
export class GltfDef extends ThreeDModelDef {
  static displayName = 'glTF Model';
  static icon = File3dIcon;
  static acceptTypes = '.gltf,model/gltf+json';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: {
      contentHash?: string;
      contentSize?: number;
      fileSizeLimitBytes?: number;
    } = {},
  ): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
    return extractGltfModelAttributes(url, getStream, options);
  }
}

// The binary form (`.glb`). The same glTF document wrapped in a chunked
// container; `parseGltf` reads only its JSON chunk, never the geometry that
// follows.
export class GlbDef extends ThreeDModelDef {
  static displayName = 'glTF Binary Model';
  static icon = File3dIcon;
  static acceptTypes = '.glb,model/gltf-binary';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: {
      contentHash?: string;
      contentSize?: number;
      fileSizeLimitBytes?: number;
    } = {},
  ): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
    return extractGlbModelAttributes(url, getStream, options);
  }
}

export default GltfDef;
