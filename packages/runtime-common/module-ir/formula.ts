import type * as t from '@babel/types';

import { rawText, spanOf, unwrap, type ReaderContext } from './syntax.ts';
import type { FormulaIR, Ref, Unread } from './types.ts';

// A `computeVia` value. It is a BXL formula in one of two forms, both from the
// `bxl` export of `@cardstack/bxl`: the tag, bxl`…`, or the call, bxl(fx`…`)
// or bxl(jq`…`) with an optional `{ as }`, either one after
// `bxl.with({ … })`. `bxl`, `fx` and `jq` are matched by their import
// binding. Any other value is JavaScript, which the translator may take on
// (`js-compute`).
export function readComputeVia(
  value: t.Node,
  ctx: ReaderContext,
): FormulaIR | Unread {
  let node = unwrap(value);
  if (
    node.type === 'ObjectMethod' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return ctx.marker('js-compute', value);
  }
  if (ctx.platform.functionOf(node)) {
    // `computeVia: bxl`, or another platform function passed as a value.
    return ctx.marker('platform-name-not-static', node);
  }
  if (node.type === 'TaggedTemplateExpression') {
    if (isAlias(node.tag, ctx)) {
      return ctx.marker('bxl-string-form', node);
    }
    let withRefs = withOf(node.tag, ctx);
    if (withRefs === undefined) {
      return ctx.marker('js-compute', value);
    }
    if (isUnread(withRefs)) {
      return withRefs;
    }
    if (node.quasi.expressions.length > 0) {
      return ctx.marker('bxl-interpolation', node);
    }
    return formula('tag', rawText(node.quasi), withRefs, undefined, node);
  }
  if (node.type === 'CallExpression') {
    if (isAlias(node.callee, ctx)) {
      return ctx.marker('bxl-string-form', node);
    }
    let withRefs = withOf(node.callee, ctx);
    if (withRefs === undefined) {
      return ctx.marker('js-compute', value);
    }
    if (isUnread(withRefs)) {
      return withRefs;
    }
    return readCall(node, withRefs, ctx);
  }
  return ctx.marker('js-compute', value);
}

// bxl(fx`…`) or bxl(jq`…`), with an optional `{ as: X }`.
function readCall(
  call: t.CallExpression,
  withRefs: Record<string, Ref>,
  ctx: ReaderContext,
): FormulaIR | Unread {
  let [first, second, ...rest] = call.arguments;
  let literal = first ? unwrap(first) : undefined;
  let mode: 'fx' | 'jq' | undefined;
  if (literal?.type === 'TaggedTemplateExpression') {
    let tag = ctx.platform.of(literal.tag);
    if (tag?.module === 'bxl' && (tag.name === 'fx' || tag.name === 'jq')) {
      mode = tag.name;
    }
  }
  if (!mode || literal?.type !== 'TaggedTemplateExpression') {
    if (
      literal &&
      ((literal.type === 'BinaryExpression' && literal.operator === '+') ||
        (literal.type === 'TemplateLiteral' && literal.expressions.length > 0))
    ) {
      return ctx.marker('bxl-interpolation', literal);
    }
    return ctx.marker('bxl-string-form', literal ?? call);
  }
  if (literal.quasi.expressions.length > 0) {
    return ctx.marker('bxl-interpolation', literal);
  }
  let as: Ref | undefined;
  if (second) {
    let options = unwrap(second);
    let asValue =
      rest.length === 0 &&
      options.type === 'ObjectExpression' &&
      options.properties.length === 1 &&
      options.properties[0].type === 'ObjectProperty' &&
      !options.properties[0].computed &&
      keyIsAs(options.properties[0].key)
        ? unwrap(options.properties[0].value)
        : undefined;
    as =
      asValue &&
      (asValue.type === 'Identifier' || asValue.type === 'MemberExpression')
        ? ctx.refOf(asValue)
        : undefined;
    if (!as) {
      return ctx.marker('bxl-options', second);
    }
  } else if (rest.length > 0) {
    return ctx.marker('bxl-options', rest[0]);
  }
  return formula(mode, rawText(literal.quasi), withRefs, as, call);
}

function keyIsAs(key: t.Node): boolean {
  return (
    (key.type === 'Identifier' && key.name === 'as') ||
    (key.type === 'StringLiteral' && key.value === 'as')
  );
}

// The helpers a formula's tag or callee passes: {} for `bxl` itself, the
// object's references for `bxl.with({ … })`, a `with-not-literal` marker when
// that object can't be read, and undefined when the callee isn't `bxl` at all.
function withOf(
  callee: t.Node,
  ctx: ReaderContext,
): Record<string, Ref> | Unread | undefined {
  if (ctx.platform.is(callee, 'bxl', 'bxl')) {
    return {};
  }
  if (
    callee.type !== 'CallExpression' ||
    callee.callee.type !== 'MemberExpression' ||
    callee.callee.computed ||
    callee.callee.property.type !== 'Identifier' ||
    callee.callee.property.name !== 'with' ||
    !ctx.platform.is(callee.callee.object, 'bxl', 'bxl')
  ) {
    return undefined;
  }
  let [arg, ...rest] = callee.arguments;
  let object = arg ? unwrap(arg) : undefined;
  if (rest.length > 0 || object?.type !== 'ObjectExpression') {
    return ctx.marker('with-not-literal', arg ?? callee);
  }
  let refs: Record<string, Ref> = {};
  for (let property of object.properties) {
    let key =
      property.type === 'ObjectProperty' && !property.computed
        ? property.key.type === 'Identifier'
          ? property.key.name
          : property.key.type === 'StringLiteral'
            ? property.key.value
            : undefined
        : undefined;
    let ref =
      key !== undefined && property.type === 'ObjectProperty'
        ? helperRefOf(unwrap(property.value), ctx)
        : undefined;
    if (key === undefined || !ref) {
      return ctx.marker('with-not-literal', object);
    }
    refs[key] = ref;
  }
  return refs;
}

// A helper a formula may pass: a named import, ns.name on a namespace import,
// or one of the module's own (ADR 066 §1.8). A helper is exported under its def
// name, so a default import can't name one.
function helperRefOf(node: t.Node, ctx: ReaderContext): Ref | undefined {
  let ref = ctx.refOf(node);
  return ref?.kind === 'namespace' ||
    (ref?.kind === 'import' && ref.imported !== 'default')
    ? ref
    : ctx.localHelper(node);
}

// The `expression` and `expr` aliases of `bxl`, called or used as a tag.
function isAlias(callee: t.Node, ctx: ReaderContext): boolean {
  let name = ctx.platform.of(callee);
  return (
    name?.module === 'bxl' &&
    (name.name === 'expression' || name.name === 'expr')
  );
}

function formula(
  mode: FormulaIR['mode'],
  source: string,
  withRefs: Record<string, Ref>,
  as: Ref | undefined,
  node: t.Node,
): FormulaIR {
  return {
    mode,
    source,
    with: withRefs,
    ...(as ? { as } : {}),
    span: spanOf(node),
  };
}

function isUnread(value: object): value is Unread {
  return (value as Unread).kind === 'unread';
}

// The `fx` or `jq` literal of a module-level binding, which is a helper when
// it is exported and holds a `def`. Undefined for any other value.
export function readHelperLiteral(
  init: t.Node,
  ctx: ReaderContext,
): HelperLiteral | undefined {
  let node = unwrap(init);
  if (node.type !== 'TaggedTemplateExpression') {
    return undefined;
  }
  let tag = ctx.platform.of(node.tag);
  if (tag?.module !== 'bxl' || (tag.name !== 'fx' && tag.name !== 'jq')) {
    return undefined;
  }
  if (node.quasi.expressions.length > 0) {
    return { node, interpolated: true };
  }
  let source = rawText(node.quasi);
  let defName = DEF_NAME.exec(source)?.[1];
  if (defName === undefined) {
    return undefined;
  }
  return { node, interpolated: false, mode: tag.name, source, defName };
}

export type HelperLiteral =
  | { node: t.Node; interpolated: true }
  | {
      node: t.Node;
      interpolated: false;
      mode: 'fx' | 'jq';
      source: string;
      defName: string;
    };

// The literal's first `def`, after any whitespace and `#` comments. The two
// alternatives can't match the same text, so a literal with no `def` fails in
// linear time.
const DEF_NAME = /^(?:\s|#[^\n]*(?:\n|$))*def\s+([A-Za-z_][A-Za-z0-9_]*)/;
