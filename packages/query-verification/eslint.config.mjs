import { defineConfig, globalIgnores } from 'eslint/config';

import { rootConfig } from '../../eslint/shared.mjs';

export default defineConfig([
  // The Lean model and its build output are not JavaScript.
  globalIgnores(['lean/']),
  ...rootConfig('query-verification'),
]);
