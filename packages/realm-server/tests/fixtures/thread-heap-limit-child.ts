// Run by node-definition-pool-test in a process started with a
// `--max-old-space-size` far above the pool's heap limit. It parses a module
// too large for a 128 MB thread, though not refused for its size, and prints what the parse gave.
import { NodeDefinitionPool } from '../../lib/node-definition-pool.ts';

let lines = [`function helper(y) { return y; }`];
for (let i = 0; i < 8_000; i++) {
  lines.push(
    `export function f${i}(x) { let y = x * ${i}; if (y > ${i}) { return [y, "s${i}", { k: y }]; } return helper(y); }`,
  );
}

let pool = new NodeDefinitionPool({ threads: 1, heapLimitMb: 128 });
try {
  await pool.parseModule('http://test/bundle.js', lines.join('\n'));
  console.log('parsed');
} catch (e) {
  console.log((e as Error).message);
} finally {
  await pool.close();
}
