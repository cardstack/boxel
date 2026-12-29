'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// Whether the module being linted is final: no later edit will come to use an
// import it doesn't use yet, as when a submission is linted. It belongs to one
// lint, and one ESLint instance runs several at once, so it can't be a rule
// option.
const finalSource = new AsyncLocalStorage();

module.exports = {
  // Runs `lint` on a final module.
  withFinalSource(lint) {
    return finalSource.run(true, lint);
  },
  isFinalSource() {
    return finalSource.getStore() === true;
  },
};
