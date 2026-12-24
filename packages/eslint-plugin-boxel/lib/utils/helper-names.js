'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// A rule sees one module and can't wait for another to be read, so the names
// of the BXL helpers a module imports are looked up before it is linted. They
// belong to one lint, and one ESLint instance runs several at once, so they
// can't be a rule option.
const helperNames = new AsyncLocalStorage();

module.exports = {
  // Runs `lint` with the names `definition-syntax` checks `bxl.with` keys
  // against: `importedHelperNames`' answer for the module being linted.
  withHelperNames(names, lint) {
    return helperNames.run(names, lint);
  },
  // Undefined in an editor, where nothing looked them up.
  currentHelperNames() {
    return helperNames.getStore();
  },
};
