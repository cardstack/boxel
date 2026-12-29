import FileAudioIcon from '@cardstack/boxel-icons/file-audio';
import { extractM4aAttributes } from '@cardstack/runtime-common/file-extract/audio';
import AudioDef, { type AudioAttributes } from './audio-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class M4aDef extends AudioDef {
  static displayName = 'M4A Audio';
  static icon = FileAudioIcon;
  static acceptTypes = '.m4a,audio/mp4,audio/x-m4a';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
    return extractM4aAttributes(url, getStream, options);
  }
}

export default M4aDef;
