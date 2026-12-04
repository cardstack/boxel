// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

// The files that still import boxel-ui, as listed in
// docs/adr/remediation/009.md. Moving an engine into Pret UI removes its
// files from both lists.
const BOXEL_UI_IMPORTERS = [
  'components/accordion.gts',
  'components/board.gts',
  'components/board.test.gts',
  'components/board.usage.gts',
  'components/email-input.gts',
  'components/grid.gts',
  'components/grid.usage.gts',
  'components/input-group.gts',
  'components/input.gts',
  'components/number-input.gts',
  'components/password-input.gts',
  'components/phone-input.gts',
  'components/search-input.gts',
  'components/select.gts',
  'components/split-panes.gts',
  'components/textarea.gts',
  'components/url-input.gts',
  'internal/forms-picker.gts',
];

export default defineConfig(baseImportsOnlyConfig(), {
  files: ['**/*.ts', '**/*.gts'],
  ignores: BOXEL_UI_IMPORTERS,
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
