import File3dIcon from '@cardstack/boxel-icons/file-3d';
import { extractStlAttributes } from '@cardstack/runtime-common/file-extract/model3d';
import type { ByteStream, SerializedFile } from './file-api';
import { ThreeDModelDef, type SerializedModel3d } from './three-d-model-def';

export class StlDef extends ThreeDModelDef {
  static displayName = 'STL Mesh';
  static icon = File3dIcon;
  static acceptTypes = '.stl,model/stl,application/sla';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: {
      contentHash?: string;
      contentSize?: number;
      // Backstop bound on the bytes we're willing to sniff at index time,
      // threaded from the host (see `FileDefAttributesExtractor`); defaults to
      // the realm's standard file-size limit (`DEFAULT_FILE_SIZE_LIMIT_BYTES`),
      // the same ceiling the write path enforces, so the two stay in step.
      fileSizeLimitBytes?: number;
    } = {},
  ): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
    return extractStlAttributes(url, getStream, options);
  }
}

export default StlDef;
