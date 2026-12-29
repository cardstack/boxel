import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

import { boxelVarNames, parseJS, splitModule, stripCSS } from './parse.mts';

// The public entry points of `@cardstack/boxel-ui/*` that host shims for
// realm code.
export const ENTRY_POINTS = ['components', 'helpers', 'icons', 'modifiers'];

// Component arguments whose use is counted, each where a card passes it to
// the named export.
export const ARGS_TO_DROP = [
  { entry: 'components', name: 'CardContainer', arg: '@isThemed' },
];

export interface ExportInfo {
  typeOnly: boolean;
  // The module the export comes from, relative to the package's src, without
  // extension (e.g. `components/button/index`), and the name it has there.
  source?: { path: string; name: string };
}

export interface Inventory {
  srcDir: string;
  // entry -> export name -> info
  exports: Map<string, Map<string, ExportInfo>>;
  // `<deep path>#<name>` -> `<entry>#<export>`, so an import from a deep path
  // counts toward the entry export it is.
  deepToEntry: Map<string, string>;
  // `<deep path>#<name>` -> the entry exports that are all that one module
  // under different names. A deep import of it uses neither name, so it
  // counts under the deep path, never toward one of the names.
  sharedDeep: Map<string, string[]>;
  // knob name (with `--`) -> the component folders it belongs to
  knobs: Map<string, string[]>;
  sharedTokens: Set<string>;
}

const DECLARED_RE = /(--boxel-[A-Za-z0-9_-]*[A-Za-z0-9_])\s*:/g;

function namedFor(name: string, folder: string): boolean {
  return name === `--boxel-${folder}` || name.startsWith(`--boxel-${folder}-`);
}

export function stripExtension(path: string): string {
  return path.replace(/\.(gts|gjs|ts|js)$/, '');
}

function resolveModule(
  fromFile: string,
  specifier: string,
): string | undefined {
  let base = resolve(dirname(fromFile), specifier);
  for (let candidate of [
    base,
    `${base}.gts`,
    `${base}.ts`,
    `${base}.gjs`,
    `${base}.js`,
    join(base, 'index.gts'),
    join(base, 'index.ts'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

// Lists a module's exports, following `export * from` into relative modules.
export function moduleExports(
  file: string,
  srcDir: string,
  seen = new Set<string>(),
): Map<string, ExportInfo> {
  let result = new Map<string, ExportInfo>();
  if (seen.has(file)) {
    return result;
  }
  seen.add(file);
  let ownPath = stripExtension(relative(srcDir, file));
  let source = parseJS(splitModule(readFileSync(file, 'utf8'), file).js, file);

  // local name -> where it was imported from
  let imports = new Map<
    string,
    { typeOnly: boolean; path?: string; name: string }
  >();
  for (let statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    let clause = statement.importClause;
    let resolved = statement.moduleSpecifier.text.startsWith('.')
      ? resolveModule(file, statement.moduleSpecifier.text)
      : undefined;
    let path = resolved
      ? stripExtension(relative(srcDir, resolved))
      : undefined;
    if (clause.name) {
      imports.set(clause.name.text, {
        typeOnly: clause.isTypeOnly,
        path,
        name: 'default',
      });
    }
    let bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (let element of bindings.elements) {
        imports.set(element.name.text, {
          typeOnly: clause.isTypeOnly || element.isTypeOnly,
          path,
          name: (element.propertyName ?? element.name).text,
        });
      }
    }
  }

  for (let statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      let from =
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : undefined;
      let resolved =
        from && from.startsWith('.') ? resolveModule(file, from) : undefined;
      if (!statement.exportClause) {
        if (resolved) {
          for (let [name, info] of moduleExports(resolved, srcDir, seen)) {
            if (name !== 'default') {
              result.set(name, info);
            }
          }
        }
        continue;
      }
      if (ts.isNamespaceExport(statement.exportClause)) {
        result.set(statement.exportClause.name.text, { typeOnly: false });
        continue;
      }
      for (let element of statement.exportClause.elements) {
        let exported = element.name.text;
        let local = (element.propertyName ?? element.name).text;
        let typeOnly = statement.isTypeOnly || element.isTypeOnly;
        if (resolved) {
          result.set(exported, {
            typeOnly,
            source: {
              path: stripExtension(relative(srcDir, resolved)),
              name: local,
            },
          });
          continue;
        }
        let imported = imports.get(local);
        result.set(exported, {
          typeOnly: typeOnly || Boolean(imported?.typeOnly),
          source: imported?.path
            ? { path: imported.path, name: imported.name }
            : { path: ownPath, name: local },
        });
      }
      continue;
    }
    if (!hasExportModifier(statement)) {
      continue;
    }
    let isDefault = (ts.getModifiers(statement as ts.HasModifiers) ?? []).some(
      (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
    );
    let names: string[] = [];
    let typeOnly = false;
    if (ts.isVariableStatement(statement)) {
      for (let decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          names.push(decl.name.text);
        }
      }
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    ) {
      names.push(isDefault ? 'default' : (statement.name?.text ?? 'default'));
    } else if (
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement)
    ) {
      names.push(statement.name.text);
      typeOnly = true;
    }
    for (let name of names) {
      result.set(name, { typeOnly, source: { path: ownPath, name } });
    }
  }
  for (let statement of source.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      result.set('default', {
        typeOnly: false,
        source: { path: ownPath, name: 'default' },
      });
    }
  }
  return result;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (let entry of readdirSync(dir, { withFileTypes: true })) {
    let full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (
      /\.(gts|ts|css)$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts') &&
      // docs pages, whose names aren't the component's knobs
      !/^usage(-.*)?\.gts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

// The modules an export passes through, from the one an entry point names to
// the one that defines it: a deep import can name any of them.
function reexportChain(
  start: { path: string; name: string },
  srcDir: string,
  cache: Map<string, Map<string, ExportInfo>>,
): { path: string; name: string }[] {
  let chain: { path: string; name: string }[] = [];
  let seen = new Set<string>();
  let current: { path: string; name: string } | undefined = start;
  while (current && !seen.has(`${current.path}#${current.name}`)) {
    seen.add(`${current.path}#${current.name}`);
    chain.push(current);
    let file = resolveModule(join(srcDir, 'x'), `./${current.path}`);
    if (!file) {
      break;
    }
    let fileExports = cache.get(file) ?? moduleExports(file, srcDir);
    cache.set(file, fileExports);
    current = fileExports.get(current.name)?.source;
  }
  return chain;
}

// The knobs as they were before components started leaving boxel-ui. A moved
// component's folder stops naming its knobs, so without this a rerun can't
// count them just when their compatibility is being decided. Add to it; don't
// regenerate it from a boxel-ui that has lost components.
export const KNOB_SNAPSHOT = join(import.meta.dirname, 'knob-snapshot.json');

export function readKnobSnapshot(file = KNOB_SNAPSHOT): Map<string, string[]> {
  return new Map(
    Object.entries(
      JSON.parse(readFileSync(file, 'utf8')) as Record<string, string[]>,
    ),
  );
}

// `knobSnapshot` sets the owners of the knobs it holds, and adds those the
// source no longer names: once a component moves, other folders that style it
// still name its knobs and would otherwise become their owners.
export function buildInventory(
  srcDir: string,
  { knobSnapshot }: { knobSnapshot?: Map<string, string[]> } = {},
): Inventory {
  let exports = new Map<string, Map<string, ExportInfo>>();
  let bySource = new Map<string, string[]>();
  let cache = new Map<string, Map<string, ExportInfo>>();
  for (let entry of ENTRY_POINTS) {
    let file = resolveModule(join(srcDir, 'x'), `./${entry}`);
    if (!file) {
      throw new Error(`no entry module for ${entry} in ${srcDir}`);
    }
    let entryExports = moduleExports(file, srcDir);
    exports.set(entry, entryExports);
    for (let [name, info] of entryExports) {
      if (!info.source || info.source.path === entry) {
        continue;
      }
      for (let hop of reexportChain(info.source, srcDir, cache)) {
        let source = `${hop.path}#${hop.name}`;
        bySource.set(source, [
          ...(bySource.get(source) ?? []),
          `${entry}#${name}`,
        ]);
      }
    }
  }
  let deepToEntry = new Map<string, string>();
  let sharedDeep = new Map<string, string[]>();
  for (let [source, keys] of bySource) {
    if (keys.length === 1) {
      deepToEntry.set(source, keys[0]!);
    } else {
      // keyed as an import names it: analyze.mts drops a trailing `/index`
      sharedDeep.set(source.replace(/\/index#/, '#'), keys.sort());
    }
  }

  // boxel-ui is being emptied, so a missing folder counts as an empty one
  let sharedTokens = new Set<string>();
  let stylesDir = join(srcDir, 'styles');
  let styleFiles = existsSync(stylesDir) ? readdirSync(stylesDir) : [];
  for (let file of styleFiles.filter((f) => f.endsWith('.css'))) {
    for (let match of stripCSS(
      readFileSync(join(stylesDir, file), 'utf8'),
    ).matchAll(DECLARED_RE)) {
      sharedTokens.add(match[1]!);
    }
  }

  let knobs = new Map<string, string[]>();
  let componentsDir = join(srcDir, 'components');
  let folders = (
    existsSync(componentsDir)
      ? readdirSync(componentsDir, { withFileTypes: true })
      : []
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (let folder of folders) {
    let names = new Set<string>();
    for (let file of walkFiles(join(componentsDir, folder))) {
      for (let name of boxelVarNames(readFileSync(file, 'utf8'), file)) {
        // The shared stylesheets also declare some tokens named for a
        // component, such as Boxel's chrome button colors and sizes; cards
        // set those to restyle the components that read them, so they count
        // as knobs.
        if (
          !sharedTokens.has(name) ||
          folders.some((named) => namedFor(name, named))
        ) {
          names.add(name);
        }
      }
    }
    for (let name of names) {
      knobs.set(name, [...(knobs.get(name) ?? []), folder]);
    }
  }
  // A knob named for a component (`--boxel-button-*`) belongs to that
  // component, though others set it on the buttons they render. A knob named
  // for none belongs to every component that uses it.
  for (let [name, readers] of knobs) {
    let named = readers
      .filter((f) => namedFor(name, f))
      .sort((a, b) => b.length - a.length);
    if (named.length) {
      knobs.set(name, [named[0]!]);
    }
  }
  for (let [name, owners] of knobSnapshot ?? []) {
    knobs.set(name, owners);
  }
  return { srcDir, exports, deepToEntry, sharedDeep, knobs, sharedTokens };
}
