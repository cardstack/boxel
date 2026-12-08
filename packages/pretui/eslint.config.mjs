// Realm source that ESLint checks only for base-realm import specifiers, and
// for imports of boxel-ui, which Pret UI must not depend on (ADR 009 §1.6).
import { defineConfig, globalIgnores } from 'eslint/config';

import { baseImportsOnlyConfig } from '../../eslint/shared.mjs';

// A rebuild of the vendored surfaces bundles externalizes two boxel-ui
// specifiers (surfaces/README.md). Check these bundles for boxel-ui imports.
const SURFACES_BUNDLES = 'surfaces/*/index.js';
const BOXEL_UI_PACKAGE = '@cardstack/boxel-ui';
const BOXEL_UI_IMPORT_MESSAGE =
  'Pret UI must not import boxel-ui (ADR 009 §1.6). Use the Pret UI module, or move what you need into Pret UI.';

// Keep the literal prefix up to the first value that depends on runtime data.
function knownStringStart(node) {
  switch (node?.type) {
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return knownStringStart(node.expression);
    case 'BinaryExpression': {
      if (node.operator !== '+') {
        return;
      }
      const left = knownStringStart(node.left);
      if (!left?.complete) {
        return left;
      }
      const right = knownStringStart(node.right);
      return {
        text: left.text + (right?.text ?? ''),
        complete: right?.complete ?? false,
      };
    }
    case 'TemplateLiteral': {
      let text = node.quasis[0].value.cooked;
      for (const [index, expression] of node.expressions.entries()) {
        const part = knownStringStart(expression);
        text += part?.text ?? '';
        if (!part?.complete) {
          return { text, complete: false };
        }
        text += node.quasis[index + 1].value.cooked;
      }
      return { text, complete: true };
    }
    case 'Literal':
      if (typeof node.value === 'string') {
        return { text: node.value, complete: true };
      }
      return;
    default:
      return;
  }
}

const noDynamicBoxelUIImports = {
  meta: { schema: [] },
  create(context) {
    function check(specifier) {
      const start = knownStringStart(specifier);
      if (
        start &&
        (start.text.startsWith(`${BOXEL_UI_PACKAGE}/`) ||
          (start.complete && start.text === BOXEL_UI_PACKAGE))
      ) {
        context.report({ node: specifier, message: BOXEL_UI_IMPORT_MESSAGE });
      }
    }

    return {
      'ImportExpression, TSImportType'(node) {
        check(node.source);
      },
      'CallExpression[callee.type=MemberExpression][callee.computed=false][callee.property.name=import]'(
        node,
      ) {
        check(node.arguments[0]);
      },
    };
  },
};

export default defineConfig(
  baseImportsOnlyConfig(),
  globalIgnores([`!${SURFACES_BUNDLES}`]),
  {
    files: ['**/*.ts', '**/*.gts', SURFACES_BUNDLES],
    plugins: {
      pretui: {
        rules: { 'no-dynamic-boxel-ui-imports': noDynamicBoxelUIImports },
      },
    },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [BOXEL_UI_PACKAGE, `${BOXEL_UI_PACKAGE}/*`],
              message: BOXEL_UI_IMPORT_MESSAGE,
            },
          ],
        },
      ],
      'pretui/no-dynamic-boxel-ui-imports': 'error',
    },
  },
);
