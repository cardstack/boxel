'use strict';

const { fixMissingImport } = require('./import-utils');

const BXL_MODULE = '@cardstack/bxl';
// Other names `@cardstack/bxl` exports `bxl` under.
const ALIASES = ['expression', 'expr'];

// Rewrites a formula written as a string, or passed to `expression` or `expr`,
// to the tag or the call form with the same meaning:
//
//   bxl('Price * 2')             bxl`Price * 2`
//   expression`Price * 2`        bxl`Price * 2`
//   expression(jq`.price`)       bxl(jq`.price`)
//   bxl('{ … }', { as: Range })  bxl(fx`{ … }`, { as: Range })
//
// `bxl`, `fx` and `jq` compile the text as written, and a string's text is
// what its escapes stand for. So the template literal holds the string's
// value, and a value no template literal can hold as written is left for the
// author. A string compiles as `fx` does.
//
// `node` is what the module IR parser marked: the formula, or a call's first
// argument.
// `imports` are the module's value imports, as that parser gives them. Gives
// null when there is no safe rewrite.
function fixBxlStringForm(fixer, sourceCode, node, imports) {
  const exportOf = (expression) => bxlExportOf(expression, imports);
  let formula = node;
  while (formula && !isBxl(formula, exportOf)) {
    formula = formula.parent;
  }
  if (!formula || formula.optional || formula.typeArguments) {
    return null;
  }
  const isTag = formula.type === 'TaggedTemplateExpression';
  const callee = isTag ? formula.tag : formula.callee;
  const [literal, options] = isTag ? [] : formula.arguments;
  const text = stringValue(literal);
  if (text !== undefined ? !fitsTemplate(text) : !isTagged(isTag ? formula : literal, exportOf)) {
    return null;
  }

  const added = [];
  const nameFor = (name) => {
    const { found, isFree } = localNameOf(name, formula, sourceCode, imports);
    if (!found && isFree) {
      added.push(name);
      return name;
    }
    return found;
  };

  const fixes = [];
  if (ALIASES.includes(exportOf(callee))) {
    if (sourceCode.getCommentsInside(callee).length > 0) {
      return null;
    }
    const bxl = nameFor('bxl');
    if (!bxl) {
      return null;
    }
    fixes.push(fixer.replaceText(callee, bxl));
  }
  if (text !== undefined && options) {
    const fx = nameFor('fx');
    if (!fx) {
      return null;
    }
    fixes.push(fixer.replaceText(literal, `${fx}\`${text}\``));
  } else if (text !== undefined) {
    const open = sourceCode.getTokenAfter(
      callee,
      (token) => token.value === '(',
    );
    const close = sourceCode.getLastToken(formula);
    if (sourceCode.commentsExistBetween(open, close)) {
      return null;
    }
    fixes.push(
      fixer.replaceTextRange([open.range[0], close.range[1]], `\`${text}\``),
    );
  }
  return [
    // One fix for every name, since two could replace the same import.
    ...(added.length > 0
      ? [
          fixMissingImport(
            fixer,
            sourceCode,
            added.join(', '),
            added.join(', '),
            BXL_MODULE,
          ),
        ]
      : []),
    ...fixes,
  ];
}

// A call to `bxl`, one of its aliases or `bxl.with({ … })`, or an alias used
// as a tag.
function isBxl(node, exportOf) {
  if (node.type === 'TaggedTemplateExpression') {
    return ALIASES.includes(exportOf(node.tag));
  }
  if (node.type !== 'CallExpression') {
    return false;
  }
  const { callee } = node;
  return (
    ['bxl', ...ALIASES].includes(exportOf(callee)) ||
    (callee.type === 'CallExpression' &&
      callee.callee.type === 'MemberExpression' &&
      callee.callee.property.name === 'with' &&
      exportOf(callee.callee.object) === 'bxl')
  );
}

// The name `@cardstack/bxl` exports what an expression names under.
function bxlExportOf(node, imports) {
  const importOf = (name) =>
    imports.find(
      ({ local, specifier }) => local === name && specifier === BXL_MODULE,
    )?.imported;
  if (node.type === 'Identifier') {
    return importOf(node.name);
  }
  return node.type === 'MemberExpression' &&
    !node.computed &&
    importOf(node.object.name) === '*'
    ? node.property.name
    : undefined;
}

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  return node?.type === 'TemplateLiteral' && node.expressions.length === 0
    ? node.quasis[0].value.cooked
    : undefined;
}

function isTagged(node, exportOf) {
  return (
    node?.type === 'TaggedTemplateExpression' &&
    ['fx', 'jq', ...ALIASES].includes(exportOf(node.tag)) &&
    node.quasi.expressions.length === 0
  );
}

// Whether a template literal can hold the text with nothing added to it. An
// escape would stay in the formula, a carriage return would become a line
// feed, and a backslash at the end would escape the closing backtick. Another
// control character would be invisible in the source, and a file can't hold
// half of a surrogate pair.
function fitsTemplate(text) {
  return !/[`\p{Cs}]|\$\{|[^\P{Cc}\n\t]/u.test(text) && /(?<!\\)\\*$/.exec(text)[0].length % 2 === 0;
}

// How `node` can refer to an export of `@cardstack/bxl`: by the import the
// module has for it, unless something nearer has that name. When it has none,
// `isFree` says whether an import could take the export's own name.
function localNameOf(name, node, sourceCode, imports) {
  const lookup = (local) => {
    let scope = sourceCode.getScope(node);
    while (scope && !scope.set.has(local)) {
      scope = scope.upper;
    }
    return scope?.set.get(local);
  };
  const isImport = ({ local }) =>
    lookup(local)?.defs[0]?.type === 'ImportBinding';
  const bindings = imports.filter(({ specifier }) => specifier === BXL_MODULE);
  const named = bindings.find((b) => b.imported === name && isImport(b));
  if (named) {
    return { found: named.local };
  }
  const namespace = bindings.find((b) => b.imported === '*');
  if (namespace) {
    return {
      found: isImport(namespace) ? `${namespace.local}.${name}` : undefined,
      isFree: false,
    };
  }
  return { isFree: !lookup(name) };
}

module.exports = { fixBxlStringForm };
