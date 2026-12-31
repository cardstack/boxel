import FileAudioIcon from '@cardstack/boxel-icons/file-audio';
import { extractOggAttributes } from '@cardstack/runtime-common/file-extract/audio';
import AudioDef, { type AudioAttributes } from './audio-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class OggDef extends AudioDef {
  static displayName = 'OGG Audio';
  static icon = FileAudioIcon;
  static acceptTypes = '.ogg,.oga,.opus,audio/ogg,audio/opus';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
    return extractOggAttributes(url, getStream, options);
  }
}

export default OggDef;
