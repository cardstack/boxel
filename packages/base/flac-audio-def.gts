import FileAudioIcon from '@cardstack/boxel-icons/file-audio';
import { extractFlacAttributes } from '@cardstack/runtime-common/file-extract/audio';
import AudioDef, { type AudioAttributes } from './audio-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class FlacDef extends AudioDef {
  static displayName = 'FLAC Audio';
  static icon = FileAudioIcon;
  static acceptTypes = '.flac,audio/flac,audio/x-flac';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
    return extractFlacAttributes(url, getStream, options);
  }
}

export default FlacDef;
