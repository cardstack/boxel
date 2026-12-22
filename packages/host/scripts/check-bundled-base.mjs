// Checks that `BUNDLED_BASE_MODULES` meets the rules for a package host
// serves from its bundle (ADR 010 §1.4.2). Nothing else in the build sees
// them, and none fails loudly when broken.
//
// Base has no realm-only modules, so the bundled set is every module in
// packages/base. A bundled module reaches the loader with
// `import.meta.loader`, and builds code refs from `baseRealmRRI` rather than
// `import.meta.url`.
//
// Attribution needs no rule: a bundled module publishes the classes it
// declares as it is evaluated, and the loader reads that before its own
// record, so a class is named by its declarer whatever the serving order.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loaderOnlyUses, runtimeImports } from '../lib/source-scanner.mjs';

const hostDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseDir = join(hostDir, '..', 'base');
const tablePath = join(hostDir, 'app', 'lib', 'bundled-base.ts');
const SKIP_DIRS = new Set(['node_modules', 'scripts', 'types', 'tests']);
const PREFIXES = ['@cardstack/base/', 'https://cardstack.com/base/'];

function baseModules() {
  let found = [];
  let walk = (dir) => {
    for (let entry of readdirSync(dir, { withFileTypes: true })) {
      let full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(full);
        }
        continue;
      }
      if (!/\.(gts|ts)$/.test(entry.name) || entry.name.endsWith('.d.ts')) {
        continue;
      }
      found.push(relative(baseDir, full).replace(/\.(gts|ts)$/, ''));
    }
  };
  walk(baseDir);
  return found.sort();
}

function fileFor(name) {
  for (let ext of ['.gts', '.ts', '/index.gts', '/index.ts']) {
    let candidate = join(baseDir, name + ext);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

// A specifier naming another base module, or undefined for anything else.
function baseTargetOf(specifier, fromFile) {
  let target;
  if (specifier.startsWith('.')) {
    let absolute = resolve(dirname(fromFile), specifier);
    if (!absolute.startsWith(baseDir)) {
      return undefined;
    }
    target = relative(baseDir, absolute);
  } else if (specifier.startsWith('@cardstack/base/')) {
    target = specifier.slice('@cardstack/base/'.length);
  } else if (specifier.startsWith('https://cardstack.com/base/')) {
    target = specifier.slice('https://cardstack.com/base/'.length);
  } else {
    return undefined;
  }
  if (/\.css$/.test(target)) {
    return undefined;
  }
  return target.replace(/\.(gts|ts)$/, '');
}

function readTable() {
  let src = readFileSync(tablePath, 'utf8');
  let start = src.indexOf('export const BUNDLED_BASE_MODULES');
  let body = src.slice(src.indexOf('> = {', start) + 5);
  body = body.slice(0, body.indexOf('\n};'));
  let names = [
    ...body.matchAll(/^ {2}(?:'([^']+)'|([A-Za-z_$][\w$-]*)): \(\) =>/gm),
  ].map((m) => m[1] ?? m[2]);

  return new Set(names);
}

// Uses of a loader-only construct a bundled module keeps, each with its
// reason: one ADR 010 §1.4.2 allows, or a gap its remediation file lists.
// Keyed by module, then construct, so a new use of a different construct in
// the same module is still reported.
const LOADER_ONLY_ALLOWED = {
  'file-formats/model3d-preview': {
    'dynamic import':
      'imports three.js from absolute esm.sh URLs, which the loader has no ' +
      'mapping for, so the native import resolves them the same way',
    'bare fetch':
      "fetches the file's own content URL; moving it to the loader's fetch " +
      'is pending',
  },
  'file-formats/file-presentation': {
    'bare fetch':
      "fetchRealmFile fetches a file's content URL; moving it to the " +
      "loader's fetch is pending",
  },
  'file-formats/model3d-captures': {
    'bare fetch':
      "fetches the model's URL; moving it to the loader's fetch is pending",
  },
  'file-formats/pdf-captures': {
    'bare fetch':
      "fetches the PDF's URL; moving it to the loader's fetch is pending",
  },
  'file-formats/pdf-viewer': {
    'bare fetch':
      "fetches the PDF's URL; moving it to the loader's fetch is pending",
  },
};

function main() {
  let table = readTable();
  let missing = baseModules().filter((name) => !table.has(name));
  let closureViolations = [];
  let prefixedViolations = [];
  let loaderOnlyViolations = [];

  for (let name of table) {
    let file = fileFor(name);
    if (!file) {
      closureViolations.push(`${name} — no source file in packages/base`);
      continue;
    }
    let code = readFileSync(file, 'utf8');

    for (let specifier of runtimeImports(code, file)) {
      if (PREFIXES.some((prefix) => specifier.startsWith(prefix))) {
        prefixedViolations.push(`${name} imports ${specifier}`);
      }
      let target = baseTargetOf(specifier, file);
      if (target && !table.has(target)) {
        closureViolations.push(`${name} imports ${target}`);
      }
    }

    for (let { construct, line, source } of loaderOnlyUses(code, file)) {
      if (!LOADER_ONLY_ALLOWED[name]?.[construct]) {
        loaderOnlyViolations.push(
          `${name}:${line} uses ${construct}: ${source}`,
        );
      }
    }
  }

  let closure = [...new Set(closureViolations)].sort();
  let prefixed = [...new Set(prefixedViolations)].sort();
  let loaderOnly = loaderOnlyViolations.sort();

  if (
    missing.length === 0 &&
    closure.length === 0 &&
    prefixed.length === 0 &&
    loaderOnly.length === 0
  ) {
    console.log(
      `ok: all ${table.size} base modules are bundled, closed under imports, ` +
        `import base by relative path, and use nothing only the loader provides`,
    );
    return;
  }

  if (missing.length > 0) {
    console.error(
      `\n${missing.length} base module(s) missing from the table.\n` +
        `A module left out is fetched from the realm instead of served from ` +
        `the bundle.\n` +
        `Add it to BUNDLED_BASE_MODULES.\n`,
    );
    for (let name of missing) {
      console.error(`  ${name}`);
    }
  }

  if (closure.length > 0) {
    console.error(
      `\n${closure.length} bundled module(s) import a base module outside the table.\n` +
        `The bundler compiles it into the chunk anyway, and the realm still serves ` +
        `it, so card code importing it by identifier gets a second copy whose ` +
        `classes do not match.\n` +
        `Add it to the table.\n`,
    );
    for (let line of closure) {
      console.error(`  ${line}`);
    }
  }

  if (prefixed.length > 0) {
    console.error(
      `\n${prefixed.length} import(s) of a base module by its ${PREFIXES[0]} ` +
        `or ${PREFIXES[1]} specifier, in a bundled module.\n` +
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
      `\n${loaderOnly.length} use(s) of a construct only the loader provides, in a bundled module.\n` +
        `The loader's transform rewrites these only in modules it serves, so the ` +
        `bundled copy fetches past the virtual network, imports through the ` +
        `bundler, or reads the chunk's URL as its own.\n` +
        `Use import.meta.loader.fetch / .import, build code refs from ` +
        `baseRealmRRI, or list the use in LOADER_ONLY_ALLOWED with its reason.\n`,
    );
    for (let line of loaderOnly) {
      console.error(`  ${line}`);
    }
  }

  console.error('');
  process.exit(1);
}

main();
