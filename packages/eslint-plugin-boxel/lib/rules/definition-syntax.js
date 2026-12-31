'use strict';

const { createRequire } = require('node:module');

const { fixBxlStringForm } = require('../utils/bxl-string-form');
const { definitionReferenceURL } = require('../utils/definition-reference');
const { currentImportedTargets } = require('../utils/imported-targets');

// What to say about each reason code this rule reports: those the module IR
// parser gives (`unreadReasons` in
// `packages/runtime-common/module-ir/types.ts`), then those
// `definitionProblems` finds in names, which are the resolver's. The tests fail
// when a code is missing here or has no entry in the reference.
const REASONS = {
  'non-literal-extends':
    '`extends` must name a class: one you import, one in this module, or a member of a namespace import.',
  'class-factory':
    "A definition, its parent and its fields' types must each be a class declaration that extends a card or field class, or a direct `enumField(…)` call, not a class expression or a class another function returns.",
  'field-initializer':
    'A `@field` must be set to a direct call to `contains`, `containsMany`, `linksTo` or `linksToMany`.',
  'non-reference-type':
    "A field's type must be the name of a class, a member of a namespace import or an `enumField(…)` call. A link also takes `() => Name`.",
  'js-compute':
    '`computeVia` must be a BXL formula written here with `bxl`, not a function, a constant or a bare `fx` or `jq` literal.',
  'bxl-interpolation':
    "A BXL formula must be fixed text, with no JavaScript `${…}` or `+`. BXL's own `\\(…)` is fine.",
  'bxl-string-form':
    'A BXL formula must be a tagged literal: bxl`…`, bxl(fx`…`) or bxl(jq`…`).',
  'with-not-literal':
    '`bxl.with` takes an object literal with no spread, whose values are helpers imported by name or exported above this class.',
  'options-not-literal':
    "A field's options must be an object literal with no spread, written in the field call.",
  'unknown-option':
    'A field takes only the options `computeVia`, `searchable`, `query`, `description`, `eager`, `configuration` and, on a `linksTo` without `computeVia` or `query`, `ownRealm`.',
  'non-literal-option':
    '`searchable`, `query`, `description`, `eager` and `ownRealm` must be literal values. `searchable` and `ownRealm` are never `false`.',
  'non-literal-display-name':
    '`displayName` must be a string literal, and the second argument of `enumField` an object literal with no spread.',
  'non-literal-icon':
    '`icon` must be the name of a component. Assign a template to a constant and name that.',
  'non-literal-captures':
    '`captures` must be an object literal of named object literals, with no spread, and each `useAsThumbnail` must be `true` or `false`.',
  'serializer-override':
    "Only the base realm may define `[serialize]`, `[deserialize]`, `[queryableValue]` or `[formatQuery]`. Name one of the platform's serializers with `[fieldSerializer]` instead.",
  'non-literal-serializer': '`[fieldSerializer]` must be a string literal.',
  'operation-form':
    'An `@operation` must be a static property set to an object literal of plain values, class names (or `() => Name`) and the references `@cardstack/base/operations` exports, and no other code may change it.',
  'platform-name-not-static':
    "Use this platform function directly where it does its work. Don't assign it to another name, pass it to a function, wrap it or reach it with a computed key.",
  'platform-name-not-imported':
    'Import `field`, `contains`, `containsMany`, `linksTo` and `linksToMany` directly from `@cardstack/base/card-api`, and `operation` from `@cardstack/base/operations`, not through another module.',
  'compiled-decorator':
    'This is compiled output. Write each field as `@field name = contains(Type)` instead of applying `field` in a static block.',
  'bxl-options':
    "The only option a BXL formula takes is `{ as: SomeField }`, where `SomeField` is a field definition this module exports, or the type of one of the card's own fields.",
  'helper-name-mismatch':
    'This helper is exported as `{{exported}}`, but its `def` is named `{{defName}}`. Give both the same name.',
  'non-realm-definition':
    "A parent class and a field's type must come from a module a realm serves, and so must every class they extend. `{{name}}` doesn't.",
  'unknown-serializer':
    "The platform has no serializer named '{{name}}'. Use one from the reference's list, or remove the line to store the value as it is.",
  'with-key-mismatch':
    "The key `{{key}}` differs from its helper's `def` name. Pass the helper as `{{defName}}`, and call it by that name in the formula.",
};

// The same for the codes `definitionProblems` gives for what a formula says.
// `where` names the helper when the fault is inside one from another module.
const FORMULA_REASONS = {
  'bxl-syntax': "{{where}}This isn't valid BXL: {{detail}}.",
  'helper-not-one-def':
    'A helper passed to `bxl.with` must be an `fx` or `jq` literal that holds one `def` and nothing after it.',
  'helper-shadows-builtin':
    'This helper has the name of a BXL function. Use that function, or rename the helper.',
  'recursive-helper':
    "A helper can't call itself, directly or through others: {{detail}}.",
  'unknown-helper':
    "{{call}} isn't a BXL function or a helper passed to `bxl.with`, or gets the wrong number of arguments. A field is written `Price` or `.price`.",
  'derive-call-banned':
    "{{where}}A computed field can't call `{{name}}`. Its value may depend only on the card and the cards it links to.",
  'derive-context-banned':
    "{{where}}A computed field can't read `{{name}}`. Its value may depend only on the card and the cards it links to.",
  'derive-try-banned':
    "{{where}}A computed field can't use `try`. Use `?` instead, as in `(.raw | tonumber?) // 0`.",
  'derive-assignment-banned':
    "{{where}}A computed field can't assign with `{{name}}`. Return the new value instead.",
  'derive-recursive-descent-banned':
    "{{where}}A computed field can't use `..`. Name the fields it reads.",
  'derive-control-flow-banned':
    "{{where}}A computed field can't use `label` or `break`. Collect the matches in a list and take the first.",
  'derive-format-banned':
    "{{where}}A computed field can't use the format `{{name}}`. Use a function instead, such as `join` or `tojson`.",
  'derive-def-recursive':
    "{{where}}A `def` inside a formula or a helper can't call itself. Use `range`, `reduce` or `map`.",
};

// The parser is TypeScript, so it is loaded when the rule first runs rather
// than with the plugin: an editor whose Node can't run TypeScript can still
// load every other rule, and a stage that turns this rule off pays nothing.
// When it can't be loaded, `loadError` says why, so the file's other rules
// still report.
let readModule;
let loadError;
function moduleReader() {
  if (!readModule) {
    const parserPath = '../../../runtime-common/module-ir/parse.ts';
    const {
      provideContentTag,
    } = require('../../../runtime-common/content-tag-loader.ts');
    // A rule can't wait for the parser's own asynchronous load.
    provideContentTag(
      createRequire(require.resolve(parserPath))('content-tag'),
    );
    const { parseModuleIRSync } = require(parserPath);
    const {
      definitionMarkers,
      definitionProblems,
    } = require('../../../runtime-common/definition-resolver/definition-markers.ts');
    readModule = (filename, source) => {
      try {
        // A module this parser can't parse has no markers. ESLint's parser or
        // the compiler says what is wrong with it.
        const ir = parseModuleIRSync(filename, source);
        const imported = currentImportedTargets();
        return {
          imports: ir.imports,
          markers: definitionMarkers(ir, imported),
          problems: definitionProblems(ir, imported),
        };
      } catch (error) {
        if (error instanceof RangeError) {
          // Nested too deeply for the parser's stack, though ESLint could read
          // it. The other rules still have something to say.
          return { imports: [], markers: [], problems: [] };
        }
        throw error;
      }
    };
  }
  return readModule;
}

function loadModuleReader() {
  if (!loadError) {
    try {
      return moduleReader();
    } catch (error) {
      loadError = error;
    }
  }
  return undefined;
}

// The node that spans exactly `span`, or undefined when ESLint's parser gives
// the form another range than the module IR parser does.
function nodeAt(sourceCode, { start, end }) {
  let node = sourceCode.getNodeByRangeIndex(start);
  while (node && (node.range[0] !== start || node.range[1] < end)) {
    node = node.parent;
  }
  return node?.range[1] === end ? node : undefined;
}

// The part of the form a problem is about, or undefined to report all of it.
function culprit(node, { code, name, key }) {
  if (code === 'unknown-serializer') {
    return node?.body?.body.find(
      (member) =>
        member.type === 'PropertyDefinition' &&
        member.static &&
        member.computed &&
        unwrapTypes(member.value)?.value === name,
    );
  }
  if (code === 'non-realm-definition' || code === 'class-factory') {
    return node?.superClass ?? firstArgument(node?.value ?? node?.init ?? node);
  }
  if (code === 'bxl-options') {
    return node?.arguments?.[1];
  }
  if (key !== undefined) {
    const withCall = node?.tag ?? node?.callee;
    return unwrapTypes(withCall?.arguments?.[0])?.properties?.findLast(
      (property) => (property.key?.name ?? property.key?.value) === key,
    );
  }
  return undefined;
}

// What a field call or an `enumField` call, marked or not, is given first.
function firstArgument(value) {
  const argument = unwrapTypes(unwrapTypes(value)?.arguments?.[0]);
  return argument?.type === 'CallExpression'
    ? firstArgument(argument)
    : argument;
}

// What a message about a formula says beyond its code.
function formulaData({ code, message, name, helper, from }) {
  return {
    name,
    where: from ? `In the helper \`${helper}\`: ` : '',
    // Only the first line of a syntax error is about the formula's own text.
    // The rest, and the position, are of the program compiled from it.
    detail: message
      ?.split('\n')[0]
      .replace(/^bxl\.with: helper \w+ doesn't parse: /, '')
      .replace(/^helpers can't call back into themselves: /, '')
      .replace(/ \(\d+:\d+\)$/, ''),
    call:
      code === 'unknown-helper' && helper !== undefined
        ? `\`${name}\`, which the helper \`${helper}\` calls,`
        : `\`${name}\``,
  };
}

// Where a part of a formula's or helper's BXL text is in the module.
function spanInside(sourceCode, node, { start, end }) {
  const literal = unwrapTypes(
    node?.type === 'CallExpression' ? node.arguments[0] : node,
  );
  const text = literal?.quasi?.quasis[0];
  // A template literal's text has one character for each `\r\n`.
  if (!text || sourceCode.getText(literal.quasi).includes('\r')) {
    return undefined;
  }
  const offset = literal.quasi.range[0] + 1;
  return { start: offset + start, end: offset + end };
}

function unwrapTypes(node) {
  while (/^TS(As|Satisfies|NonNull)Expression$/.test(node?.type)) {
    node = node.expression;
  }
  return node;
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'disallow forms in card and field definitions that the realm server cannot read without running them',
      category: 'Ember Octane',
      url: 'https://github.com/cardstack/boxel/blob/main/packages/eslint-plugin-boxel/docs/rules/definition-syntax.md',
      // Its severity follows the indexing rollout stage: use the plugin's
      // `definitions` config.
      recommended: false,
    },
    fixable: 'code',
    schema: [],
    // Keyed by reason code. The text carries the code and the link too,
    // because a lint that fixes passes on only a message's text.
    messages: Object.fromEntries(
      Object.entries({ ...REASONS, ...FORMULA_REASONS }).map(([code, text]) => [
        code,
        `${text} (${code}: ${definitionReferenceURL(code)})`,
      ]),
    ),
  },

  create(context) {
    return {
      Program() {
        let { sourceCode } = context;
        let read = loadModuleReader();
        if (!read) {
          // Not one of `messages`, which are the parser's reason codes.
          context.report({
            loc: { line: 1, column: 0 },
            message:
              "Card definition syntax wasn't checked: this Node ({{version}}) couldn't load the rule's TypeScript parser. Run ESLint in the Node version the Boxel repository pins. ({{cause}})",
            data: { version: process.version, cause: String(loadError) },
          });
          return;
        }
        let { imports, markers, problems } = read(
          context.filename,
          sourceCode.text,
        );
        let locOf = ({ start, end }) => ({
          start: sourceCode.getLocFromIndex(start),
          end: sourceCode.getLocFromIndex(end),
        });
        for (let { reason, span } of markers) {
          context.report({
            loc: locOf(span),
            messageId: reason,
            fix:
              reason === 'bxl-string-form'
                ? (fixer) =>
                    fixBxlStringForm(
                      fixer,
                      sourceCode,
                      nodeAt(sourceCode, span),
                      imports,
                    )
                : null,
          });
        }
        for (let { code, span, inside, ...data } of problems) {
          let form = nodeAt(sourceCode, span);
          let node = culprit(form, { code, ...data });
          let part = inside && spanInside(sourceCode, form, inside);
          context.report({
            loc: node?.loc ?? locOf(part ?? span),
            messageId: code,
            data:
              code in FORMULA_REASONS ? formulaData({ code, ...data }) : data,
          });
        }
      },
    };
  },
};
