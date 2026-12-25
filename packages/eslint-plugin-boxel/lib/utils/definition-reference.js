'use strict';

const REFERENCE_URL =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';

module.exports = {
  // Where the authoring reference explains a reason code `definition-syntax`
  // reports.
  definitionReferenceURL(code) {
    return `${REFERENCE_URL}#${code}`;
  },
};
