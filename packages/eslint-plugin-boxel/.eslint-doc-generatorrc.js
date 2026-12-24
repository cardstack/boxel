'use strict';

const prettier = require('prettier');

/** @type {import('eslint-doc-generator').GenerateOptions} */
module.exports = {
  // Its severity follows the indexing rollout stage, which the generated docs
  // must not depend on.
  ignoreConfig: ['definitions'],
  // The repo-wide pre-commit hook runs prettier over generated docs, so the
  // generator must emit prettier-formatted output or the "generated files are
  // up to date" CI check can never match the committed files.
  postprocess: async (content, path) =>
    prettier.format(content, {
      ...(await prettier.resolveConfig(path)),
      parser: 'markdown',
    }),
};
