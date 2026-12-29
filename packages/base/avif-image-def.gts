import { extractAvifAttributes } from '@cardstack/runtime-common/file-extract/image';
import { RasterImageDef, type RasterImageAttributes } from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class AvifDef extends RasterImageDef {
  static displayName = 'AVIF Image';
  static acceptTypes = '.avif,image/avif';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{ width: number; height: number } & RasterImageAttributes>
  > {
    return extractAvifAttributes(url, getStream, options);
  }
}

export default AvifDef;
