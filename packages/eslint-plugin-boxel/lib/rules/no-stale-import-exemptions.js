'use strict';

const {
  PATTERNS_SCHEMA,
  isRestricted,
  patternGroups,
} = require('../utils/module-specifiers');

const EXEMPTED_RULE = 'no-restricted-imports';

// An `eslint-disable-line` or `eslint-disable-next-line` comment: whether it
// covers the next line, and the rules it names before any `--` description.
function parseLineDirective(comment) {
  let match = /^\s*eslint-disable-(next-)?line\b/u.exec(comment.value);
  if (!match) {
    return undefined;
  }
  let [ruleList] = comment.value.slice(match[0].length).split(/\s-{2,}\s/u);
  return {
    nextLine: Boolean(match[1]),
    rules: ruleList
      .split(',')
      .map((rule) => rule.trim())
      .filter(Boolean),
  };
}

// The module a statement imports or re-exports from, if any.
function importedModule(statement) {
  switch (statement.type) {
    case 'ImportDeclaration':
    case 'ExportAllDeclaration':
    case 'ExportNamedDeclaration':
      return statement.source?.value;
    case 'TSImportEqualsDeclaration':
      return statement.moduleReference.type === 'TSExternalModuleReference'
        ? statement.moduleReference.expression.value
        : undefined;
    default:
      return undefined;
  }
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'suggestion',
    docs: {
      description:
        'Disallow a line exemption from `no-restricted-imports` on a line that imports no restricted module',
      category: 'Best Practices',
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
      stale:
        'The line this directive covers imports no restricted module. Remove `no-restricted-imports` from it.',
    },
  },

  create(context) {
    let patterns = patternGroups(context.options[0]?.patterns ?? []).flatMap(
      ({ group }) => group,
    );
    let { sourceCode } = context;
    // `no-restricted-imports` reports a declaration on its first line,
    // including one nested in a `declare module` block.
    let restrictedLines = new Set();

    function collect(statement) {
      let source = importedModule(statement);
      if (typeof source === 'string' && isRestricted(source, patterns)) {
        restrictedLines.add(statement.loc.start.line);
      }
    }

    return {
      ImportDeclaration: collect,
      ExportAllDeclaration: collect,
      ExportNamedDeclaration: collect,
      TSImportEqualsDeclaration: collect,
      'Program:exit'() {
        for (let comment of sourceCode.getAllComments()) {
          let directive = parseLineDirective(comment);
          if (!directive?.rules.includes(EXEMPTED_RULE)) {
            continue;
          }
          let line = directive.nextLine
            ? comment.loc.end.line + 1
            : comment.loc.start.line;
          if (!restrictedLines.has(line)) {
            context.report({ loc: comment.loc, messageId: 'stale' });
          }
        }
      },
    };
  },
};
