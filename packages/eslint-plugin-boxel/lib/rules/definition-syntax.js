'use strict';

const { createRequire } = require('node:module');

const { fixBxlStringForm } = require('../utils/bxl-string-form');
const { currentHelperNames } = require('../utils/helper-names');

const REFERENCE_URL =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';

// What to say about each reason code this rule reports: those the module IR
// parser gives (`unreadReasons` in
// `packages/runtime-common/module-ir/types.ts`), then those
// `definitionProblems` finds, which are the resolver's. The tests fail when a
// code is missing here or has no entry in the reference.
const REASONS = {
  'non-literal-extends':
    '`extends` must name a class: one you import, one in this module, or a member of a namespace import.',
  'class-factory':
    'A definition must be a class declaration or a direct `enumField(…)` call, not a class expression or a class another function returns.',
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
    'A field takes only the options `computeVia`, `searchable`, `query`, `description`, `eager` and `configuration`.',
  'non-literal-option':
    '`searchable`, `query`, `description` and `eager` must be literal values. `searchable` is never `false`.',
  'non-literal-display-name':
    '`displayName` must be a string literal, and the second argument of `enumField` an object literal with no spread.',
  'non-literal-icon':
    '`icon` must be the name of a component. Assign a template to a constant and name that.',
  'serializer-override':
    "Only the base realm may define `[serialize]`, `[deserialize]`, `[queryableValue]` or `[formatQuery]`. Name one of the platform's serializers with `[fieldSerializer]` instead.",
  'non-literal-serializer': '`[fieldSerializer]` must be a string literal.',
  'operation-form':
    'An `@operation` must be a static property set to an object literal of plain values, class names (or `() => Name`) and the references `@cardstack/base/operations` exports.',
  'platform-name-not-static':
    "Use this platform function directly where it does its work. Don't assign it to another name, pass it to a function, wrap it or reach it with a computed key.",
  'bxl-options':
    "The only option a BXL formula takes is `{ as: SomeField }`, where `SomeField` is a field definition this module exports, or the type of one of the card's own fields.",
  'helper-name-mismatch':
    'This helper is exported as `{{exported}}`, but its `def` is named `{{defName}}`. Give both the same name.',
  'unknown-serializer':
    "The platform has no serializer named '{{name}}'. Use one from the reference's list, or remove the line to store the value as it is.",
  'with-key-mismatch':
    "The key `{{key}}` differs from its helper's `def` name. Pass the helper as `{{defName}}`, and call it by that name in the formula.",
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
        return {
          imports: ir.imports,
          markers: definitionMarkers(ir),
          problems: definitionProblems(ir, currentHelperNames()),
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
  if (code === 'with-key-mismatch') {
    const withCall = node?.tag ?? node?.callee;
    return unwrapTypes(withCall?.arguments?.[0])?.properties?.findLast(
      (property) => (property.key?.name ?? property.key?.value) === key,
    );
  }
  return undefined;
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
    // because `_lint` passes on only a message's text.
    messages: Object.fromEntries(
      Object.entries(REASONS).map(([code, text]) => [
        code,
        `${text} (${code}: ${REFERENCE_URL}#${code})`,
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
        for (let { code, span, ...data } of problems) {
          let node = culprit(nodeAt(sourceCode, span), { code, ...data });
          context.report({
            loc: node?.loc ?? locOf(span),
            messageId: code,
            data,
          });
        }
      },
    };
  },
};
