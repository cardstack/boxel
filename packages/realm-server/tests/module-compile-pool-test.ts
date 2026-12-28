import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { ModuleCompilePool } from '../lib/module-compile-pool.ts';

module(basename(import.meta.filename), function () {
  // A bundle of about 2 million characters. Its compile needs several hundred
  // megabytes of heap, far more than the cap the test gives its thread.
  function bundleSource() {
    let lines = [`function helper(y) { return y; }`];
    for (let i = 0; i < 20_000; i++) {
      lines.push(
        `export function f${i}(x) { let y = x * ${i}; if (y > ${i}) { return [y, "s${i}", { k: y }]; } return helper(y); }`,
      );
    }
    return lines.join('\n');
  }

  test('a thread that dies fails only the compile it was running', async function (assert) {
    let pool = new ModuleCompilePool({ threads: 1, heapLimitMb: 64 });
    try {
      let identity = { moduleIdentifier: 'https://test-realm/module' };
      let first = pool.compile(bundleSource(), '/bundle.js', identity);
      let second = pool.compile(
        `import { helper } from './helper';\nexport const value = helper(1);`,
        '/small.js',
        identity,
      );
      assert.strictEqual(
        pool.stats().queued,
        1,
        'the second compile waits behind the first',
      );

      await assert.rejects(
        first,
        /compiling \/bundle\.js ran out of its compile thread's 64 MB heap limit/,
        'the compile whose thread ran out of memory rejects, naming its file',
      );
      let compiled = await second;
      assert.deepEqual(
        compiled.importSpecifiers,
        ['./helper'],
        'the compile queued behind it completes on a new thread',
      );
      assert.strictEqual(
        pool.takeStats().threadFailures,
        1,
        'and the failure is counted for the health line',
      );
    } finally {
      await pool.close();
    }
  });

  test('a module nested too deeply to parse fails only its own compile', async function (assert) {
    let pool = new ModuleCompilePool({ threads: 1 });
    try {
      let depth = 1000;
      await assert.rejects(
        pool.compile(
          `export const nested = ${'['.repeat(depth)}${']'.repeat(depth)};`,
          '/nested.gts',
        ),
        /memory access out of bounds/,
        "the nested module crashes the thread's parser",
      );
      let { code } = await pool.compile(
        `export const Hello = <template>hello</template>;`,
        '/hello.gts',
      );
      assert.true(
        code.includes('hello'),
        'the next module on the thread compiles',
      );
    } finally {
      await pool.close();
    }
  });
});
