import QUnit from 'qunit';
const { module, test } = QUnit;
import { createRequire } from 'node:module';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { forceGc } from './helpers/prettier-test-utils.ts';

type ContentTag = typeof import('content-tag');

// `patches/content-tag@*.patch` replaces content-tag's wasm instance after a
// call that crashed. Results made by the old instance point into its memory, so
// they must never be read from, or freed in, the new one.
module(basename(import.meta.filename), function () {
  let require = createRequire(import.meta.url);
  let hostRequire = createRequire(
    resolve(import.meta.dirname, '../../host/package.json'),
  );
  let copies: [string, () => ContentTag][] = [
    ['the copy Boxel and ESLint use', () => require('content-tag')],
    [
      'the copy ember-template-lint uses',
      () =>
        createRequire(hostRequire.resolve('ember-template-lint'))(
          'content-tag',
        ),
    ],
  ];
  let nested = `export const nested = ${'['.repeat(1000)}${']'.repeat(1000)};`;
  let hello = `export const Hello = <template>hello</template>;`;

  for (let [name, load] of copies) {
    test(`${name} drops the results of an instance that crashed`, async function (assert) {
      let { Preprocessor } = load();
      let preprocessor = new Preprocessor();
      let expected = preprocessor.process(hello).code;
      let held = preprocessor.process(hello);
      for (let i = 0; i < 50; i++) {
        new Preprocessor().process(hello);
      }

      assert.throws(
        () => preprocessor.parse(nested),
        /memory access out of bounds/,
        'the nested source crashes the parser',
      );
      assert.strictEqual(
        preprocessor.process(hello).code,
        expected,
        'the next source is processed as before the crash',
      );
      assert.throws(
        () => held.code,
        /this result was lost when a later parse crashed/,
        'a result from before the crash refuses to be read',
      );

      // Finalizers of the dropped results run in a task after the collection.
      assert.true(forceGc(), 'the dropped results are collected');
      await delay(50);
      assert.strictEqual(
        preprocessor.process(hello).code,
        expected,
        'collecting the dropped results leaves the new instance working',
      );
    });
  }
});
