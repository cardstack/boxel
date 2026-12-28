import { createHash } from 'node:crypto';

import { preprocess, traverse, type ASTv1 } from '@glimmer/syntax';
import ts from 'typescript';

import {
  ARGS_TO_DROP,
  ENTRY_POINTS,
  stripExtension,
  type Inventory,
} from './inventory.mts';
import {
  boxelVarMatches,
  parseJS,
  splitModule,
  stripCSS,
  stripJS,
  stripTemplate,
} from './parse.mts';

// How a module reaches an export:
//   value       named or default import used as a value
//   type        `import type` / `{ type X }` (only visible in sources)
//   reexport    `export { X } from`
//   namespace   `NS.X` after `import * as NS`
//   all         `export * from`, or a namespace / dynamic import whose
//               members can't be told
export type ImportKind = 'value' | 'type' | 'reexport' | 'namespace' | 'all';

export type KnobUse = 'set' | 'read';

export interface ModuleUsage {
  // boxel-ui subpaths the module names, e.g. `components`, `components/button`
  paths: Set<string>;
  // `<entry>#<export>`, or `<deep path>#<name>` when the deep path's export
  // isn't one an entry re-exports
  exports: Map<string, Set<ImportKind>>;
  knobs: Map<string, Set<KnobUse>>;
  // knob -> values it's declared with (`?` when set through JS or a hash key)
  knobValues: Map<string, Set<string>>;
  // hash of the module's text with whitespace collapsed, to spot copies
  contentHash: string;
  // `<entry>#<export> <arg>` -> values passed (`true`, `false`, `dynamic`,
  // or `compiled` when only the wire format was there to read)
  args: Map<string, Set<string>>;
  parseFailed: boolean;
  // content-tag couldn't split the file, so only its boxel-ui imports and
  // its knobs were read
  importsOnly: boolean;
}

const PREFIXES = [
  'https://packages/@cardstack/boxel-ui',
  '@cardstack/boxel-ui',
];

// `@cardstack/boxel-ui/components/button/index.gts` -> `components/button`.
// Undefined for a specifier outside the package.
export function boxelUiPath(specifier: string): string | undefined {
  for (let prefix of PREFIXES) {
    if (specifier === prefix) {
      return '';
    }
    if (specifier.startsWith(`${prefix}/`)) {
      let rest = specifier.slice(prefix.length + 1);
      if (rest.endsWith('.css')) {
        return rest;
      }
      return stripExtension(rest).replace(/\/index$/, '');
    }
  }
  return undefined;
}

// The `import`/`export … from` statements and `import('…')`s in a source that
// name boxel-ui, for a file content-tag can't split into its JS and templates.
// Comments and template literals go first, so a quote in a comment can't hide
// a statement, and a code example in a template literal usually doesn't count.
const BOXEL_UI_IMPORT =
  /(?<=^|;)[ \t]*(?:import|export)\b[^;'"`(=]*?(['"])(?:https:\/\/packages\/)?@cardstack\/boxel-ui(?:\/[^'"]*)?\1[ \t]*;?/gm;

const BOXEL_UI_IMPORT_CALL =
  /(\btypeof\s+)?\bimport\(\s*(['"])(?:https:\/\/packages\/)?@cardstack\/boxel-ui(?:\/[^'"]*)?\2\s*,?\s*\)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g;
const PROMISE_MEMBERS = new Set(['then', 'catch', 'finally']);

function boxelUiImportStatements(source: string): string {
  // Lines that aren't code: a Markdown fence around a pasted file, whose
  // backticks would pair with the code's, and merge conflict markers.
  let code = source.replace(/^(?:[ \t]*```|<{7}|\|{7}|={7}|>{7}).*$/gm, '');
  let js = stripJS(code, { templateLiterals: false });
  // With an unpaired backtick, what looks like a template literal may be code.
  if ((js.split('`').length - 1) % 2) {
    js = stripJS(code);
  }
  return [
    ...[...js.matchAll(BOXEL_UI_IMPORT)].map(([s]) => s.trim()),
    // a member other than a promise's makes it a type: `import('…').Kind`
    ...[...js.matchAll(BOXEL_UI_IMPORT_CALL)].map(([s, typeOf, , member]) =>
      typeOf || (member && !PROMISE_MEMBERS.has(member))
        ? `type _ = ${s};`
        : `${s};`,
    ),
  ].join('\n');
}

export function exportKey(
  inventory: Inventory,
  path: string,
  name: string,
): string {
  if (ENTRY_POINTS.includes(path)) {
    return `${path}#${name}`;
  }
  return (
    inventory.deepToEntry.get(`${path}#${name}`) ??
    inventory.deepToEntry.get(`${path}/index#${name}`) ??
    `${path}#${name}`
  );
}

// Whether boxel-ui exports this as a type only. Such an import is erased
// from the compiled module, with or without the `type` keyword.
function isTypeExport(inventory: Inventory, key: string): boolean {
  let at = key.indexOf('#');
  return (
    inventory.exports.get(key.slice(0, at))?.get(key.slice(at + 1))?.typeOnly ??
    false
  );
}

export function emptyUsage(): ModuleUsage {
  return {
    paths: new Set(),
    exports: new Map(),
    knobs: new Map(),
    knobValues: new Map(),
    contentHash: '',
    args: new Map(),
    parseFailed: false,
    importsOnly: false,
  };
}

// One module read both from its file and from its cached compiled copy: a
// use either shows counts. The file's hash and parse result stand, since the
// file is what the realm holds now.
export function mergeUsage(
  file: ModuleUsage,
  cached: ModuleUsage,
): ModuleUsage {
  let merged: ModuleUsage = {
    ...emptyUsage(),
    paths: new Set([...file.paths, ...cached.paths]),
    contentHash: file.contentHash || cached.contentHash,
    parseFailed: file.parseFailed,
    importsOnly: file.importsOnly,
  };
  for (let field of ['exports', 'knobs', 'knobValues', 'args'] as const) {
    for (let usage of [file, cached]) {
      for (let [key, values] of usage[field] as Map<string, Set<string>>) {
        for (let value of values) {
          add(merged[field] as Map<string, Set<string>>, key, value);
        }
      }
    }
  }
  return merged;
}

function add<K, V>(map: Map<K, Set<V>>, key: K, value: V) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function stringArgument(node: ts.Expression | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  // `new URL("…", import.meta.url).href`, as the loader rewrites path-like
  // specifiers
  let found: string | undefined;
  let visit = (n: ts.Node) => {
    if (!found && ts.isStringLiteralLike(n)) {
      found = n.text;
    }
    if (!found) {
      ts.forEachChild(n, visit);
    }
  };
  visit(node);
  return found;
}

function textHash(text: string): string {
  return createHash('sha1')
    .update(text.replace(/\s+/g, ' ').trim())
    .digest('hex');
}

// How a namespace binding (`import * as NS`) is used: the members it's
// read through, as values or only as types, and whether it's used whole
// (passed on or spread), which can reach any of its exports.
function namespaceUses(
  source: ts.SourceFile,
  ns: string,
  templates: string[],
  mode: 'source' | 'compiled',
): {
  whole: boolean;
  typeQuery: boolean;
  members: Map<string, 'namespace' | 'type'>;
} {
  let whole = false;
  let typeQuery = false;
  let members = new Map<string, 'namespace' | 'type'>();
  let member = (name: string, kind: 'namespace' | 'type') => {
    if (kind === 'namespace' || !members.has(name)) {
      members.set(name, kind);
    }
  };
  // the source is parsed without parent links, so carry the parent along
  let visit = (node: ts.Node, parent: ts.Node | undefined) => {
    // a compiled template's `"scope": () => [NS, …]` hands the binding to
    // the template, whose own uses are read from the template below
    if (
      mode === 'compiled' &&
      ts.isPropertyAssignment(node) &&
      (ts.isStringLiteral(node.name) || ts.isIdentifier(node.name)) &&
      node.name.text === 'scope'
    ) {
      return;
    }
    // a nested scope that redeclares the name hides the import
    if (redeclares(node, ns)) {
      return;
    }
    if (ts.isIdentifier(node) && node.text === ns && parent) {
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        member(parent.name.text, 'namespace');
      } else if (ts.isQualifiedName(parent) && parent.left === node) {
        member(parent.right.text, 'type');
      } else if (ts.isTypeQueryNode(parent)) {
        typeQuery = true;
      } else if (!isNameOnly(node, parent) && !ts.isNamespaceImport(parent)) {
        whole = true;
      }
    }
    ts.forEachChild(node, (child) => visit(child, node));
  };
  let pattern = new RegExp(
    `(?<![\\w$.])${ns.replace(/\$/g, '\\$')}\\.([A-Za-z_$][\\w$]*)`,
    'g',
  );
  visit(source, undefined);
  for (let template of templates) {
    let ast;
    try {
      ast = preprocess(template);
    } catch {
      for (let match of template.matchAll(pattern)) {
        member(match[1]!, 'namespace');
      }
      continue;
    }
    let use = (original: string) => {
      if (original === ns) {
        whole = true;
      } else if (original.startsWith(`${ns}.`)) {
        member(original.split('.')[1]!, 'namespace');
      }
    };
    // A block param that shadows the name (`as |NS|`) is still counted.
    traverse(ast, {
      ElementNode(node) {
        use(node.tag);
      },
      PathExpression(node) {
        use(node.original);
      },
    });
  }
  return { whole, typeQuery, members };
}

function binds(name: ts.BindingName | undefined, ns: string): boolean {
  if (!name) {
    return false;
  }
  if (ts.isIdentifier(name)) {
    return name.text === ns;
  }
  return name.elements.some(
    (element) => !ts.isOmittedExpression(element) && binds(element.name, ns),
  );
}

function declaresIn(
  list: ts.VariableDeclarationList | ts.Expression | undefined,
  ns: string,
): boolean {
  return (
    list !== undefined &&
    ts.isVariableDeclarationList(list) &&
    list.declarations.some((d) => binds(d.name, ns))
  );
}

// Whether the scope `node` opens declares its own binding named `ns`.
function redeclares(node: ts.Node, ns: string): boolean {
  if (ts.isFunctionLike(node)) {
    return node.parameters.some((p) => binds(p.name, ns));
  }
  if (ts.isCatchClause(node)) {
    return binds(node.variableDeclaration?.name, ns);
  }
  if (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node)
  ) {
    return declaresIn(node.initializer, ns);
  }
  if (ts.isBlock(node)) {
    return node.statements.some(
      (st) =>
        (ts.isVariableStatement(st) && declaresIn(st.declarationList, ns)) ||
        ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
          st.name?.text === ns),
    );
  }
  return false;
}

// An identifier that only names something (`o.UI`, `{ UI: 1 }`, a
// declaration) rather than referring to a binding. `{ UI }` and
// `export { UI }` do refer to it.
function isNameOnly(node: ts.Identifier, parent: ts.Node): boolean {
  if (
    ts.isShorthandPropertyAssignment(parent) ||
    ts.isExportSpecifier(parent)
  ) {
    return false;
  }
  if (ts.isBindingElement(parent) && parent.propertyName === node) {
    return true;
  }
  return (parent as { name?: ts.Node }).name === node;
}

function isDynamicImport(node: ts.CallExpression): boolean {
  if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }
  // `import.meta.loader.import(…)` in compiled modules
  return (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'import' &&
    ts.isPropertyAccessExpression(node.expression.expression) &&
    node.expression.expression.name.text === 'loader'
  );
}

// The compiler keeps each template's source in a comment ahead of its
// compiled form: `createTemplateFactory(/* <source> */ {…})`.
export function compiledTemplateSources(compiled: string): string[] {
  return [
    ...compiled.matchAll(/createTemplateFactory\(\s*\/\*([\s\S]*?)\*\//g),
    // the compiler escapes a `*/` inside the source as `*\/`
  ].map((m) => m[1]!.replace(/\*\\\//g, '*/'));
}

// Custom properties inside the base64 specifiers glimmer-scoped-css writes
// for each scoped <style> of a compiled module.
export function scopedCss(compiled: string): string[] {
  let result: string[] = [];
  for (let match of compiled.matchAll(
    /\.([^./"'`\s]+)\.glimmer-scoped\.css/g,
  )) {
    try {
      result.push(
        Buffer.from(decodeURIComponent(match[1]!), 'base64').toString('utf8'),
      );
    } catch {
      // not an encoded stylesheet
    }
  }
  return result;
}

// `wireValues: false` skips values that end at an escaped quote: those come
// from a compiled template's wire format, whose sources are read separately.
function classifyKnobs(
  text: string,
  inventory: Inventory,
  usage: ModuleUsage,
  { wireValues = true } = {},
) {
  for (let { name, index } of boxelVarMatches(text)) {
    if (!inventory.knobs.has(name)) {
      continue;
    }
    // wide enough for `var(` with the name on the next line
    let before = text.slice(Math.max(0, index - 80), index);
    let after = text.slice(index + name.length, index + name.length + 40);
    if (/var\(\s*$/.test(before)) {
      add(usage.knobs, name, 'read');
    } else if (/^\s*:/.test(after)) {
      add(usage.knobs, name, 'set');
      // a value in a `style="…"` attribute ends at the quote, which compiled
      // output escapes with a backslash
      let rest = text.slice(index + name.length);
      let value = /^\s*:([^;}\n"'`\\]*)/.exec(rest);
      if (wireValues || rest[value?.[0].length ?? 0] !== '\\') {
        let text = (value?.[1] ?? '').replace(/\s+/g, ' ').trim();
        // An interpolated value (`${…}`, `{{…}}`) is cut at its brace, and a
        // concatenated one (`'--x: ' + c`, `(concat "--x: " c)`) is empty.
        add(
          usage.knobValues,
          name,
          text === '' || /\$\{|\{\{/.test(text) ? '?' : text.toLowerCase(),
        );
      }
    } else if (/^['"`]/.test(after) || /['"`]$/.test(before)) {
      // a quoted name: `getPropertyValue('--x')` reads it, `setProperty('--x',
      // …)` or `{ '--x': … }` sets it, `removeProperty('--x')` does neither
      if (/getPropertyValue\(\s*['"`]$/.test(before)) {
        add(usage.knobs, name, 'read');
      } else if (
        /setProperty\(\s*['"`]$/.test(before) ||
        // an object key, computed or not, but not the first branch of a
        // ternary
        (/[{,]\s*\[?\s*['"`]$/.test(before) &&
          /^['"`]\s*\]?\s*:/.test(after)) ||
        // `o['--x'] = …`
        (/\[\s*['"`]$/.test(before) && /^['"`]\s*\]\s*=(?!=)/.test(after))
      ) {
        add(usage.knobs, name, 'set');
        add(usage.knobValues, name, '?');
      }
    }
  }
}

// `@import url(…)` and `@import '…'` of a boxel-ui stylesheet
function addCssImports(css: string, usage: ModuleUsage) {
  for (let match of css.matchAll(
    /@import\s+(?:url\(\s*(['"]?)([^'")\s]+)\1\s*\)|['"]([^'"]+)['"])/g,
  )) {
    let path = boxelUiPath((match[2] ?? match[3])!);
    if (path !== undefined) {
      usage.paths.add(path);
    }
  }
}

function templateStyles(ast: ASTv1.Template): string[] {
  let styles: string[] = [];
  traverse(ast, {
    ElementNode(node) {
      if (node.tag === 'style') {
        for (let child of node.children) {
          if (child.type === 'TextNode') {
            styles.push(stripCSS(child.chars));
          }
        }
      }
    },
  });
  return styles;
}

// Whether every reference to an imported binding is in a type position, as
// in `InstanceType<typeof Pill>`: the transpiler then erases the import. A
// binding with no reference at all still counts as a value.
function onlyTypeUses(
  source: ts.SourceFile,
  local: string,
  asts: (ASTv1.Template | undefined)[],
): boolean {
  for (let ast of asts) {
    if (!ast) {
      return false;
    }
    let used = false;
    let named = (name: string) =>
      name === local || name.startsWith(`${local}.`);
    traverse(ast, {
      PathExpression(node) {
        used ||= named(node.original);
      },
      ElementNode(node) {
        used ||= named(node.tag);
      },
    });
    if (used) {
      return false;
    }
  }
  let typeUses = 0;
  let valueUse = false;
  let visit = (node: ts.Node, ancestors: ts.Node[]) => {
    if (valueUse || ts.isImportDeclaration(node)) {
      return;
    }
    let inner = [...ancestors, node];
    if (redeclares(node, local)) {
      // a decorator sits outside the scope it decorates
      let decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) : [];
      for (let decorator of decorators ?? []) {
        visit(decorator, inner);
      }
      return;
    }
    let parent = ancestors[ancestors.length - 1];
    if (
      ts.isIdentifier(node) &&
      node.text === local &&
      parent &&
      !isNameOnly(node, parent)
    ) {
      if (inTypePosition(node, ancestors)) {
        typeUses++;
      } else {
        valueUse = true;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(source, []);
  return !valueUse && typeUses > 0;
}

// Whether a reference is one the TypeScript transform erases, by Babel's
// rule: a type name, a `typeof` operand, an `implements` or interface
// `extends` target, each possibly qualified, or a type-only export. Anything
// else, such as a computed key inside a type, is kept as a value.
function inTypePosition(node: ts.Node, ancestors: ts.Node[]): boolean {
  let child = node;
  let i = ancestors.length - 1;
  // climb `X.Y.Z` to its outermost name
  for (; i >= 0; i--) {
    let up = ancestors[i]!;
    if (
      (ts.isQualifiedName(up) && up.left === child) ||
      (ts.isPropertyAccessExpression(up) && up.expression === child)
    ) {
      child = up;
    } else {
      break;
    }
  }
  let parent = ancestors[i];
  if (!parent) {
    return false;
  }
  if (ts.isTypeReferenceNode(parent)) {
    return parent.typeName === child;
  }
  if (ts.isTypeQueryNode(parent)) {
    return parent.exprName === child;
  }
  if (ts.isExportSpecifier(parent)) {
    // specifier -> named exports -> the export declaration
    let declaration = ancestors[i - 2];
    return (
      parent.isTypeOnly ||
      (declaration !== undefined &&
        ts.isExportDeclaration(declaration) &&
        declaration.isTypeOnly)
    );
  }
  if (ts.isExpressionWithTypeArguments(parent) && parent.expression === child) {
    let clause = ancestors[i - 1];
    let owner = ancestors[i - 2];
    return (
      clause !== undefined &&
      ts.isHeritageClause(clause) &&
      (clause.token === ts.SyntaxKind.ImplementsKeyword ||
        (owner !== undefined && ts.isInterfaceDeclaration(owner)))
    );
  }
  return false;
}

// The parts of a template that can set or read a knob: <style> blocks,
// attribute values and string literals. Prose and comments are left out.
function templateKnobText(ast: ASTv1.Template): string {
  let pieces: string[] = [];
  traverse(ast, {
    ElementNode(node) {
      if (node.tag === 'style') {
        for (let child of node.children) {
          if (child.type === 'TextNode') {
            pieces.push(stripCSS(child.chars));
          }
        }
      }
    },
    AttrNode(node) {
      let value = node.value;
      if (value.type === 'TextNode') {
        pieces.push(value.chars);
      } else if (value.type === 'ConcatStatement') {
        // an interpolated part stands in as `{{…}}`, an unknown value
        pieces.push(
          value.parts
            .map((part) => (part.type === 'TextNode' ? part.chars : '{{…}}'))
            .join(''),
        );
      }
    },
    StringLiteral(node) {
      pieces.push(node.value);
    },
  });
  return pieces.join('\n');
}

// The helpers and modifiers whose hash keys name custom properties, and the
// property each key sets: `cssVar` prefixes `--`, `setCssVar` adds it when
// missing. A realm's own copy under the same name counts too.
const cssVarProperty = (key: string) =>
  key.startsWith('--') ? undefined : `--${key}`;
const CSS_VAR_SETTERS = new Map<string, (key: string) => string | undefined>([
  ['helpers#cssVar', cssVarProperty],
  // the plain function behind the helper, which a template can call too
  ['helpers/css-var#cssVar', cssVarProperty],
  ['modifiers#setCssVar', (key) => (key.startsWith('--') ? key : `--${key}`)],
]);
const LOCAL_CSS_VAR_SETTERS = new Map([
  ['cssVar', 'helpers#cssVar'],
  ['setCssVar', 'modifiers#setCssVar'],
]);

function classifyTemplateHashKeys(
  ast: ASTv1.Template,
  inventory: Inventory,
  usage: ModuleUsage,
  bindings: Map<string, string>,
  // local names a package's differently named export was given, as in
  // `import { hash as cssVar } from '@ember/helper'`: not a copy of a setter
  renamedImports: Set<string>,
) {
  let invocation = (node: { path: ASTv1.Expression; hash: ASTv1.Hash }) => {
    if (node.path.type !== 'PathExpression') {
      return;
    }
    let callee = node.path.original;
    let property =
      CSS_VAR_SETTERS.get(bindings.get(callee) ?? '') ??
      (renamedImports.has(callee)
        ? undefined
        : CSS_VAR_SETTERS.get(LOCAL_CSS_VAR_SETTERS.get(callee) ?? ''));
    if (!property) {
      return;
    }
    for (let pair of node.hash.pairs) {
      let name = property(pair.key);
      if (name && inventory.knobs.has(name)) {
        add(usage.knobs, name, 'set');
        add(usage.knobValues, name, '?');
      }
    }
  };
  traverse(ast, {
    SubExpression: invocation,
    MustacheStatement: invocation,
    BlockStatement: invocation,
    ElementModifierStatement: invocation,
  });
}

// The arguments of each `createTemplateFactory(…)` call: a template's
// wire format.
function wireFormatRanges(source: ts.SourceFile): [number, number][] {
  let ranges: [number, number][] = [];
  let visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      let callee = node.expression;
      let name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : '';
      if (name === 'createTemplateFactory') {
        ranges.push([node.arguments.pos, node.arguments.end]);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ranges;
}

// The compiled module without its templates' wire format, which keeps the
// templates' comments and prose; their sources are read separately.
function withoutWireFormat(source: ts.SourceFile, text: string): string {
  let result = '';
  let at = 0;
  for (let [start, end] of wireFormatRanges(source)) {
    result += text.slice(at, start) + ' ';
    at = end;
  }
  return result + text.slice(at);
}

// Hash keys of `cssVar` / `setCssVar`, which take knob names without `--`;
// `setCssVar` takes them with it too, which only the source pattern matches.
function classifyHashKeys(
  template: string,
  inventory: Inventory,
  usage: ModuleUsage,
  compiled: boolean,
) {
  // the wire format is a JSON string inside JS, so its quotes are escaped
  let pattern = compiled
    ? /\\?"(boxel-[A-Za-z0-9_-]*[A-Za-z0-9_])\\?"/g
    : /(?<![\w-])(?:--)?(boxel-[A-Za-z0-9_-]*[A-Za-z0-9_])\s*=(?!=)/g;
  for (let match of template.matchAll(pattern)) {
    let name = `--${match[1]}`;
    if (inventory.knobs.has(name)) {
      add(usage.knobs, name, 'set');
      add(usage.knobValues, name, '?');
    }
  }
}

export function analyzeModule(
  text: string,
  filename: string,
  inventory: Inventory,
  mode: 'source' | 'compiled',
): ModuleUsage {
  let usage = emptyUsage();
  usage.contentHash = textHash(text);

  if (filename.endsWith('.css')) {
    let css = stripCSS(text);
    addCssImports(css, usage);
    classifyKnobs(css, inventory, usage);
    return usage;
  }

  let js = text;
  // the module's own JS, without its templates, which are read separately
  let jsOnly = text;
  let templates: string[] = [];
  if (mode === 'source') {
    try {
      ({ js, jsOnly, templates } = splitModule(text, filename));
    } catch {
      usage.parseFailed = true;
      usage.importsOnly = true;
      js = boxelUiImportStatements(text);
    }
  } else {
    templates = compiledTemplateSources(text);
  }
  // A compiled body names its own realm and file, so copies only match on
  // their template sources, in both modes so a file matches its cached copy.
  if (templates.length) {
    usage.contentHash = textHash(templates.join('\n'));
  }
  // A compiled module whose template sources weren't kept can only be
  // matched against the compiled wire format.
  let wireFormatOnly = mode === 'compiled' && templates.length === 0;

  // local binding -> export key, for template invocations
  let bindings = new Map<string, string>();
  // local names given to a package's differently named export
  let renamedImports = new Set<string>();
  // namespace binding -> boxel-ui path
  let namespaces = new Map<string, { path: string; typeOnly: boolean }>();
  // value imports, classified once the templates are parsed
  let valueImports: { key: string; local: string }[] = [];

  let source = parseJS(js, filename);
  if (
    (source as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics
      ?.length
  ) {
    usage.parseFailed = true;
  }

  for (let statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      let path = boxelUiPath(statement.moduleSpecifier.text);
      if (path === undefined) {
        let named = statement.importClause?.namedBindings;
        // Realm files are imported by relative path, URL, or a realm
        // prefix such as `@cardstack/catalog/`; a copy of a setter there
        // may have any name.
        let fromPackage = !/^(\.|\/|https?:|@cardstack\/)/.test(
          statement.moduleSpecifier.text,
        );
        if (fromPackage && named && ts.isNamedImports(named)) {
          for (let element of named.elements) {
            let imported = element.propertyName?.text;
            if (imported && imported !== element.name.text) {
              renamedImports.add(element.name.text);
            }
          }
        }
        continue;
      }
      usage.paths.add(path);
      let clause = statement.importClause;
      if (!clause) {
        continue;
      }
      if (clause.name) {
        let key = exportKey(inventory, path, 'default');
        if (clause.isTypeOnly || isTypeExport(inventory, key)) {
          add(usage.exports, key, 'type');
        } else {
          valueImports.push({ key, local: clause.name.text });
        }
        bindings.set(clause.name.text, key);
      }
      let named = clause.namedBindings;
      if (named && ts.isNamespaceImport(named)) {
        namespaces.set(named.name.text, {
          path,
          typeOnly: clause.isTypeOnly,
        });
      } else if (named) {
        for (let element of named.elements) {
          let key = exportKey(
            inventory,
            path,
            (element.propertyName ?? element.name).text,
          );
          if (
            clause.isTypeOnly ||
            element.isTypeOnly ||
            isTypeExport(inventory, key)
          ) {
            add(usage.exports, key, 'type');
          } else {
            valueImports.push({ key, local: element.name.text });
          }
          bindings.set(element.name.text, key);
        }
      }
      continue;
    }
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      let path = boxelUiPath(statement.moduleSpecifier.text);
      if (path === undefined) {
        continue;
      }
      usage.paths.add(path);
      let clause = statement.exportClause;
      if (!clause || ts.isNamespaceExport(clause)) {
        add(usage.exports, `${path}#*`, statement.isTypeOnly ? 'type' : 'all');
        continue;
      }
      for (let element of clause.elements) {
        let key = exportKey(
          inventory,
          path,
          (element.propertyName ?? element.name).text,
        );
        add(
          usage.exports,
          key,
          statement.isTypeOnly ||
            element.isTypeOnly ||
            isTypeExport(inventory, key)
            ? 'type'
            : 'reexport',
        );
      }
    }
  }

  let visit = (node: ts.Node) => {
    // `import('@cardstack/boxel-ui/components').BoxelButtonKind`, erased by
    // the compiler, so only the source shows it
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      let path = boxelUiPath(node.argument.literal.text);
      if (path !== undefined) {
        usage.paths.add(path);
        let name = node.qualifier;
        while (name && ts.isQualifiedName(name)) {
          name = name.left;
        }
        add(
          usage.exports,
          name ? exportKey(inventory, path, name.text) : `${path}#*`,
          'type',
        );
      }
    }
    if (ts.isCallExpression(node) && isDynamicImport(node)) {
      let specifier = stringArgument(node.arguments[0]);
      let path = specifier === undefined ? undefined : boxelUiPath(specifier);
      if (path !== undefined) {
        usage.paths.add(path);
        add(usage.exports, `${path}#*`, 'all');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  for (let [ns, { path, typeOnly }] of namespaces) {
    let { whole, typeQuery, members } = namespaceUses(
      source,
      ns,
      templates,
      mode,
    );
    if (whole || (members.size === 0 && !typeQuery)) {
      add(usage.exports, `${path}#*`, typeOnly ? 'type' : 'all');
    } else if (members.size === 0) {
      // only `typeof NS`
      add(usage.exports, `${path}#*`, 'type');
    }
    for (let [member, kind] of members) {
      let key = exportKey(inventory, path, member);
      add(
        usage.exports,
        key,
        typeOnly || isTypeExport(inventory, key) ? 'type' : kind,
      );
      bindings.set(`${ns}.${member}`, key);
    }
  }

  let asts = templates.map((template) => {
    try {
      return preprocess(template);
    } catch {
      return undefined;
    }
  });

  for (let { key, local } of valueImports) {
    add(
      usage.exports,
      key,
      // with only the imports read, the uses can't be told apart
      mode === 'source' &&
        !usage.importsOnly &&
        onlyTypeUses(source, local, asts)
        ? 'type'
        : 'value',
    );
  }

  // knobs
  if (usage.importsOnly) {
    // A `//` may start a comment or be part of a URL in a template, so the
    // text is read both with and without what looks like a JS comment.
    let unsplit = stripTemplate(text);
    classifyKnobs(unsplit, inventory, usage);
    classifyKnobs(stripJS(unsplit), inventory, usage);
    classifyHashKeys(unsplit, inventory, usage, false);
  } else {
    let ownJs =
      mode === 'compiled' && templates.length
        ? withoutWireFormat(source, text)
        : jsOnly;
    classifyKnobs(stripJS(ownJs), inventory, usage, {
      wireValues: mode === 'source' || wireFormatOnly,
    });
  }
  templates.forEach((template, i) => {
    let ast = asts[i];
    if (ast) {
      for (let css of templateStyles(ast)) {
        addCssImports(css, usage);
      }
      classifyKnobs(templateKnobText(ast), inventory, usage);
      classifyTemplateHashKeys(ast, inventory, usage, bindings, renamedImports);
    } else {
      let stripped = stripTemplate(template);
      classifyKnobs(stripped, inventory, usage);
      classifyHashKeys(stripped, inventory, usage, false);
    }
  });
  if (mode === 'compiled') {
    for (let css of scopedCss(text)) {
      addCssImports(stripCSS(css), usage);
      classifyKnobs(stripCSS(css), inventory, usage);
    }
  }
  if (wireFormatOnly) {
    // hash keys only appear in a template
    classifyHashKeys(
      wireFormatRanges(source)
        .map(([start, end]) => text.slice(start, end))
        .join('\n'),
      inventory,
      usage,
      true,
    );
  }

  // arguments
  for (let target of ARGS_TO_DROP) {
    let key = `${target.entry}#${target.name}`;
    let argKey = `${key} ${target.arg}`;
    let locals = new Set(
      [...bindings].filter(([, k]) => k === key).map(([local]) => local),
    );
    if (locals.size === 0) {
      continue;
    }
    if (wireFormatOnly) {
      if (new RegExp(`\\\\?"${target.arg}\\\\?"`).test(text)) {
        add(usage.args, argKey, 'compiled');
      }
      continue;
    }
    for (let ast of asts) {
      if (!ast) {
        usage.parseFailed = true;
        continue;
      }
      traverse(ast, {
        ElementNode(node) {
          if (!locals.has(node.tag)) {
            return;
          }
          for (let attr of node.attributes) {
            if (attr.name !== target.arg) {
              continue;
            }
            let value = attr.value;
            add(
              usage.args,
              argKey,
              value.type === 'MustacheStatement' &&
                value.path.type === 'BooleanLiteral'
                ? String(value.path.value)
                : value.type === 'TextNode'
                  ? // a bare `@arg` passes an empty string; the text itself
                    // is realm content, so it isn't recorded
                    value.chars === ''
                    ? 'empty'
                    : 'text'
                  : 'dynamic',
            );
          }
        },
      });
    }
  }
  return usage;
}
