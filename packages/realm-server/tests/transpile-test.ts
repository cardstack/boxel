import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  transpileJS,
  transpileModule,
} from '@cardstack/runtime-common/transpile';
import '@cardstack/runtime-common/helpers/code-equality-assertion';

module(basename(import.meta.filename), function () {
  module('Transpile', function () {
    test('can rewrite fetch()', async function (assert) {
      let transpiled = await transpileJS(
        `
        async function test() {
          return await fetch('http://test.com');
        }`,
        'test-module.ts',
      );
      assert.codeEqual(
        transpiled,
        `
        async function test() {
          return await import.meta.loader.fetch('http://test.com');
        }`,
      );
    });
  });

  test('tags exported classes with the given module identifier', async function (assert) {
    let transpiled = await transpileJS(
      `
      class Helper {}
      export class Person {}
      export default class {}
      `,
      'test-module.ts',
      { moduleIdentifier: '@cardstack/catalog/person' },
    );
    assert.codeEqual(
      transpiled,
      `
      class Helper {}
      export class Person {
        static [Symbol.for('cardstack-ident')] = ['@cardstack/catalog/person', 'Person'];
      }
      export default class {
        static [Symbol.for('cardstack-ident')] = ['@cardstack/catalog/person', 'default'];
      }
      `,
    );
  });

  test('collects the specifiers of the compiled import and export declarations', async function (assert) {
    let { importSpecifiers } = await transpileModule(
      `
      import { CardDef, Component } from '@cardstack/base/card-api';
      import type { Foo } from './types';
      import { Bar } from './bar';
      export { x } from './x';
      export * from './all';
      export * as ns from './ns';
      export class Person extends CardDef {
        static isolated = class extends Component<typeof this> {
          <template>hi</template>
        };
        bar?: Bar;
        async load() {
          return await import('./lazy');
        }
      }
      `,
      '/person.gts',
    );
    // Imports used only as types are gone from the output, the template
    // compiler's imports are in it, and `import()` became a loader call.
    assert.deepEqual([...importSpecifiers].sort(), [
      './all',
      './ns',
      './x',
      '@cardstack/base/card-api',
      '@ember/component',
      '@ember/template-factory',
    ]);
  });

  test('leaves classes untagged without a module identifier', async function (assert) {
    let transpiled = await transpileJS(
      `export class Person {}`,
      'test-module.ts',
    );
    assert.codeEqual(transpiled, `export class Person {}`);
  });

  test('can rewrite import() that has url like argument', async function (assert) {
    let transpiled = await transpileJS(
      `
      async function test() {
        return await import('./x'); 
      }`,
      'test-module.ts',
    );
    assert.codeEqual(
      transpiled,
      `
      async function test() {
        return await import.meta.loader.import(new URL('./x', import.meta.url).href); 
      }`,
    );
  });

  test('can rewrite import() that has module specifier argument', async function (assert) {
    let transpiled = await transpileJS(
      `
      async function test() {
        return await import('lodash'); 
      }`,
      'test-module.ts',
    );
    assert.codeEqual(
      transpiled,
      `
      async function test() {
        return await import.meta.loader.import('lodash'); 
      }`,
    );
  });
});
