// Realm source that ESLint checks only for base-realm import specifiers,
// deprecated boxel-ui imports, and the card definition syntax.
import { defineConfig } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../../eslint/shared.mjs';

export default defineConfig(baseImportsOnlyConfig());
