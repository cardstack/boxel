import { defineConfig, globalIgnores } from 'eslint/config';

import {
  boxel,
  globals,
  NO_COMPILATION_REQUIRED_TS_SELECTORS,
  NO_USER_JS_IN_NODE_RULES,
  qunitRecommended,
  rootConfig,
} from '../../eslint/shared.mjs';

// What mints a clearance: only a server's Clear may (ADR 055 §1.3).
const MINTERS = [
  {
    group: ['@cardstack/runtime-common/realm-procedures/contract'],
    importNames: ['mint'],
    message: 'Only a server’s Clear mints a clearance (ADR 055 §1.3).',
  },
  {
    group: ['@cardstack/runtime-common/realm-procedures/clearance'],
    importNames: ['clearanceFrom'],
    message: 'Only a server’s Clear mints a clearance (ADR 055 §1.3).',
  },
];

// A realm's Clear, which only the realm runs (ADR 056 §1.1).
const CLEAR_REALM_CALL = {
  group: ['@cardstack/runtime-common/realm-procedures/clear'],
  importNames: ['clearRealmCall'],
  message: 'Only the realm runs its Clear (ADR 056 §1.1).',
};

// The realm server's Clear, which runs for a call only through
// `executeProcedure` (ADR 055 §1.5).
const SERVER_CLEAR = {
  group: ['**/clear', '**/clear.ts', './clear', './clear.ts'],
  importNames: ['clear'],
  message:
    'The realm server’s Clear runs a call only through `executeProcedure`, from `realm-procedures/server.ts` (ADR 055 §1.5).',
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
  globalIgnores(['scripts/bench-realm/fixtures/', 'realms/']),
  ...rootConfig('realm-server'),
  {
    // Everything here runs in Node.
    languageOptions: { globals: globals.node },
  },
  {
    // No Node process runs user JavaScript (ADR 064 §1.2). Tests compile
    // only fixtures this repository holds.
    ignores: ['tests/**'],
    rules: NO_USER_JS_IN_NODE_RULES,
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
    // Only Clear makes a clearance (ADR 055 §1.3): `mint`, and a realm's
    // `clearanceFrom`, are importable where the realm server's Clear is
    // written, and in tests, and a cast to a clearance type is refused
    // everywhere else. A realm's Clear, `clearRealmCall`, is the realm's to
    // run, and the realm server's, `clear`, is run only by its runner
    // (`realm-procedures/server.ts`) and the adapter over it (`http.ts`).
    files: ['**/*.ts'],
    ignores: [
      'realm-procedures/clear.ts',
      'realm-procedures/server.ts',
      'realm-procedures/http.ts',
      'tests/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...MINTERS, CLEAR_REALM_CALL, SERVER_CLEAR] },
      ],
      'no-restricted-syntax': CLEARANCE_SYNTAX,
    },
  },
  {
    files: ['realm-procedures/server.ts', 'realm-procedures/http.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [...MINTERS, CLEAR_REALM_CALL] },
      ],
      'no-restricted-syntax': CLEARANCE_SYNTAX,
    },
  },
]);
