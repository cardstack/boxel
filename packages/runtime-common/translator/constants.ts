import type { NodePath, Scope } from '@babel/traverse';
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
// Arithmetic on numbers, such as `24 * 60 * 60`, is a literal when it gives a
// finite number.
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
    case 'BinaryExpression': {
      let left = literalValue(node.left);
      let right = literalValue(node.right);
      let compute = ARITHMETIC[node.operator];
      if (!compute || typeof left !== 'number' || typeof right !== 'number') {
        return undefined;
      }
      let value = compute(left, right);
      return Number.isFinite(value) ? value : undefined;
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

const ARITHMETIC: Partial<
  Record<t.BinaryExpression['operator'], (a: number, b: number) => number>
> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '%': (a, b) => a % b,
};

// The array methods that change nothing and don't return the array itself,
// with what their result can hold: the array's items in a new array, one item,
// the items' own items, or neither. `reduce` is left out, since its accumulator
// can be an item.
// `find` and the others in `CALLBACK_METHODS` call their argument with an item.
const READING_METHODS: Record<string, 'items' | 'item' | 'flat' | 'neither'> = {
  at: 'item',
  every: 'neither',
  filter: 'items',
  find: 'item',
  findIndex: 'neither',
  flat: 'flat',
  flatMap: 'neither',
  forEach: 'neither',
  includes: 'neither',
  indexOf: 'neither',
  join: 'neither',
  map: 'neither',
  slice: 'items',
  some: 'neither',
};

const CALLBACK_METHODS = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'map',
  'some',
]);

const TEMPLATE_NAMES = 'template-names';

// Records every word in a module's templates, which Babel doesn't read. A
// template can pass a table to a component or a function that changes it.
export function setTemplateNames(program: Scope, templates: string[]): void {
  program.setData(
    TEMPLATE_NAMES,
    new Set(
      templates.flatMap(
        (template) => template.match(/[\p{ID_Continue}$]+/gu) ?? [],
      ),
    ),
  );
}

export function isInTemplate(scope: Scope, name: string): boolean {
  return !!scope.getData(TEMPLATE_NAMES)?.has(name);
}

// Whether a module only reads the table `value` at `path`, a place that names
// it. The modules that import an exported table are checked in turn.
export function isTableOnlyRead(path: NodePath, value: ConstantValue): boolean {
  return (
    path.isExportDeclaration() ||
    !!path.parentPath?.isExportSpecifier() ||
    !!path.parentPath?.isExportDefaultDeclaration() ||
    isOnlyRead(path, [value])
  );
}

// Whether nothing done with the value of `path` can change it or keep it
// where other code could, when that value is one of `among`. Only the uses
// listed here are known to be reads, so any other gives false. A primitive
// can't be changed, so what is done with one doesn't matter.
function isOnlyRead(path: NodePath, among: ConstantValue[]): boolean {
  let values = among.filter((value) => !isScalar(value));
  if (values.length === 0) {
    return true;
  }
  let parent = path.parentPath!;
  let node = parent.node;
  if (unwrap(node) !== node) {
    return isOnlyRead(parent, values);
  }
  if (parent.isTSType() || parent.isTSEntityName()) {
    return true;
  }
  switch (node.type) {
    case 'BinaryExpression':
    case 'ExpressionStatement':
    case 'ForInStatement':
    case 'IfStatement':
    case 'SwitchCase':
    case 'SwitchStatement':
    case 'UnaryExpression':
      return true;
    case 'TemplateLiteral':
      return !parent.parentPath!.isTaggedTemplateExpression();
    case 'ConditionalExpression':
      return path.key === 'test' || isOnlyRead(parent, values);
    case 'LogicalExpression':
      return isOnlyRead(parent, values);
    case 'SpreadElement':
      return propertiesOf(values).every(isScalar);
    case 'VariableDeclarator':
      return isBindingOnlyRead(parent.get('id') as NodePath, values);
    case 'ForOfStatement': {
      let left = parent.get('left') as NodePath;
      return (
        left.isVariableDeclaration() &&
        isBindingOnlyRead(
          left.get('declarations.0.id') as NodePath,
          propertiesOf(values),
        )
      );
    }
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      return path.key === 'property' || isMemberOnlyRead(parent, values);
    case 'CallExpression':
    case 'OptionalCallExpression':
      return isArgumentOnlyRead(parent, values);
    default:
      return false;
  }
}

// A property read from one of `values`, or a method called on it.
function isMemberOnlyRead(member: NodePath, values: ConstantValue[]): boolean {
  let { property, computed } = member.node as t.MemberExpression;
  let key =
    !computed && property.type === 'Identifier'
      ? property.name
      : property.type === 'StringLiteral' || property.type === 'NumericLiteral'
        ? property.value
        : undefined;
  let outer = member;
  while (unwrap(outer.parent) !== outer.parent) {
    outer = outer.parentPath!;
  }
  let use = outer.parentPath!;
  if (
    (use.isCallExpression() || use.isOptionalCallExpression()) &&
    outer.key === 'callee'
  ) {
    return typeof key === 'string' && isMethodOnlyRead(use, key, values);
  }
  if (
    use.isUpdateExpression() ||
    use.isUnaryExpression({ operator: 'delete' }) ||
    use.isPattern() ||
    use.isRestElement() ||
    (use.isObjectProperty() && use.parentPath.isObjectPattern()) ||
    ((use.isAssignmentExpression() || use.isForXStatement()) &&
      outer.key === 'left')
  ) {
    return false;
  }
  // What a prototype holds is shared by every value of its kind.
  if (key !== undefined && values.some((value) => inherits(value, key))) {
    return false;
  }
  return isOnlyRead(member, propertiesOf(values, key));
}

function isMethodOnlyRead(
  call: NodePath,
  method: string,
  values: ConstantValue[],
): boolean {
  if (!Object.hasOwn(READING_METHODS, method) || !values.every(Array.isArray)) {
    return false;
  }
  let items = propertiesOf(values);
  if (CALLBACK_METHODS.has(method)) {
    let callback = (call.get('arguments') as NodePath[])[0];
    if (callback?.isArrowFunctionExpression()) {
      // The third parameter is the array itself.
      let [item, ...rest] = callback.get('params');
      if (
        rest.length > 1 ||
        [item, ...rest].some((param) => param?.isRestElement()) ||
        (item && !isBindingOnlyRead(item, items))
      ) {
        return false;
      }
    } else if (!callback || !isConversion(callback)) {
      return false;
    }
  }
  switch (READING_METHODS[method]) {
    case 'items':
      return isOnlyRead(call, values);
    case 'item':
      return isOnlyRead(call, items);
    case 'flat':
      return (
        (call.node as t.CallExpression).arguments.length === 0 &&
        isOnlyRead(
          call,
          values.map((value) => (value as ConstantValue[]).flat()),
        )
      );
    default:
      return true;
  }
}

// `values` given to a function of JavaScript's own.
function isArgumentOnlyRead(call: NodePath, values: ConstantValue[]): boolean {
  let callee = call.get('callee') as NodePath;
  if (isConversion(callee)) {
    return true;
  }
  if (!callee.isMemberExpression({ computed: false })) {
    return false;
  }
  let object = callee.get('object') as NodePath;
  let { name } = callee.node.property as t.Identifier;
  if (isGlobal(object, 'Object')) {
    let list =
      name === 'values'
        ? Object.values
        : name === 'entries'
          ? Object.entries
          : undefined;
    return (
      name === 'keys' ||
      (!!list &&
        isOnlyRead(
          call,
          values.map((value) => list(Object(value))),
        ))
    );
  }
  let [, replacer] = call.get('arguments') as NodePath[];
  return (
    (isGlobal(object, 'JSON') &&
      name === 'stringify' &&
      // A function here is given every object the table holds.
      (!replacer || replacer.isNullLiteral())) ||
    (isGlobal(object, 'Array') && name === 'isArray')
  );
}

// Whether the names `pattern` gives `values`, or what they hold, are only
// read.
function isBindingOnlyRead(
  pattern: NodePath,
  values: ConstantValue[],
): boolean {
  if (values.every(isScalar)) {
    return true;
  }
  if (pattern.isIdentifier()) {
    let binding = pattern.scope.getBinding(pattern.node.name);
    // Following a name only forward ends when two are defined by each other.
    let { end } = pattern.parentPath.isVariableDeclarator()
      ? pattern.parent
      : pattern.node;
    return (
      !!binding?.constant &&
      !isInTemplate(pattern.scope, pattern.node.name) &&
      binding.referencePaths.every(
        (path) => path.node.start! >= end! && isOnlyRead(path, values),
      )
    );
  }
  if (pattern.isArrayPattern()) {
    return (pattern.get('elements') as NodePath[]).every(
      (element, index) =>
        !element.node ||
        isBindingOnlyRead(element, propertiesOf(values, index)),
    );
  }
  return (
    pattern.isObjectPattern() &&
    pattern.get('properties').every((property) => {
      if (!property.isObjectProperty({ computed: false })) {
        return false;
      }
      let { key } = property.node;
      return (
        key.type === 'Identifier' &&
        !values.some((value) => inherits(value, key.name)) &&
        isBindingOnlyRead(
          property.get('value') as NodePath,
          propertiesOf(values, key.name),
        )
      );
    })
  );
}

function isConversion(callee: NodePath): boolean {
  return ['Boolean', 'Number', 'String'].some((name) => isGlobal(callee, name));
}

function isGlobal(path: NodePath, name: string): boolean {
  return path.isIdentifier({ name }) && !path.scope.hasBinding(name, true);
}

export function isScalar(
  value: ConstantValue | undefined,
): value is string | number | boolean | null {
  return value !== undefined && (value === null || typeof value !== 'object');
}

// What `values` hold at `key`, or at any key, themselves rather than through
// a prototype.
export function propertiesOf(
  values: ConstantValue[],
  key?: string | number,
): ConstantValue[] {
  return values
    .filter((value) => value !== null)
    .flatMap((value) => {
      let held = Object(value);
      return key === undefined
        ? Object.getOwnPropertyNames(held).map((name) => held[name])
        : Object.hasOwn(held, key)
          ? [held[key]]
          : [];
    });
}

// Whether JavaScript finds `key`, such as `toString`, on the prototype of
// `value` rather than on `value` itself.
export function inherits(value: ConstantValue, key: string | number): boolean {
  return (
    value !== null && key in Object(value) && !Object.hasOwn(Object(value), key)
  );
}
