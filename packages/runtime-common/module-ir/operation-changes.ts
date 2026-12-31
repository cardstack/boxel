import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import { namesRealmModule } from '../realm-prefixes.ts';
import { keyName, stringValue, unwrap } from './syntax.ts';
import type {
  ClassIR,
  JsonLike,
  ModuleIR,
  OperationIR,
  Ref,
  Unread,
} from './types.ts';

// Finds the code that changes an `@operation` declaration outside the
// declaration itself, such as `static { this.rename.nonGrantable = true; }`, or
// `Object.assign(Pet.rename, { … })` after the class. The browser runs that code
// before it reads the operation, so what the declaration says isn't what the
// browser gets.
//
// The browser keeps the object the declaration made, so only a change inside
// that object counts: `Pet.rename = { … }` leaves the operation as declared.
//
// Followed are the class's name, declared here or imported, `this` and `super`
// in its static members, and any variable set to the class, the operation or a part of it. Not followed
// are one put in an array or an object, or handed to a function: cards pass an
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

// Told of each change to an operation this module declares.
type ReportDeclared = (operation: OperationIR, change: t.Node) => void;

// Told of each change to a static of the class `through` names, in another
// module, which may be an operation there. `name` is undefined when the parser
// can't read it.
type ReportInherited = (
  through: Ref,
  name: string | undefined,
  change: t.Node,
) => void;

// One node can change several operations, as `Pet[name].label = ''` may.
export function findOperationChanges(
  program: NodePath<t.Program>,
  { classes, imports }: Pick<ModuleIR, 'classes' | 'imports'>,
  declared: ReportDeclared,
  inherited: ReportInherited,
) {
  if (classes.length === 0) {
    return;
  }
  let byName = new Map(classes.map((cls) => [cls.local, cls]));
  let bodies = classBodies(program);
  // The first change to an operation is enough to reject it.
  let change = (operation: OperationIR, node: t.Node) => {
    if (!isUnread(operation.declaration)) {
      declared(operation, node);
    }
  };

  // What a static of `cls` is, or of its parent for `super`, if it may be an
  // operation.
  let staticOf = (
    cls: ClassIR,
    ofParent: boolean,
    name: string | undefined,
  ): Held[] => {
    let chain: ClassIR[] = [];
    let through: Ref | undefined;
    let at: ClassIR | undefined = cls;
    // A class can't have more ancestors than the module has classes, unless
    // they extend each other.
    for (let i = 0; at && i <= classes.length; i++) {
      if (i > 0 || !ofParent) {
        let operation = at.operations.find((o) => o.name === name);
        if (operation) {
          let { declaration } = operation;
          return isUnread(declaration)
            ? []
            : [
                {
                  owner: operation,
                  value: declaration,
                  changed: (node) => change(operation, node),
                },
              ];
        }
        chain.push(at);
      }
      let next: ClassIR['extends'] = at.extends;
      if (next.kind === 'import' || next.kind === 'namespace') {
        through = next;
      }
      at = next.kind === 'local' ? byName.get(next.name) : undefined;
    }
    // One value stands for every operation a name the parser can't read may be,
    // so that many such uses of a class with many operations stay cheap.
    return [
      {
        owner: name ?? UNKNOWN,
        value: UNKNOWN,
        changed: (node) => {
          if (name === undefined) {
            for (let { operations } of chain) {
              operations.forEach((operation) => change(operation, node));
            }
          }
          if (through) {
            inherited(through, name, node);
          }
        },
      },
    ];
  };

  for (let cls of classes) {
    let held = (ofParent: boolean): Held => ({
      owner: cls,
      staticOf: (name) => staticOf(cls, ofParent, name),
    });
    let body = bodies.get(cls.local);
    follow([
      ...referencesTo(program, cls.local).map((path) => ({
        path,
        held: held(false),
      })),
      ...(body ? staticSelves(body) : []).map((path) => ({
        path,
        held: held(path.isSuper()),
      })),
    ]);
  }

  for (let { local, specifier, imported } of imports) {
    if (!namesRealmModule(specifier)) {
      continue;
    }
    let importedClass = (through: Ref, owner: string): Held => ({
      owner,
      staticOf: (name) => [
        {
          owner: `${owner}.${name ?? '*'}`,
          value: UNKNOWN,
          changed: (node) => inherited(through, name, node),
        },
      ],
    });
    let held: Held =
      imported === '*'
        ? {
            owner: local,
            staticOf: (member) =>
              member === undefined
                ? []
                : [
                    importedClass(
                      { kind: 'namespace', specifier, member },
                      `${local}.${member}`,
                    ),
                  ],
          }
        : importedClass({ kind: 'import', specifier, imported }, local);
    follow(referencesTo(program, local).map((path) => ({ path, held })));
  }
}

// The node that changes the object a module-level `const` holds, if any does.
// `value` is what the parser reads of the object.
export function changeToConst(
  program: NodePath<t.Program>,
  name: string,
  value: JsonLike,
): t.Node | undefined {
  let change: t.Node | undefined;
  let held: Held = {
    owner: name,
    value,
    changed: (node) => (change ??= node),
  };
  follow(referencesTo(program, name).map((path) => ({ path, held })));
  return change;
}

// What an expression evaluates to: a class, or an object in a declaration.
// `owner` is the class, or whose declaration it is.
type Held =
  | { owner: unknown; staticOf(name: string | undefined): Held[] }
  | { owner: unknown; value: Value; changed(node: t.Node): unknown };

interface Use {
  path: NodePath;
  held: Held;
  // Whether it is reached as a member of an object in the declaration, so that
  // setting it changes that object.
  isMember?: boolean;
}

// Follows each value from where it is used to every variable it is put in, and
// reports the code that changes it. A queue, since a module can pass a value
// through more variables than the stack has room for.
function follow(uses: Use[]) {
  let seen = new Map<t.Node, Set<unknown>>();
  for (let { path: start, held, isMember } of uses) {
    let owners = seen.get(start.node) ?? new Set();
    if (owners.has(held.owner)) {
      continue;
    }
    seen.set(start.node, owners.add(held.owner));

    let path = outermost(start);
    let parent = path.parentPath;
    if (!parent) {
      continue;
    }
    if (isMemberOf(parent, path)) {
      let { property, computed } = parent.node;
      if (property.type === 'PrivateName') {
        continue;
      }
      let key = keyOf({ key: property, computed });
      let called = outermost(parent);
      if (
        'value' in held &&
        key !== undefined &&
        ARRAY_CHANGERS.has(key) &&
        called.key === 'callee' &&
        isMutable(held.value)
      ) {
        held.changed(called.parent);
        continue;
      }
      for (let member of membersOf(held, key)) {
        uses.push({ path: parent, held: member, isMember: 'value' in held });
      }
      continue;
    }
    if (isWritten(path, parent)) {
      if (isMember && 'value' in held) {
        held.changed(parent.node);
      }
      continue;
    }
    if ('value' in held) {
      if (!isMutable(held.value)) {
        continue;
      }
      if (isObjectChanger(path, parent)) {
        held.changed(parent.node);
        continue;
      }
    }
    if (parent.isVariableDeclarator()) {
      for (let use of usesOfPattern(parent.node.id, held, parent.scope)) {
        uses.push(use);
      }
    } else if (
      (parent.isAssignmentExpression() || parent.isAssignmentPattern()) &&
      path.key === 'right'
    ) {
      for (let use of usesOfPattern(parent.node.left, held, parent.scope)) {
        uses.push(use);
      }
      if (parent.isAssignmentExpression()) {
        uses.push({ path: parent, held });
      }
    } else if (
      parent.isLogicalExpression() ||
      (parent.isConditionalExpression() && path.key !== 'test') ||
      (parent.isSequenceExpression() &&
        path.key === parent.node.expressions.length - 1)
    ) {
      uses.push({ path: parent, held });
    }
  }
}

// The uses of each variable a pattern sets when it is given `held`.
function usesOfPattern(pattern: t.Node, held: Held, scope: Scope): Use[] {
  switch (pattern.type) {
    case 'Identifier':
      return (scope.getBinding(pattern.name)?.referencePaths ?? []).map(
        (path) => ({ path, held }),
      );
    case 'AssignmentPattern':
      return usesOfPattern(pattern.left, held, scope);
    case 'ObjectPattern':
      return pattern.properties.flatMap((property) =>
        property.type === 'ObjectProperty'
          ? membersOf(held, keyOf(property)).flatMap((member) =>
              usesOfPattern(property.value, member, scope),
            )
          : [],
      );
    case 'ArrayPattern':
      return pattern.elements.flatMap((element, i) =>
        element
          ? membersOf(held, String(i)).flatMap((member) =>
              usesOfPattern(element, member, scope),
            )
          : [],
      );
    default:
      return [];
  }
}

type Scope = NodePath['scope'];

function membersOf(held: Held, key: string | undefined): Held[] {
  if ('staticOf' in held) {
    return held.staticOf(key);
  }
  let { value } = held;
  if (!isMutable(value)) {
    return [];
  }
  let member: Value =
    value === UNKNOWN || key === undefined
      ? UNKNOWN
      : Object.hasOwn(value as object, key)
        ? (value as { [key: string]: JsonLike })[key]
        : undefined;
  return [{ ...held, value: member }];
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
    !(parent.isCallExpression() || parent.isOptionalCallExpression()) ||
    path.listKey !== 'arguments' ||
    path.key !== 0
  ) {
    return false;
  }
  let callee = unwrap(parent.node.callee);
  if (
    callee.type !== 'MemberExpression' &&
    callee.type !== 'OptionalMemberExpression'
  ) {
    return false;
  }
  let object = unwrap(callee.object);
  return (
    object.type === 'Identifier' &&
    (object.name === 'Object' || object.name === 'Reflect') &&
    OBJECT_CHANGERS.has(
      keyOf({ key: callee.property, computed: callee.computed }) ?? '',
    )
  );
}

function referencesTo(program: NodePath<t.Program>, name: string): NodePath[] {
  return program.scope.getBinding(name)?.referencePaths ?? [];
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

// Whether a value is an object that belongs to the declaration. A class it names
// doesn't.
function isMutable(value: Value): boolean {
  return (
    value === UNKNOWN ||
    (typeof value === 'object' && value !== null && !isClassRef(value))
  );
}

// `{ $def: Ref }`, which the parser puts in place of a class.
function isClassRef(value: JsonLike): boolean {
  let ref = (value as { $def?: JsonLike }).$def;
  return typeof ref === 'object' && ref !== null && 'kind' in ref;
}

function isUnread(value: JsonLike | Unread): value is Unread {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'unread'
  );
}
