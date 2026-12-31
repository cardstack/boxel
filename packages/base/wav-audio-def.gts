import FileAudioIcon from '@cardstack/boxel-icons/file-audio';
import { extractWavAttributes } from '@cardstack/runtime-common/file-extract/audio';
import AudioDef, { type AudioAttributes } from './audio-file-def';
import type { ByteStream, SerializedFile } from './file-api';

export class WavDef extends AudioDef {
  static displayName = 'WAV Audio';
  static icon = FileAudioIcon;
  static acceptTypes = '.wav,audio/wav,audio/wave,audio/x-wav';

  static async extractAttributes(
    url: string,
    getStream: () => Promise<ByteStream>,
    options: { contentHash?: string; contentSize?: number } = {},
  ): Promise<SerializedFile<{ duration: number } & AudioAttributes>> {
    return extractWavAttributes(url, getStream, options);
  }
}

export default WavDef;
