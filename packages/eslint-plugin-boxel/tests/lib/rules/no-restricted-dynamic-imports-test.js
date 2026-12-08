'use strict';

const rule = require('../../../lib/rules/no-restricted-dynamic-imports');
const RuleTester = require('eslint').RuleTester;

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
      options: [{ patterns, message: 'Use the kit module.' }],
      errors: [
        {
          messageId: 'restrictedWithMessage',
          data: {
            source: '@example/ui/components',
            message: 'Use the kit module.',
          },
        },
      ],
    },
  ],
});
