'use strict';

const requireIndex = require('requireindex');
const noop = require('ember-eslint-parser/noop');
const {
  indexingStage,
} = require('../../runtime-common/etc/indexing-stage.cjs');
const { definitionReferenceURL } = require('./utils/definition-reference');
const { withImportedTargets } = require('./utils/imported-targets');
const { withFinalSource } = require('./utils/final-source');
const pkg = require('../package.json');

const plugin = {
  meta: {
    name: pkg.name,
    version: pkg.version,
  },
  rules: requireIndex(`${__dirname}/rules`),
  utils: { definitionReferenceURL, withImportedTargets, withFinalSource },
  processors: {
    // https://eslint.org/docs/developer-guide/working-with-plugins#file-extension-named-processor
    noop,
  },
};

// How lint treats a card definition outside the supported syntax at each stage
// of the indexing rollout (ADR 066 §1.10).
const DEFINITION_SEVERITY = {
  shadow: 'off',
  'browser-fallback': 'warn',
  'node-only': 'error',
};

// Flat configs. They name no parser: a consuming config sets the one its
// files need (`ember-eslint-parser` for `.gts` and `.gjs`).
plugin.configs = {
  base: {
    name: '@cardstack/boxel/base',
    plugins: { '@cardstack/boxel': plugin },
  },
  recommended: {
    name: '@cardstack/boxel/recommended',
    plugins: { '@cardstack/boxel': plugin },
    rules: require('./recommended-rules'),
  },
  // For the source of any realm but the base realm. The stage is read when a
  // config asks for this one.
  get definitions() {
    return {
      name: '@cardstack/boxel/definitions',
      plugins: { '@cardstack/boxel': plugin },
      rules: {
        '@cardstack/boxel/definition-syntax':
          DEFINITION_SEVERITY[indexingStage()],
      },
    };
  },
};

module.exports = plugin;
