// `indexer_version` identifies the code that shapes what the Node indexer
// writes: the Module IR, resolved definitions in the `modules` table
// (`builder = 'node'`) and the `boxel_index` rows Node computes. It is a
// content hash of that code as built into the image, so nobody bumps it by
// hand: a change to any file under the inputs below changes it, every entry
// keyed by the old value is rebuilt on its next read, and the rows computed by
// the old code can be found by the value they carry.
//
// For a row, the hash covers what the Node producer computes. It doesn't cover
// the code that turns a producer's result into rows (`index-runner/` and
// `index-writer.ts`), which the browser's rows go through too. Neither stamp
// moves when that code changes, so a deploy that changes what it writes needs a
// full reindex.
//
// The realm server and the worker each compute it when they start, with the
// same function over the same files (`packages/realm-server/lib/
// indexer-version.ts`), so the two images of one build report one value. Each
// process sets it here; code in runtime-common reads it with
// `indexerVersion()`.

// The hash covers everything the code under these paths runs: a realm-server
// test fails when a file under an input imports, other than as a type, a
// module outside the inputs or a package not in `INDEXER_VERSION_PACKAGES`.
// Add what the Node indexer imports as it grows.

// Operation lowering, and the files it takes its rules from: which queries,
// paths, strategies and code refs it accepts, and what it stores for them. The
// resolver is handed the pass rather than importing it, since these import
// most of runtime-common between them. What they import and the hash doesn't
// cover is `INDEXER_VERSION_UNHASHED_IMPORTS`.
export const INDEXER_VERSION_OPERATION_LOWERING: readonly string[] = [
  'packages/runtime-common/card-operations/lowering.ts',
  'packages/runtime-common/card-operations/bxl-emit.ts',
  'packages/runtime-common/card-operations/call-api.ts',
  'packages/runtime-common/card-operations/create-placement.ts',
  'packages/runtime-common/card-operations/label.ts',
  'packages/runtime-common/card-operations/query.ts',
  'packages/runtime-common/card-operations/types.ts',
  'packages/runtime-common/call-api-body-kinds.ts',
  'packages/runtime-common/call-api-key-kind.ts',
  'packages/runtime-common/card-document-shape.ts',
  'packages/runtime-common/code-ref.ts',
  'packages/runtime-common/definitions.ts',
  'packages/runtime-common/is-plain-object.ts',
  'packages/runtime-common/json-validation.ts',
  'packages/runtime-common/path-specifier.ts',
  'packages/runtime-common/prerendered-html-format.ts',
  'packages/runtime-common/query.ts',
  'packages/runtime-common/search-entry.ts',
];

// What the lowering files import and the hash leaves out: code for running
// operations and searches rather than lowering them, error classes, and small
// helpers. A change to one of these that did change what lowering stores, such
// as the names of the general sort fields in `index-query-engine.ts`, needs a
// change to a hashed file with it. The realm-server test that guards the
// inputs fails when a lowering file imports anything else.
export const INDEXER_VERSION_UNHASHED_IMPORTS: readonly string[] = [
  'packages/runtime-common/automation-key-approval.ts',
  'packages/runtime-common/card-operations/anonymous-actor.ts',
  'packages/runtime-common/card-operations/capability-wire.ts',
  'packages/runtime-common/card-operations/destination-covers.ts',
  'packages/runtime-common/card-operations/telemetry.ts',
  'packages/runtime-common/definition-not-ready.ts',
  'packages/runtime-common/error.ts',
  'packages/runtime-common/export-identity-plugin.ts',
  'packages/runtime-common/index-query-engine.ts',
  'packages/runtime-common/index.ts',
  'packages/runtime-common/invalid-query-error.ts',
  'packages/runtime-common/request-timings.ts',
  'packages/runtime-common/resource-types.ts',
  'packages/runtime-common/search-resource-helpers.ts',
  'packages/runtime-common/search-utils.ts',
  'qs',
];

// Where the source of the platform's icon modules is, by the specifier each
// path stands for. The resolver's reader of them finds a module by replacing
// the specifier with the path and adding `.gts`.
export const PLATFORM_ICON_SOURCES: Readonly<Record<string, string>> = {
  '@cardstack/boxel-icons': 'packages/boxel-icons/src/icons',
  '@cardstack/boxel-ui/icons': 'packages/boxel-ui/src/icons',
};

// Every file that reader can read: the icons in each directory, and the index
// next to it. The parser reads them as source, and resolved definitions hold
// the markup found in them; nothing here runs one, so what they import doesn't
// matter.
export const INDEXER_VERSION_ICON_MODULES: readonly string[] = Object.values(
  PLATFORM_ICON_SOURCES,
).flatMap((path) => [path, `${path}.gts`]);

// Repo-relative paths whose files are hashed, each a directory walked
// recursively or a single file. A path that doesn't exist yet still
// contributes its name, so creating it changes the hash.
export const INDEXER_VERSION_INPUTS: readonly string[] = [
  // `@cardstack/bxl`: the formula compiler and runtime. Its package.json is
  // left out on purpose: a release bumps its `version` without changing code.
  'packages/bxl/src',
  // The Module IR parser.
  'packages/runtime-common/module-ir',
  // What the parser imports from the rest of runtime-common.
  'packages/runtime-common/babel-options.ts',
  'packages/runtime-common/content-hash.ts',
  'packages/runtime-common/content-tag-loader.ts',
  'packages/runtime-common/executable-extensions.ts',
  'packages/runtime-common/realm-prefixes.ts',
  'packages/runtime-common/realm-identifiers.ts',
  // The nesting limits, which the parser, the translator and the formula
  // analysis share.
  'packages/runtime-common/syntax-nesting.ts',
  // The definition resolver, and what it imports beyond the parser's.
  'packages/runtime-common/definition-resolver',
  'packages/runtime-common/intern-field-definitions.ts',
  // The translator that gives a JavaScript computed field its formula.
  'packages/runtime-common/translator',
  // What the Node definition builder stores for a module.
  'packages/runtime-common/node-definitions/build-entry.ts',
  'packages/runtime-common/node-definitions/definition-hashes.ts',
  // The Node indexer's row computation, the serializers it runs, and what they
  // import beyond the above.
  'packages/runtime-common/node-indexer',
  'packages/runtime-common/serializers',
  'packages/runtime-common/capture-name-url.ts',
  'packages/runtime-common/constants.ts',
  'packages/runtime-common/file-def-code-ref.ts',
  'packages/runtime-common/host-package-names.ts',
  'packages/runtime-common/internal-key.ts',
  'packages/runtime-common/paths.ts',
  'packages/runtime-common/realm-name.ts',
  'packages/runtime-common/relationship-utils.ts',
  'packages/runtime-common/searchable-routes.ts',
  'packages/runtime-common/url.ts',
  // The platform's file extractors, and what they import beyond the above.
  'packages/runtime-common/file-extract',
  'packages/runtime-common/file-meta-timestamps.ts',
  'packages/runtime-common/file-name-extension.ts',
  'packages/runtime-common/frontmatter-parse.ts',
  'packages/runtime-common/infer-content-type.ts',
  // What its implementations of the base realm's computed fields run.
  'packages/runtime-common/bfm-card-references.ts',
  'packages/runtime-common/formats.ts',
  'packages/runtime-common/helpers/html.ts',
  'packages/runtime-common/markdown-headings.ts',
  'packages/runtime-common/metadata-vocabularies.ts',
  'packages/runtime-common/tool-function-name.ts',
  'packages/runtime-common/utils.ts',
  'packages/boxel-ui/src/helpers/color-tools.ts',
  'packages/boxel-ui/src/helpers/contrast-color.ts',
  'packages/boxel-ui/src/helpers/generate-css-variables.ts',
  'packages/boxel-ui/src/helpers/string.ts',
  'packages/boxel-ui/src/helpers/theme-css.ts',
  'packages/boxel-ui/src/helpers/theme-fonts.ts',
  ...INDEXER_VERSION_ICON_MODULES,
  // Operation lowering, which the resolver is handed, and its rules.
  ...INDEXER_VERSION_OPERATION_LOWERING,
];

// npm packages the inputs import, each resolved from a repo-relative package
// directory and hashed by the store entry pnpm installed it as (its version,
// its peers and any patch), with everything it depends on.
export const INDEXER_VERSION_PACKAGES: readonly {
  from: string;
  names: readonly string[];
}[] = [
  { from: 'packages/bxl', names: ['bessel', 'jstat', 're2js', 'validator'] },
  {
    from: 'packages/runtime-common',
    names: [
      '@babel/parser',
      '@babel/traverse',
      'awesome-phonenumber',
      'content-tag',
      'date-fns',
      'ember-source',
      'ethers',
      'fflate',
      'lodash-es',
      'mime-types',
      'super-fast-md5',
      'yaml',
    ],
  },
];

// The BXL codemod's own code. Everything else it runs is under
// `INDEXER_VERSION_INPUTS`. It is left out of those because no definition or
// row the Node indexer writes depends on it.
export const CODEMOD_VERSION_INPUTS: readonly string[] = [
  'packages/runtime-common/codemod',
];

let current: string | undefined;
let currentCodemod: string | undefined;

export function setIndexerVersion(version: string): void {
  current = version;
}

// The `indexer_version` of the running build. Throws in a process that never
// set it, rather than keying entries by a value that names no code.
export function indexerVersion(): string {
  if (current === undefined) {
    throw new Error(
      'indexer_version was not set: the process must call setIndexerVersion() at startup',
    );
  }
  return current;
}

export function setCodemodVersion(version: string): void {
  currentCodemod = version;
}

// The version of the BXL codemod in the running build, the translator it runs
// included: reports with the same one came from the same code.
export function codemodVersion(): string {
  if (currentCodemod === undefined) {
    throw new Error(
      'the codemod version was not set: the process must call setCodemodVersion() at startup',
    );
  }
  return currentCodemod;
}
