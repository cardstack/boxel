// Run with: pnpm --dir packages/host lint:source-scanner

import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import { loaderOnlyUses, runtimeImports } from './source-scanner.mjs';

test('reports the imports a module evaluates', () => {
  let code = [
    "import { Button } from '@cardstack/pretui/components/button';",
    "import type { Theme } from '@cardstack/pretui/theme';",
    "export { Chip } from './chip';",
    "import './side-effect';",
    'async function later() {',
    "  return import('@cardstack/pretui/lazy');",
    '}',
  ].join('\n');
  assert.deepEqual(runtimeImports(code).sort(), [
    './chip',
    './side-effect',
    '@cardstack/pretui/components/button',
    '@cardstack/pretui/lazy',
  ]);
});

test('ignores imports written in comments and strings', () => {
  let code = [
    "// import { Button } from '@cardstack/pretui/components/button';",
    "/* import('@cardstack/pretui/lazy') */",
    'const inline = "import { Chip } from \'@cardstack/pretui/chip\';";',
    'const example = `',
    "import { Avatar } from '@cardstack/pretui/components/avatar';",
    "export { Badge } from '@cardstack/pretui/components/badge';",
    "await import('@cardstack/pretui/lazy');",
    '`;',
    "const message = 'fetch() not supported';",
    'export const EXAMPLE = `',
    "import StringField from '@cardstack/base/string';",
    '`;',
  ].join('\n');
  assert.deepEqual(runtimeImports(code), []);
  assert.deepEqual(loaderOnlyUses(code), []);
});

test('an import written in a string does not hide the import after it', () => {
  let code = [
    'const TIP = `',
    'export your theme first`',
    "import { Chip } from '@cardstack/pretui/chip';",
  ].join('\n');
  assert.deepEqual(runtimeImports(code), ['@cardstack/pretui/chip']);
});

test('reads the substitutions of a template literal as code', () => {
  let code =
    "const label = `${await import('@cardstack/pretui/lazy')} and import('./not-this')`;";
  assert.deepEqual(runtimeImports(code), ['@cardstack/pretui/lazy']);
});

test('a regular expression, or a division that looks like one, does not hide what follows', () => {
  let code = [
    'const TICK = /`/g;',
    'const URL = /^https?:\\/\\//i;',
    "import { Chip } from '@cardstack/pretui/chip';",
    'let half = i++ / 2; fetch(url); let rest = 1 / 2;',
    'let back = obj.return / 2; fetch(url); let café = 1 / café / 2;',
    'let mid = rect.width! / 2; fetch(url); let ok = !/x/.test(s);',
  ].join('\n');
  assert.deepEqual(runtimeImports(code), ['@cardstack/pretui/chip']);
  assert.deepEqual(loaderOnlyUses(code), [
    {
      construct: 'bare fetch',
      line: 4,
      source: 'let half = i++ / 2; fetch(url); let rest = 1 / 2;',
    },
    {
      construct: 'bare fetch',
      line: 5,
      source: 'let back = obj.return / 2; fetch(url); let café = 1 / café / 2;',
    },
    {
      construct: 'bare fetch',
      line: 6,
      source: 'let mid = rect.width! / 2; fetch(url); let ok = !/x/.test(s);',
    },
  ]);
});

test('a regular expression it cannot tell from division fails loudly', () => {
  for (let code of [
    'if (s) /`/.test(s);\nreturn fetch(s);',
    'function f() {}\n/`/.test(s);\nfetch(s);',
  ]) {
    assert.throws(() => loaderOnlyUses(code, 'example.ts'), /example\.ts/);
    assert.throws(() => runtimeImports(code, 'example.ts'), /example\.ts/);
  }
  assert.deepEqual(runtimeImports("export default /`/;\nimport('./y');"), [
    './y',
  ]);
});

test('an apostrophe in a .gts template does not hide what follows', () => {
  let code = [
    'const Help = <template>',
    "  <p>Don't import('@cardstack/pretui/lazy') here.</p>",
    '</template>;',
    "import('@cardstack/pretui/chip');",
  ].join('\n');
  assert.deepEqual(runtimeImports(code), ['@cardstack/pretui/chip']);
});
