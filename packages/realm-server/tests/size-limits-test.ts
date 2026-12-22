import QUnit from 'qunit';
import { basename } from 'path';
const { module, test } = QUnit;
import {
  DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  DEFAULT_CARD_SIZE_LIMIT_BYTES,
  DEFAULT_FILE_SIZE_LIMIT_BYTES,
  DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
  fileSizeLimitFor,
} from '@cardstack/runtime-common';
import { DEFAULT_LIMITS } from '@cardstack/mcp-server/src/limits';
import {
  AUDIO_EXTENSIONS,
  FILE_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from '@cardstack/mcp-server/src/write-core';
import { sizeLimitsFromEnv } from '../lib/size-limits.ts';

const DEFAULTS = {
  card: DEFAULT_CARD_SIZE_LIMIT_BYTES,
  file: DEFAULT_FILE_SIZE_LIMIT_BYTES,
  audio: DEFAULT_AUDIO_SIZE_LIMIT_BYTES,
  video: DEFAULT_VIDEO_SIZE_LIMIT_BYTES,
};

module(basename(import.meta.filename), function () {
  test('reads each size limit from its setting', function (assert) {
    assert.deepEqual(
      sizeLimitsFromEnv({
        CARD_SIZE_LIMIT_BYTES: '1000',
        FILE_SIZE_LIMIT_BYTES: '2000',
        AUDIO_SIZE_LIMIT_BYTES: '3000',
        VIDEO_SIZE_LIMIT_BYTES: '4000',
      }),
      { card: 1000, file: 2000, audio: 3000, video: 4000 },
    );
    assert.deepEqual(sizeLimitsFromEnv({}), DEFAULTS, 'unset: the defaults');
  });

  test("a setting that isn't a positive number gets the default, never no limit", function (assert) {
    for (let bad of ['', '20MB', '0', '-1', 'NaN']) {
      assert.deepEqual(
        sizeLimitsFromEnv({
          CARD_SIZE_LIMIT_BYTES: bad,
          FILE_SIZE_LIMIT_BYTES: bad,
          AUDIO_SIZE_LIMIT_BYTES: bad,
          VIDEO_SIZE_LIMIT_BYTES: bad,
        }),
        DEFAULTS,
        JSON.stringify(bad),
      );
    }
  });

  // The connector can't import runtime-common (ADR 053 §1.2), so it keeps
  // its own copies of the realm's size defaults and of which extensions the
  // realm reads as audio or video. It must never refuse a file the realm
  // accepts (ADR 070 §1.6).
  test("the connector's size defaults are the realm's", function (assert) {
    assert.deepEqual(DEFAULT_LIMITS.writeBytes, DEFAULTS);
  });

  test('the connector classes each extension it knows as the realm does', function (assert) {
    // Limits that tell the three classes apart.
    let limits = { default: 1, audio: 2, video: 3 };
    let classes: [readonly string[], number][] = [
      [FILE_EXTENSIONS, limits.default],
      [AUDIO_EXTENSIONS, limits.audio],
      [VIDEO_EXTENSIONS, limits.video],
    ];
    for (let [extensions, limit] of classes) {
      for (let extension of extensions) {
        assert.strictEqual(
          fileSizeLimitFor(`a.${extension}`, limits),
          limit,
          extension,
        );
      }
    }
  });
});
