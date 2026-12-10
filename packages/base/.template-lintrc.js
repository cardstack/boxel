'use strict';

module.exports = {
  extends: ['recommended', '@cardstack/template-lint:recommended'],
  plugins: ['../template-lint/plugin'],
  rules: {
    // Every template here is in a `.gts` file, where `<Input>` and
    // `<Textarea>` are whatever the file imports (Pret UI's, in practice),
    // never Ember's built-in components. The rule can't tell, and its
    // autofix turns the imported component's arguments into attributes.
    'no-unknown-arguments-for-builtin-components': 'off',
  },
};
