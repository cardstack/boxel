// Realm source that ESLint checks only for base-realm import specifiers, for
// the card definition syntax, for imports of boxel-ui, which Pret UI must not
// depend on (ADR 009 §1.6), and for Pret UI files that import each other
// through `@cardstack/pretui/`.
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
  // Every file here, tests, usage pages, demos and showcase included, reaches
  // another Pret UI module by relative path. The prefix names a copy built
  // elsewhere: `boxel test` serves it from the Pret UI the CLI ships, so a
  // test that imports through it tests that copy, not this source. Host's
  // scoped-CSS registry also records only relative imports within the
  // package (packages/host/lib/bundled-scoped-css.mjs), so when a bundled
  // module imports through the prefix, a card's prerendered HTML can arrive
  // without the imported module's styles. Strings and comments that show the
  // prefix to card authors are not module references, and none of these rules
  // treats them as imports.
  {
    group: ['@cardstack/pretui', '@cardstack/pretui/*'],
    message:
      'Import another Pret UI module by relative path, such as `./select` or `../helpers`. Through `@cardstack/pretui/`, `boxel test` loads the copy the CLI ships instead of this source.',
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
