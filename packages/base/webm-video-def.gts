import FileVideoIcon from '@cardstack/boxel-icons/file-video';
import { extractWebmAttributes } from '@cardstack/runtime-common/file-extract/video';
import VideoDef, { type VideoAttributes } from './video-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class WebmDef extends VideoDef {
  static displayName = 'WebM Video';
  static icon = FileVideoIcon;
  static acceptTypes = '.webm,video/webm';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<VideoAttributes>> {
    return extractWebmAttributes(url, getStream, options);
  }
}

export default WebmDef;
