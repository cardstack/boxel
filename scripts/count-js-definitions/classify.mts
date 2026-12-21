// Reads one module's authored source and records, for every class and every
// export built by a call, what the survey needs: its parent, its field types,
// its icon, its serialization hooks, and the forms the Node parser rejects
// (spec 3.2). It never follows an import; survey.mts resolves references
// across modules and decides which classes are definitions.
//
// Platform names are recognized by their import, never by their spelling
// (spec 3.2): `field` counts only when it is imported from card-api.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';

// content-tag isn't a root dependency; use the copy runtime-common transpiles
// realm modules with, so templates are split the way the realm server splits
// them.
const require = createRequire(
  join(
    import.meta.dirname,
    '..',
    '..',
    'packages',
    'runtime-common',
    'package.json',
  ),
);
const { Preprocessor } = require('content-tag') as {
  Preprocessor: new () => {
    process(src: string): { code: string } | string;
  };
};

// The categories the survey counts. Each rejecting one becomes a parser
// `unread` reason (the module IR format); `IR_CODE` names it there.
export const CATEGORIES = [
  'serializer-override',
  'non-literal-serializer',
  'unknown-serializer',
  'realm-primitive',
  'non-literal-icon',
  'icon-render-job',
  'class-factory',
  'catalog-factory',
  'unexported-enum-field',
  'mixin',
  'non-literal-extends',
  'field-initializer',
  'non-realm-definition',
] as const;
export type Category = (typeof CATEGORIES)[number];

// Allowed or not a parser stop: counted, but they hold no definition back.
export const NOT_REJECTING: ReadonlySet<Category> = new Set([
  'realm-primitive',
  'icon-render-job',
]);

export const IR_CODE: Record<Category, string> = {
  'serializer-override': 'serializer-override',
  'non-literal-serializer': 'non-literal-serializer',
  'unknown-serializer': 'unknown-serializer (resolver)',
  'realm-primitive': 'none: read (decision 49, ADR 065)',
  'non-literal-icon': 'non-literal-icon',
  'icon-render-job': 'none: resolves through the definition_icon job',
  'class-factory': 'class-factory',
  'catalog-factory': 'class-factory',
  'unexported-enum-field':
    'class-factory (spec 3.2.1 reads enumField only as an export)',
  mixin: 'non-literal-extends',
  'non-literal-extends': 'non-literal-extends',
  'field-initializer': 'field-initializer',
  'non-realm-definition': 'non-realm-definition (resolver)',
};

export type Ref =
  | { kind: 'local'; name: string }
  | { kind: 'import'; specifier: string; imported: string };

export interface Finding {
  category: Category;
  // what the form was, such as the hook overridden or the factory called
  detail: string;
}

export interface FieldFacts {
  name: string;
  call: 'contains' | 'containsMany' | 'linksTo' | 'linksToMany';
  type?: Ref;
  searchable: boolean;
}

export interface ClassFacts {
  local: string;
  // 'class': a class declaration or `const X = class …`; 'enumField': an
  // exported enumField(…) call; 'call': any other call bound at module level
  form: 'class' | 'enumField' | 'call';
  // the parent, or for an enumField the base it was called with
  parent?: Ref;
  // for a mixin parent, `extends Mixin(CardDef)`, the references passed to it
  mixinArgs: Ref[];
  // for a parent that is a call to something other than enumField, the
  // function called; survey.mts tells a catalog factory from a mixin
  parentCall?: { callee?: Ref; name: string };
  // for form 'call': the function called and whether markDefinition wraps it
  callee?: Ref;
  calleeName?: string;
  marked: boolean;
  // the class declares @field members, or a static displayName or icon:
  // it is meant as a definition even when its parent can't be followed
  looksLikeDefinition: boolean;
  // the class declares @field members
  hasFields: boolean;
  fields: FieldFacts[];
  icon?: Ref | 'template' | 'other';
  primitive: boolean;
  serializerName?: string;
  findings: Finding[];
}

export type ExportTarget =
  | { local: string }
  | { from: string; imported: string };

export interface ModuleFacts {
  imports: Map<string, { specifier: string; imported: string }>;
  exports: Map<string, ExportTarget>;
  starExports: string[];
  classes: ClassFacts[];
  // local bindings whose value is a <template> literal
  templates: Set<string>;
  // `const A = B;` at module level
  aliases: Map<string, Ref>;
  parseError?: string;
}

const CARD_API = 'card-api';
const FIELD_CALLS = new Set([
  'contains',
  'containsMany',
  'linksTo',
  'linksToMany',
]);
const HOOKS: Record<string, string> = {
  serialize: 'cardstack-serialize',
  deserialize: 'cardstack-deserialize',
  queryableValue: 'cardstack-queryable-value',
  formatQuery: 'cardstack-format-query',
  primitive: 'cardstack-primitive',
  fieldSerializer: 'cardstack-field-serializer',
};
const OVERRIDES = new Set([
  'serialize',
  'deserialize',
  'queryableValue',
  'formatQuery',
]);

// The base realm module a specifier names, in either spelling, or undefined.
export function baseModule(specifier: string): string | undefined {
  let m = /^(?:@cardstack\/base\/|https?:\/\/cardstack\.com\/base\/)(.*)$/.exec(
    specifier,
  );
  return m ? m[1].replace(/\.(gts|gjs|ts|js)$/, '') : undefined;
}

function isRuntimeCommon(specifier: string) {
  return /^@cardstack\/runtime-common(\/|$)/.test(specifier);
}

function unwrap(node: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

export function classifyModule(source: string, filename: string): ModuleFacts {
  let facts: ModuleFacts = {
    imports: new Map(),
    exports: new Map(),
    starExports: [],
    classes: [],
    templates: new Set(),
    aliases: new Map(),
  };
  let js = source;
  if (/\.g[jt]s$/.test(filename)) {
    try {
      let processed = new Preprocessor().process(source);
      js = typeof processed === 'string' ? processed : processed.code;
    } catch (error) {
      facts.parseError = (error as Error)?.name ?? 'Error';
      return facts;
    }
  }
  let sf = ts.createSourceFile(
    filename.replace(/\.g([jt])s$/, '.$1s'),
    js,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS,
  );
  // TypeScript records syntax errors here rather than throwing
  let diagnostics = (sf as unknown as { parseDiagnostics?: unknown[] })
    .parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    facts.parseError = 'SyntaxError';
    return facts;
  }

  for (let stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      let specifier = stmt.moduleSpecifier.text;
      let clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) {
        continue;
      }
      if (clause.name) {
        facts.imports.set(clause.name.text, { specifier, imported: 'default' });
      }
      let bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        facts.imports.set(bindings.name.text, { specifier, imported: '*' });
      } else if (bindings) {
        for (let el of bindings.elements) {
          if (el.isTypeOnly) {
            continue;
          }
          facts.imports.set(el.name.text, {
            specifier,
            imported: (el.propertyName ?? el.name).text,
          });
        }
      }
    }
  }

  // --- helpers that read references through this module's imports

  let refOf = (expr: ts.Expression): Ref | undefined => {
    expr = unwrap(expr);
    if (ts.isIdentifier(expr)) {
      let imp = facts.imports.get(expr.text);
      if (imp && imp.imported !== '*') {
        return { kind: 'import', ...imp };
      }
      return imp ? undefined : { kind: 'local', name: expr.text };
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.expression)
    ) {
      let imp = facts.imports.get(expr.expression.text);
      if (imp?.imported === '*') {
        return {
          kind: 'import',
          specifier: imp.specifier,
          imported: expr.name.text,
        };
      }
    }
    return undefined;
  };

  // The platform name an expression is bound to, as `<base module>#<name>`
  // (or `runtime-common#<name>`), or undefined.
  let platformName = (expr: ts.Expression): string | undefined => {
    let ref = refOf(expr);
    if (ref?.kind !== 'import') {
      return undefined;
    }
    let mod = baseModule(ref.specifier);
    if (mod !== undefined) {
      return `${mod}#${ref.imported}`;
    }
    return isRuntimeCommon(ref.specifier)
      ? `runtime-common#${ref.imported}`
      : undefined;
  };

  let isTemplateCall = (expr: ts.Expression) => {
    expr = unwrap(expr);
    if (!ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression)) {
      return false;
    }
    let imp = facts.imports.get(expr.expression.text);
    return imp?.specifier === '@ember/template-compiler';
  };

  // The hook a computed member key names: serialize, deserialize,
  // queryableValue, formatQuery, primitive or fieldSerializer.
  let hookOf = (name: ts.PropertyName | undefined): string | undefined => {
    if (!name || !ts.isComputedPropertyName(name)) {
      return undefined;
    }
    let key = unwrap(name.expression);
    let platform = platformName(key);
    if (platform) {
      let [, exported] = platform.split('#');
      return exported in HOOKS ? exported : undefined;
    }
    if (
      ts.isCallExpression(key) &&
      key.arguments.length === 1 &&
      ts.isStringLiteralLike(key.arguments[0]) &&
      ts.isPropertyAccessExpression(key.expression) &&
      key.expression.getText(sf) === 'Symbol.for'
    ) {
      let text = key.arguments[0].text;
      return Object.keys(HOOKS).find((h) => HOOKS[h] === text);
    }
    return undefined;
  };

  // --- classes

  let readClass = (
    local: string,
    node: ts.ClassDeclaration | ts.ClassExpression,
  ) => {
    let facts: ClassFacts = {
      local,
      form: 'class',
      mixinArgs: [],
      marked: false,
      looksLikeDefinition: false,
      hasFields: false,
      fields: [],
      primitive: false,
      findings: [],
    };
    let heritage = node.heritageClauses?.find(
      (h) => h.token === ts.SyntaxKind.ExtendsKeyword,
    );
    let parentExpr = heritage?.types[0]?.expression;
    if (parentExpr) {
      let parent = unwrap(parentExpr);
      let ref = refOf(parent);
      if (ref) {
        facts.parent = ref;
      } else if (ts.isCallExpression(parent)) {
        facts.mixinArgs = parent.arguments
          .map((a) => refOf(a))
          .filter((r): r is Ref => !!r);
        if (platformName(parent.expression) === 'enum#default') {
          facts.findings.push({
            category: 'unexported-enum-field',
            detail: 'enumField in extends',
          });
        } else {
          facts.parentCall = {
            callee: refOf(parent.expression),
            name: calleeLabel(parent.expression).replace(
              / \((imported|local)\)$/,
              '',
            ),
          };
        }
      } else {
        facts.findings.push({
          category: 'non-literal-extends',
          detail: ts.SyntaxKind[parent.kind],
        });
      }
    }
    for (let member of node.members) {
      let isStatic = !!ts
        .getModifiers(member as ts.HasModifiers)
        ?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
      let hook = hookOf(member.name);
      if (hook && isStatic) {
        if (OVERRIDES.has(hook)) {
          facts.findings.push({
            category: 'serializer-override',
            detail: hook,
          });
        } else if (hook === 'primitive') {
          facts.primitive = true;
        } else if (hook === 'fieldSerializer') {
          let init =
            ts.isPropertyDeclaration(member) && member.initializer
              ? unwrap(member.initializer)
              : undefined;
          if (init && ts.isStringLiteralLike(init)) {
            facts.serializerName = init.text;
          } else {
            facts.findings.push({
              category: 'non-literal-serializer',
              detail: init
                ? ts.SyntaxKind[init.kind]
                : ts.SyntaxKind[member.kind],
            });
          }
        }
        continue;
      }
      if (!ts.isPropertyDeclaration(member) || !ts.isIdentifier(member.name)) {
        continue;
      }
      let name = member.name.text;
      let fieldDecorator = ts
        .getDecorators(member)
        ?.some((d) => platformName(d.expression) === `${CARD_API}#field`);
      if (fieldDecorator) {
        facts.looksLikeDefinition = true;
        facts.hasFields = true;
        readField(facts, name, member.initializer);
        continue;
      }
      if (isStatic && name === 'displayName') {
        facts.looksLikeDefinition = true;
      }
      if (isStatic && name === 'icon' && member.initializer) {
        facts.looksLikeDefinition = true;
        let init = unwrap(member.initializer);
        if (isTemplateCall(init)) {
          facts.icon = 'template';
        } else {
          let ref = refOf(init);
          if (ref) {
            facts.icon = ref;
          } else {
            facts.icon = 'other';
            facts.findings.push({
              category: 'non-literal-icon',
              detail: ts.SyntaxKind[init.kind],
            });
          }
        }
      }
    }
    return facts;
  };

  let readField = (
    cls: ClassFacts,
    name: string,
    init: ts.Expression | undefined,
  ) => {
    let expr = init ? unwrap(init) : undefined;
    let call =
      expr && ts.isCallExpression(expr)
        ? platformName(expr.expression)
        : undefined;
    let fn = call?.startsWith(`${CARD_API}#`) ? call.split('#')[1] : undefined;
    if (!expr || !ts.isCallExpression(expr) || !fn || !FIELD_CALLS.has(fn)) {
      cls.findings.push({
        category: 'field-initializer',
        detail: !expr
          ? 'no initializer'
          : ts.isCallExpression(expr)
            ? `call to ${calleeLabel(expr.expression)}`
            : ts.SyntaxKind[expr.kind],
      });
      return;
    }
    let typeArg = expr.arguments[0] ? unwrap(expr.arguments[0]) : undefined;
    // linksTo(() => Customer) for cycles
    if (
      typeArg &&
      ts.isArrowFunction(typeArg) &&
      !ts.isBlock(typeArg.body) &&
      typeArg.parameters.length === 0
    ) {
      typeArg = unwrap(typeArg.body);
    }
    let options = expr.arguments[1] ? unwrap(expr.arguments[1]) : undefined;
    let searchable =
      !!options &&
      ts.isObjectLiteralExpression(options) &&
      options.properties.some(
        (p) =>
          p.name !== undefined &&
          (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
          p.name.text === 'searchable',
      );
    cls.fields.push({
      name,
      call: fn as FieldFacts['call'],
      type: typeArg ? refOf(typeArg) : undefined,
      searchable,
    });
  };

  let calleeLabel = (expr: ts.Expression): string => {
    expr = unwrap(expr);
    if (ts.isIdentifier(expr)) {
      let imp = facts.imports.get(expr.text);
      return imp ? `${expr.text} (imported)` : `${expr.text} (local)`;
    }
    if (ts.isPropertyAccessExpression(expr)) {
      return `.${expr.name.text}`;
    }
    return ts.SyntaxKind[expr.kind];
  };

  // `markDefinition(x)` → x
  let unmark = (
    expr: ts.Expression,
  ): { expr: ts.Expression; marked: boolean } => {
    expr = unwrap(expr);
    if (
      ts.isCallExpression(expr) &&
      platformName(expr.expression) === 'mark-definition#markDefinition' &&
      expr.arguments[0]
    ) {
      return { expr: unwrap(expr.arguments[0]), marked: true };
    }
    return { expr, marked: false };
  };

  let readBinding = (local: string, init: ts.Expression, exported: boolean) => {
    let { expr, marked } = unmark(init);
    if (ts.isClassExpression(expr)) {
      facts.classes.push(readClass(local, expr));
      return;
    }
    if (isTemplateCall(expr)) {
      facts.templates.add(local);
      return;
    }
    if (ts.isCallExpression(expr)) {
      let isEnum = platformName(expr.expression) === 'enum#default';
      let cls: ClassFacts = {
        local,
        form: isEnum && exported ? 'enumField' : 'call',
        mixinArgs: [],
        marked,
        looksLikeDefinition: marked,
        hasFields: false,
        fields: [],
        primitive: false,
        findings: [],
      };
      if (isEnum && expr.arguments[0]) {
        cls.parent = refOf(expr.arguments[0]);
      }
      if (cls.form === 'call') {
        cls.callee = refOf(expr.expression);
        cls.calleeName = isEnum
          ? 'enumField'
          : calleeLabel(expr.expression).replace(/ \((imported|local)\)$/, '');
        cls.mixinArgs = expr.arguments
          .map((a) => refOf(a))
          .filter((r): r is Ref => !!r);
      }
      facts.classes.push(cls);
      return;
    }
    let ref = refOf(expr);
    if (ref) {
      facts.aliases.set(local, ref);
    }
  };

  for (let stmt of sf.statements) {
    let exportedStmt = !!ts
      .getModifiers(stmt as ts.HasModifiers)
      ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    let isDefault = !!ts
      .getModifiers(stmt as ts.HasModifiers)
      ?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isClassDeclaration(stmt)) {
      let local = stmt.name?.text ?? '__default_class__';
      facts.classes.push(readClass(local, stmt));
      if (exportedStmt) {
        facts.exports.set(isDefault ? 'default' : local, { local });
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (let decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          readBinding(decl.name.text, decl.initializer, exportedStmt);
          if (exportedStmt) {
            facts.exports.set(decl.name.text, { local: decl.name.text });
          }
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      let ref = refOf(stmt.expression);
      if (ref?.kind === 'local') {
        facts.exports.set('default', { local: ref.name });
      } else {
        readBinding('__default__', stmt.expression, true);
        facts.exports.set('default', { local: '__default__' });
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      let from =
        stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : undefined;
      let clause = stmt.exportClause;
      if (!clause && from) {
        facts.starExports.push(from);
      } else if (clause && ts.isNamedExports(clause)) {
        for (let el of clause.elements) {
          if (el.isTypeOnly) {
            continue;
          }
          let inner = (el.propertyName ?? el.name).text;
          let outer = el.name.text;
          if (from) {
            facts.exports.set(outer, { from, imported: inner });
          } else {
            let imp = facts.imports.get(inner);
            facts.exports.set(
              outer,
              imp && imp.imported !== '*'
                ? { from: imp.specifier, imported: imp.imported }
                : { local: inner },
            );
          }
        }
      }
    }
  }
  // `const Kind = enumField(…); export { Kind };` is an exported enumField
  for (let cls of facts.classes) {
    if (
      cls.form === 'call' &&
      cls.calleeName === 'enumField' &&
      [...facts.exports.values()].some(
        (e) => 'local' in e && e.local === cls.local,
      )
    ) {
      cls.form = 'enumField';
      cls.callee = undefined;
      cls.calleeName = undefined;
      cls.mixinArgs = [];
    }
  }
  return facts;
}
