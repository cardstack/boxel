'use strict';

const rule = require('../../../lib/rules/no-stale-import-exemptions');
const RuleTester = require('eslint').RuleTester;

const ruleTester = new RuleTester({
  languageOptions: {
    parser: require('@typescript-eslint/parser'),
    ecmaVersion: 2022,
    sourceType: 'module',
  },
});

const options = [{ patterns: ['@example/ui', '@example/ui/*'] }];
const stale = (line) => ({ messageId: 'stale', line });
const groupOptions = [
  {
    patterns: [
      { group: ['@example/ui', '@example/ui/*'], message: 'Use the kit.' },
      { group: ['@example/kit/*'], message: 'Import by relative path.' },
    ],
  },
];

ruleTester.run('no-stale-import-exemptions', rule, {
  valid: [
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import { Select } from '@example/kit/select';`,
      ].join('\n'),
      options: groupOptions,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import { Select } from '@example/ui/components';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports -- no kit counterpart yet',
        `import { Select } from '@example/ui/components';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '/* eslint-disable-next-line no-restricted-imports */',
        `import { Select } from '@example/ui/components';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        'import {',
        '  Select,',
        '  Input,',
        `} from '@example/ui/components';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import type { SelectSignature } from '@example/ui/components';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-console, no-restricted-imports',
        `import { cn } from '@example/ui/helpers';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `export { cn } from '@example/ui/helpers';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `export * from '@example/ui';`,
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import ui = require('@example/ui');`,
      ].join('\n'),
      options,
    },
    {
      code: `import { cn } from '@example/ui/helpers'; // eslint-disable-line no-restricted-imports`,
      options,
    },
    {
      code: [
        "declare module '@example/kit' {",
        '  // eslint-disable-next-line no-restricted-imports',
        `  import { Select } from '@example/ui/components';`,
        '}',
      ].join('\n'),
      options,
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import { Select } from '@Example/UI/components';`,
      ].join('\n'),
      options,
    },
    {
      code: ['// eslint-disable-next-line no-console', 'console.log(1);'].join(
        '\n',
      ),
      options,
    },
  ],

  invalid: [
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        `import { Select } from '@example/kit/select';`,
      ].join('\n'),
      options,
      errors: [stale(1)],
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports -- no kit counterpart yet',
        `import { Select } from '@example/kit/select';`,
      ].join('\n'),
      options,
      errors: [stale(1)],
    },
    {
      code: [
        `import { Select } from '@example/kit/select';`,
        '',
        '// eslint-disable-next-line no-restricted-imports',
        'const answer = 42;',
      ].join('\n'),
      options,
      errors: [stale(3)],
    },
    {
      code: [
        '// eslint-disable-next-line no-restricted-imports',
        '',
        `import { Select } from '@example/ui/components';`,
      ].join('\n'),
      options,
      errors: [stale(1)],
    },
    {
      code: [
        `import { Select } from '@example/kit/select';`,
        '// eslint-disable-next-line no-restricted-imports',
      ].join('\n'),
      options,
      errors: [stale(2)],
    },
    {
      code: [
        '// eslint-disable-next-line no-console, no-restricted-imports',
        `import { cn } from '@example/kit/helpers';`,
      ].join('\n'),
      options,
      errors: [stale(1)],
    },
    {
      code: `import { cn } from '@example/kit/helpers'; // eslint-disable-line no-restricted-imports`,
      options,
      errors: [stale(1)],
    },
    {
      code: `import { cn } from '@example/kits/helpers'; // eslint-disable-line no-restricted-imports`,
      options: groupOptions,
      errors: [stale(1)],
    },
  ],
});
