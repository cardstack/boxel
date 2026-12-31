import PrinterIcon from '@cardstack/boxel-icons/printer';
import { extractThreeMfAttributes } from '@cardstack/runtime-common/file-extract/model3d';
import type { ByteStream, SerializedFile } from './file-api';
import { ThreeDModelDef, type SerializedModel3d } from './three-d-model-def';

export class ThreeMfDef extends ThreeDModelDef {
  static displayName = '3MF Package';
  static icon = PrinterIcon;
  static acceptTypes = '.3mf,model/3mf,application/vnd.ms-3mfdocument';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: {
      contentHash?: string;
      contentSize?: number;
      // Backstop bound on the bytes we're willing to read at index time,
      // threaded from the host (see `FileDefAttributesExtractor`); defaults to
      // the realm's standard file-size limit (`DEFAULT_FILE_SIZE_LIMIT_BYTES`),
      // the same ceiling the write path enforces, so the two stay in step.
      fileSizeLimitBytes?: number;
    } = {},
  ): Promise<SerializedFile<Partial<{ model3d: SerializedModel3d }>>> {
    return extractThreeMfAttributes(url, getStream, options);
  }
}

export default ThreeMfDef;
