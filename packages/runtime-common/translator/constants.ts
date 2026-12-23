import type { Binding, NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { unwrap } from '../module-ir/syntax.ts';

// The value of a constant: a literal, or an array or object of them. An
// object is one identity however often it is read, as in JavaScript.
export type ConstantValue =
  | string
  | number
  | boolean
  | null
  | ConstantValue[]
  | { [key: string]: ConstantValue };

// The value a literal expression gives, or undefined when any part of it
// isn't a literal: a call, a name, a spread, a hole or a computed key.
export function literalValue(node: t.Node): ConstantValue | undefined {
  node = unwrap(node);
  switch (node.type) {
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
      return node.value;
    case 'NullLiteral':
      return null;
    case 'TemplateLiteral':
      return node.expressions.length === 0
        ? (node.quasis[0].value.cooked ?? undefined)
        : undefined;
    case 'UnaryExpression': {
      let argument = unwrap(node.argument);
      return node.operator === '-' && argument.type === 'NumericLiteral'
        ? -argument.value
        : undefined;
    }
    case 'ArrayExpression': {
      let items: ConstantValue[] = [];
      for (let element of node.elements) {
        let item = element ? literalValue(element) : undefined;
        if (item === undefined) {
          return undefined;
        }
        items.push(item);
      }
      return items;
    }
    case 'ObjectExpression': {
      let object: { [key: string]: ConstantValue } = {};
      for (let property of node.properties) {
        if (property.type !== 'ObjectProperty' || property.computed) {
          return undefined;
        }
        let { key } = property;
        let name =
          key.type === 'Identifier'
            ? key.name
            : key.type === 'StringLiteral' || key.type === 'NumericLiteral'
              ? String(key.value)
              : undefined;
        let value = literalValue(property.value);
        // `__proto__: x` sets the prototype rather than a property.
        if (name === undefined || name === '__proto__' || value === undefined) {
          return undefined;
        }
        object[name] = value;
      }
      return object;
    }
    default:
      return undefined;
  }
}

// Methods that change the array they are called on.
const CHANGING_METHODS = new Set([
  'copyWithin',
  'fill',
  'pop',
  'push',
  'reverse',
  'shift',
  'sort',
  'splice',
  'unshift',
]);

// `Object` and `Reflect` functions that change their first argument.
const CHANGING_FUNCTIONS = new Set([
  'assign',
  'defineProperties',
  'defineProperty',
  'deleteProperty',
  'set',
  'setPrototypeOf',
]);

// Methods and functions that give a new list or object, whose items may
// still be the ones it was made from.
const COPYING_METHODS = new Set([
  'concat',
  'entries',
  'filter',
  'flat',
  'flatMap',
  'from',
  'fromEntries',
  'keys',
  'map',
  'of',
  'slice',
  'splice',
  'toReversed',
  'toSorted',
  'toSpliced',
  'values',
  'with',
]);

// Deeper than any chain of reads in real code; it ends one such as
// `node = node.next` in a loop.
const MAX_DEPTH = 10;

// The names at the top level of a module whose object some code in it
// changes: a constant's, an import's or a namespace's. Each change is traced
// back from the value it is made on to the names that value can come from,
// through local variables, the parameters and results of the module's
// functions, and the callbacks of list methods. A change made in another
// module, or through a property of a class or a function from elsewhere,
// isn't seen.
export function changedNames(
  program: NodePath<t.Program>,
): ReadonlySet<string> {
  let tracer = new ChangeTracer(program);
  let changed = (path: NodePath) => tracer.trace(path, 0);
  // What an assignment to `path` changes: the object of each member in it.
  let assigned = (path: NodePath): void => {
    let node = path.node as t.Node | null;
    switch (node?.type) {
      case 'MemberExpression':
        return changed(child(path, 'object'));
      case 'ArrayPattern':
        return children(path, 'elements').forEach(assigned);
      case 'ObjectPattern':
        return children(path, 'properties').forEach(assigned);
      case 'ObjectProperty':
        return assigned(child(path, 'value'));
      case 'AssignmentPattern':
        return assigned(child(path, 'left'));
      case 'RestElement':
        return assigned(child(path, 'argument'));
      default:
        if (node && isWrapper(node)) {
          assigned(child(path, 'expression'));
        }
    }
  };
  let call = (path: NodePath) => {
    let method = calledMethod(path);
    if (!method) {
      return;
    }
    let { object, name } = method;
    if (isGlobal(object, 'Object') || isGlobal(object, 'Reflect')) {
      let [target] = children(path, 'arguments');
      if (target && CHANGING_FUNCTIONS.has(name)) {
        changed(target);
      }
    } else if (CHANGING_METHODS.has(name)) {
      changed(object);
    }
  };
  let loop = (path: NodePath) => assigned(child(path, 'left'));
  program.traverse({
    AssignmentExpression: loop,
    ForInStatement: loop,
    ForOfStatement: loop,
    UpdateExpression: (path) => assigned(child(path, 'argument')),
    UnaryExpression: (path) => {
      if (path.node.operator === 'delete') {
        assigned(child(path, 'argument'));
      }
    },
    CallExpression: call,
    OptionalCallExpression: call,
  });
  return tracer.names;
}

class ChangeTracer {
  names = new Set<string>();
  #program: NodePath<t.Program>;
  #traced = new Map<t.Node | Binding, Set<number>>();

  constructor(program: NodePath<t.Program>) {
    this.#program = program;
  }

  // Records the names the changed object can come from, when it is `depth`
  // properties inside the value of `path`: 0 when it is that value itself. A
  // list or object the code builds is its own at depth 0, and what it holds
  // comes from elsewhere.
  trace(path: NodePath, depth: number): void {
    let node = path.node as t.Node | null;
    depth = Math.min(depth, MAX_DEPTH);
    if (!node || this.#wasTraced(node, depth)) {
      return;
    }
    let each = (key: string, at = depth) =>
      children(path, key).forEach((item) => this.trace(item, at));
    switch (node.type) {
      case 'Identifier':
        return this.#binding(path.scope.getBinding(node.name), depth);
      case 'MemberExpression':
      case 'OptionalMemberExpression':
        return this.trace(child(path, 'object'), depth + 1);
      case 'ConditionalExpression':
        this.trace(child(path, 'consequent'), depth);
        return this.trace(child(path, 'alternate'), depth);
      case 'LogicalExpression':
        this.trace(child(path, 'left'), depth);
        return this.trace(child(path, 'right'), depth);
      case 'AssignmentExpression':
        return this.trace(child(path, 'right'), depth);
      case 'SequenceExpression':
        return each('expressions');
      case 'ArrayExpression':
        return depth > 0 ? each('elements', depth - 1) : undefined;
      case 'ObjectExpression':
        return depth > 0 ? each('properties', depth - 1) : undefined;
      case 'ObjectProperty':
        return this.trace(child(path, 'value'), depth);
      case 'SpreadElement':
        // The items of what is spread, one level in from it.
        return this.trace(child(path, 'argument'), depth + 1);
      case 'NewExpression':
        return depth > 0 ? each('arguments') : undefined;
      case 'CallExpression':
      case 'OptionalCallExpression':
        return this.#call(path, depth);
      default:
        if (isWrapper(node)) {
          this.trace(child(path, 'expression'), depth);
        }
    }
  }

  // The result of a call.
  #call(path: NodePath, depth: number): void {
    let method = calledMethod(path);
    if (!method) {
      let callee = child(path, 'callee');
      let fn = isFunction(callee) ? callee : this.#functionNamed(callee);
      return fn && this.#results(fn, depth);
    }
    let { object, name } = method;
    let copies = COPYING_METHODS.has(name);
    if (copies && depth === 0) {
      return;
    }
    this.trace(object, depth);
    for (let argument of children(path, 'arguments')) {
      let fn = isFunction(argument) ? argument : this.#functionNamed(argument);
      if (fn) {
        this.#results(fn, copies ? depth - 1 : depth);
      } else {
        this.trace(argument, depth);
      }
    }
  }

  // What a function returns.
  #results(fn: NodePath, depth: number): void {
    let body = child(fn, 'body');
    if (!body.isBlockStatement()) {
      return this.trace(body, depth);
    }
    body.traverse({
      Function: (inner) => inner.skip(),
      ReturnStatement: (statement) =>
        this.trace(child(statement, 'argument'), depth),
    });
  }

  #binding(binding: Binding | undefined, depth: number): void {
    if (!binding || this.#wasTraced(binding, depth)) {
      return;
    }
    if (binding.scope === this.#program.scope) {
      this.names.add(binding.identifier.name);
    }
    if (binding.kind === 'param') {
      this.#parameter(binding, depth);
    }
    for (let path of [binding.path, ...binding.constantViolations]) {
      let node = path.node;
      if (node.type === 'VariableDeclarator') {
        let loop = path.parentPath?.parentPath;
        if (loop?.isForOfStatement() || loop?.isForInStatement()) {
          this.trace(child(loop, 'right'), depth + 1);
        } else {
          this.trace(child(path, 'init'), depth + patternDepth(node.id));
        }
      } else if (node.type === 'AssignmentExpression') {
        this.trace(child(path, 'right'), depth + patternDepth(node.left));
      } else if (node.type === 'ForOfStatement') {
        this.trace(child(path, 'right'), depth + 1);
      }
    }
  }

  // The arguments a parameter is given where the module calls its function,
  // or the items of the list whose method calls it.
  #parameter(binding: Binding, depth: number): void {
    let fn = binding.scope.path;
    let index = children(fn, 'params').findIndex((param) =>
      Object.hasOwn(param.getBindingIdentifiers(), binding.identifier.name),
    );
    if (index === -1) {
      return;
    }
    depth += patternDepth((fn.node as t.Function).params[index]);
    let named = fn.isFunctionDeclaration()
      ? fn.node.id
      : fn.parentPath?.isVariableDeclarator()
        ? fn.parentPath.node.id
        : undefined;
    let uses =
      named?.type === 'Identifier'
        ? (fn.parentPath!.scope.getBinding(named.name)?.referencePaths ?? [])
        : [fn];
    for (let use of uses) {
      let call = use.parentPath;
      if (!call?.isCallExpression() && !call?.isOptionalCallExpression()) {
        continue;
      }
      if (use.key === 'callee') {
        let argument = children(call, 'arguments')[index];
        if (argument) {
          this.trace(argument, depth);
        }
        continue;
      }
      let method = calledMethod(call);
      if (method) {
        this.trace(method.object, depth + 1);
      }
      for (let argument of children(call, 'arguments')) {
        if (argument !== use) {
          this.trace(argument, depth);
        }
      }
    }
  }

  #functionNamed(path: NodePath): NodePath | undefined {
    if (!path.isIdentifier()) {
      return undefined;
    }
    let declared = path.scope.getBinding(path.node.name)?.path;
    let fn = declared?.isVariableDeclarator()
      ? child(declared, 'init')
      : declared;
    return fn && isFunction(fn) ? fn : undefined;
  }

  #wasTraced(key: t.Node | Binding, depth: number): boolean {
    let depths = this.#traced.get(key) ?? new Set();
    this.#traced.set(key, depths);
    return depths.size === depths.add(depth).size;
  }
}

// How far inside a value the names of a pattern reach: 0 for a plain name.
function patternDepth(node: t.Node): number {
  if (node.type === 'AssignmentPattern') {
    return patternDepth(node.left);
  }
  return node.type === 'ObjectPattern' || node.type === 'ArrayPattern' ? 1 : 0;
}

// The object and name of a method call whose name is written out.
function calledMethod(
  path: NodePath,
): { object: NodePath; name: string } | undefined {
  let callee = child(path, 'callee');
  let node = callee.node;
  if (
    node.type !== 'MemberExpression' &&
    node.type !== 'OptionalMemberExpression'
  ) {
    return undefined;
  }
  let { property, computed } = node;
  let name =
    property.type === 'Identifier' && !computed
      ? property.name
      : property.type === 'StringLiteral'
        ? property.value
        : undefined;
  return name === undefined
    ? undefined
    : { object: child(callee, 'object'), name };
}

function isGlobal(path: NodePath, name: string): boolean {
  return path.isIdentifier({ name }) && !path.scope.hasBinding(name, true);
}

function isFunction(path: NodePath): boolean {
  return (
    path.isFunctionDeclaration() ||
    path.isFunctionExpression() ||
    path.isArrowFunctionExpression()
  );
}

function isWrapper(node: t.Node): boolean {
  return unwrap(node) !== node;
}

function child(path: NodePath, key: string): NodePath {
  return path.get(key) as NodePath;
}

function children(path: NodePath, key: string): NodePath[] {
  return path.get(key) as unknown as NodePath[];
}
