'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// A rule sees one module and can't wait for another to be read, so what a
// module's imports lead to is looked up before it is linted. The answer belongs
// to one lint, and one ESLint instance runs several at once, so it can't be a
// rule option.
const importedTargets = new AsyncLocalStorage();

module.exports = {
  // Runs `lint` with what `definition-syntax` judges the module's imports by:
  // the answer `importedTargets` in `runtime-common/definition-resolver` gives
  // for the module being linted.
  withImportedTargets(targets, lint) {
    return importedTargets.run(targets, lint);
  },
  // Undefined in an editor, where nothing looked them up.
  currentImportedTargets() {
    return importedTargets.getStore();
  },
};
