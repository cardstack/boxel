import { defineConfig, globalIgnores } from 'eslint/config';

import {
  boxel,
  globals,
  qunitRecommended,
  rootConfig,
} from '../../eslint/shared.mjs';

export default defineConfig([
  globalIgnores(['scripts/bench-realm/fixtures/', 'realms/']),
  ...rootConfig('realm-server'),
  {
    // Everything here runs in Node.
    languageOptions: { globals: globals.node },
  },
  {
    files: ['tests/**/*-test.{js,ts}'],
    extends: [qunitRecommended],
    plugins: { '@cardstack/boxel': boxel },
    rules: {
      'qunit/require-expect': 'off',
      'qunit/no-conditional-assertions': 'off',
      '@cardstack/boxel/realm-server-test-template-database': 'error',
    },
  },
  {
    // Only Clear makes a clearance (ADR 055 §1.3): `mint` is importable
    // where the realm server's Clear is written, and in tests.
    files: ['**/*.ts'],
    ignores: ['realm-procedures/clear.ts', 'tests/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@cardstack/runtime-common/realm-procedures/contract'],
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
