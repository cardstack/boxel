// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig, globalIgnores } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

// A rebuild of the vendored surfaces bundles externalizes two boxel-ui
// specifiers (surfaces/README.md). Check these bundles for boxel-ui imports.
// The other vendored bundles are third-party libraries built self-contained,
// so they never name boxel-ui.
const SURFACES_BUNDLES = 'surfaces/*/index.js';

// The restricted modules, each group with its message. `no-restricted-imports`
// reads a group as gitignore patterns and the `@cardstack/boxel` rules as a
// module plus the modules under it, so each group matches the package and
// every module under it.
const RESTRICTED = [
  {
    group: ['@cardstack/boxel-ui', '@cardstack/boxel-ui/*'],
    message:
      'Pret UI must not import boxel-ui (ADR 009 §1.6). Use the Pret UI module, or move what you need into Pret UI.',
  },
];

export default defineConfig(
  baseImportsOnlyConfig(),
  globalIgnores([`!${SURFACES_BUNDLES}`]),
  {
    files: ['**/*.ts', '**/*.gts', SURFACES_BUNDLES],
    rules: {
      'no-restricted-imports': ['error', { patterns: RESTRICTED }],
      '@cardstack/boxel/no-restricted-dynamic-imports': [
        'error',
        { patterns: RESTRICTED },
      ],
      '@cardstack/boxel/no-stale-import-exemptions': [
        'error',
        { patterns: RESTRICTED },
      ],
    },
  },
);
