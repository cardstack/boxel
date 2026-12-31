import type * as t from '@babel/types';

import { memberName, unwrap, type ReaderContext } from './syntax.ts';
import type { JsonLike, Ref } from './types.ts';

// An `@operation` declaration as data, for today's operation lowering. The
// value lowering is handed at run time is already data apart from class
// references: `params('x')`, `actor()`, `instance()`, `realmConfig()`,
// `card(…)`, `linkTo(…)` and the `bxl` tag of `@cardstack/base/operations`
// each return a plain object. They are matched by their import binding and
// built here the way they build themselves. A reference that may name a class
// becomes `{ $def: Ref }`, a thunk the same, for the resolver to turn into a
// code ref. A module-level `const` declared before the member is read through
// when its value can be, and nothing in the module changes the object it holds.
//
// Returns the declaration, or the node that can't be read statically.
export function readOperationDeclaration(
  node: t.Node,
  ctx: ReaderContext,
): { value: JsonLike } | { unreadable: t.Node } {
  let value = unwrap(node);
  if (value.type !== 'ObjectExpression') {
    return { unreadable: node };
  }
  return new OperationEvaluator(ctx, node.start!).evaluate(value);
}

// Far more than any declaration written by hand: the largest in the
// repository's realms evaluates a few hundred.
const MAX_NODES = 10_000;

class OperationEvaluator {
  #ctx: ReaderContext;
  // Consts being read, so a cycle of them stops.
  #reading = new Set<string>();

  // The code that changes a const the declaration uses, once one is found.
  #change: t.Node | undefined;

  // Nodes evaluated so far, against MAX_NODES.
  #evaluated = 0;
  // Where the member being read starts.
  #before: number;

  constructor(ctx: ReaderContext, before: number) {
    this.#ctx = ctx;
    this.#before = before;
  }

  evaluate(input: t.Node): { value: JsonLike } | { unreadable: t.Node } {
    let node = unwrap(input);
    // A const is copied at each use, so consts that each use the one before
    // twice double the declaration per level. The budget bounds the IR.
    if (++this.#evaluated > MAX_NODES) {
      return { unreadable: node };
    }
    switch (node.type) {
      case 'StringLiteral':
      case 'NumericLiteral':
      case 'BooleanLiteral':
        return { value: node.value };
      case 'NullLiteral':
        return { value: null };
      case 'UnaryExpression':
        if (node.operator === '-' && node.argument.type === 'NumericLiteral') {
          return { value: -node.argument.value };
        }
        return { unreadable: node };
      case 'TemplateLiteral': {
        let text = '';
        for (let [i, quasi] of node.quasis.entries()) {
          text += quasi.value.cooked ?? quasi.value.raw;
          let expression = node.expressions[i];
          if (expression) {
            let part = this.evaluate(expression);
            if (
              'unreadable' in part ||
              (part.value !== null && typeof part.value === 'object')
            ) {
              return { unreadable: expression };
            }
            text += String(part.value);
          }
        }
        return { value: text };
      }
      case 'ArrayExpression': {
        let items: JsonLike[] = [];
        for (let element of node.elements) {
          if (!element || element.type === 'SpreadElement') {
            return { unreadable: element ?? node };
          }
          let item = this.evaluate(element);
          if ('unreadable' in item) {
            return item;
          }
          items.push(item.value);
        }
        return { value: items };
      }
      case 'ObjectExpression': {
        let object: { [key: string]: JsonLike } = {};
        for (let property of node.properties) {
          let key =
            property.type === 'ObjectProperty'
              ? property.key.type === 'NumericLiteral' && !property.computed
                ? String(property.key.value)
                : memberName(property)
              : undefined;
          if (key === undefined || property.type !== 'ObjectProperty') {
            return { unreadable: property };
          }
          let item = this.evaluate(property.value);
          if ('unreadable' in item) {
            return item;
          }
          object[key] = item.value;
        }
        return { value: object };
      }
      case 'TaggedTemplateExpression':
        if (
          this.#ctx.platform.is(node.tag, 'operations', 'bxl') &&
          node.quasi.expressions.length === 0
        ) {
          return {
            value: { $bxl: node.quasi.quasis.map((q) => q.value.raw).join('') },
          };
        }
        return { unreadable: node };
      case 'CallExpression':
        return this.#evaluateMarker(node);
      case 'ArrowFunctionExpression':
        // A thunk deferring a class past its own class body.
        if (node.params.length === 0 && node.body.type !== 'BlockStatement') {
          let ref = this.#ctx.refOf(unwrap(node.body));
          return ref ? { value: def(ref) } : { unreadable: node };
        }
        return { unreadable: node };
      case 'Identifier': {
        // A const is read through only when it is declared before the
        // member: a static initializer runs as its class is defined, and a
        // const declared after that is not yet initialized.
        let binding = this.#ctx.consts.get(node.name);
        if (
          binding &&
          binding.end <= this.#before &&
          !this.#reading.has(node.name)
        ) {
          this.#reading.add(node.name);
          let value = this.evaluate(binding.init);
          this.#reading.delete(node.name);
          if (
            'value' in value &&
            value.value !== null &&
            typeof value.value === 'object' &&
            // One that only renames another const holds the same object, which
            // is checked under the other's name.
            unwrap(binding.init).type !== 'Identifier'
          ) {
            this.#change ??= this.#ctx.changeTo(node.name, value.value);
          }
          if (this.#change) {
            return { unreadable: this.#change };
          }
          if ('value' in value) {
            return value;
          }
        }
        let ref = this.#ctx.refOf(node);
        return ref ? { value: def(ref) } : { unreadable: node };
      }
      case 'MemberExpression': {
        let ref = this.#ctx.refOf(node);
        return ref ? { value: def(ref) } : { unreadable: node };
      }
      default:
        return { unreadable: node };
    }
  }

  // The reference markers, built the way `@cardstack/base/operations` builds
  // them. An argument their own checks would refuse at run time can't be
  // read either.
  #evaluateMarker(
    call: t.CallExpression,
  ): { value: JsonLike } | { unreadable: t.Node } {
    let name = this.#ctx.platform.of(call.callee);
    if (name?.module !== 'operations') {
      return { unreadable: call };
    }
    let args: JsonLike[] = [];
    for (let arg of call.arguments) {
      if (arg.type === 'SpreadElement' || arg.type === 'ArgumentPlaceholder') {
        return { unreadable: arg };
      }
      let value = this.evaluate(arg);
      if ('unreadable' in value) {
        return value;
      }
      args.push(value.value);
    }
    let [first] = args;
    let optionalKey =
      first === undefined || (typeof first === 'string' && first.length > 0);
    switch (name.name) {
      case 'params':
        return typeof first === 'string' && first.length > 0
          ? { value: { $ref: 'params', key: first } }
          : { unreadable: call };
      case 'actor':
        return args.length === 0
          ? { value: { $ref: 'actor' } }
          : { unreadable: call };
      case 'instance':
      case 'realmConfig':
        if (!optionalKey) {
          return { unreadable: call };
        }
        return {
          value:
            first === undefined
              ? { $ref: name.name }
              : { $ref: name.name, key: first },
        };
      case 'card':
        // Any reference marker but the actor, as at run time; lowering
        // judges the rest.
        if (
          (typeof first === 'string' && first.length > 0) ||
          (isObject(first) &&
            typeof first.$ref === 'string' &&
            first.$ref !== 'actor')
        ) {
          return { value: { $ref: 'card', value: first } };
        }
        return { unreadable: call };
      case 'linkTo':
        return isObject(first) && isObject(first.$def)
          ? { value: { $linkTo: first } }
          : { unreadable: call };
      default:
        return { unreadable: call };
    }
  }
}

function def(ref: Ref): JsonLike {
  return { $def: { ...ref } };
}

function isObject(value: JsonLike | undefined): value is {
  [key: string]: JsonLike;
} {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
