import { defineConfig, globalIgnores } from 'eslint/config';

import {
  boxel,
  NO_COMPILATION_REQUIRED_TS_SELECTORS,
  NO_USER_JS_IN_NODE_RULES,
  rootConfig,
} from '../../eslint/shared.mjs';

// What mints a clearance: only a server's Clear may (ADR 055 §1.3).
const MINTERS = [
  {
    group: ['**/contract', '**/contract.ts', './contract', './contract.ts'],
    importNames: ['mint'],
    message: 'Only a server’s Clear mints a clearance (ADR 055 §1.3).',
  },
  {
    group: ['**/clearance', '**/clearance.ts', './clearance', './clearance.ts'],
    importNames: ['clearanceFrom'],
    message: 'Only a server’s Clear mints a clearance (ADR 055 §1.3).',
  },
];

// A realm's Clear, which the realm runs for each call it clears (ADR 056
// §1.1).
const CLEAR_REALM_CALL = {
  group: ['**/clear', '**/clear.ts', './clear', './clear.ts'],
  importNames: ['clearRealmCall'],
  message: 'Only the realm runs its Clear (ADR 056 §1.1).',
};

const NO_CLEARANCE_CAST = [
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
  {
    selector:
      'TSTypeAssertion > TSTypeReference > Identifier.typeName[name=/Clearance(View)?$/]',
    message:
      'Only a server’s Clear makes a clearance (ADR 055 §1.3); a cast is not one.',
  },
];

// A block that sets `no-restricted-syntax` replaces the shared one, so it
// keeps the shared erasable-syntax selectors beside its own.
const CLEARANCE_SYNTAX = [
  'error',
  ...NO_COMPILATION_REQUIRED_TS_SELECTORS,
  ...NO_CLEARANCE_CAST,
];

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
    // Much of this package runs in Node, where no user JavaScript runs (ADR
    // 064 §1.2). The loader evaluates modules, and runs only in a browser.
    ignores: ['loader.ts', 'tests/**'],
    rules: NO_USER_JS_IN_NODE_RULES,
  },
  {
    // Only Clear makes a clearance (ADR 055 §1.3): `mint`, and
    // `clearanceFrom`, which mints a realm's clearance from what Clear's
    // steps recorded, are importable where a realm's Clear and its
    // clearance are written, and in tests; the realm's Clear itself,
    // `clearRealmCall`, in the realm too. A cast to a clearance type is
    // refused everywhere else.
    files: ['**/*.ts'],
    ignores: [
      'realm-procedures/clear.ts',
      'realm-procedures/clearance.ts',
      'tests/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...MINTERS, CLEAR_REALM_CALL] },
      ],
      'no-restricted-syntax': CLEARANCE_SYNTAX,
    },
  },
  {
    files: ['realm.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: MINTERS }],
    },
  },
  {
    // A procedure reads its server through the host it declares, a `Pick`
    // of `RealmProcedureHost` (ADR 055 §1.3), never the realm itself.
    files: ['realm-procedures/procedures/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...MINTERS,
            CLEAR_REALM_CALL,
            {
              group: [
                '**/realm',
                '**/realm.ts',
                '**/index',
                '**/index.ts',
                '@cardstack/runtime-common',
              ],
              importNames: ['Realm'],
              message:
                'A procedure reads what its host declares, a Pick of RealmProcedureHost, never the Realm (ADR 055 §1.3).',
            },
          ],
        },
      ],
    },
  },
]);
