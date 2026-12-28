import { module, test } from 'qunit';

import {
  contentTagPreprocessor,
  loadContentTag,
} from '@cardstack/runtime-common/content-tag-loader';

// Runs content-tag's browser build, which is a different file from the one
// Node loads. The rest of the page shares its one wasm instance.
module('Unit | content-tag recovery', function () {
  test('a source nested too deeply to parse fails only its own parse', async function (assert) {
    await loadContentTag();
    let preprocessor = contentTagPreprocessor();
    let depth = 1000;
    let hello = `export const Hello = <template>hello</template>;`;
    let nested = `export const nested = ${'['.repeat(depth)}${']'.repeat(depth)};`;

    // One crash is enough to break an instance where the wasm's stack overflows
    // first. Where the engine's does, each crash uses up part of the wasm's
    // stack, and the instance breaks after a few.
    for (let crash = 1; crash <= 10; crash++) {
      assert.throws(
        () => preprocessor.parse(nested),
        `parse ${crash} of the nested source crashes`,
      );
    }

    for (let [parser, description] of [
      [preprocessor, 'the preprocessor that crashed'],
      [contentTagPreprocessor(), 'a new preprocessor'],
    ] as const) {
      assert.deepEqual(
        parser.parse(hello).map((template) => template.contents),
        ['hello'],
        `${description} parses the next source`,
      );
    }
  });
});
