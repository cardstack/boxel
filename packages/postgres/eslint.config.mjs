import { defineConfig } from 'eslint/config';

import {
  NODE_GLOBALS,
  globals,
  n,
  qunitTests,
  rootConfig,
  ts,
} from '../../eslint/shared.mjs';

// The migration directories get only the migrations block below, not the
// package's other rules.
const MIGRATIONS = ['migrations/**', 'migrations-removal/**'];

const isGlobalIgnore = (config) =>
  Object.keys(config).every((key) => key === 'ignores' || key === 'name');

export default defineConfig([
  ...[...rootConfig('postgres'), NODE_GLOBALS].map((config) =>
    isGlobalIgnore(config)
      ? config
      : { ...config, ignores: [...(config.ignores ?? []), ...MIGRATIONS] },
  ),
  qunitTests(['tests/**/*-test.{js,ts}']),
  // Lint config for migrations lives in this file, not in the migration
  // directories, because the migration runners load every file there except
  // dotfiles and package.json as a migration.
  {
    files: MIGRATIONS.map((dir) => `${dir}/*.js`),
    extends: [n.configs['flat/recommended-script']],
    languageOptions: {
      parser: ts.parser,
      sourceType: 'script',
      globals: globals.node,
    },
    rules: {
      camelcase: 'off',
      // Migrations use ES module syntax.
      'n/no-unsupported-features/es-syntax': [
        'error',
        { ignores: ['modules'] },
      ],
    },
  },
]);
