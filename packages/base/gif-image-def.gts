import GifIcon from '@cardstack/boxel-icons/gif';
import { extractGifAttributes } from '@cardstack/runtime-common/file-extract/image';
import { RasterImageDef, type RasterImageAttributes } from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class GifDef extends RasterImageDef {
  static displayName = 'GIF Image';
  static icon = GifIcon;
  static acceptTypes = '.gif,image/gif';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<
    SerializedFile<{ width: number; height: number } & RasterImageAttributes>
  > {
    return extractGifAttributes(url, getStream, options);
  }
}

export default GifDef;
