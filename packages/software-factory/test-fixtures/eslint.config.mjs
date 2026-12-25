import { defineConfig } from 'eslint/config';

import { cardCodeConfig } from '../../../eslint/shared.mjs';

export default defineConfig(cardCodeConfig('software-factory/test-fixtures'));
