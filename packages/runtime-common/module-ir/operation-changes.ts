import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { keyName, stringValue } from './syntax.ts';
import type { ClassIR, JsonLike, OperationIR, Unread } from './types.ts';

// Finds the code that changes an `@operation` declaration outside the
// declaration itself, such as `static { this.rename.nonGrantable = true; }`, or
// `Object.assign(Pet.rename, { … })` after the class. The browser runs that code
// before it reads the operation, so what the declaration says isn't what the
// browser gets.
//
// The browser keeps the object the declaration made, so only a change inside
// that object counts: `Pet.rename = { … }` leaves the operation as declared.
//
// Followed are the class's name, `this` and `super` in its static members, and
// any variable set to the class, the operation or a part of it. Code in another
// module isn't, nor is a function that is handed one of these: cards pass an
// operation to a function to derive another from it.

// A value the declaration doesn't settle.
const UNKNOWN = Symbol('unknown');
type Value = JsonLike | undefined | typeof UNKNOWN;

const OBJECT_CHANGERS = new Set([
  'assign',
  'defineProperties',
  'defineProperty',
  'deleteProperty',
  'set',
  'setPrototypeOf',
]);

const ARRAY_CHANGERS = new Set([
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

// Calls `report` with each operation that is changed and the node that changes
// it. One node can change several, as `Pet[name].label = ''` may.
export function findOperationChanges(
  program: NodePath<t.Program>,
  classes: ClassIR[],
  report: (operation: OperationIR, change: t.Node) => void,
) {
  if (!classes.some(({ operations }) => operations.length > 0)) {
    return;
  }
  // The first change to an operation is enough to reject it.
  let mark = (operation: OperationIR, change: t.Node) => {
    if (!isUnread(operation.declaration)) {
      report(operation, change);
    }
  };
  let byName = new Map(classes.map((cls) => [cls.local, cls]));
  let bodies = classBodies(program);
  for (let cls of classes) {
    let chain = [cls];
    for (;;) {
      let next = chain[chain.length - 1].extends;
      let parent = next.kind === 'local' ? byName.get(next.name) : undefined;
      if (!parent || chain.includes(parent)) {
        break;
      }
      chain.push(parent);
    }
    if (!chain.some(({ operations }) => operations.length > 0)) {
      continue;
    }
    for (let reference of referencesTo(program, cls.local)) {
      checkClassUse(reference, chain, mark);
    }
    let body = bodies.get(cls.local);
    if (body) {
      for (let use of staticSelves(body)) {
        checkClassUse(use, use.isSuper() ? chain.slice(1) : chain, mark);
      }
    }
  }
}

// The node that changes the object a module-level `const` holds, if any does.
export function changeToConst(
  program: NodePath<t.Program>,
  name: string,
): t.Node | undefined {
  for (let reference of program.scope.getBinding(name)?.referencePaths ?? []) {
    let change = changeThrough(reference, UNKNOWN);
    if (change) {
      return change;
    }
  }
  return undefined;
}

function checkClassUse(
  use: NodePath,
  chain: ClassIR[],
  report: (operation: OperationIR, change: t.Node) => void,
) {
  let operations = chain.flatMap((c) => c.operations);
  let check = (name: string | undefined, reached: NodePath) => {
    if (name === undefined) {
      // Any of the operations, when what is reached is changed.
      let change = changeThrough(reached, UNKNOWN);
      if (change) {
        operations.forEach((operation) => report(operation, change));
      }
      return;
    }
    let operation = operations.find((o) => o.name === name);
    let change =
      operation &&
      !isUnread(operation.declaration) &&
      changeThrough(reached, operation.declaration);
    if (change) {
      report(operation!, change);
    }
  };
  let at = outermost(use);
  let parent = at.parentPath;
  if (parent?.isVariableDeclarator()) {
    // `const { rename } = Pet`. `referencesTo` follows `const Alias = Pet`.
    for (let { key, references } of variablesOf(parent)) {
      if (key !== undefined) {
        references.forEach((reference) => check(key, reference));
      }
    }
  } else if (
    isMemberOf(parent, at) &&
    parent.node.property.type !== 'PrivateName'
  ) {
    let { property, computed } = parent.node;
    check(keyOf({ key: property, computed }), parent);
  }
}

// The node that changes the object `start` evaluates to, or something inside
// it, there or through a variable set to it. `value` is what the declaration
// makes of that object. `seen` stops variables set to each other.
function changeThrough(
  start: NodePath,
  value: Value,
  seen = new Set<t.Node>(),
): t.Node | undefined {
  if (seen.has(start.node)) {
    return undefined;
  }
  seen.add(start.node);
  let path = outermost(start);
  let inside = false;
  let holder: Value = undefined;
  let key: string | undefined;
  for (
    let parent = path.parentPath;
    isMemberOf(parent, path);
    parent = path.parentPath
  ) {
    let { property, computed } = parent.node;
    key = keyOf({ key: property, computed });
    holder = value;
    value = memberOf(value, key);
    inside = true;
    path = outermost(parent);
  }
  let parent = path.parentPath;
  if (!parent) {
    return undefined;
  }
  if (isWritten(path, parent)) {
    return inside ? parent.node : undefined;
  }
  if (
    (parent.isCallExpression() || parent.isOptionalCallExpression()) &&
    path.key === 'callee'
  ) {
    return key !== undefined && ARRAY_CHANGERS.has(key) && isMutable(holder)
      ? parent.node
      : undefined;
  }
  if (!isMutable(value)) {
    return undefined;
  }
  if (isObjectChanger(path, parent)) {
    return parent.node;
  }
  if (parent.isVariableDeclarator()) {
    for (let { key, references } of variablesOf(parent)) {
      let held = key === undefined ? value : memberOf(value, key);
      for (let reference of references) {
        let change = changeThrough(reference, held, seen);
        if (change) {
          return change;
        }
      }
    }
  }
  return undefined;
}

// The variables a declarator sets, each with the references to it, and the key
// it takes when the declarator destructures an object.
function variablesOf(
  declarator: NodePath<t.VariableDeclarator>,
): { key?: string; references: NodePath[] }[] {
  let { id } = declarator.node;
  let referencesOf = (name: string) =>
    declarator.scope.getBinding(name)?.referencePaths ?? [];
  if (id.type === 'Identifier') {
    return [{ references: referencesOf(id.name) }];
  }
  if (id.type !== 'ObjectPattern') {
    return [];
  }
  return id.properties.flatMap((property) => {
    let key = property.type === 'ObjectProperty' ? keyOf(property) : undefined;
    return key !== undefined &&
      property.type === 'ObjectProperty' &&
      property.value.type === 'Identifier'
      ? [{ key, references: referencesOf(property.value.name) }]
      : [];
  });
}

function isWritten(path: NodePath, parent: NodePath): boolean {
  return (
    ((parent.isAssignmentExpression() ||
      parent.isAssignmentPattern() ||
      parent.isForXStatement()) &&
      path.key === 'left') ||
    parent.isUpdateExpression() ||
    (parent.isUnaryExpression() && parent.node.operator === 'delete') ||
    parent.isArrayPattern() ||
    parent.isRestElement() ||
    (parent.isObjectProperty() &&
      path.key === 'value' &&
      parent.parentPath.isObjectPattern())
  );
}

// `Object.assign(object, …)`, `Reflect.set(object, …)` and the like.
function isObjectChanger(path: NodePath, parent: NodePath): boolean {
  if (
    !parent.isCallExpression() ||
    path.listKey !== 'arguments' ||
    path.key !== 0
  ) {
    return false;
  }
  let { callee } = parent.node;
  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'Object' || callee.object.name === 'Reflect') &&
    OBJECT_CHANGERS.has(
      keyOf({ key: callee.property, computed: callee.computed }) ?? '',
    )
  );
}

// The references to a module-level class, and to each variable set to it.
function referencesTo(program: NodePath<t.Program>, name: string): NodePath[] {
  let found = new Set(program.scope.getBinding(name)?.referencePaths);
  for (let reference of found) {
    let declarator = outermost(reference).parentPath;
    if (declarator?.isVariableDeclarator()) {
      for (let { key, references } of variablesOf(declarator)) {
        if (key === undefined) {
          references.forEach((r) => found.add(r));
        }
      }
    }
  }
  return [...found];
}

// The module's class declarations, by the name the IR gives each.
function classBodies(
  program: NodePath<t.Program>,
): Map<string, NodePath<t.ClassBody>> {
  let bodies = new Map<string, NodePath<t.ClassBody>>();
  for (let statement of program.get('body')) {
    let declaration: NodePath =
      statement.isExportNamedDeclaration() ||
      statement.isExportDefaultDeclaration()
        ? (statement.get('declaration') as NodePath)
        : statement;
    if (declaration.isClassDeclaration()) {
      bodies.set(
        declaration.node.id?.name ?? 'default',
        declaration.get('body'),
      );
    }
  }
  return bodies;
}

// Each `this` that is the class itself, and each `super` that is its parent.
function staticSelves(body: NodePath<t.ClassBody>): NodePath[] {
  let selves: NodePath[] = [];
  for (let member of body.get('body') as NodePath[]) {
    if (
      !member.isStaticBlock() &&
      !('static' in member.node && member.node.static)
    ) {
      continue;
    }
    member.traverse({
      ThisExpression(path) {
        selves.push(path);
      },
      Super(path) {
        selves.push(path);
      },
      Function(path) {
        if (!path.isArrowFunctionExpression()) {
          path.skip();
        }
      },
      Class(path) {
        path.skip();
      },
    });
  }
  return selves;
}

// The path with the type-only wrappers and parentheses around it.
function outermost(path: NodePath): NodePath {
  while (
    path.parentPath?.isTSAsExpression() ||
    path.parentPath?.isTSSatisfiesExpression() ||
    path.parentPath?.isTSNonNullExpression() ||
    path.parentPath?.isTSTypeAssertion() ||
    path.parentPath?.isParenthesizedExpression()
  ) {
    path = path.parentPath;
  }
  return path;
}

function isMemberOf(
  parent: NodePath | null | undefined,
  object: NodePath,
): parent is NodePath<t.MemberExpression | t.OptionalMemberExpression> {
  return (
    object.key === 'object' &&
    (parent?.isMemberExpression() || parent?.isOptionalMemberExpression()) ===
      true
  );
}

function keyOf({
  key,
  computed,
}: {
  key: t.Node;
  computed?: boolean;
}): string | undefined {
  if (!computed) {
    return keyName(key);
  }
  return key.type === 'NumericLiteral' ? String(key.value) : stringValue(key);
}

function memberOf(value: Value, key: string | undefined): Value {
  if (value === UNKNOWN || (key === undefined && isMutable(value))) {
    return UNKNOWN;
  }
  return isMutable(value) && Object.hasOwn(value as object, key!)
    ? (value as { [key: string]: JsonLike })[key!]
    : undefined;
}

function isMutable(value: Value): boolean {
  return value === UNKNOWN || (typeof value === 'object' && value !== null);
}

function isUnread(value: JsonLike | Unread): value is Unread {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'unread'
  );
}
