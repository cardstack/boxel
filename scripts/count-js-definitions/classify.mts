// Reads one module's authored source and records, for every class and every
// export built by a call, what the survey needs: its parent, its field types,
// its icon, its serialization hooks, and the forms the Node parser rejects
// (ADR 066 §1.5–§1.7). It never follows an import; survey.mts resolves references
// across modules and decides which classes are definitions.
//
// Platform names are recognized by their import, never by their spelling
// (ADR 066 §1.2): `field` counts only when it is imported from card-api.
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
  'inline-enum-field',
  'mixin',
  'non-literal-extends',
  'field-initializer',
  'non-reference-type',
  'options-not-literal',
  'unknown-option',
  'non-literal-option',
  'non-literal-display-name',
  'operation-form',
  'platform-name-not-static',
  'non-realm-definition',
] as const;
export type Category = (typeof CATEGORIES)[number];

// Allowed or not a parser stop: counted, but they hold no definition back.
export const NOT_REJECTING: ReadonlySet<Category> = new Set([
  'realm-primitive',
  'icon-render-job',
  'unexported-enum-field',
  'inline-enum-field',
]);

export const IR_CODE: Record<Category, string> = {
  'serializer-override': 'serializer-override',
  'non-literal-serializer': 'non-literal-serializer',
  'unknown-serializer': 'unknown-serializer (resolver)',
  'realm-primitive': 'none: read (ADR 065 §1.2)',
  'non-literal-icon': 'non-literal-icon',
  'icon-render-job': 'none: resolves through the definition_icon job',
  'class-factory': 'class-factory',
  'catalog-factory': 'class-factory',
  'unexported-enum-field': 'none: read (ADR 066 §1.5)',
  'inline-enum-field': 'none: read (ADR 066 §1.5)',
  mixin: 'non-literal-extends',
  'non-literal-extends': 'non-literal-extends',
  'field-initializer': 'field-initializer',
  'non-reference-type': 'non-reference-type',
  'options-not-literal': 'options-not-literal',
  'unknown-option': 'unknown-option',
  'non-literal-option': 'non-literal-option',
  'non-literal-display-name': 'non-literal-display-name',
  'operation-form': 'operation-form',
  'platform-name-not-static': 'platform-name-not-static',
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
  // an enumField(…) written as a field's type, named `Owner.field`
  inline?: true;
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
  // `const { A: B } = x;` at module level: B, which no static reference reads
  destructured: Set<string>;
  // platform functions used outside a static form, outside any class; the
  // parser marks them in the module, and survey.mts counts the modules
  nonStaticPlatformNames: number;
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

const PLATFORM_FUNCTIONS = new Set([
  'card-api#field',
  'card-api#contains',
  'card-api#containsMany',
  'card-api#linksTo',
  'card-api#linksToMany',
  'operations#operation',
  'enum#default',
  'mark-definition#markDefinition',
]);

const OPERATION_BUILDERS = new Set(
  ['params', 'actor', 'instance', 'realmConfig', 'card', 'linkTo'].map(
    (n) => `operations#${n}`,
  ),
);

// A string literal, or a template literal with no substitutions.
function stringLiteral(node: ts.Node): string | undefined {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : undefined;
}

function literalScalar(node: ts.Node): boolean {
  return (
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(node.operand))
  );
}

// A JSON-like literal, as `query` takes it.
function jsonLike(node: ts.Node): boolean {
  node = unwrap(node as ts.Expression);
  if (stringLiteral(node) !== undefined || literalScalar(node)) {
    return true;
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.every((e) => !ts.isSpreadElement(e) && jsonLike(e));
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) &&
        (staticKey(p.name) !== undefined || ts.isNumericLiteral(p.name)) &&
        jsonLike(p.initializer),
    );
  }
  return false;
}

// A property name written as an identifier or a string; undefined if computed.
function staticKey(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name)
    ? name.text
    : undefined;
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
    destructured: new Set(),
    nonStaticPlatformNames: 0,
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

  // each class read, by its span, so a non-static platform name inside one is
  // that class's finding
  let classSpans: { start: number; end: number; cls: ClassFacts }[] = [];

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
    classSpans.push({ start: node.pos, end: node.end, cls: facts });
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
            category: 'non-literal-extends',
            detail: 'enumField call',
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
      let operationDecorator = ts
        .getDecorators(member as ts.HasDecorators)
        ?.some((d) => platformName(d.expression) === 'operations#operation');
      if (operationDecorator) {
        let readable =
          ts.isPropertyDeclaration(member) &&
          isStatic &&
          member.initializer &&
          !ts.isComputedPropertyName(member.name) &&
          ts.isObjectLiteralExpression(unwrap(member.initializer)) &&
          operationReadable(member.initializer);
        if (!readable) {
          facts.findings.push({
            category: 'operation-form',
            detail:
              ts.isPropertyDeclaration(member) && member.initializer
                ? operationDetail(member.initializer)
                : ts.SyntaxKind[member.kind],
          });
        }
        continue;
      }
      if (
        isStatic &&
        (ts.isGetAccessor(member) || ts.isMethodDeclaration(member)) &&
        member.name &&
        staticKey(member.name) === 'displayName'
      ) {
        facts.looksLikeDefinition = true;
        facts.findings.push({
          category: 'non-literal-display-name',
          detail: ts.SyntaxKind[member.kind],
        });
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
        let init = member.initializer ? unwrap(member.initializer) : undefined;
        if (!init || stringLiteral(init) === undefined) {
          facts.findings.push({
            category: 'non-literal-display-name',
            detail: init ? ts.SyntaxKind[init.kind] : 'no initializer',
          });
        }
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
      fn.startsWith('linksTo') &&
      typeArg &&
      ts.isArrowFunction(typeArg) &&
      !ts.isBlock(typeArg.body) &&
      typeArg.parameters.length === 0
    ) {
      typeArg = unwrap(typeArg.body);
    }
    let type = typeArg ? refOf(typeArg) : undefined;
    // ADR 066 §1.5: `contains(enumField(Base, { … }))` is a definition private
    // to the module, named for its field; a `.` can't collide with a binding
    if (
      !type &&
      typeArg &&
      ts.isCallExpression(typeArg) &&
      platformName(typeArg.expression) === 'enum#default'
    ) {
      let local = `${cls.local}.${name}`;
      readBinding(local, typeArg, false);
      facts.classes[facts.classes.length - 1].inline = true;
      type = { kind: 'local', name: local };
    }
    if (!type) {
      cls.findings.push({
        category: 'non-reference-type',
        detail: !typeArg
          ? 'no type'
          : ts.isCallExpression(typeArg)
            ? `call to ${calleeLabel(typeArg.expression)}`
            : ts.SyntaxKind[typeArg.kind],
      });
    }
    let options = expr.arguments[1] ? unwrap(expr.arguments[1]) : undefined;
    if (options) {
      readOptions(cls, options);
    }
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
      type,
      searchable,
    });
  };

  // ADR 066 §1.7: an object literal with no spread, known keys, and literal
  // values for searchable, query, description and eager
  let readOptions = (cls: ClassFacts, options: ts.Expression) => {
    if (
      !ts.isObjectLiteralExpression(options) ||
      options.properties.some((p) => ts.isSpreadAssignment(p))
    ) {
      cls.findings.push({
        category: 'options-not-literal',
        detail: ts.isObjectLiteralExpression(options)
          ? 'spread'
          : ts.SyntaxKind[options.kind],
      });
      return;
    }
    for (let p of options.properties) {
      let key = p.name ? staticKey(p.name) : undefined;
      let value = ts.isPropertyAssignment(p)
        ? unwrap(p.initializer)
        : undefined;
      let ok: boolean;
      switch (key) {
        case 'computeVia': // computed fields are the computed-fields survey's
        case 'configuration':
          continue;
        case 'searchable':
          ok =
            !!value &&
            (value.kind === ts.SyntaxKind.TrueKeyword ||
              stringLiteral(value) !== undefined ||
              (ts.isArrayLiteralExpression(value) &&
                value.elements.every(
                  (e) => stringLiteral(unwrap(e)) !== undefined,
                )));
          break;
        case 'query':
          ok =
            !!value && ts.isObjectLiteralExpression(value) && jsonLike(value);
          break;
        case 'description':
          ok = !!value && stringLiteral(value) !== undefined;
          break;
        case 'eager':
          ok =
            !!value &&
            (value.kind === ts.SyntaxKind.TrueKeyword ||
              value.kind === ts.SyntaxKind.FalseKeyword);
          break;
        default:
          cls.findings.push({
            category: 'unknown-option',
            detail: key ?? 'computed key',
          });
          continue;
      }
      if (!ok) {
        cls.findings.push({ category: 'non-literal-option', detail: key });
      }
    }
  };

  // `@operation static x = { … }` as data, the way operation lowering reads
  // it: literals, references, thunks and the builders of
  // @cardstack/base/operations
  let operationReadable = (node: ts.Expression): boolean => {
    node = unwrap(node);
    if (stringLiteral(node) !== undefined || literalScalar(node)) {
      return true;
    }
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.every((s) => operationReadable(s.expression));
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.every(
        (e) => !ts.isSpreadElement(e) && operationReadable(e),
      );
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.every(
        (p) =>
          (ts.isPropertyAssignment(p) &&
            staticKey(p.name) !== undefined &&
            operationReadable(p.initializer)) ||
          ts.isShorthandPropertyAssignment(p),
      );
    }
    if (ts.isTaggedTemplateExpression(node)) {
      return (
        platformName(node.tag) === 'operations#bxl' &&
        ts.isNoSubstitutionTemplateLiteral(node.template)
      );
    }
    if (ts.isCallExpression(node)) {
      let name = platformName(node.expression);
      return (
        !!name &&
        OPERATION_BUILDERS.has(name) &&
        node.arguments.every((a) => operationReadable(a))
      );
    }
    if (ts.isArrowFunction(node)) {
      return !ts.isBlock(node.body) && !!refOf(node.body);
    }
    return !!refOf(node);
  };

  let operationDetail = (node: ts.Expression): string => {
    node = unwrap(node);
    if (ts.isCallExpression(node)) {
      return `call to ${calleeLabel(node.expression).replace(/ \((imported|local)\)$/, '')}`;
    }
    if (
      ts.isObjectLiteralExpression(node) &&
      node.properties.some((p) => ts.isSpreadAssignment(p))
    ) {
      return 'spread';
    }
    return ts.SyntaxKind[node.kind];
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
      let cls = readClass(local, expr);
      // ADR 066 §1.5: a class expression is rejecting, like a factory
      cls.findings.push({
        category: 'class-factory',
        detail: 'class expression',
      });
      facts.classes.push(cls);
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
      // the last property that could set `displayName` decides it
      let config =
        isEnum && expr.arguments[1] ? unwrap(expr.arguments[1]) : undefined;
      let decidedBy: ts.Node | undefined = config;
      if (config && ts.isObjectLiteralExpression(config)) {
        decidedBy = undefined;
        for (let p of config.properties) {
          let key = p.name ? staticKey(p.name) : undefined;
          if (
            ts.isSpreadAssignment(p) ||
            key === undefined ||
            key === 'displayName'
          ) {
            decidedBy = p;
          }
        }
      }
      if (
        decidedBy &&
        !(
          ts.isPropertyAssignment(decidedBy) &&
          stringLiteral(unwrap(decidedBy.initializer)) !== undefined
        )
      ) {
        cls.findings.push({
          category: 'non-literal-display-name',
          detail: ts.SyntaxKind[decidedBy.kind],
        });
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
        if (ts.isObjectBindingPattern(decl.name)) {
          for (let el of decl.name.elements) {
            if (ts.isIdentifier(el.name)) {
              facts.destructured.add(el.name.text);
            }
          }
        } else if (ts.isIdentifier(decl.name) && decl.initializer) {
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
  // ADR 066 §1.5: `extends` names an import, a class or an enumField binding
  // in the module, or ns.Name; `const Base = CardDef` or a destructured
  // binding is none of those
  for (let cls of facts.classes) {
    if (
      cls.parent?.kind === 'local' &&
      (facts.aliases.has(cls.parent.name) ||
        facts.destructured.has(cls.parent.name))
    ) {
      cls.findings.push({
        category: 'non-literal-extends',
        detail: facts.aliases.has(cls.parent.name)
          ? 'alias binding'
          : 'destructured binding',
      });
    }
  }

  // ADR 066 §1.3: a platform function used other than by a direct call,
  // decorator or tag. One inside a class is that class's finding; one outside
  // every class is reported on every class in the module, since the parser
  // can't tell which of them depends on it.
  let moduleLevel: string[] = [];
  // names a function's parameters or locals declare, which shadow an import
  let declaredIn = (fn: ts.Node): Set<string> => {
    let names = new Set<string>();
    let addBinding = (name: ts.BindingName) => {
      if (ts.isIdentifier(name)) {
        names.add(name.text);
      } else {
        for (let el of name.elements) {
          if (!ts.isOmittedExpression(el)) {
            addBinding(el.name);
          }
        }
      }
    };
    let visit = (n: ts.Node) => {
      if (ts.isParameter(n) || ts.isVariableDeclaration(n)) {
        addBinding(n.name);
      } else if (
        (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) &&
        n.name
      ) {
        names.add(n.name.text);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(fn, visit);
    return names;
  };
  let shadowed: Set<string>[] = [];
  // the nearest enclosing function or class body, innermost last
  let scopes: ('function' | 'class')[] = [];
  let walk = (node: ts.Node, parent: ts.Node | undefined) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return;
    }
    // ADR 066 §1.6: only `@field` and `@operation` members are read, so a
    // name in any other member counts only in that member's own decorators
    if (
      parent &&
      ts.isClassLike(parent) &&
      ts.isClassElement(node) &&
      !ts.isSemicolonClassElement(node)
    ) {
      let decorators = ts.getDecorators(node as ts.HasDecorators) ?? [];
      let read = decorators.some((d) => {
        let name = platformName(d.expression);
        return name === `${CARD_API}#field` || name === 'operations#operation';
      });
      scopes.push('class');
      if (read) {
        ts.forEachChild(node, (child) => walk(child, node));
      } else {
        for (let d of decorators) {
          walk(d, node);
        }
      }
      scopes.pop();
      return;
    }
    if (ts.isFunctionLike(node)) {
      shadowed.push(declaredIn(node));
      scopes.push('function');
      ts.forEachChild(node, (child) => walk(child, node));
      scopes.pop();
      shadowed.pop();
      return;
    }
    if (
      ts.isIdentifier(node) &&
      parent &&
      !shadowed.some((names) => names.has(node.text))
    ) {
      let fn = platformFunction(node);
      if (fn && !staticUse(node, parent, fn)) {
        let owner = classSpans
          .filter((c) => c.start <= node.pos && node.end <= c.end)
          .sort((a, b) => b.start - a.start)[0];
        if (owner) {
          owner.cls.findings.push({
            category: 'platform-name-not-static',
            detail: fn,
          });
        } else {
          moduleLevel.push(fn);
        }
      }
    }
    ts.forEachChild(node, (child) => walk(child, node));
  };
  // which platform function an identifier refers to, by its import
  let platformFunction = (id: ts.Identifier): string | undefined => {
    let imp = facts.imports.get(id.text);
    if (!imp || imp.imported === '*') {
      return undefined;
    }
    if (imp.specifier === '@cardstack/bxl') {
      return ['bxl', 'fx', 'jq'].includes(imp.imported)
        ? imp.imported
        : undefined;
    }
    let name = platformName(id);
    return name && PLATFORM_FUNCTIONS.has(name)
      ? name.split('#')[1]
      : undefined;
  };
  let staticUse = (id: ts.Identifier, parent: ts.Node, fn: string) => {
    if (ts.isCallExpression(parent) && parent.expression === id) {
      // a field function or enumField is read only where it is called
      // outside every function: in a class body or at module level
      return (
        !(FIELD_CALLS.has(fn) || fn === 'default') ||
        scopes[scopes.length - 1] !== 'function'
      );
    }
    if (ts.isDecorator(parent)) {
      return fn === 'field' || fn === 'operation';
    }
    if (ts.isTaggedTemplateExpression(parent) && parent.tag === id) {
      return true;
    }
    // bxl.with(…), bxl.with(…)`…`
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === id &&
      fn === 'bxl'
    ) {
      return true;
    }
    // a declaration's own name (a property, parameter or interface member
    // that only shares the spelling), a type position, or a property name
    let declared = (parent as { name?: ts.Node }).name === id;
    return (
      (declared && !ts.isShorthandPropertyAssignment(parent)) ||
      ts.isQualifiedName(parent) ||
      ts.isTypeReferenceNode(parent) ||
      ts.isTypeQueryNode(parent) ||
      (ts.isPropertyAccessExpression(parent) && parent.name === id) ||
      (ts.isPropertyAssignment(parent) && parent.name === id) ||
      (ts.isMethodDeclaration(parent) && parent.name === id) ||
      (ts.isPropertyDeclaration(parent) && parent.name === id)
    );
  };
  walk(sf, undefined);
  if (moduleLevel.length) {
    for (let cls of facts.classes) {
      for (let fn of moduleLevel) {
        cls.findings.push({
          category: 'platform-name-not-static',
          detail: `${fn} (module level)`,
        });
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
