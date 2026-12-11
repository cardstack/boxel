import { defineConfig, globalIgnores } from 'eslint/config';

import { boxel, rootConfig } from '../../eslint/shared.mjs';

export default defineConfig([
  globalIgnores(['scripts/bench-amd/fixtures/']),
  ...rootConfig('runtime-common'),
  {
    // Type-aware: `no-url-from-realm-identifier` needs a TypeScript program.
    files: ['**/*.ts'],
    ignores: ['**/*.d.ts'],
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { '@cardstack/boxel': boxel },
    rules: {
      '@cardstack/boxel/no-url-from-realm-identifier': 'error',
    },
  },
  {
    files: ['**/*.ts', 'etc/**/*.js'],
    rules: {
      '@cardstack/boxel/no-url-form-base-imports': 'error',
      '@cardstack/boxel/no-literal-realm-urls': 'error',
    },
  },
  {
    files: ['tests/**'],
    rules: {
      '@cardstack/boxel/no-literal-realm-urls': 'off',
    },
  },
  {
    // Only Clear makes a clearance (ADR 055 §1.3): `mint` is importable
    // where a realm's Clear and its clearance are written, and in tests.
    files: ['**/*.ts'],
    ignores: [
      'realm-procedures/clear.ts',
      'realm-procedures/clearance.ts',
      'tests/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/realm-procedures/contract',
                '**/realm-procedures/contract.ts',
              ],
              importNames: ['mint'],
              message:
                'Only a server’s Clear mints a clearance (ADR 055 §1.3).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'TSAsExpression > TSTypeReference > Identifier.typeName[name=/Clearance(View)?$/]',
          message:
            'Only a server’s Clear makes a clearance (ADR 055 §1.3); a cast is not one.',
        },
        {
          selector:
            'TSSatisfiesExpression > TSTypeReference > Identifier.typeName[name=/Clearance(View)?$/]',
          message:
            'Only a server’s Clear makes a clearance (ADR 055 §1.3); a cast is not one.',
        },
      ],
    },
  },
]);
