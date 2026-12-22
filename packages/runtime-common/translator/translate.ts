import { parseExpression } from '@babel/parser';
import type * as t from '@babel/types';

import { getBabelOptions } from '../babel-options.ts';
import type { TranslatorReasonCode } from './reasons.ts';

// Translates a JavaScript `computeVia` body into a BXL formula that gives the
// value the JavaScript did. It is deterministic and runs no code: an AST
// pattern matcher over the forms the computed-fields survey found most often
// (field picks, `??`, `&&` and `||`, ternaries, `if` chains and `switch`
// over literals, local constants, arithmetic and comparisons). Anything else
// is rejected with a reason code from `reasons.ts`, every reason the body
// holds, so the backlog sees all of what stands between a body and BXL.
//
// The output is plain jq (`bxl(jq`…`)`), so a field name never resolves
// against a label. JavaScript's coercions come from the js-semantics helpers
// in `@cardstack/bxl`: `js_truthy` for every condition, `js_add` for `+`,
// `js_sub`, `js_mul`, `js_div`, `js_mod` and `js_neg` for the other
// arithmetic, `js_lt` and `js_le` for comparisons, `js_number` and
// `js_string` for `Number()` and `String()`, and `js_round`, `js_floor`,
// `js_ceil`, `js_abs`, `js_pow`, `js_max` and `js_min` for `Math`, and
// `js_index` for a numeric index.
//
// Two differences from JavaScript are inherent, not choices: BXL has no
// `undefined`, so a field the card omits reads as `null`; and where the
// JavaScript would throw, reading a property of `null`, the translation reads
// `null` and goes on, since a formula can't raise an error.

export interface TranslatorReason {
  code: TranslatorReasonCode;
  // UTF-16 offsets into the source passed to `translateComputeVia`.
  span: { start: number; end: number };
}

export type ComputeViaTranslation =
  | { status: 'translated'; formula: { mode: 'jq'; source: string } }
  | { status: 'rejected'; reasons: TranslatorReason[] };

// A translation past this many characters is rejected as `too-large`. Only a
// branch that falls through repeats the statements after it, so a real body
// stays far below this; the limit stops a pathological one from doubling at
// every branch.
const MAX_SOURCE_LENGTH = 50_000;

// `source` is the text of the `computeVia` value: a function expression, an
// arrow function, or a method (`computeVia() { … }`), TypeScript included.
export function translateComputeVia(source: string): ComputeViaTranslation {
  let parsed = parseFunction(source);
  if (!parsed) {
    return {
      status: 'rejected',
      reasons: [
        { code: 'parse-error', span: { start: 0, end: source.length } },
      ],
    };
  }
  let translator = new Translator(parsed.offset);
  let output: string;
  try {
    output = translator.translateFunction(parsed.node);
  } catch (error) {
    // A deeply nested expression exhausts the stack before the output
    // limit; both are a body too large to translate.
    if (!(error instanceof TooLarge) && !(error instanceof RangeError)) {
      throw error;
    }
    translator.reject(parsed.node, 'too-large');
    output = '';
  }
  if (translator.reasons.length > 0) {
    // In source order, outer reasons before the ones inside them.
    let reasons = [...translator.reasons].sort(
      (a, b) => a.span.start - b.span.start || b.span.end - a.span.end,
    );
    return { status: 'rejected', reasons };
  }
  return { status: 'translated', formula: { mode: 'jq', source: output } };
}

function parseFunction(
  source: string,
): { node: t.Node; offset: number } | undefined {
  let options = { ...getBabelOptions(), tokens: false };
  try {
    return { node: parseExpression(source, options), offset: 0 };
  } catch {
    // A method isn't an expression on its own; read it inside an object.
  }
  try {
    let wrapped = parseExpression(`({${source}})`, options);
    if (
      wrapped.type === 'ObjectExpression' &&
      wrapped.properties.length === 1 &&
      wrapped.properties[0].type === 'ObjectMethod'
    ) {
      return { node: wrapped.properties[0], offset: 2 };
    }
  } catch {
    // Falls through to a parse error.
  }
  return undefined;
}

class TooLarge extends Error {}

// A translated expression. `kind` is `bool` when the value is always a
// boolean, so a condition can use it without `js_truthy`. `cheap` is true for
// a path, a variable or a literal, which can be repeated rather than bound.
interface Out {
  code: string;
  kind: 'bool' | 'value';
  cheap: boolean;
}

type Scope = ReadonlyMap<string, string>;

const NULL: Out = { code: 'null', kind: 'value', cheap: true };

// Properties every JavaScript value of some type has, so reading one is never
// a field read.
const BUILTIN_PROPERTIES = new Set([
  'length',
  'constructor',
  'prototype',
  '__proto__',
]);

// Globals that are JavaScript's or the host's rather than the author's, so a
// call to one is `unsupported-builtin` rather than `helper-call`.
const JS_GLOBALS = new Set([
  'Array',
  'BigInt',
  'Boolean',
  'Date',
  'Intl',
  'JSON',
  'Math',
  'Number',
  'Object',
  'Promise',
  'Reflect',
  'RegExp',
  'String',
  'Symbol',
  'URL',
  'URLSearchParams',
  'console',
  'decodeURI',
  'decodeURIComponent',
  'document',
  'encodeURI',
  'encodeURIComponent',
  'fetch',
  'globalThis',
  'isFinite',
  'isNaN',
  'parseFloat',
  'parseInt',
  'structuredClone',
  'window',
]);

// The `Math` functions with a js-semantics builtin, which converts each
// argument as `Math` does. `max` and `min` take any number of arguments and
// are handled apart.
const MATH_FUNCTIONS: Record<string, { builtin: string; arity: number }> = {
  round: { builtin: 'js_round', arity: 1 },
  floor: { builtin: 'js_floor', arity: 1 },
  ceil: { builtin: 'js_ceil', arity: 1 },
  abs: { builtin: 'js_abs', arity: 1 },
  pow: { builtin: 'js_pow', arity: 2 },
};

// Marks a block's `let` or `const` name before its declaration, where
// JavaScript refuses to read it.
const UNINITIALIZED = '';

const JQ_KEYWORDS = new Set([
  'and',
  'as',
  'catch',
  'def',
  'elif',
  'else',
  'end',
  'foreach',
  'if',
  'import',
  'include',
  'label',
  'not',
  'or',
  'reduce',
  'then',
  'try',
  '__loc__',
]);

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const JQ_LITERALS = new Set(['null', 'true', 'false']);

class Translator {
  reasons: TranslatorReason[] = [];
  private usedNames = new Set<string>();
  private offset: number;
  // An arrow function's `this` is its definition's, not the card.
  private thisIsCard = true;
  // The function body's own statements, the only place a `var` is scoped
  // the way a translated binding is.
  private topLevel = new Set<t.Statement>();
  // Inside a rejected loop, whose `break` and `continue` are its own.
  private loopDepth = 0;

  constructor(offset: number) {
    this.offset = offset;
  }

  reject(node: t.Node, code: TranslatorReasonCode): Out {
    this.reasons.push({
      code,
      span: { start: node.start! - this.offset, end: node.end! - this.offset },
    });
    return NULL;
  }

  // Translates `nodes` only for the reasons they hold, so a rejected node's
  // children still report theirs. A function's body isn't visited: the
  // function is already a `callback`.
  private within(scope: Scope, ...nodes: (t.Node | null | undefined)[]): void {
    for (let node of nodes) {
      if (!node) {
        continue;
      }
      if (node.type === 'SpreadElement' || node.type === 'RestElement') {
        this.within(scope, node.argument);
      } else if (
        node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration'
      ) {
        this.reject(node, 'callback');
      } else if (
        node.type.endsWith('Statement') ||
        node.type === 'VariableDeclaration'
      ) {
        this.statements([node as t.Statement], 0, scope, () => 'null');
      } else if (node.type !== 'ArgumentPlaceholder') {
        this.expression(node, scope);
      }
    }
  }

  // `scope` with `names` bound, for visiting code whose own bindings don't
  // translate, such as a loop variable.
  private bound(scope: Scope, names: string[]): Scope {
    let inner = new Map(scope);
    for (let name of names) {
      inner.set(name, this.fresh(name));
    }
    return inner;
  }

  translateFunction(node: t.Node): string {
    let fn = unwrap(node);
    if (
      fn.type !== 'FunctionExpression' &&
      fn.type !== 'ArrowFunctionExpression' &&
      fn.type !== 'ObjectMethod'
    ) {
      this.reject(fn, 'not-a-function');
      return '';
    }
    if (fn.type === 'ObjectMethod' && fn.kind !== 'method') {
      // A getter's value is what it returns, not a function.
      this.reject(fn, 'not-a-function');
      return '';
    }
    this.thisIsCard = fn.type !== 'ArrowFunctionExpression';
    if (fn.async || fn.generator) {
      this.reject(fn, 'async-or-generator');
    }
    for (let param of fn.params) {
      // `this: Invoice` is a TypeScript annotation, not a parameter.
      if (param.type !== 'Identifier' || param.name !== 'this') {
        this.reject(param, 'has-parameters');
      }
    }
    if (fn.body.type !== 'BlockStatement') {
      return this.expression(fn.body, new Map()).code;
    }
    this.topLevel = new Set(fn.body.body);
    return this.statements(
      fn.body.body,
      0,
      this.enterBlock(fn.body.body, new Map()),
      () => 'null',
    );
  }

  // The scope at the start of a block: its `let` and `const` names are
  // uninitialized until their declarations, so an earlier read of one is
  // rejected rather than reaching a binding of the same name outside.
  private enterBlock(list: t.Statement[], scope: Scope): Scope {
    let names = list.flatMap((statement) =>
      statement.type === 'VariableDeclaration' && statement.kind !== 'var'
        ? statement.declarations.flatMap((declarator) =>
            bindingNames(declarator.id),
          )
        : [],
    );
    if (names.length === 0) {
      return scope;
    }
    let inner = new Map(scope);
    for (let name of names) {
      inner.set(name, UNINITIALIZED);
    }
    return inner;
  }

  // Translates `list[index…]`, then `rest` when control reaches the end of
  // the list without returning. `rest` is the translation of whatever
  // follows, already bound in its own scope; a function's end is `null`,
  // which is what falling off it returns.
  private statements(
    list: t.Statement[],
    index: number,
    scope: Scope,
    rest: () => string,
  ): string {
    if (index === list.length) {
      return rest();
    }
    let statement = list[index];
    let next = (nextScope: Scope = scope) =>
      this.statements(list, index + 1, nextScope, rest);
    switch (statement.type) {
      case 'ReturnStatement':
        return statement.argument
          ? this.expression(statement.argument, scope).code
          : 'null';
      case 'EmptyStatement':
        return next();
      case 'ExpressionStatement':
        // A statement's value is discarded, so one that translates has no
        // effect, and logging changes no value; both are dropped. Anything
        // else is rejected by what it does, such as an assignment, and so is
        // a logged argument.
        if (isConsoleCall(statement.expression, scope)) {
          for (let arg of statement.expression.arguments) {
            this.expression(
              arg.type === 'SpreadElement' ? arg.argument : arg,
              scope,
            );
          }
        } else {
          this.expression(statement.expression, scope);
        }
        return next();
      case 'TSTypeAliasDeclaration':
      case 'TSInterfaceDeclaration':
        return next();
      case 'VariableDeclaration':
        return this.declaration(statement, scope, next);
      case 'BlockStatement':
        return this.statements(
          statement.body,
          0,
          this.enterBlock(statement.body, scope),
          once(() => next()),
        );
      case 'IfStatement':
        return this.ifStatement(
          statement,
          scope,
          once(() => next()),
        );
      case 'SwitchStatement':
        return this.switchStatement(
          statement,
          scope,
          once(() => next()),
        );
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        this.reject(statement, 'loop');
        this.loop(statement, scope);
        return next();
      case 'BreakStatement':
      case 'ContinueStatement':
        if (this.loopDepth === 0) {
          this.reject(statement, 'loop');
        }
        return next();
      case 'TryStatement':
        this.reject(statement, 'try-catch');
        this.within(scope, statement.block, statement.finalizer);
        if (statement.handler) {
          this.within(
            statement.handler.param
              ? this.bound(scope, this.patternNames(statement.handler.param))
              : scope,
            statement.handler.body,
          );
        }
        return next();
      case 'ThrowStatement':
        this.reject(statement, 'throw');
        this.within(scope, statement.argument);
        return next();
      case 'FunctionDeclaration':
        this.reject(statement, 'callback');
        return next();
      default:
        this.reject(statement, 'unsupported-statement');
        return next();
    }
  }

  // A loop's head and body, for the reasons they hold. Its own counter and
  // the `break`s that end it are part of the loop, so they add none.
  private loop(
    statement:
      | t.ForStatement
      | t.ForInStatement
      | t.ForOfStatement
      | t.WhileStatement
      | t.DoWhileStatement,
    scope: Scope,
  ): void {
    let head =
      statement.type === 'ForStatement'
        ? statement.init
        : statement.type === 'ForInStatement' ||
            statement.type === 'ForOfStatement'
          ? statement.left
          : undefined;
    let inner = scope;
    if (head?.type === 'VariableDeclaration') {
      for (let declarator of head.declarations) {
        this.within(scope, declarator.init);
      }
      inner = this.bound(
        scope,
        head.declarations.flatMap((declarator) =>
          this.patternNames(declarator.id),
        ),
      );
    } else if (head && statement.type === 'ForStatement') {
      this.within(scope, head);
    }
    this.within(
      inner,
      statement.type === 'ForInStatement' || statement.type === 'ForOfStatement'
        ? statement.right
        : undefined,
      'test' in statement ? statement.test : undefined,
    );
    this.loopDepth++;
    try {
      this.within(inner, statement.body);
    } finally {
      this.loopDepth--;
    }
  }

  private declaration(
    statement: t.VariableDeclaration,
    scope: Scope,
    next: (scope: Scope) => string,
  ): string {
    if (statement.kind === 'var' && !this.topLevel.has(statement)) {
      // A `var` in a block belongs to the whole function, so declaring it
      // there assigns to any `var` of the same name outside the block.
      this.reject(statement, 'mutation');
    }
    let bindings: string[] = [];
    let inner = new Map(scope);
    for (let declarator of statement.declarations) {
      let id = declarator.id;
      if (id.type === 'Identifier') {
        let existing = inner.get(id.name);
        if (
          statement.kind === 'var' &&
          !declarator.init &&
          existing &&
          existing !== UNINITIALIZED
        ) {
          // Redeclaring a `var` without a value leaves its value alone.
          continue;
        }
        let init = declarator.init
          ? this.expression(declarator.init, inner)
          : NULL;
        let name = this.fresh(id.name);
        bindings.push(`${term(init)} as ${name}`);
        inner.set(id.name, name);
      } else if (id.type === 'ObjectPattern' && declarator.init) {
        // `const { a, b } = this` reads fields of the card.
        let fromCard =
          this.thisIsCard && unwrap(declarator.init).type === 'ThisExpression';
        let base: Out | undefined = fromCard
          ? undefined
          : this.expression(declarator.init, inner);
        if (base && !base.cheap) {
          let temp = this.fresh('value');
          bindings.push(`${term(base)} as ${temp}`);
          base = { code: temp, kind: 'value', cheap: true };
        }
        for (let property of id.properties) {
          if (
            property.type !== 'ObjectProperty' ||
            property.computed ||
            property.value.type !== 'Identifier' ||
            (property.key.type !== 'Identifier' &&
              property.key.type !== 'StringLiteral')
          ) {
            this.reject(property, 'destructuring');
            this.within(
              inner,
              property.type === 'ObjectProperty' && property.computed
                ? property.key
                : undefined,
            );
            for (let name of this.patternNames(property)) {
              inner.set(name, this.fresh(name));
            }
            continue;
          }
          let key =
            property.key.type === 'Identifier'
              ? property.key.name
              : property.key.value;
          if (BUILTIN_PROPERTIES.has(key)) {
            this.reject(
              property,
              fromCard ? 'this-escape' : 'builtin-property',
            );
            inner.set(property.value.name, this.fresh(property.value.name));
            continue;
          }
          let name = this.fresh(property.value.name);
          bindings.push(`${term(memberOf(base, key))} as ${name}`);
          inner.set(property.value.name, name);
        }
      } else {
        this.reject(id, 'destructuring');
        this.within(inner, declarator.init);
        for (let name of this.patternNames(id)) {
          inner.set(name, this.fresh(name));
        }
      }
    }
    let body = next(inner);
    return bindings.map((binding) => `${binding} | `).join('') + body;
  }

  private ifStatement(
    statement: t.IfStatement,
    scope: Scope,
    rest: () => string,
  ): string {
    let test = condition(this.expression(statement.test, scope));
    let consequent = this.statements([statement.consequent], 0, scope, rest);
    let alternate = statement.alternate
      ? this.statements([statement.alternate], 0, scope, rest)
      : rest();
    return checked(`if ${test} then ${consequent} else ${alternate} end`);
  }

  // A `switch` whose cases are literals, each group of cases either
  // returning on every path or ending in `break`, and `default` last if it
  // is there at all.
  private switchStatement(
    statement: t.SwitchStatement,
    scope: Scope,
    rest: () => string,
  ): string {
    let groups: { tests: (t.Expression | null)[]; body: t.Statement[] }[] = [];
    let pending: (t.Expression | null)[] = [];
    for (let switchCase of statement.cases) {
      pending.push(switchCase.test ?? null);
      if (switchCase.consequent.length > 0) {
        groups.push({ tests: pending, body: switchCase.consequent });
        pending = [];
      }
    }
    if (pending.length > 0) {
      groups.push({ tests: pending, body: [] });
    }
    let switchScope = this.enterBlock(
      statement.cases.flatMap((switchCase) => switchCase.consequent),
      scope,
    );
    let defaultIndex = groups.findIndex((group) => group.tests.includes(null));
    if (defaultIndex !== -1 && defaultIndex !== groups.length - 1) {
      // Still translated, for any other reasons they hold.
      for (let group of groups) {
        for (let test of group.tests) {
          if (test) {
            this.expression(test, switchScope);
          }
        }
        this.statements(withoutBreak(group.body), 0, switchScope, () => 'null');
      }
      this.reject(statement, 'unsupported-statement');
      return 'null';
    }

    let discriminant = this.expression(statement.discriminant, scope);
    let prefix = '';
    if (!discriminant.cheap) {
      let temp = this.fresh('value');
      prefix = `${term(discriminant)} as ${temp} | `;
      discriminant = { code: temp, kind: 'value', cheap: true };
    }

    let translateBody = (body: t.Statement[], isLast: boolean) => {
      let statements = withoutBreak(body);
      if (statements !== body) {
        return this.statements(statements, 0, switchScope, rest);
      }
      if (!isLast && !alwaysReturns(body)) {
        // Falls through into the next case's statements.
        this.statements(body, 0, switchScope, () => 'null');
        this.reject(statement, 'unsupported-statement');
        return 'null';
      }
      return this.statements(body, 0, switchScope, rest);
    };

    let otherwise = defaultIndex === -1 ? rest() : undefined;
    let code = otherwise ?? '';
    for (let index = groups.length - 1; index >= 0; index--) {
      let group = groups[index];
      let body = translateBody(group.body, index === groups.length - 1);
      if (group.tests.includes(null)) {
        code = body;
        continue;
      }
      let matches = group.tests.map((test) => {
        if (isNullish(test!, switchScope)) {
          this.reject(test!, 'strict-nullish-equality');
          return 'false';
        }
        if (!isEqualityLiteral(test!, switchScope)) {
          this.reject(test!, 'equality-without-literal');
          return 'false';
        }
        return `${discriminant.code} == ${this.expression(test!, switchScope).code}`;
      });
      code = checked(
        `if ${matches.join(' or ')} then ${body} else ${code} end`,
      );
    }
    return checked(prefix + code);
  }

  private expression(node: t.Node, scope: Scope): Out {
    node = unwrap(node);
    switch (node.type) {
      case 'NumericLiteral':
        return literal(numberLiteral(node.value));
      case 'StringLiteral':
        return literal(stringLiteral(node.value));
      case 'BooleanLiteral':
        return { code: String(node.value), kind: 'bool', cheap: true };
      case 'NullLiteral':
        return NULL;
      case 'BigIntLiteral':
        return this.reject(node, 'unsupported-literal');
      case 'RegExpLiteral':
        return this.reject(node, 'regex-literal');
      case 'TemplateLiteral':
        if (node.expressions.length === 0) {
          return literal(stringLiteral(node.quasis[0].value.cooked ?? ''));
        }
        this.within(scope, ...node.expressions);
        return this.reject(node, 'template-literal');
      case 'Identifier':
        return this.identifier(node, scope);
      case 'ThisExpression':
        return this.reject(node, 'this-escape');
      case 'MemberExpression':
      case 'OptionalMemberExpression':
        return this.member(node, scope);
      case 'CallExpression':
      case 'OptionalCallExpression':
        return this.call(node, scope);
      case 'NewExpression':
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'Date' &&
          node.arguments.length === 0 &&
          !scope.has('Date')
        ) {
          return this.reject(node, 'reads-clock');
        }
        this.within(scope, ...node.arguments);
        return this.reject(node, 'new-expression');
      case 'UnaryExpression':
        return this.unary(node, scope);
      case 'BinaryExpression':
        return this.binary(node, scope);
      case 'LogicalExpression':
        return this.logical(node, scope);
      case 'ConditionalExpression': {
        let test = condition(this.expression(node.test, scope));
        let consequent = this.expression(node.consequent, scope);
        let alternate = this.expression(node.alternate, scope);
        return {
          code: `if ${test} then ${consequent.code} else ${alternate.code} end`,
          kind: bothBool(consequent, alternate),
          cheap: false,
        };
      }
      case 'ArrayExpression':
        this.within(scope, ...node.elements);
        return this.reject(node, 'array-literal');
      case 'ObjectExpression':
        for (let property of node.properties) {
          if (property.type === 'ObjectProperty') {
            this.within(
              scope,
              property.computed ? property.key : undefined,
              property.value,
            );
          } else if (property.type === 'SpreadElement') {
            this.within(scope, property.argument);
          }
        }
        return this.reject(node, 'object-literal');
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return this.reject(node, 'callback');
      case 'AssignmentExpression':
        this.within(scope, node.right);
        return this.reject(node, 'mutation');
      case 'UpdateExpression':
        return this.reject(node, 'mutation');
      case 'SequenceExpression':
        this.within(scope, ...node.expressions);
        return this.reject(node, 'unsupported-operator');
      default:
        return this.reject(node, 'unsupported-expression');
    }
  }

  private identifier(node: t.Identifier, scope: Scope): Out {
    let bound = scope.get(node.name);
    if (bound === UNINITIALIZED) {
      return this.reject(node, 'free-variable');
    }
    if (bound) {
      return { code: bound, kind: 'value', cheap: true };
    }
    switch (node.name) {
      case 'undefined':
        return NULL;
      case 'NaN':
        return literal('nan');
      case 'Infinity':
        return literal('infinite');
    }
    return this.reject(
      node,
      JS_GLOBALS.has(node.name) ? 'unsupported-builtin' : 'free-variable',
    );
  }

  private member(
    node: t.MemberExpression | t.OptionalMemberExpression,
    scope: Scope,
  ): Out {
    let object = unwrap(node.object);
    let key = propertyKey(node);
    if (object.type === 'ThisExpression') {
      if (
        !this.thisIsCard ||
        typeof key !== 'string' ||
        BUILTIN_PROPERTIES.has(key)
      ) {
        return this.reject(node, 'this-escape');
      }
      return memberOf(undefined, key);
    }
    if (key === undefined) {
      this.within(scope, object, node.property);
      return this.reject(node.property, 'computed-member');
    }
    if (typeof key === 'string' && BUILTIN_PROPERTIES.has(key)) {
      this.within(scope, object);
      return this.reject(node.property, 'builtin-property');
    }
    return memberOf(this.expression(object, scope), key);
  }

  private call(
    node: t.CallExpression | t.OptionalCallExpression,
    scope: Scope,
  ): Out {
    let callee = unwrap(node.callee);
    // Rejects the call, still visiting its arguments and, for a method, the
    // value it is called on.
    let rejectCall = (code: TranslatorReasonCode, receiver?: t.Node) => {
      this.within(scope, receiver, ...node.arguments);
      return this.reject(node, code);
    };
    if (
      node.arguments.some(
        (arg) =>
          arg.type === 'SpreadElement' || arg.type === 'ArgumentPlaceholder',
      )
    ) {
      return rejectCall('unsupported-expression');
    }
    let args = node.arguments as t.Expression[];
    // The first `count` arguments, translated. JavaScript evaluates any
    // further ones and ignores their values, so they are translated only for
    // the reasons they hold.
    let leading = (count: number) =>
      args.map((arg) => this.expression(arg, scope)).slice(0, count);

    if (callee.type === 'Identifier' && !scope.has(callee.name)) {
      switch (callee.name) {
        case 'Number':
          return args.length === 0
            ? literal('0')
            : call('js_number', ...leading(1));
        case 'String':
          return args.length === 0
            ? literal('""')
            : call('js_string', ...leading(1));
        case 'Boolean': {
          if (args.length === 0) {
            return { code: 'false', kind: 'bool', cheap: true };
          }
          let value = this.expression(args[0], scope);
          this.within(scope, ...args.slice(1));
          return { ...call('js_truthy', value), kind: 'bool' };
        }
      }
      return rejectCall(
        JS_GLOBALS.has(callee.name) ? 'unsupported-builtin' : 'helper-call',
      );
    }

    if (
      (callee.type === 'MemberExpression' ||
        callee.type === 'OptionalMemberExpression') &&
      typeof propertyKey(callee) === 'string'
    ) {
      let object = unwrap(callee.object);
      let method = propertyKey(callee) as string;
      if (object.type === 'ThisExpression') {
        return rejectCall('helper-call');
      }
      if (object.type === 'Identifier' && !scope.has(object.name)) {
        if (object.name === 'Math') {
          if (method === 'random') {
            return rejectCall('reads-random');
          }
          let math = MATH_FUNCTIONS[method];
          if (math && args.length >= math.arity) {
            return call(math.builtin, ...leading(math.arity));
          }
          if (method === 'max' || method === 'min') {
            // `Math.max(a, b, c)` is `max(max(a, b), c)`, and with one
            // argument it is that argument against `-Infinity`.
            let builtin = `js_${method}`;
            let identity = literal(
              method === 'max' ? '(-infinite)' : 'infinite',
            );
            let outs = leading(args.length);
            if (outs.length < 2) {
              return outs.length === 0
                ? identity
                : call(builtin, outs[0], identity);
            }
            return outs.reduce((left, right) => call(builtin, left, right));
          }
          return rejectCall('unsupported-builtin');
        }
        if (object.name === 'Date' && method === 'now') {
          return rejectCall('reads-clock');
        }
        return rejectCall(
          JS_GLOBALS.has(object.name) ? 'unsupported-builtin' : 'helper-call',
        );
      }
      return rejectCall('method-call', object);
    }
    return rejectCall('method-call', callee);
  }

  private unary(node: t.UnaryExpression, scope: Scope): Out {
    switch (node.operator) {
      case '!': {
        let argument = this.expression(node.argument, scope);
        return {
          code: `(${condition(argument)} | not)`,
          kind: 'bool',
          cheap: false,
        };
      }
      case '-': {
        let argument = unwrap(node.argument);
        if (argument.type === 'NumericLiteral') {
          return literal(numberLiteral(-argument.value));
        }
        return call('js_neg', this.expression(argument, scope));
      }
      case 'delete':
        return this.reject(node, 'mutation');
      default:
        this.within(scope, node.argument);
        return this.reject(node, 'unsupported-operator');
    }
  }

  private binary(node: t.BinaryExpression, scope: Scope): Out {
    if (node.left.type === 'PrivateName') {
      this.within(scope, node.right);
      return this.reject(node, 'unsupported-operator');
    }
    let rejectBinary = (code: TranslatorReasonCode) => {
      this.within(scope, node.left, node.right);
      return this.reject(node, code);
    };
    let operands = () => [
      this.expression(node.left, scope),
      this.expression(node.right, scope),
    ];
    switch (node.operator) {
      case '+':
        return call('js_add', ...operands());
      case '-':
        return call('js_sub', ...operands());
      case '*':
        return call('js_mul', ...operands());
      case '/':
        return call('js_div', ...operands());
      case '%':
        return call('js_mod', ...operands());
      case '<': {
        let [left, right] = operands();
        return { ...call('js_lt', left, right), kind: 'bool' };
      }
      case '>': {
        let [left, right] = operands();
        return { ...call('js_lt', right, left), kind: 'bool' };
      }
      case '<=': {
        let [left, right] = operands();
        return { ...call('js_le', left, right), kind: 'bool' };
      }
      case '>=': {
        let [left, right] = operands();
        return { ...call('js_le', right, left), kind: 'bool' };
      }
      case '===':
      case '!==': {
        // jq's `==` agrees with `===` whenever one side is a literal: a
        // different type is unequal in both, and two numbers or two strings
        // compare by value. Two non-literals could be objects, which
        // JavaScript compares by identity. `null` and `undefined` are the
        // exception: JavaScript tells an omitted field from a stored `null`,
        // and BXL holds both as `null`.
        if (isNullish(node.left, scope) || isNullish(node.right, scope)) {
          return rejectBinary('strict-nullish-equality');
        }
        if (
          !isEqualityLiteral(node.left, scope) &&
          !isEqualityLiteral(node.right, scope)
        ) {
          return rejectBinary('equality-without-literal');
        }
        let [left, right] = operands();
        let operator = node.operator === '===' ? '==' : '!=';
        return {
          code: `(${left.code} ${operator} ${right.code})`,
          kind: 'bool',
          cheap: false,
        };
      }
      case '==':
      case '!=': {
        // Loose equality with `null` or `undefined` is true for exactly
        // those two, and BXL holds both as `null`.
        let other = isNullish(node.left, scope)
          ? node.right
          : isNullish(node.right, scope)
            ? node.left
            : undefined;
        if (!other) {
          return rejectBinary('loose-equality');
        }
        let operator = node.operator === '==' ? '==' : '!=';
        return {
          code: `(${this.expression(other, scope).code} ${operator} null)`,
          kind: 'bool',
          cheap: false,
        };
      }
      default:
        return rejectBinary('unsupported-operator');
    }
  }

  // `&&` and `||` give one of their operands, not a boolean, so the left
  // operand is bound once and returned as is when it decides the result.
  private logical(node: t.LogicalExpression, scope: Scope): Out {
    let left = this.expression(node.left, scope);
    let right = this.expression(node.right, scope);
    if (
      (node.operator === '&&' || node.operator === '||') &&
      left.kind === 'bool' &&
      right.kind === 'bool'
    ) {
      let operator = node.operator === '&&' ? 'and' : 'or';
      return {
        code: `(${left.code} ${operator} ${right.code})`,
        kind: 'bool',
        cheap: false,
      };
    }
    let prefix = '';
    let value = left;
    if (!left.cheap) {
      let temp = this.fresh('value');
      prefix = `${term(left)} as ${temp} | `;
      value = { code: temp, kind: left.kind, cheap: true };
    }
    let test =
      node.operator === '??' ? `${value.code} == null` : condition(value);
    let [whenTrue, whenFalse] =
      node.operator === '||'
        ? [value.code, right.code]
        : node.operator === '&&'
          ? [right.code, value.code]
          : [right.code, value.code];
    let code = `if ${test} then ${whenTrue} else ${whenFalse} end`;
    return {
      code: prefix ? `(${prefix}${code})` : code,
      kind: bothBool(left, right),
      cheap: false,
    };
  }

  // Every name a destructuring pattern binds, at any depth, so a rejected
  // pattern's names don't read as free variables after it.
  private patternNames(node: t.Node | null | undefined): string[] {
    if (!node) {
      return [];
    }
    switch (node.type) {
      case 'Identifier':
        return [node.name];
      case 'ObjectPattern':
        return node.properties.flatMap((property) =>
          this.patternNames(property),
        );
      case 'ObjectProperty':
        return this.patternNames(node.value);
      case 'ArrayPattern':
        return node.elements.flatMap((element) => this.patternNames(element));
      case 'AssignmentPattern':
        return this.patternNames(node.left);
      case 'RestElement':
        return this.patternNames(node.argument);
      default:
        return [];
    }
  }

  // A jq variable for a JavaScript binding, unique across the whole body so
  // a block's constants never shadow the statements spliced in after it.
  private fresh(name: string): string {
    let base = name.replace(/[^A-Za-z0-9_]/g, '_');
    if (!/^[A-Za-z_]/.test(base) || JQ_KEYWORDS.has(base)) {
      base = `v_${base}`;
    }
    let candidate = base;
    for (let suffix = 2; this.usedNames.has(candidate); suffix++) {
      candidate = `${base}_${suffix}`;
    }
    this.usedNames.add(candidate);
    return `$${candidate}`;
  }
}

function unwrap(node: t.Node): t.Node {
  while (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    node.type === 'TSInstantiationExpression' ||
    node.type === 'ParenthesizedExpression'
  ) {
    node = node.expression;
  }
  return node;
}

// The key a member expression reads: a name, an array index, or undefined
// when it is computed from anything but a literal.
function propertyKey(
  node: t.MemberExpression | t.OptionalMemberExpression,
): string | number | undefined {
  let property = node.property;
  if (!node.computed) {
    return property.type === 'Identifier' ? property.name : undefined;
  }
  property = unwrap(property) as typeof property;
  if (property.type === 'StringLiteral') {
    return property.value;
  }
  if (
    property.type === 'NumericLiteral' &&
    Number.isInteger(property.value) &&
    property.value >= 0
  ) {
    return property.value;
  }
  return undefined;
}

// Reads `key` from `base`, or from the card when `base` is undefined. jq
// gives `null` for a key of `null`, as optional chaining does. A keyword is
// a valid key after `.`, except the literals `null`, `true` and `false`, so
// those and names that aren't identifiers are quoted. A numeric key goes
// through `js_index`, since jq refuses to index a string, where JavaScript
// gives one of its characters.
function memberOf(base: Out | undefined, key: string | number): Out {
  if (typeof key === 'number') {
    return call('js_index', base ?? literal('.'), literal(String(key)));
  }
  let suffix =
    IDENTIFIER.test(key) && !JQ_LITERALS.has(key)
      ? `.${key}`
      : `.${stringLiteral(key)}`;
  if (!base) {
    return { code: suffix, kind: 'value', cheap: true };
  }
  if (/^[.$]/.test(base.code)) {
    return { code: `${base.code}${suffix}`, kind: 'value', cheap: true };
  }
  return { code: `(${base.code})${suffix}`, kind: 'value', cheap: false };
}

function isConsoleCall(
  node: t.Expression,
  scope: Scope,
): node is t.CallExpression | t.OptionalCallExpression {
  return (
    (node.type === 'CallExpression' ||
      node.type === 'OptionalCallExpression') &&
    (node.callee.type === 'MemberExpression' ||
      node.callee.type === 'OptionalMemberExpression') &&
    node.callee.object.type === 'Identifier' &&
    node.callee.object.name === 'console' &&
    !scope.has('console')
  );
}

// The statements of a `switch` case without the `break` that ends them, or
// the same array when there is none.
function withoutBreak(body: t.Statement[]): t.Statement[] {
  let last = body[body.length - 1];
  return last?.type === 'BreakStatement' && !last.label
    ? body.slice(0, -1)
    : body;
}

function bindingNames(id: t.Node): string[] {
  if (id.type === 'Identifier') {
    return [id.name];
  }
  if (id.type === 'ObjectPattern') {
    return id.properties.flatMap((property) =>
      property.type === 'ObjectProperty' && property.value.type === 'Identifier'
        ? [property.value.name]
        : [],
    );
  }
  return [];
}

// A literal on one side of `===` makes jq's `==` agree with JavaScript.
function isEqualityLiteral(node: t.Node, scope: Scope): boolean {
  node = unwrap(node);
  switch (node.type) {
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
      return true;
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'UnaryExpression':
      return (
        node.operator === '-' && unwrap(node.argument).type === 'NumericLiteral'
      );
    case 'Identifier':
      return node.name === 'undefined' && !scope.has('undefined');
    default:
      return false;
  }
}

function isNullish(node: t.Node, scope: Scope): boolean {
  node = unwrap(node);
  return (
    node.type === 'NullLiteral' ||
    (node.type === 'Identifier' &&
      node.name === 'undefined' &&
      !scope.has('undefined'))
  );
}

// Whether every path through `body` returns, so nothing after it runs.
function alwaysReturns(body: t.Statement[]): boolean {
  return body.some((statement) => {
    switch (statement.type) {
      case 'ReturnStatement':
        return true;
      case 'BlockStatement':
        return alwaysReturns(statement.body);
      case 'IfStatement':
        return (
          statement.alternate !== null &&
          statement.alternate !== undefined &&
          alwaysReturns([statement.consequent]) &&
          alwaysReturns([statement.alternate])
        );
      default:
        return false;
    }
  });
}

function condition(out: Out): string {
  return out.kind === 'bool' ? out.code : `js_truthy(${out.code})`;
}

function call(name: string, ...args: Out[]): Out {
  return {
    code: `${name}(${args.map((arg) => arg.code).join('; ')})`,
    kind: 'value',
    cheap: false,
  };
}

function literal(code: string): Out {
  return { code, kind: 'value', cheap: true };
}

function bothBool(a: Out, b: Out): 'bool' | 'value' {
  return a.kind === 'bool' && b.kind === 'bool' ? 'bool' : 'value';
}

// The expression as a jq term, for the left of `as`: a path, a variable or a
// non-negative literal as is, anything else in parentheses.
function term(out: Out): string {
  return out.cheap && !out.code.startsWith('-') ? out.code : `(${out.code})`;
}

function checked(code: string): string {
  if (code.length > MAX_SOURCE_LENGTH) {
    throw new TooLarge();
  }
  return code;
}

function numberLiteral(value: number): string {
  if (Number.isNaN(value)) {
    return 'nan';
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? 'infinite' : '(-infinite)';
  }
  return Object.is(value, -0) ? '-0' : String(value);
}

// A JSON string is a jq string. A backtick and `$` are escaped too, so the
// formula can always sit inside the `jq` tagged template unchanged.
function stringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/`/g, '\\u0060')
    .replace(/\$/g, '\\u0024');
}

// Memoizes a continuation, so the statements after a branch are translated
// once, and only if some path falls through to them.
function once(fn: () => string): () => string {
  let result: string | undefined;
  return () => (result ??= fn());
}
