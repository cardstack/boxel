import { extractWebpAttributes } from '@cardstack/runtime-common/file-extract/image';
import { RasterImageDef, type RasterImageAttributes } from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class WebpDef extends RasterImageDef {
  static displayName = 'WebP Image';
  static acceptTypes = '.webp,image/webp';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{ width: number; height: number } & RasterImageAttributes>
  > {
    return extractWebpAttributes(url, getStream, options);
  }
}

export default WebpDef;
