// Building blocks for the packages' flat configs.
//
// ESLint looks up a file's config from the file's own directory, so a
// package's `eslint.config.mjs` is the whole config for its files. A package
// that wants the monorepo-wide rules spreads `rootConfig()` first and layers
// its own blocks after it.
import { createRequire } from 'node:module';

import { fixupPluginRules } from '@eslint/compat';
import js from '@eslint/js';
import { globalIgnores } from 'eslint/config';
import ember from 'eslint-plugin-ember/recommended';
import importX from 'eslint-plugin-import-x';
import n from 'eslint-plugin-n';
import prettierRecommended from 'eslint-plugin-prettier/recommended';
import qunitRecommended from 'eslint-plugin-qunit/configs/recommended';
import qunitDom from 'eslint-plugin-qunit-dom';
import globals from 'globals';
import ts from 'typescript-eslint';

export {
  ember,
  globals,
  importX,
  js,
  n,
  prettierRecommended,
  qunitDom,
  qunitRecommended,
  ts,
};

const require = createRequire(import.meta.url);

// Dotfiles and dot-directories are not linted.
export const DOTFILE_IGNORES = globalIgnores(['**/.*'], 'dotfiles');

export const boxel = require('@cardstack/eslint-plugin-boxel');
export const {
  NO_COMPILATION_REQUIRED_TS_SELECTORS,
  CJS_GLOBALS_IN_ESM,
} = require('./erasable-syntax-selectors.cjs');
export const { DATA_TEST_SELECTORS } = require('./data-test-selectors.cjs');
export const {
  AMBIENT_CLOCK_SELECTORS,
} = require('./ambient-clock-selectors.cjs');
const {
  CLOUD_PROVIDER_SDK_RULE,
  RUNTIME_PACKAGE_FILES,
  CLOUD_PROVIDER_ADAPTER_MODULES,
} = require('./cloud-provider-sdk-imports.cjs');
export { CLOUD_PROVIDER_SDK_RULE };

// `caughtErrors` defaults to reporting, so a `catch` binding nothing reads
// has to be named or dropped. Left unreported: a caught error is often kept
// for the shape of the catch rather than to be used.
export const NO_UNUSED_VARS = [
  'error',
  { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
];

export const TYPE_IMPORT_RULES = {
  '@typescript-eslint/consistent-type-imports': [
    'error',
    { disallowTypeAnnotations: false },
  ],
  '@typescript-eslint/no-import-type-side-effects': 'error',
};

// The rules every TypeScript package shares.
export const TS_RULES = {
  ...TYPE_IMPORT_RULES,
  'prefer-const': 'off',
  '@typescript-eslint/ban-ts-comment': 'off',
  // `{}` and `Function` are used deliberately, mostly in type plumbing.
  '@typescript-eslint/no-empty-object-type': 'off',
  '@typescript-eslint/no-unsafe-function-type': 'off',
  '@typescript-eslint/no-wrapper-object-types': 'off',
  // Config files and a few CJS interop points require by design.
  '@typescript-eslint/no-require-imports': 'off',
  '@typescript-eslint/prefer-as-const': 'off',
  '@typescript-eslint/no-explicit-any': 'off',
  '@typescript-eslint/no-non-null-assertion': 'off',
  '@typescript-eslint/no-unused-vars': NO_UNUSED_VARS,
  // Keep new code "erasable" so Node can run it via
  // `--experimental-strip-types` (type-only syntax that vanishes when
  // stripped).
  '@typescript-eslint/parameter-properties': [
    'error',
    { prefer: 'class-property' },
  ],
  'no-restricted-syntax': ['error', ...NO_COMPILATION_REQUIRED_TS_SELECTORS],
};

// The parser options every `.gts` block uses.
export const GTS_LANGUAGE_OPTIONS = {
  parser: ember.parser,
  ecmaVersion: 'latest',
  sourceType: 'module',
  parserOptions: {
    requireConfigFile: false,
    babelOptions: {
      plugins: [
        ['@babel/plugin-proposal-decorators', { decoratorsBeforeExport: true }],
      ],
    },
    warnOnUnsupportedTypeScriptVersion: false,
  },
};

// Globs in `cloud-provider-sdk-imports.cjs` are relative to the repository
// root. A package's config matches relative to the package, so keep the
// globs under `packages/<name>/` and strip that prefix.
function forPackage(globs, pkg) {
  if (!pkg) {
    return globs;
  }
  let prefix = `packages/${pkg}/`;
  return globs
    .filter((glob) => glob.startsWith(prefix))
    .map((glob) => glob.slice(prefix.length));
}

// The monorepo-wide config, for the package named `pkg` (its directory under
// `packages/`). Without `pkg`, for the repository root's own config, which
// also covers packages that have no config of their own.
export function rootConfig(pkg) {
  let runtimeFiles = forPackage(RUNTIME_PACKAGE_FILES, pkg);
  let adapterModules = forPackage(CLOUD_PROVIDER_ADAPTER_MODULES, pkg);
  return [
    DOTFILE_IGNORES,
    js.configs.recommended,
    ...ts.configs.recommended,
    prettierRecommended,
    {
      languageOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
        parserOptions: {
          ecmaFeatures: { legacyDecorators: true },
          // Unset, typescript-eslint infers it from the config files loaded,
          // and fails to parse when one run loads two, as a package with a
          // nested config does. Only type-aware rules read files from it, and
          // a package that uses them sets its own.
          tsconfigRootDir: import.meta.dirname,
        },
      },
      plugins: { ember: ember.plugin, '@cardstack/boxel': boxel },
      rules: TS_RULES,
    },
    {
      files: ['**/*.cjs'],
      languageOptions: { sourceType: 'commonjs' },
    },
    {
      // Disallow data-test-* CSS selectors in app code across all packages.
      // ember-test-selectors strips these attributes in production, so
      // selectors like querySelector('[data-test-foo]') silently break
      // outside of tests.
      files: ['**/app/**/*.{js,ts,gts,gjs}', '**/src/**/*.{js,ts,gts,gjs}'],
      rules: {
        'no-restricted-syntax': [
          'error',
          ...NO_COMPILATION_REQUIRED_TS_SELECTORS,
          ...DATA_TEST_SELECTORS,
        ],
      },
    },
    {
      // Ban the CommonJS-only `__dirname`/`__filename` globals in TS source
      // under `src/` and `scripts/`: the surface that runs or gets imported as
      // native ESM, where they are `undefined`. Bundle-only modules opt out
      // per-line.
      files: ['**/src/**/*.{ts,mts}', '**/scripts/**/*.{ts,mts}'],
      rules: { 'no-restricted-globals': ['error', ...CJS_GLOBALS_IN_ESM] },
    },
    ...(runtimeFiles.length
      ? [
          {
            // Cloud provider SDKs only in adapter modules (ADR 003 §1.2).
            files: runtimeFiles,
            ignores: ['**/tests/**'],
            rules: {
              '@cardstack/boxel/no-cloud-provider-sdk': CLOUD_PROVIDER_SDK_RULE,
            },
          },
        ]
      : []),
    ...(adapterModules.length
      ? [
          {
            files: adapterModules,
            rules: { '@cardstack/boxel/no-cloud-provider-sdk': 'off' },
          },
        ]
      : []),
  ];
}

// No Node process runs user JavaScript, not even to compile it for a syntax
// check (ADR 064 §1.2). `@typescript-eslint/no-restricted-imports` is used
// instead of the core rule because packages set the core rule per block, and a
// later block's setting replaces an earlier one.
export const NO_USER_JS_IN_NODE_RULES = {
  'no-eval': 'error',
  'no-new-func': 'error',
  '@typescript-eslint/no-restricted-imports': [
    'error',
    {
      paths: ['vm', 'node:vm', 'isolated-vm'].map((name) => ({
        name,
        message:
          'No Node process runs user JavaScript; parse it instead (ADR 064 §1.2).',
      })),
    },
  ],
};

// boxel-ui components that host, base and the monorepo's realms have stopped
// using (ADR 009 §1.4), each with its module under `components/` and its Pret
// UI replacement. They stay in boxel-ui for user-realm cards. A family whose
// callers have all moved adds a line here.
const DEPRECATED_BOXEL_UI_COMPONENTS = [
  ['RadioInput', 'radio-input', 'Pret UI RadioGroup'],
  ['TabbedHeader', 'tabbed-header', 'Pret UI Tabs and your own header markup'],
  ['ViewSelector', 'view-selector', 'Pret UI SegmentedControl'],
];

// The other boxel-ui exports they have stopped using: helpers, modifiers and
// types, which the rule matches by name alike. Each entry has the entry point
// under `@cardstack/boxel-ui/`, the names, and what to do instead. Once a
// group's callers have all moved, add its names to the entry that says the
// same, or add an entry.
const DEPRECATED_BOXEL_UI_EXPORTS = [
  [
    'helpers',
    [
      'add',
      'and',
      'bool',
      'cn',
      'coalesce',
      'divide',
      'element',
      'eq',
      'gt',
      'gte',
      'lt',
      'lte',
      'multiply',
      'not',
      'or',
      'subtract',
    ],
    'import it from @cardstack/pretui/helpers',
  ],
  [
    'helpers',
    ['themeScope', 'themeScopedCss'],
    'import it from @cardstack/pretui/theme-scoped-css',
  ],
];

function deprecatedComponentMessage(name, replacement) {
  return `boxel-ui's ${name} is deprecated; use ${replacement} (ADR 009 §1.1).`;
}

// For core `no-restricted-imports`, which also rejects type imports and
// re-exports. A block that sets the rule for the same files replaces this
// setting.
const DEPRECATED_BOXEL_UI_IMPORTS = {
  paths: [
    ...DEPRECATED_BOXEL_UI_COMPONENTS.map(([name, , replacement]) => ({
      name: '@cardstack/boxel-ui/components',
      importNames: [name],
      message: deprecatedComponentMessage(name, replacement),
    })),
    ...DEPRECATED_BOXEL_UI_EXPORTS.map(([entry, names, instead]) => ({
      name: `@cardstack/boxel-ui/${entry}`,
      importNames: names,
      message: `It is deprecated in boxel-ui; ${instead} (ADR 009 §1.3).`,
    })),
  ],
  patterns: DEPRECATED_BOXEL_UI_COMPONENTS.map(
    ([name, module, replacement]) => ({
      group: [
        `@cardstack/boxel-ui/components/${module}`,
        `@cardstack/boxel-ui/components/${module}/*`,
      ],
      message: deprecatedComponentMessage(name, replacement),
    }),
  ),
};

export const NO_DEPRECATED_BOXEL_UI_IMPORTS = {
  'no-restricted-imports': ['error', DEPRECATED_BOXEL_UI_IMPORTS],
};

// QUnit's recommended rules for a package's test modules.
export function qunitTests(files) {
  return {
    files,
    extends: [qunitRecommended],
    rules: {
      'qunit/require-expect': 'off',
      'qunit/no-conditional-assertions': 'off',
    },
  };
}

// For a package whose code all runs in Node.
export const NODE_GLOBALS = {
  name: 'node globals',
  languageOptions: { globals: globals.node },
};

// For a realm whose source ESLint checks for three things. A base-realm module is
// imported by its `@cardstack/base/` prefix, never the
// `https://cardstack.com/base/` alias. No deprecated boxel-ui export is
// imported. Card definitions use the supported syntax, with the severity the
// indexing rollout stage gives. The repository's style rules stay out of a realm
// that has never been formatted to them. The `@typescript-eslint` and `import`
// plugins are registered, with no rules of theirs turned on, so inline disables
// that name their rules still resolve.
export function baseImportsOnlyConfig({ ignores = [] } = {}) {
  return [
    // Only `.ts` and `.gts` files are realm source here.
    globalIgnores(['**/*.{js,mjs,cjs}', ...ignores]),
    {
      // The same files are linted with the rules these directives name
      // elsewhere (the realm lint engine), so they are not unused there.
      linterOptions: { reportUnusedDisableDirectives: 'off' },
      // Set for the reason `rootConfig` sets it.
      languageOptions: {
        parserOptions: { tsconfigRootDir: import.meta.dirname },
      },
      plugins: {
        '@cardstack/boxel': boxel,
        '@typescript-eslint': ts.plugin,
        import: importX,
      },
    },
    {
      files: ['**/*.ts'],
      languageOptions: {
        parser: ts.parser,
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    {
      files: ['**/*.gts'],
      languageOptions: GTS_LANGUAGE_OPTIONS,
    },
    {
      files: ['**/*.ts', '**/*.gts'],
      rules: {
        '@cardstack/boxel/no-url-form-base-imports': 'error',
        ...NO_DEPRECATED_BOXEL_UI_IMPORTS,
        ...boxel.configs.definitions.rules,
      },
    },
  ];
}

// A `.gts` block that extends eslint:recommended, typescript-eslint's
// recommended, ember's gts preset and prettier, in that order.
// `extraExtends` follow prettier; `rules` come last.
export function gtsBlock({
  files = ['**/*.gts'],
  ignores,
  extraExtends = [],
  rules = {},
} = {}) {
  return {
    files,
    ...(ignores ? { ignores } : {}),
    extends: [
      js.configs.recommended,
      ...ts.configs.recommended,
      ember.configs.gts,
      prettierRecommended,
      ...extraExtends,
    ],
    languageOptions: {
      ...GTS_LANGUAGE_OPTIONS,
      globals: { ...globals.browser },
    },
    rules,
  };
}

// Card code is compiled by the realm's transform pipeline rather than run
// directly by Node, so decorators (`@field`, `@tracked`, `@action`) are valid
// in it and only the `Decorator` selector is lifted from the erasable-syntax
// guards. The remaining guards (enum, `import =`, `export =`, runtime
// namespaces) still apply, for consistency with the rest of the repo.
const ERASABLE_MINUS_DECORATOR = NO_COMPILATION_REQUIRED_TS_SELECTORS.filter(
  (s) => s.selector !== 'Decorator',
);

// The realm pipeline does not strip `data-test-*` attributes, so a selector on
// one would keep working in production — but it couples behavior to a hook
// that exists for tests and may be deleted with them. Banned in card code as it
// is in catalog contents, and allowed in a realm's tests.
const CARD_TEST_SELECTORS = [
  ...ERASABLE_MINUS_DECORATOR,
  ...AMBIENT_CLOCK_SELECTORS,
];
const CARD_CODE_SELECTORS = [...CARD_TEST_SELECTORS, ...DATA_TEST_SELECTORS];

// Rules that apply to `.ts` and `.gts` alike.
const CARD_CODE_RULES = {
  'no-restricted-syntax': ['error', ...CARD_CODE_SELECTORS],
  // A field descriptor builds its component class inside a method, and that
  // class (and its template) can only reach the field through a captured
  // alias of the outer `this`.
  '@typescript-eslint/no-this-alias': 'off',
  // `requestAnimationFrame` callbacks that write tracked state run outside
  // Glimmer's render loop and are invisible to the test waiters.
  '@cardstack/boxel/no-raf-for-state': 'error',
  // Named here because only the `.gts` block extends the boxel recommended
  // config, which sets it.
  '@cardstack/boxel/no-url-form-base-imports': 'error',
  ...NO_DEPRECATED_BOXEL_UI_IMPORTS,
};

// For a realm held to the repository's own rules, formatting included, and to
// the card definition syntax, with the severity the indexing rollout stage
// gives. `pkg` is the realm's directory under `packages/`. The realm's config
// passes the result through `defineConfig`, which resolves `extends`.
export function cardCodeConfig(pkg) {
  return [
    // `.ts` modules get the monorepo-wide config (parser, type-import rules,
    // erasable-syntax guards); only the card-code adjustments above are
    // layered on.
    ...rootConfig(pkg),
    {
      files: ['**/*.ts'],
      rules: CARD_CODE_RULES,
    },
    {
      files: ['**/*.ts', '**/*.gts'],
      extends: [boxel.configs.definitions],
    },
    gtsBlock({
      extraExtends: [boxel.configs.recommended],
      rules: {
        ...CARD_CODE_RULES,
        // A type-only import that lacks the `type` keyword asks the module
        // system for a binding that does not exist at runtime. Whether a
        // consumer's compiler elides that binding or fails on it depends on its
        // settings, so the distinction is enforced here as it is everywhere
        // else in the repo.
        ...TYPE_IMPORT_RULES,
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-unused-vars': NO_UNUSED_VARS,
        '@typescript-eslint/ban-ts-comment': 'off',
        // This block re-extends `@typescript-eslint/recommended`, which resets
        // whatever the monorepo-wide config turned off — so the rules card code
        // relies on have to be turned off again here. `{}` type plumbing and
        // bare member reads that register a tracked dependency are both
        // ordinary in card code.
        '@typescript-eslint/no-empty-object-type': 'off',
        '@typescript-eslint/no-unsafe-function-type': 'off',
        '@typescript-eslint/no-wrapper-object-types': 'off',
        '@typescript-eslint/no-require-imports': 'off',
        '@typescript-eslint/no-unused-expressions': 'off',
        '@typescript-eslint/no-non-null-assertion': 'off',
        // `@typescript-eslint/eslint-recommended` turns these core rules off for
        // `.ts` because the type checker already covers them (function overloads
        // read as redeclarations, for instance), but it selects by file
        // extension and never sees `.gts`. Off here for the same reason.
        'getter-return': 'off',
        'no-dupe-class-members': 'off',
        'no-redeclare': 'off',
        'no-undef': 'off',
        // This repo declares with `let` (`prefer-const` is off repo-wide), and
        // this rule flags every `let` binding a template reads, whether or not
        // it is ever reassigned.
        'ember/template-no-let-reference': 'off',
        // `schedule('afterRender', …)` is how card code defers a DOM read past
        // Glimmer's commit; the suggested replacements are not dependencies of
        // card code.
        'ember/no-runloop': 'off',
        'ember/no-empty-glimmer-component-classes': 'off',
        'ember/no-test-support-import': 'off',
      },
    }),
    {
      files: ['**/*.test.{ts,gts}'],
      rules: { 'no-restricted-syntax': ['error', ...CARD_TEST_SELECTORS] },
    },
    {
      // `executableExtensions` in runtime-common counts `.js` and `.gjs` as
      // realm modules as well, so a card could be authored in either. The
      // card-code rules above are deliberately scoped to the extensions realms
      // use today; the clock guard is not, because a renderer that reads the
      // wall clock directly drifts wherever it lives.
      files: ['**/*.js', '**/*.gjs'],
      rules: { 'no-restricted-syntax': ['error', ...AMBIENT_CLOCK_SELECTORS] },
    },
    {
      // Node-run tooling at the realm's root, not card code.
      ...NODE_GLOBALS,
      files: ['eslint.config.mjs'],
    },
  ];
}

// `plugin:qunit-dom/recommended`. eslint-plugin-qunit-dom 1.0.0 calls rule
// context methods that ESLint 10 removed, so its rules are wrapped.
export const QUNIT_DOM_RECOMMENDED = {
  plugins: { 'qunit-dom': fixupPluginRules(qunitDom) },
  rules: qunitDom.configs.recommended.rules,
};

// eslint-plugin-import-x's presets name rules `import-x/...`. The configs here
// register the plugin as `import`, so the presets' rules are renamed to match.
const asImportRules = (rules = {}) =>
  Object.fromEntries(
    Object.entries(rules).map(([name, value]) => [
      name.replace(/^import-x\//, 'import/'),
      value,
    ]),
  );

// `plugin:import/recommended`, with eslint-plugin-import-x.
export const IMPORT_RECOMMENDED = {
  plugins: { import: importX },
  rules: asImportRules(importX.flatConfigs.recommended.rules),
};

// `plugin:import/typescript`, with eslint-plugin-import-x. import-x's own
// preset resolves with eslint-import-resolver-typescript; eslint-plugin-import's
// resolved with Node's algorithm over these extensions, so this keeps that.
const TS_AND_JS_EXTENSIONS = [
  '.ts',
  '.cts',
  '.mts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];
export const IMPORT_TYPESCRIPT = {
  settings: {
    ...importX.flatConfigs.typescript.settings,
    'import-x/extensions': TS_AND_JS_EXTENSIONS,
    'import-x/resolver': undefined,
    'import-x/resolver-next': [
      importX.createNodeResolver({ extensions: TS_AND_JS_EXTENSIONS }),
    ],
  },
  rules: asImportRules(importX.flatConfigs.typescript.rules),
};
