// Checks that `BUNDLED_PRETUI_MODULES` meets the rules for a package host
// serves from its bundle (ADR 010 §1.4.2), as check-bundled-base.mjs does for
// base. Nothing else in the build sees them, and none fails loudly when
// broken.
//
// The table is a glob, so a new folder or top-level module the patterns miss
// is left out silently. This walks the package on its own and compares what
// it expects with what the patterns actually match. Base and host import Pret
// UI too, so the closure check reads their imports as well.
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isBundledModule } from '@cardstack/runtime-common/node-indexer/bundled-modules';

import {
  loaderOnlyUses,
  runtimeImports,
  withoutComments,
} from '../lib/source-scanner.mjs';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(hostDir, '..');
const pretuiDir = join(packagesDir, 'pretui');
const baseDir = join(packagesDir, 'base');
const tablePath = join(hostDir, 'app', 'lib', 'bundled-pretui.ts');
const PREFIX = '@cardstack/pretui/';

// Not part of the realm at all: `.boxelignore` keeps tests, scripts and test
// support out of it, and the deploy skips them too.
const SKIP_DIRS = new Set(['node_modules', 'scripts', 'test-support']);

// Realm-only modules, each with the reason it stays out of the bundle. A
// library module never imports one; the closure rule checks that.
const REALM_ONLY = [
  {
    pattern: '**/*.usage.gts',
    reason: "a component's usage page, a card in the Pret UI realm",
  },
  {
    pattern: '**/*.examples.gts',
    reason: "a component's example gallery, rendered by the realm's pages",
  },
  {
    pattern: 'internal/*-fixtures.gts',
    reason: 'sample data that only usage pages and examples import',
  },
  { pattern: 'demo-*', reason: 'a demo page in the Pret UI realm' },
  { pattern: 'showcase-*', reason: "the realm's showcase app" },
  { pattern: 'showcase/**', reason: "the realm's showcase content" },
  { pattern: 'docs/**', reason: "the realm's documentation pages" },
  {
    pattern: '{pretui-home,pretui-overview,pretui-component}.gts',
    reason: "the realm's home, overview and component pages",
  },
  {
    pattern: '{examples,examples-listing,example-gallery,media-examples}.gts',
    reason: "the realm's example registry and galleries, and their media",
  },
  {
    pattern: 'registry.ts',
    reason: 'merges the demo and example registries',
  },
];

const nameOf = (path) => path.replace(/\.(gts|ts|js)$/, '');

// Every module in the realm, by its path under packages/pretui.
function pretuiModules() {
  let found = [];
  let walk = (dir) => {
    for (let entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      let full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(full);
        }
        continue;
      }
      if (
        !/\.(gts|ts|js)$/.test(entry.name) ||
        entry.name.endsWith('.d.ts') ||
        entry.name.endsWith('.test.gts')
      ) {
        continue;
      }
      found.push(relative(pretuiDir, full));
    }
  };
  walk(pretuiDir);
  return found.sort();
}

function realmOnlyReason(path) {
  return REALM_ONLY.find(({ pattern }) => matchesGlob(path, pattern))?.reason;
}

// The modules the table's `import.meta.glob` patterns match, expanded the way
// `vite build` expands them: positive patterns from the table's
// directory, and negative ones against each match as that pattern spells it,
// `../../../pretui/…`. There `**` never matches a `..` segment, so a negative
// pattern only excludes when it carries the same prefix.
function globbedModules() {
  let src = withoutComments(readFileSync(tablePath, 'utf8'));
  let start = src.search(/import\.meta\.glob(?:<[^(]*>)?\(\[/);
  if (start === -1) {
    throw new Error(`no import.meta.glob call found in ${tablePath}`);
  }
  let call = src.slice(start);
  call = call.slice(0, call.indexOf('])'));
  let patterns = [...call.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (patterns.length === 0) {
    throw new Error(`no import.meta.glob patterns found in ${tablePath}`);
  }
  let tableDir = dirname(tablePath);
  let positive = patterns.filter((p) => !p.startsWith('!'));
  let negative = patterns
    .filter((p) => p.startsWith('!'))
    .map((p) => p.slice(1));
  let matched = new Set();
  for (let pattern of positive) {
    for (let hit of globSync(pattern, {
      cwd: tableDir,
      exclude: (name) => name === 'node_modules',
    })) {
      let path = relative(pretuiDir, resolve(tableDir, hit));
      if (path.startsWith('..')) {
        throw new Error(`${pattern} matches ${hit}, outside packages/pretui`);
      }
      if (!negative.some((n) => matchesGlob(hit, n))) {
        matched.add(path);
      }
    }
  }
  return [...matched].sort();
}

// A specifier naming a Pret UI module, as its name under packages/pretui, or
// undefined for anything else.
function pretuiTargetOf(specifier, fromFile) {
  let target;
  if (specifier.startsWith('.') && fromFile.startsWith(pretuiDir)) {
    let absolute = resolve(dirname(fromFile), specifier);
    if (!absolute.startsWith(pretuiDir)) {
      return undefined;
    }
    target = relative(pretuiDir, absolute);
  } else if (specifier.startsWith(PREFIX)) {
    target = specifier.slice(PREFIX.length);
  } else {
    return undefined;
  }
  if (/\.(css|json)$/.test(target)) {
    return undefined;
  }
  return nameOf(target);
}

// Uses of a loader-only construct a bundled module keeps, each with its
// reason: one ADR 010 §1.4.2 allows, a gap its remediation file lists, or a
// match that isn't a runtime use. Keyed by module, then construct.
const LOADER_ONLY_ALLOWED = {
  'components/password-strength': {
    'dynamic import':
      'imports the bundled zxcvbn/index, so the bundler and the loader reach ' +
      'the same instance',
  },
  'emoji-data/engine': {
    'dynamic import':
      'imports the bundled emoji-data/data, so the bundler and the loader ' +
      'reach the same instance',
  },
  'components/composer-cap': {
    'dynamic import': "an `import('…')` type annotation, erased at build time",
  },
  'model-viewer/index': {
    'bare fetch':
      "the vendored engine's own loading, which host's build points at " +
      'internal/engine-fetch (lib/engine-fetch-plugin.cjs)',
    'dynamic import':
      'imports a Lottie loader from the URL a caller sets; Pret UI sets ' +
      "none, a gap ADR 010's remediation file lists",
  },
  'wavesurfer/index': {
    'bare fetch':
      "the vendored engine's own loading, which host's build points at " +
      'internal/engine-fetch (lib/engine-fetch-plugin.cjs)',
  },
};

function sourceFiles(dir, extensions) {
  let found = [];
  let walk = (current) => {
    for (let entry of readdirSync(current, { withFileTypes: true })) {
      let full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') {
          walk(full);
        }
        continue;
      }
      if (extensions.test(entry.name)) {
        found.push(full);
      }
    }
  };
  walk(dir);
  return found;
}

function fileFor(name) {
  for (let ext of ['.gts', '.ts', '.js']) {
    let candidate = join(pretuiDir, name + ext);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function main() {
  let modules = pretuiModules();
  let globbed = globbedModules();
  let globbedSet = new Set(globbed);
  let bundled = new Set(globbed.map(nameOf));

  let unaccounted = modules.filter(
    (path) => !globbedSet.has(path) && !realmOnlyReason(path),
  );
  let wronglyBundled = globbed
    .filter((path) => realmOnlyReason(path))
    .map((path) => `${path} — ${realmOnlyReason(path)}`);
  // The Node indexer decides which modules are bundled by rules of its own.
  let indexerDisagrees = modules.filter(
    (path) => isBundledModule(PREFIX + nameOf(path)) !== globbedSet.has(path),
  );

  let closureViolations = [];
  let prefixedViolations = [];
  let loaderOnlyViolations = [];

  for (let name of bundled) {
    let file = fileFor(name);
    if (!file) {
      continue;
    }
    let code = readFileSync(file, 'utf8');
    for (let specifier of runtimeImports(code, file)) {
      if (specifier.startsWith(PREFIX)) {
        prefixedViolations.push(`${name} imports ${specifier}`);
      }
      let target = pretuiTargetOf(specifier, file);
      if (target && !bundled.has(target)) {
        closureViolations.push(`${name} imports ${target}`);
      }
    }
    for (let { construct, line, source } of loaderOnlyUses(code, file)) {
      if (!LOADER_ONLY_ALLOWED[name]?.[construct]) {
        loaderOnlyViolations.push(
          `${name}:${line} uses ${construct}: ${source.slice(0, 120)}`,
        );
      }
    }
  }

  // Base is bundled whole, and host's own modules are in the bundle by
  // definition, so whatever they import from Pret UI is compiled in.
  for (let [label, dir] of [
    ['base', baseDir],
    ['host', join(hostDir, 'app')],
  ]) {
    for (let file of sourceFiles(dir, /\.(gts|ts)$/)) {
      let code = readFileSync(file, 'utf8');
      for (let specifier of runtimeImports(code, file)) {
        let target = pretuiTargetOf(specifier, file);
        if (target && !bundled.has(target)) {
          closureViolations.push(
            `${label} ${relative(dir, file)} imports ${target}`,
          );
        }
      }
    }
  }

  let closure = [...new Set(closureViolations)].sort();
  let prefixed = [...new Set(prefixedViolations)].sort();
  let loaderOnly = loaderOnlyViolations.sort();

  if (
    unaccounted.length === 0 &&
    wronglyBundled.length === 0 &&
    indexerDisagrees.length === 0 &&
    closure.length === 0 &&
    prefixed.length === 0 &&
    loaderOnly.length === 0
  ) {
    console.log(
      `ok: ${bundled.size} Pret UI modules are bundled and ` +
        `${modules.length - globbed.length} are realm-only; the bundle is ` +
        `closed under imports, imports Pret UI by relative path, and uses ` +
        `nothing only the loader provides`,
    );
    return;
  }

  if (unaccounted.length > 0) {
    console.error(
      `\n${unaccounted.length} Pret UI module(s) neither bundled nor realm-only.\n` +
        `A module left out is fetched from the realm instead of served from ` +
        `the bundle.\n` +
        `Match it in bundled-pretui.ts, or add it to REALM_ONLY here with its ` +
        `reason.\n`,
    );
    for (let path of unaccounted) {
      console.error(`  ${path}`);
    }
  }

  if (wronglyBundled.length > 0) {
    console.error(
      `\n${wronglyBundled.length} realm-only module(s) matched by the bundle's ` +
        `patterns.\nExclude it in bundled-pretui.ts.\n`,
    );
    for (let line of wronglyBundled) {
      console.error(`  ${line}`);
    }
  }

  if (indexerDisagrees.length > 0) {
    console.error(
      `\n${indexerDisagrees.length} Pret UI module(s) the Node indexer takes for ` +
        `bundled when they aren't, or the reverse.\n` +
        `It would record the wrong dependencies for cards that use them.\n` +
        `Change the rules in runtime-common/node-indexer/bundled-modules.ts.\n`,
    );
    for (let path of indexerDisagrees) {
      console.error(`  ${path}`);
    }
  }

  if (closure.length > 0) {
    console.error(
      `\n${closure.length} import(s) of a Pret UI module outside the bundle.\n` +
        `The bundler compiles it into the chunk anyway, and the realm still ` +
        `serves it, so card code importing it gets a second copy.\n` +
        `Bundle it, or import a library module instead.\n`,
    );
    for (let line of closure) {
      console.error(`  ${line}`);
    }
  }

  if (prefixed.length > 0) {
    console.error(
      `\n${prefixed.length} import(s) of a Pret UI module by its ${PREFIX} ` +
        `specifier, in a bundled module.\n` +
        `The scoped-CSS registry records only relative imports inside the ` +
        `package, so the imported module's stylesheet never reaches the ` +
        `prerendered deps of a card that renders it.\n` +
        `Import it by relative path.\n`,
    );
    for (let line of prefixed) {
      console.error(`  ${line}`);
    }
  }

  if (loaderOnly.length > 0) {
    console.error(
      `\n${loaderOnly.length} use(s) of a construct only the loader provides, ` +
        `in a bundled module.\n` +
        `Use import.meta.loader.fetch / .import, or list the use in ` +
        `LOADER_ONLY_ALLOWED with its reason.\n`,
    );
    for (let line of loaderOnly) {
      console.error(`  ${line}`);
    }
  }

  console.error('');
  process.exit(1);
}

main();
