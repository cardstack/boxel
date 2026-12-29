import FileAudioIcon from '@cardstack/boxel-icons/file-audio';
import { extractMp3Attributes } from '@cardstack/runtime-common/file-extract/audio';
import AudioDef, { type AudioAttributes } from './audio-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class Mp3Def extends AudioDef {
  static displayName = 'MP3 Audio';
  static icon = FileAudioIcon;
  static acceptTypes = '.mp3,audio/mpeg';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
    return extractMp3Attributes(url, getStream, options);
  }
}

export default Mp3Def;
