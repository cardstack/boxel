'use strict';

// A pattern ending in `/*` names every module under that scope or path, and
// any other pattern names one module exactly. Case is ignored, as core
// `no-restricted-imports` ignores it by default.
function isRestricted(source, patterns) {
  let specifier = source.toLowerCase();
  return patterns.some((pattern) => {
    let lower = pattern.toLowerCase();
    return lower.endsWith('/*')
      ? specifier.startsWith(lower.slice(0, -1))
      : specifier === lower;
  });
}

// Branches multiply the possible starts, so a specifier with more than this
// many is read only as far as its first ones.
const MAX_STARTS = 64;

// Joins string pieces, each given as its possible starts. An empty list is a
// piece that depends on a runtime value.
function concat(pieces) {
  let results = [{ text: '', complete: true }];
  for (let parts of pieces) {
    results = results
      .flatMap((result) => {
        if (!result.complete) {
          return [result];
        }
        if (parts.length === 0) {
          return [{ text: result.text, complete: false }];
        }
        return parts.map((part) => ({
          text: result.text + part.text,
          complete: part.complete,
        }));
      })
      .slice(0, MAX_STARTS);
  }
  return results;
}

function templateStarts(quasi, read, resolve, seen) {
  let pieces = [];
  for (let [index, element] of quasi.quasis.entries()) {
    pieces.push([{ text: read(element), complete: true }]);
    if (index < quasi.expressions.length) {
      pieces.push(knownStarts(quasi.expressions[index], resolve, seen));
    }
  }
  return concat(pieces);
}

function isStringRaw(tag) {
  return (
    tag.type === 'MemberExpression' &&
    !tag.computed &&
    tag.object.type === 'Identifier' &&
    tag.object.name === 'String' &&
    tag.property.type === 'Identifier' &&
    tag.property.name === 'raw'
  );
}

// Every literal start a string expression can have, each up to the first part
// that depends on a runtime value. `complete` is true when that whole string is
// known. `resolve` maps an identifier to the expression a `const` binds it to.
function knownStarts(node, resolve = () => undefined, seen = new Set()) {
  switch (node?.type) {
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return knownStarts(node.expression, resolve, seen);
    case 'ConditionalExpression':
      return [
        ...knownStarts(node.consequent, resolve, seen),
        ...knownStarts(node.alternate, resolve, seen),
      ].slice(0, MAX_STARTS);
    case 'LogicalExpression':
      return [
        ...knownStarts(node.left, resolve, seen),
        ...knownStarts(node.right, resolve, seen),
      ].slice(0, MAX_STARTS);
    case 'BinaryExpression':
      return node.operator === '+'
        ? concat([
            knownStarts(node.left, resolve, seen),
            knownStarts(node.right, resolve, seen),
          ])
        : [];
    case 'TemplateLiteral':
      return templateStarts(node, (q) => q.value.cooked, resolve, seen);
    case 'TaggedTemplateExpression':
      return isStringRaw(node.tag)
        ? templateStarts(node.quasi, (q) => q.value.raw, resolve, seen)
        : [];
    case 'Literal':
      return typeof node.value === 'string'
        ? [{ text: node.value, complete: true }]
        : [];
    case 'Identifier': {
      let bound = resolve(node);
      if (!bound || seen.has(bound)) {
        return [];
      }
      return knownStarts(bound, resolve, new Set(seen).add(bound));
    }
    default:
      return [];
  }
}

// Whether a specifier whose known start is `start` names a restricted module.
// A specifier known only as far as a `/*` pattern's scope, such as the scope
// followed by a runtime value, counts: the rest can still reach a module under
// it.
function mayBeRestricted(start, patterns) {
  if (start.complete) {
    return isRestricted(start.text, patterns);
  }
  let text = start.text.toLowerCase();
  return patterns.some((pattern) => {
    if (!pattern.endsWith('/*')) {
      return false;
    }
    let scope = pattern.slice(0, -2).toLowerCase();
    return text === scope || text.startsWith(`${scope}/`);
  });
}

// A module name, optionally ending in `/*`. Core `no-restricted-imports` reads
// its patterns as gitignore patterns, so any other wildcard, a `!`, a `\`, a
// leading `/` or `#`, or a trailing `/` would mean something different to it
// than to these rules.
const PATTERN = {
  type: 'string',
  pattern: '^(?![/#])[^!*?\\[\\]\\\\]*[^!*?\\[\\]\\\\/](/\\*)?$',
};

// The `patterns` option, in the shapes core `no-restricted-imports` accepts
// for its own: every item a pattern, or every item a `group` of patterns with
// the `message` their reports carry.
const PATTERNS_SCHEMA = {
  anyOf: [
    { type: 'array', items: PATTERN, uniqueItems: true },
    {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          group: {
            type: 'array',
            items: PATTERN,
            minItems: 1,
            uniqueItems: true,
          },
          message: { type: 'string', minLength: 1 },
        },
        required: ['group'],
        additionalProperties: false,
      },
      uniqueItems: true,
    },
  ],
};

// The `patterns` option as groups: plain patterns are one group without a
// message.
function patternGroups(patterns) {
  return patterns.every((pattern) => typeof pattern === 'string')
    ? [{ group: patterns }]
    : patterns;
}

module.exports = {
  PATTERNS_SCHEMA,
  isRestricted,
  knownStarts,
  mayBeRestricted,
  patternGroups,
};
