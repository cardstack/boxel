import SvgIcon from '@cardstack/boxel-icons/file-type-svg';
import { extractSvgAttributes } from '@cardstack/runtime-common/file-extract/image';
import ImageDef from './image-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class SvgDef extends ImageDef {
  static displayName = 'SVG Image';
  static icon = SvgIcon;
  static acceptTypes = '.svg,image/svg+xml';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string } = {},
  ): Promise<SerializedFile<{ width: number; height: number }>> {
    return extractSvgAttributes(url, getStream, options);
  }
}

export default SvgDef;
