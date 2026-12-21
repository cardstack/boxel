'use strict';

const rule = require('../../../lib/rules/no-restricted-dynamic-imports');
const { Linter, RuleTester } = require('eslint');

const ruleTester = new RuleTester({
  languageOptions: {
    parser: require('@typescript-eslint/parser'),
    ecmaVersion: 2022,
    sourceType: 'module',
  },
});

const patterns = ['@example/ui', '@example/ui/*'];
const options = [{ patterns }];
const error = (source) => ({ messageId: 'restricted', data: { source } });

const UI_MESSAGE = 'Use the kit module.';
const KIT_MESSAGE = 'Import the kit by relative path.';
const groupOptions = [
  {
    patterns: [
      { group: patterns, message: UI_MESSAGE },
      { group: ['@example/kit', '@example/kit/*'], message: KIT_MESSAGE },
      { group: ['@example/legacy/*'] },
    ],
  },
];
const groupError = (source, message) => ({
  messageId: 'restrictedWithMessage',
  data: { source, message },
});

ruleTester.run('no-restricted-dynamic-imports', rule, {
  valid: [
    // Static imports and re-exports are `no-restricted-imports`'s.
    { code: `import { Button } from '@example/ui/components';`, options },
    { code: `export * from '@example/ui/helpers';`, options },
    { code: `import('@example/ui-extra');`, options },
    { code: `import('@example/kit/button');`, options },
    { code: `import(moduleName);`, options },
    { code: 'import(`@example/${name}/button`);', options },
    { code: `import('@example/' + name);`, options },
    { code: 'import(`@example/ui-${name}`);', options },
    { code: `loader.load('@example/ui/components');`, options },
    { code: `loader[method]('@example/ui/components');`, options },
    { code: `require('@example/kit');`, options },
    { code: `type Kit = typeof import('@example/kit');`, options },
    { code: `import(isDark ? './dark' : './light');`, options },
    // A `let` can be reassigned, so only a `const` binding is followed.
    { code: `let mod = '@example/ui/helpers'; import(mod);`, options },
    {
      code: `const mod = '@example/ui/helpers'; function load(mod) { return import(mod); }`,
      options,
    },
    { code: `import.meta.resolve('@example/kit');`, options },
    { code: `import('@example/kits/button');`, options: groupOptions },
    { code: 'import(`@example/${name}/button`);', options: groupOptions },
  ],

  invalid: [
    {
      code: `import('@example/ui');`,
      options,
      errors: [error('@example/ui')],
    },
    {
      code: `import('@example/ui/components');`,
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: 'import(`@example/ui/${name}`);',
      options,
      errors: [error('@example/ui/…')],
    },
    {
      code: `import('@example/ui/' + name);`,
      options,
      errors: [error('@example/ui/…')],
    },
    {
      code: 'import(`@example/ui${suffix}`);',
      options,
      errors: [error('@example/ui…')],
    },
    {
      code: "import(`${'@example/ui'}/components`);",
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: `import('@example/ui/components' as string);`,
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: `type Ui = typeof import('@example/ui/components');`,
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: `loader.import('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `loader['import']('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: 'loader[`import`](`@example/ui/helpers`);',
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `loader?.import('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `require('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `require.resolve('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `const mod = '@example/ui/helpers'; import(mod);`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: "const scope = '@example/ui'; import(`${scope}/${name}`);",
      options,
      errors: [error('@example/ui/…')],
    },
    {
      code: `import(isDark ? '@example/ui/components' : './light');`,
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: `import(override ?? '@example/ui/components');`,
      options,
      errors: [error('@example/ui/components')],
    },
    {
      code: 'import(String.raw`@example/ui/helpers`);',
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `const method = 'import'; loader[method]('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `import('@Example/UI/components');`,
      options,
      errors: [error('@Example/UI/components')],
    },
    {
      code: 'import(`@Example/UI/${name}`);',
      options,
      errors: [error('@Example/UI/…')],
    },
    {
      code: `import.meta.resolve('@example/ui/helpers');`,
      options,
      errors: [error('@example/ui/helpers')],
    },
    {
      code: `import('@example/ui/components');`,
      options: groupOptions,
      errors: [groupError('@example/ui/components', UI_MESSAGE)],
    },
    {
      code: `import('@example/kit/button');`,
      options: groupOptions,
      errors: [groupError('@example/kit/button', KIT_MESSAGE)],
    },
    {
      code: 'import(`@example/kit/${name}`);',
      options: groupOptions,
      errors: [groupError('@example/kit/…', KIT_MESSAGE)],
    },
    {
      code: `type Kit = typeof import('@example/kit/button');`,
      options: groupOptions,
      errors: [groupError('@example/kit/button', KIT_MESSAGE)],
    },
    {
      code: `import('@example/legacy/button');`,
      options: groupOptions,
      errors: [error('@example/legacy/button')],
    },
    {
      code: `import(isDark ? '@example/kit/dark' : '@example/ui/light');`,
      options: groupOptions,
      errors: [groupError('@example/ui/light', UI_MESSAGE)],
    },
  ],
});

// A package passes one list to this rule and to core `no-restricted-imports`,
// so both must accept and refuse the same shapes.
describe('no-restricted-dynamic-imports options', () => {
  const linter = new Linter();
  const verify = (ruleId, patterns) =>
    linter.verify(`import('./a');`, {
      plugins: { boxel: { rules: { 'no-restricted-dynamic-imports': rule } } },
      rules: { [ruleId]: ['error', { patterns }] },
    });
  for (let ruleId of [
    'no-restricted-imports',
    'boxel/no-restricted-dynamic-imports',
  ]) {
    it(`${ruleId} accepts patterns or groups`, () => {
      expect(verify(ruleId, patterns)).toEqual([]);
      expect(verify(ruleId, groupOptions[0].patterns)).toEqual([]);
    });
    it(`${ruleId} refuses a mix of patterns and groups`, () => {
      expect(() =>
        verify(ruleId, ['@example/legacy/*', { group: ['@example/ui/*'] }]),
      ).toThrow(/Key "rules"/);
    });
    it(`${ruleId} refuses an empty message`, () => {
      expect(() =>
        verify(ruleId, [{ group: ['@example/ui/*'], message: '' }]),
      ).toThrow(/Key "rules"/);
    });
  }
  // Core reads these as gitignore patterns, and this rule can't, so it
  // refuses them rather than read them differently.
  for (let pattern of [
    '@example/**/internal',
    '!@example/allowed',
    '@ex?mple/ui',
    '@example/ui/',
    '/@example/ui',
    '\\@example/ui',
    '#example',
  ]) {
    it(`boxel/no-restricted-dynamic-imports refuses ${pattern}`, () => {
      expect(() =>
        verify('boxel/no-restricted-dynamic-imports', [pattern]),
      ).toThrow(/Key "rules"/);
      expect(() =>
        verify('boxel/no-restricted-dynamic-imports', [{ group: [pattern] }]),
      ).toThrow(/Key "rules"/);
    });
  }
});
