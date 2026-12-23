// Resolves the facts classify.mts records for each module into definitions,
// attaches each finding to the definition it sits in, and weights every
// category by the instance rows whose card reaches a definition with it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

import {
  baseModule,
  CATEGORIES,
  type Category,
  type ClassFacts,
  classifyModule,
  IR_CODE,
  type ModuleFacts,
  NOT_REJECTING,
  type Ref,
} from './classify.mts';

export interface Realm {
  url: string;
  catalog: boolean;
  // a published copy of a source realm: its rows count, its definitions
  // don't, since they are its source realm's
  published?: boolean;
}

export interface ModuleRecord {
  url: string; // with its extension
  realm: Realm;
  facts: ModuleFacts;
  contentHash: string;
}

export interface RowGroup {
  realmUrl: string;
  types: string[]; // internal keys, the card's own type first
  count: number;
}

export interface SurveyInput {
  realms: Realm[];
  modules: ModuleRecord[];
  // '@cardstack/catalog/' → the catalog realm's URL
  prefixes: Map<string, string>;
  serializers: Set<string>;
  rows: RowGroup[];
}

export interface Definition {
  id: string; // `${module key}#${local}`
  module: ModuleRecord;
  cls: ClassFacts;
  exportedAs: string[];
  findings: Map<Category, string[]>;
  catalogCopy: boolean;
}

export interface CategoryReport {
  category: Category;
  rejecting: boolean;
  definitions: number;
  modules: number;
  realms: number;
  rows: number;
  realmsWithRows: number;
  catalogDefinitions: number;
  catalogRows: number;
  catalogCopyDefinitions: number;
  details: Record<string, number>; // detail → definitions
  topCatalog: { definition: string; rows: number }[];
}

export interface SurveyReport {
  realms: number;
  publishedRealms: number;
  modules: number;
  parseErrors: number;
  definitions: number;
  rowsTotal: number;
  rowsMatched: number;
  rowsRejected: number; // reach at least one rejecting category
  categories: CategoryReport[];
  // the file browser walk's gaps, so an incomplete run can't pass for a
  // complete one
  walk?: Record<string, number>;
}

const EXTENSION = /\.(gts|gjs|ts|js)$/;

export function moduleKey(url: string) {
  return url.replace(EXTENSION, '');
}

export function contentHash(source: string) {
  return createHash('sha256').update(source).digest('hex');
}

// The serializer names the registry holds, read from serializerMapping's keys.
export function readSerializerRegistry(
  file = join(
    import.meta.dirname,
    '..',
    '..',
    'packages',
    'runtime-common',
    'serializers',
    'index.ts',
  ),
): Set<string> {
  let sf = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
  );
  let names = new Set<string>();
  sf.forEachChild((stmt) => {
    if (!ts.isVariableStatement(stmt)) {
      return;
    }
    for (let decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === 'serializerMapping' &&
        decl.initializer &&
        ts.isObjectLiteralExpression(decl.initializer)
      ) {
        for (let p of decl.initializer.properties) {
          if (
            p.name &&
            (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
          ) {
            names.add(p.name.text);
          }
        }
      }
    }
  });
  if (names.size === 0) {
    throw new Error(`no serializerMapping found in ${file}`);
  }
  return names;
}

// Whether a base realm export is a card or field class a definition can
// extend or contain. card-api also exports components and functions.
export function isBaseDefinition(mod: string, name: string) {
  if (/(^|\/)(components|helpers|default-templates)\//.test(mod)) {
    return false;
  }
  if (mod === 'card-api') {
    return /(Def|Field)$/.test(name);
  }
  return (
    name === 'default' || (/^[A-Z]/.test(name) && !/Component$/.test(name))
  );
}

type Target =
  | { kind: 'node'; id: string }
  | { kind: 'template' }
  | { kind: 'base'; mod: string; name: string }
  | { kind: 'platform-icon' }
  | { kind: 'external'; specifier: string }
  | { kind: 'missing' };

export function survey(input: SurveyInput): {
  report: SurveyReport;
  definitions: Definition[];
} {
  let modules = new Map<string, ModuleRecord>();
  for (let m of input.modules) {
    modules.set(moduleKey(m.url), m);
  }
  let realmsByLength = [...input.realms].sort(
    (a, b) => b.url.length - a.url.length,
  );
  let realmOf = (url: string) =>
    realmsByLength.find((r) => url.startsWith(r.url));
  let nodes = new Map<string, { module: ModuleRecord; cls: ClassFacts }>();
  for (let [key, m] of modules) {
    for (let cls of m.facts.classes) {
      nodes.set(`${key}#${cls.local}`, { module: m, cls });
    }
  }

  let resolveSpecifier = (
    specifier: string,
    from: string,
  ):
    | { kind: 'url'; url: string }
    | { kind: 'base'; mod: string }
    | { kind: 'external' } => {
    let mod = baseModule(specifier);
    if (mod !== undefined) {
      return { kind: 'base', mod };
    }
    // relative, or relative to the realm server's origin
    if (/^\.{0,2}\//.test(specifier)) {
      return { kind: 'url', url: new URL(specifier, from).href };
    }
    if (/^https?:\/\//.test(specifier)) {
      return { kind: 'url', url: specifier };
    }
    for (let [prefix, url] of input.prefixes) {
      if (specifier.startsWith(prefix)) {
        return { kind: 'url', url: url + specifier.slice(prefix.length) };
      }
    }
    // a prefix realm this run didn't map is still a realm
    if (/^@cardstack\/(catalog|skills|openrouter|pretui)\//.test(specifier)) {
      return { kind: 'url', url: `unmapped:${specifier}` };
    }
    return { kind: 'external' };
  };

  let resolveImport = (
    fromUrl: string,
    specifier: string,
    imported: string,
    seen: Set<string>,
  ): Target => {
    if (
      /^@cardstack\/boxel-icons\/|^@cardstack\/boxel-ui\/icons/.test(specifier)
    ) {
      return { kind: 'platform-icon' };
    }
    let r = resolveSpecifier(specifier, fromUrl);
    if (r.kind === 'base') {
      return { kind: 'base', mod: r.mod, name: imported };
    }
    if (r.kind === 'external') {
      return { kind: 'external', specifier };
    }
    return resolveExport(moduleKey(r.url), imported, seen);
  };

  let resolveExport = (
    key: string,
    name: string,
    seen: Set<string>,
  ): Target => {
    let visit = `${key}@${name}`;
    let m = modules.get(key);
    if (!m || seen.has(visit)) {
      return { kind: 'missing' };
    }
    seen.add(visit);
    let exp = m.facts.exports.get(name);
    if (exp && 'local' in exp) {
      return resolveLocal(m, exp.local, seen);
    }
    if (exp) {
      return resolveImport(m.url, exp.from, exp.imported, seen);
    }
    for (let star of m.facts.starExports) {
      let t = resolveImport(m.url, star, name, seen);
      if (t.kind !== 'missing') {
        return t;
      }
    }
    return { kind: 'missing' };
  };

  let resolveLocal = (
    m: ModuleRecord,
    local: string,
    seen: Set<string>,
  ): Target => {
    let key = moduleKey(m.url);
    if (nodes.has(`${key}#${local}`)) {
      return { kind: 'node', id: `${key}#${local}` };
    }
    if (m.facts.templates.has(local)) {
      return { kind: 'template' };
    }
    let alias = m.facts.aliases.get(local);
    if (alias) {
      let visit = `${key}~${local}`;
      if (seen.has(visit)) {
        return { kind: 'missing' };
      }
      seen.add(visit);
      return resolveRef(m, alias, seen);
    }
    let imp = m.facts.imports.get(local);
    if (imp && imp.imported !== '*') {
      return resolveImport(m.url, imp.specifier, imp.imported, seen);
    }
    return { kind: 'missing' };
  };

  let resolveRef = (
    m: ModuleRecord,
    ref: Ref | undefined,
    seen = new Set<string>(),
  ): Target => {
    if (!ref) {
      return { kind: 'missing' };
    }
    return ref.kind === 'local'
      ? resolveLocal(m, ref.name, seen)
      : resolveImport(m.url, ref.specifier, ref.imported, seen);
  };

  // the realm a called function lives in; undefined for npm and host modules
  let calleeRealm = (
    module: ModuleRecord,
    callee: Ref | undefined,
  ): Realm | undefined => {
    if (callee?.kind !== 'import') {
      return module.realm;
    }
    let r = resolveSpecifier(callee.specifier, module.url);
    return r.kind === 'url' ? realmOf(r.url) : undefined;
  };

  // --- which nodes are definitions

  // field types, and parents of classes meant as definitions, are definitions
  let usedAsDefinition = new Set<string>();
  // a call in a realm (not an npm or host function) bound at module level
  let isRealmCall = (id: string) => {
    let { module, cls } = nodes.get(id)!;
    return (
      cls.form === 'call' &&
      (cls.callee?.kind !== 'import' ||
        resolveSpecifier(cls.callee.specifier, module.url).kind === 'url')
    );
  };
  for (let { module, cls } of nodes.values()) {
    let refs = cls.fields.map((f) => f.type);
    if (cls.looksLikeDefinition) {
      refs.push(cls.parent, ...cls.mixinArgs);
    }
    for (let ref of refs) {
      let t = resolveRef(module, ref);
      if (t.kind === 'node') {
        usedAsDefinition.add(t.id);
      }
    }
    // `const S = statusField(…); class Sub extends S {}` needs no fields
    let parent = resolveRef(module, cls.parent);
    if (parent.kind === 'node' && isRealmCall(parent.id)) {
      usedAsDefinition.add(parent.id);
    }
  }

  let isDefMemo = new Map<string, boolean>();
  let isDefTarget = (t: Target): boolean =>
    t.kind === 'node'
      ? isDef(t.id)
      : t.kind === 'base' && isBaseDefinition(t.mod, t.name);
  let isDef = (id: string): boolean => {
    let memo = isDefMemo.get(id);
    if (memo !== undefined) {
      return memo;
    }
    isDefMemo.set(id, false); // a cycle isn't a definition by itself
    let { module, cls } = nodes.get(id)!;
    let result: boolean;
    if (cls.form === 'enumField') {
      result = true;
    } else if (cls.form === 'call') {
      result =
        cls.marked ||
        cls.calleeName === 'enumField' ||
        usedAsDefinition.has(id);
    } else {
      let parent = resolveRef(module, cls.parent);
      result =
        isDefTarget(parent) ||
        // a class extending an npm or host module, such as a command
        // extending Command, or a base export that isn't a card or field,
        // such as a component, is a definition only when it declares fields
        (parent.kind === 'external' ||
        (parent.kind === 'base' && !isBaseDefinition(parent.mod, parent.name))
          ? cls.hasFields
          : cls.looksLikeDefinition) ||
        usedAsDefinition.has(id) ||
        cls.mixinArgs.some((a) => isDefTarget(resolveRef(module, a))) ||
        // `class X extends statusField(…) {}`: catalog factories build fields
        !!(
          cls.parentCall && calleeRealm(module, cls.parentCall.callee)?.catalog
        );
    }
    isDefMemo.set(id, result);
    return result;
  };

  // --- findings on definitions

  let catalogHashes = new Set(
    input.modules.filter((m) => m.realm.catalog).map((m) => m.contentHash),
  );
  let definitions = new Map<string, Definition>();
  for (let [id, { module, cls }] of nodes) {
    if (!isDef(id)) {
      continue;
    }
    let findings = new Map<Category, string[]>();
    let add = (category: Category, detail: string) => {
      let list = findings.get(category) ?? [];
      list.push(detail);
      findings.set(category, list);
    };
    for (let f of cls.findings) {
      add(f.category, f.detail);
    }
    if (cls.parentCall) {
      add(
        calleeRealm(module, cls.parentCall.callee)?.catalog
          ? 'catalog-factory'
          : 'mixin',
        cls.parentCall.name,
      );
    }
    if (cls.form === 'call') {
      add(
        cls.calleeName === 'enumField'
          ? cls.inline
            ? 'inline-enum-field'
            : 'unexported-enum-field'
          : calleeRealm(module, cls.callee)?.catalog
            ? 'catalog-factory'
            : 'class-factory',
        cls.calleeName ?? 'call',
      );
    }
    if (cls.icon && cls.icon !== 'template' && cls.icon !== 'other') {
      let t = resolveRef(module, cls.icon);
      if (
        t.kind !== 'template' &&
        t.kind !== 'platform-icon' &&
        t.kind !== 'base'
      ) {
        add(
          'icon-render-job',
          t.kind === 'external'
            ? 'npm package'
            : t.kind === 'node'
              ? 'a class'
              : t.kind === 'missing'
                ? 'unresolved'
                : 'not a template literal',
        );
      }
    }
    if (
      cls.serializerName !== undefined &&
      !input.serializers.has(cls.serializerName)
    ) {
      add('unknown-serializer', cls.serializerName);
    } else if (cls.primitive && !findings.has('non-literal-serializer')) {
      add('realm-primitive', cls.serializerName ?? 'no serializer');
    }
    for (let ref of [cls.parent, ...cls.fields.map((f) => f.type)]) {
      let t = resolveRef(module, ref);
      if (t.kind === 'external') {
        add('non-realm-definition', packageName(t.specifier));
      }
    }
    let key = id.slice(0, id.lastIndexOf('#'));
    let exportedAs = [...module.facts.exports]
      .filter(([, e]) => 'local' in e && e.local === cls.local)
      .map(([name]) => name);
    definitions.set(id, {
      id: `${key}#${cls.local}`,
      module,
      cls,
      exportedAs,
      findings,
      catalogCopy:
        !module.realm.catalog && catalogHashes.has(module.contentHash),
    });
  }

  // --- what each definition reaches: its parent, the types it contains, and
  // the types of links its searchable routes follow (the routing closure,
  // minus links read only by JavaScript computeds, which nothing static sees)

  let edges = (id: string): string[] => {
    let { module, cls } = nodes.get(id)!;
    let refs: (Ref | undefined)[] = [cls.parent, ...cls.mixinArgs];
    for (let f of cls.fields) {
      if (f.call === 'contains' || f.call === 'containsMany' || f.searchable) {
        refs.push(f.type);
      }
    }
    let out: string[] = [];
    for (let ref of refs) {
      let t = resolveRef(module, ref);
      if (t.kind === 'node' && definitions.has(t.id)) {
        out.push(t.id);
      }
    }
    return out;
  };

  let typeKeyToNode = new Map<string, string>();
  for (let [key, m] of modules) {
    for (let name of m.facts.exports.keys()) {
      let t = resolveExport(key, name, new Set());
      if (t.kind === 'node' && definitions.has(t.id)) {
        typeKeyToNode.set(`${key}/${name}`, t.id);
      }
    }
  }
  let normalizeKey = (k: string) => {
    for (let [prefix, url] of input.prefixes) {
      if (k.startsWith(prefix)) {
        return url + k.slice(prefix.length);
      }
    }
    return k;
  };

  interface Reach {
    categories: Set<Category>;
    catalog: Map<Category, Set<string>>;
    matched: boolean;
  }
  let reachMemo = new Map<string, Reach>();
  let reach = (types: string[]): Reach => {
    let memoKey = types.join('\n');
    let memo = reachMemo.get(memoKey);
    if (memo) {
      return memo;
    }
    let stack = types
      .map((k) => typeKeyToNode.get(normalizeKey(k)))
      .filter((id): id is string => !!id);
    let result: Reach = {
      categories: new Set(),
      catalog: new Map(),
      matched: stack.length > 0,
    };
    let seen = new Set<string>();
    while (stack.length) {
      let id = stack.pop()!;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      let def = definitions.get(id)!;
      for (let category of def.findings.keys()) {
        result.categories.add(category);
        if (def.module.realm.catalog) {
          let set = result.catalog.get(category) ?? new Set();
          set.add(id);
          result.catalog.set(category, set);
        }
      }
      stack.push(...edges(id));
    }
    reachMemo.set(memoKey, result);
    return result;
  };

  let rowsByCategory = new Map<Category, number>();
  let realmsWithRows = new Map<Category, Set<string>>();
  let catalogRows = new Map<Category, number>();
  let rowsByCatalogDef = new Map<Category, Map<string, number>>();
  let rowsTotal = 0;
  let rowsMatched = 0;
  let rowsRejected = 0;
  for (let group of input.rows) {
    rowsTotal += group.count;
    let r = reach(group.types);
    if (r.matched) {
      rowsMatched += group.count;
    }
    if ([...r.categories].some((c) => !NOT_REJECTING.has(c))) {
      rowsRejected += group.count;
    }
    for (let c of r.categories) {
      rowsByCategory.set(c, (rowsByCategory.get(c) ?? 0) + group.count);
      let realms = realmsWithRows.get(c) ?? new Set();
      realms.add(group.realmUrl);
      realmsWithRows.set(c, realms);
    }
    for (let [c, ids] of r.catalog) {
      catalogRows.set(c, (catalogRows.get(c) ?? 0) + group.count);
      let byDef = rowsByCatalogDef.get(c) ?? new Map();
      for (let id of ids) {
        byDef.set(id, (byDef.get(id) ?? 0) + group.count);
      }
      rowsByCatalogDef.set(c, byDef);
    }
  }

  let categories: CategoryReport[] = CATEGORIES.map((category) => {
    // a published realm's definitions are its source realm's
    let defs = [...definitions.values()].filter(
      (d) => !d.module.realm.published && d.findings.has(category),
    );
    let details: Record<string, number> = {};
    for (let d of defs) {
      for (let detail of new Set(d.findings.get(category))) {
        details[detail] = (details[detail] ?? 0) + 1;
      }
    }
    return {
      category,
      rejecting: !NOT_REJECTING.has(category),
      definitions: defs.length,
      modules: new Set(defs.map((d) => d.module.url)).size,
      realms: new Set(defs.map((d) => d.module.realm.url)).size,
      rows: rowsByCategory.get(category) ?? 0,
      realmsWithRows: realmsWithRows.get(category)?.size ?? 0,
      catalogDefinitions: defs.filter((d) => d.module.realm.catalog).length,
      catalogRows: catalogRows.get(category) ?? 0,
      catalogCopyDefinitions: defs.filter((d) => d.catalogCopy).length,
      details,
      topCatalog: [...(rowsByCatalogDef.get(category) ?? new Map())]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([id, rows]) => ({
          definition: id
            .slice(definitions.get(id)!.module.realm.url.length)
            .replace('#', ' '),
          rows,
        })),
    };
  });

  return {
    report: {
      realms: input.realms.filter((r) => !r.published).length,
      publishedRealms: input.realms.filter((r) => r.published).length,
      modules: input.modules.filter((m) => !m.realm.published).length,
      parseErrors: input.modules.filter(
        (m) => !m.realm.published && m.facts.parseError,
      ).length,
      definitions: [...definitions.values()].filter(
        (d) => !d.module.realm.published,
      ).length,
      rowsTotal,
      rowsMatched,
      rowsRejected,
      categories,
    },
    definitions: [...definitions.values()],
  };
}

function packageName(specifier: string) {
  let parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

export function moduleRecord(
  url: string,
  realm: Realm,
  source: string,
): ModuleRecord {
  return {
    url,
    realm,
    facts: classifyModule(source, url),
    contentHash: contentHash(source),
  };
}

const LABELS: Record<Category, string> = {
  'serializer-override':
    'Overrides `[serialize]`, `[deserialize]`, `[queryableValue]` or `[formatQuery]`',
  'non-literal-serializer':
    '`static [fieldSerializer]` is not a string literal',
  'unknown-serializer':
    '`static [fieldSerializer]` names a serializer the registry lacks',
  'realm-primitive':
    'Realm primitive naming a registered serializer or none (allowed)',
  'non-literal-icon': '`static icon` is not a reference',
  'icon-render-job':
    '`static icon` references something other than a template literal (not rejecting: needs the `definition_icon` job)',
  'class-factory': 'Built by a function other than `enumField`',
  'catalog-factory': 'Built by a catalog factory such as `statusField`',
  'unexported-enum-field':
    'An `enumField(…)` bound to a module-private name (read: not rejecting)',
  'inline-enum-field':
    'An `enumField(…)` written as a field type, `contains(enumField(…))` (read: not rejecting)',
  mixin: 'Extends a mixin call, `extends Mixin(Base)`',
  'non-literal-extends': '`extends` is neither an identifier nor `ns.Name`',
  'field-initializer':
    'A `@field` whose initializer is not one of the four calls',
  'non-reference-type':
    'A field type that is not an identifier, `ns.Name` or a link thunk',
  'options-not-literal':
    'Field options that are not a spread-free object literal',
  'unknown-option': 'A field option key outside ADR 066 §1.7',
  'non-literal-option':
    '`searchable`, `query`, `description` or `eager` holding a non-literal',
  'non-literal-display-name': '`static displayName` is not a string literal',
  'operation-form':
    'An `@operation` declaration that is not static data, such as a helper call or a spread',
  'platform-name-not-static':
    'A platform function used other than by a direct call, decorator or tag',
  'non-realm-definition':
    'Extends or contains a class from an npm or host module',
};

export function renderMarkdown(report: SurveyReport): string {
  let pct = (n: number) =>
    report.rowsTotal ? `${((100 * n) / report.rowsTotal).toFixed(1)}%` : '–';
  let lines: string[] = [];
  lines.push(
    `${report.definitions} definitions in ${report.modules} modules across ${report.realms} realms; ${report.parseErrors} modules didn't parse. Published realms (${report.publishedRealms}) are copies of their source realms: their rows count below, their definitions don't.`,
    `${report.rowsTotal} instance rows, ${report.rowsMatched} matched to a scanned definition; ${report.rowsRejected} (${pct(report.rowsRejected)}) reach a definition with a rejecting form below.`,
  );
  if (report.walk) {
    lines.push(
      `Gaps in the walk: ${Object.entries(report.walk)
        .map(([k, n]) => `${k} ${n}`)
        .join(', ')}.`,
    );
  }
  lines.push(
    '',
    '| Category | Module IR reason | Definitions | Modules | Realms | Rows affected | Realms with affected rows | Catalog definitions | Rows through catalog definitions | Definitions in copies of catalog modules |',
    '| -- | -- | --: | --: | --: | --: | --: | --: | --: | --: |',
  );
  for (let c of report.categories) {
    lines.push(
      `| ${LABELS[c.category]} (\`${c.category}\`) | ${IR_CODE[c.category]} | ${c.definitions} | ${c.modules} | ${c.realms} | ${c.rows} (${pct(c.rows)}) | ${c.realmsWithRows} | ${c.catalogDefinitions} | ${c.catalogRows} | ${c.catalogCopyDefinitions} |`,
    );
  }
  for (let c of report.categories) {
    if (c.definitions === 0) {
      continue;
    }
    lines.push('', `### \`${c.category}\``, '');
    let details = Object.entries(c.details).sort((a, b) => b[1] - a[1]);
    lines.push(
      `Forms, by definitions: ${details.map(([d, n]) => `${d} ${n}`).join(', ')}.`,
    );
    if (c.topCatalog.length) {
      lines.push(
        `Catalog definitions reaching the most rows: ${c.topCatalog
          .map((t) => `${t.definition} (${t.rows})`)
          .join(', ')}.`,
      );
    }
  }
  return lines.join('\n') + '\n';
}
