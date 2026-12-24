'use strict';

const { createRequire } = require('node:module');

const REFERENCE_URL =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md';

// What to say about each reason code the module IR parser gives
// (`unreadReasons` in `packages/runtime-common/module-ir/types.ts`). The
// tests fail when a code is missing here or has no entry in the reference.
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
};

// The parser is TypeScript, so it is loaded when the rule first runs rather
// than with the plugin: an editor whose Node can't run TypeScript can still
// load every other rule, and a stage that turns this rule off pays nothing.
// When it can't be loaded, `loadError` says why, so the file's other rules
// still report.
let readMarkers;
let loadError;
function markerReader() {
  if (!readMarkers) {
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
    } = require('../../../runtime-common/definition-resolver/definition-markers.ts');
    readMarkers = (filename, source) => {
      try {
        // A module this parser can't parse has no markers. ESLint's parser or
        // the compiler says what is wrong with it.
        return definitionMarkers(parseModuleIRSync(filename, source));
      } catch (error) {
        if (error instanceof RangeError) {
          // Nested too deeply for the parser's stack, though ESLint could read
          // it. The other rules still have something to say.
          return [];
        }
        throw error;
      }
    };
  }
  return readMarkers;
}

function loadMarkerReader() {
  if (!loadError) {
    try {
      return markerReader();
    } catch (error) {
      loadError = error;
    }
  }
  return undefined;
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
        let read = loadMarkerReader();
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
        let markers = read(context.filename, sourceCode.text);
        for (let { reason, span } of markers) {
          context.report({
            loc: {
              start: sourceCode.getLocFromIndex(span.start),
              end: sourceCode.getLocFromIndex(span.end),
            },
            messageId: reason,
          });
        }
      },
    };
  },
};
