'use strict';

const {
  PATTERNS_SCHEMA,
  knownStarts,
  mayBeRestricted,
  patternGroups,
} = require('../utils/module-specifiers');

// `x.import(…)` and `x['import'](…)`, as a module loader names its method.
function isImportMethod(callee, resolveConst) {
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  if (!callee.computed) {
    return (
      callee.property.type === 'Identifier' && callee.property.name === 'import'
    );
  }
  return knownStarts(callee.property, resolveConst).some(
    (key) => key.complete && key.text === 'import',
  );
}

// `require(…)` and `require.resolve(…)`, whatever `require` is bound to.
function isRequire(callee) {
  return (
    (callee.type === 'Identifier' && callee.name === 'require') ||
    (callee.type === 'MemberExpression' &&
      !callee.computed &&
      callee.object.type === 'Identifier' &&
      callee.object.name === 'require' &&
      callee.property.type === 'Identifier' &&
      callee.property.name === 'resolve')
  );
}

// `import.meta.resolve(…)`.
function isImportMetaResolve(callee) {
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'MetaProperty' &&
    callee.object.meta.name === 'import' &&
    callee.object.property.name === 'meta' &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'resolve'
  );
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow loading a restricted module by dynamic `import()`, a loader's `import()` method, `require()`, `import.meta.resolve()`, or an `import()` type",
      category: 'Architecture',
      recommended: false,
    },
    schema: [
      {
        type: 'object',
        properties: { patterns: PATTERNS_SCHEMA },
        required: ['patterns'],
        additionalProperties: false,
      },
    ],
    messages: {
      restricted: "'{{source}}' is restricted.",
      restrictedWithMessage: "'{{source}}' is restricted. {{message}}",
    },
  },

  create(context) {
    let groups = patternGroups(context.options[0]?.patterns ?? []);
    let { sourceCode } = context;

    // The expression a `const` binds this name to, if it has one.
    function resolveConst(identifier) {
      let variable;
      for (
        let scope = sourceCode.getScope(identifier);
        scope && !variable;
        scope = scope.upper
      ) {
        variable = scope.set.get(identifier.name);
      }
      let def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
      return def?.type === 'Variable' &&
        def.parent.kind === 'const' &&
        def.node.id.type === 'Identifier'
        ? (def.node.init ?? undefined)
        : undefined;
    }

    // Reported once, for the first group a known start reaches.
    function check(specifier) {
      let starts = knownStarts(specifier, resolveConst);
      for (let { group, message } of groups) {
        let start = starts.find((candidate) =>
          mayBeRestricted(candidate, group),
        );
        if (start) {
          context.report({
            node: specifier,
            messageId: message ? 'restrictedWithMessage' : 'restricted',
            data: {
              source: start.complete ? start.text : `${start.text}…`,
              message,
            },
          });
          return;
        }
      }
    }

    return {
      ImportExpression(node) {
        check(node.source);
      },
      TSImportType(node) {
        check(node.source);
      },
      CallExpression(node) {
        if (
          isImportMethod(node.callee, resolveConst) ||
          isRequire(node.callee) ||
          isImportMetaResolve(node.callee)
        ) {
          check(node.arguments[0]);
        }
      },
    };
  },
};
