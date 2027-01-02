import { defineConfig } from 'eslint/config';

import {
  GTS_LANGUAGE_OPTIONS,
  NODE_GLOBALS,
  NO_DEPRECATED_BOXEL_UI_IMPORTS,
  rootConfig,
} from '../../eslint/shared.mjs';

export default defineConfig([
  {
    ignores: ['eval-realm/**/*.gts'],
    extends: [...rootConfig('ai-assistant-evals'), NODE_GLOBALS],
  },
  {
    // The realm's config lives here because `eval:setup` uploads every file in
    // `eval-realm/`.
    files: ['eval-realm/**/*.gts'],
    languageOptions: {
      ...GTS_LANGUAGE_OPTIONS,
      // Set for the reason `rootConfig` sets it.
      parserOptions: {
        ...GTS_LANGUAGE_OPTIONS.parserOptions,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: NO_DEPRECATED_BOXEL_UI_IMPORTS,
  },
]);
