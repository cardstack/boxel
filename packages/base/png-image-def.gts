import PngIcon from '@cardstack/boxel-icons/file-type-png';
import { extractPngAttributes } from '@cardstack/runtime-common/file-extract/image';
import { RasterImageDef, type RasterImageAttributes } from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class PngDef extends RasterImageDef {
  static displayName = 'PNG Image';
  static icon = PngIcon;
  static acceptTypes = '.png,image/png';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{ width: number; height: number } & RasterImageAttributes>
  > {
    return extractPngAttributes(url, getStream, options);
  }
}

export default PngDef;
