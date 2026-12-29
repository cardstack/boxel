import FileVideoIcon from '@cardstack/boxel-icons/file-video';
import { extractMp4Attributes } from '@cardstack/runtime-common/file-extract/video';
import VideoDef, { type VideoAttributes } from './video-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class Mp4Def extends VideoDef {
  static displayName = 'MP4 Video';
  static icon = FileVideoIcon;
  static acceptTypes = '.mp4,.m4v,video/mp4';

  protected static containerLabel = 'MP4';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<VideoAttributes>> {
    return extractMp4Attributes(url, getStream, options, this.containerLabel);
  }
}

export default Mp4Def;
