// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig, globalIgnores } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

// A rebuild of the vendored surfaces bundles externalizes two boxel-ui
// specifiers (surfaces/README.md). Check these bundles for boxel-ui imports.
// The other vendored bundles are third-party libraries built self-contained,
// so they never name boxel-ui.
const SURFACES_BUNDLES = 'surfaces/*/index.js';

// `no-restricted-imports` reads these as gitignore patterns and the
// `@cardstack/boxel` rules as a module plus the modules under it, so both
// match boxel-ui and every module under it.
const BOXEL_UI_PATTERNS = ['@cardstack/boxel-ui', '@cardstack/boxel-ui/*'];
const BOXEL_UI_IMPORT_MESSAGE =
  'Pret UI must not import boxel-ui (ADR 009 §1.6). Use the Pret UI module, or move what you need into Pret UI.';

export default defineConfig(
  baseImportsOnlyConfig(),
  globalIgnores([`!${SURFACES_BUNDLES}`]),
  {
    files: ['**/*.ts', '**/*.gts', SURFACES_BUNDLES],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: BOXEL_UI_PATTERNS, message: BOXEL_UI_IMPORT_MESSAGE },
          ],
        },
      ],
      '@cardstack/boxel/no-restricted-dynamic-imports': [
        'error',
        { patterns: BOXEL_UI_PATTERNS, message: BOXEL_UI_IMPORT_MESSAGE },
      ],
      '@cardstack/boxel/no-stale-import-exemptions': [
        'error',
        { patterns: BOXEL_UI_PATTERNS },
      ],
    },
  },
);
