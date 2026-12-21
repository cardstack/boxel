const path = require('node:path');
const {
  babelCompatSupport,
  templateCompatSupport,
} = require('@embroider/compat/babel');
const { externalName } = require('@embroider/reverse-exports');
const {
  exportIdentityPlugin,
} = require('@cardstack/runtime-common/export-identity-plugin');
const {
  bundledModuleLoaderGlobal,
} = require('@cardstack/runtime-common/bundled-module-loader');
const importMetaLoaderPlugin = require('./lib/import-meta-loader-plugin.cjs');
const engineFetchPlugin = require('./lib/engine-fetch-plugin.cjs');

const baseDir = path.resolve(__dirname, '..', 'base') + path.sep;
const pretuiDir = path.resolve(__dirname, '..', 'pretui') + path.sep;
const basePackageJSON = require('../base/package.json');
const toolsDir = path.resolve(__dirname, 'app', 'tools') + path.sep;
const engineFiles = new Set(
  ['model-viewer', 'wavesurfer'].map((engine) =>
    path.join(pretuiDir, engine, 'index.js'),
  ),
);

// The name a base realm file is imported by, without its extension:
// `/abs/packages/base/date/day.gts` → `@cardstack/base/date/day`.
function baseModuleName(file) {
  let relative = path.relative(baseDir, file).split(path.sep).join('/');
  return externalName(basePackageJSON, `./${relative}`)?.replace(
    /\.(gts|ts)$/,
    '',
  );
}

// The modules tagged are the ones the loader serves by name, each tagged with
// the identifier the loader gives it; everything else in the host bundle is
// untagged.
function moduleIdentifier(filename) {
  let file = filename.split('?')[0];
  if (
    file.includes(`${path.sep}node_modules${path.sep}`) ||
    !/\.(gts|ts)$/.test(file)
  ) {
    return null;
  }
  // A base realm module compiled into the bundle, by the name it is imported
  // by.
  if (file.startsWith(baseDir)) {
    return baseModuleName(file) ?? null;
  }
  // A Pret UI library module compiled into the bundle, by the name it is
  // imported by: `/abs/packages/pretui/components/kbd.gts` →
  // `@cardstack/pretui/components/kbd`.
  if (file.startsWith(pretuiDir)) {
    let relative = path.relative(pretuiDir, file).split(path.sep).join('/');
    return `@cardstack/pretui/${relative.replace(/\.(gts|ts)$/, '')}`;
  }
  // A host tool, which app/tools/index.ts shims under its bare file name
  // wherever in app/tools the file sits:
  // `/abs/packages/host/app/tools/bot-requests/send-bot-trigger-event.ts` →
  // `@cardstack/boxel-host/tools/send-bot-trigger-event`. The pre-rename
  // `@cardstack/boxel-host/commands/` spelling shims the same module.
  if (file.startsWith(toolsDir)) {
    let name = path.basename(file).replace(/\.(gts|ts)$/, '');
    return name === 'index' ? null : `@cardstack/boxel-host/tools/${name}`;
  }
  return null;
}

module.exports = {
  plugins: [
    [
      '@babel/plugin-transform-typescript',
      {
        allExtensions: true,
        onlyRemoveTypeImports: true,
        allowDeclareFields: true,
      },
    ],
    [
      'babel-plugin-ember-template-compilation',
      {
        compilerPath: 'ember-source/dist/ember-template-compiler.js',
        enableLegacyModules: [
          'ember-cli-htmlbars',
          'ember-cli-htmlbars-inline-precompile',
          'htmlbars-inline-precompile',
        ],
        transforms: [
          ...templateCompatSupport(),
          'glimmer-scoped-css/ast-transform',
        ],
      },
    ],
    'ember-concurrency/async-arrow-task-transform',
    [
      'module:decorator-transforms',
      {
        runtime: {
          import: require.resolve('decorator-transforms/runtime-esm'),
        },
      },
    ],
    [
      '@babel/plugin-transform-runtime',
      {
        absoluteRuntime: __dirname,
        useESModules: true,
        regenerator: false,
      },
    ],
    ...babelCompatSupport(),
    [exportIdentityPlugin, { moduleIdentifier }],
    [
      importMetaLoaderPlugin,
      {
        globalName: bundledModuleLoaderGlobal,
        // Base and Pret UI: the packages whose modules host serves to card
        // code from its bundle.
        include: (filename) => {
          let file = filename.split('?')[0];
          return file.startsWith(baseDir) || file.startsWith(pretuiDir);
        },
      },
    ],
    [
      engineFetchPlugin,
      {
        // Pret UI's vendored engines, which load their files with `fetch`.
        include: (filename) => engineFiles.has(filename.split('?')[0]),
        wrapper: path.join(pretuiDir, 'internal', 'engine-fetch.ts'),
        exportName: 'engineFetch',
      },
    ],
  ],

  generatorOpts: {
    compact: false,
  },
};
