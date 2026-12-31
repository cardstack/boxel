import JpgIcon from '@cardstack/boxel-icons/file-type-jpg';
import { extractJpgAttributes } from '@cardstack/runtime-common/file-extract/image';
import { RasterImageDef, type RasterImageAttributes } from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class JpgDef extends RasterImageDef {
  static displayName = 'JPEG Image';
  static icon = JpgIcon;
  static acceptTypes = '.jpg,.jpeg,image/jpeg';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{ width: number; height: number } & RasterImageAttributes>
  > {
    return extractJpgAttributes(url, getStream, options);
  }
}

export default JpgDef;
