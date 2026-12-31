import {
  DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
} from '@cardstack/runtime-common';

export interface SizeLimits {
  card: number;
  file: number;
  audio: number;
  video: number;
}

// The size limits a realm holds writes to, from the `*_SIZE_LIMIT_BYTES`
// settings, read once here so the realms and the MCP connector, which refuses
// an oversize write before sending it, hold writes to the same limits. A
// setting that isn't a positive number gets the default: since `size > NaN` is
// false, reading it as is would let a write of any size through.
export function sizeLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SizeLimits {
  return {
    card: limit(env.CARD_SIZE_LIMIT_BYTES, DEFAULT_CARD_SIZE_LIMIT_BYTES),
    file: limit(env.FILE_SIZE_LIMIT_BYTES, DEFAULT_FILE_SIZE_LIMIT_BYTES),
    audio: limit(env.AUDIO_SIZE_LIMIT_BYTES, DEFAULT_AUDIO_SIZE_LIMIT_BYTES),
    video: limit(env.VIDEO_SIZE_LIMIT_BYTES, DEFAULT_VIDEO_SIZE_LIMIT_BYTES),
  };
}

function limit(setting: string | undefined, fallback: number): number {
  let value = Number(setting);
  return setting !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
