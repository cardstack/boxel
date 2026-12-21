// Lints sample source with Pret UI's own eslint.config.mjs, to check that it
// rejects module references through `@cardstack/pretui/` and leaves strings
// and comments that show the prefix alone.
//   node --test scripts/eslint-config.test.mjs
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ESLint } from 'eslint';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const eslint = new ESLint({ cwd: root });

// The problems ESLint reports for `code` as if it were the file at `path`
// under packages/pretui, each as `line:rule`, with whether its message names
// the relative-path fix.
async function problems(path, code) {
  let [result] = await eslint.lintText(code, {
    filePath: join(root, path),
    warnIgnored: true,
  });
  return result.messages.map(({ line, ruleId, message, fatal }) => {
    assert.ok(!fatal, `${path} failed to parse: ${message}`);
    return {
      at: `${line}:${ruleId}`,
      relative: message.includes('by relative path'),
    };
  });
}

test('a test file that reaches Pret UI through its prefix fails lint', async () => {
  let found = await problems(
    'components/self-import.test.gts',
    [
      `import { Button } from '@cardstack/pretui/components/button';`,
      `import type { PretUISpec } from '@cardstack/pretui/pretui-component';`,
      `export { eq } from '@cardstack/pretui/helpers';`,
      `export * from '@cardstack/pretui';`,
      `const name = 'select';`,
      `export const a = () => import('@cardstack/pretui/components/select');`,
      'export const b = () => import(`@cardstack/pretui/components/${name}`);',
      `export type Kbd = typeof import('@cardstack/pretui/components/kbd');`,
      `import Helpers = require('@cardstack/pretui/helpers');`,
      `export { Button, Helpers, type PretUISpec };`,
    ].join('\n'),
  );
  let rule = (line, ruleId) => ({ at: `${line}:${ruleId}`, relative: true });
  assert.deepEqual(found, [
    rule(1, 'no-restricted-imports'),
    rule(2, 'no-restricted-imports'),
    rule(3, 'no-restricted-imports'),
    rule(4, 'no-restricted-imports'),
    rule(6, '@cardstack/boxel/no-restricted-dynamic-imports'),
    rule(7, '@cardstack/boxel/no-restricted-dynamic-imports'),
    rule(8, '@cardstack/boxel/no-restricted-dynamic-imports'),
    rule(9, 'no-restricted-imports'),
  ]);
});

test('a realm page that shows the prefix in strings and comments passes lint', async () => {
  let found = await problems(
    'showcase-self-import.gts',
    [
      `import { Button } from './components/button';`,
      `// Card authors import from '@cardstack/pretui/components/button'.`,
      `/* import { Kbd } from '@cardstack/pretui/components/kbd'; */`,
      `export const STEP = \`import { Button } from '@cardstack/pretui/components/button';\`;`,
      `export const MODULE = '@cardstack/pretui/pretui-component';`,
      `export const load = () => import('./components/select');`,
      `export { Button };`,
    ].join('\n'),
  );
  assert.deepEqual(found, []);
});
