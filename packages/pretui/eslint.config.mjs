// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

export default defineConfig(baseImportsOnlyConfig(), {
  files: ['**/*.ts', '**/*.gts'],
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
});
