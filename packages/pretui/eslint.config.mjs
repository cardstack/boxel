// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig, globalIgnores } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

// The vendored surfaces bundles are the one JS source that can import
// boxel-ui: a rebuild externalizes two boxel-ui specifiers unless their import
// lines are rewritten (surfaces/README.md). They are linted for this rule only.
const SURFACES_BUNDLES = 'surfaces/*/index.js';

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
            {
              group: ['@cardstack/boxel-ui', '@cardstack/boxel-ui/*'],
              message:
                'Pret UI must not import boxel-ui (ADR 009 §1.6). Use the Pret UI module, or move what you need into Pret UI.',
            },
          ],
        },
      ],
    },
  },
);
