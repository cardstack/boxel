import { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import type { PlatformName, PlatformNames } from './platform-names.ts';

// A scope error Babel raises while it tracks bindings, such as a duplicate
// declaration. The compiler refuses such a module too, so it is a parse error.
export class ScopeError extends Error {
  node: t.Node;
  constructor(message: string, node: t.Node) {
    super(message);
    this.node = node;
  }
}

// The module's program as a path with its scope tracked. Babel builds a scope
// error through the path's hub, and a bare file has none, so one is given
// here. Throws a ScopeError when the bindings don't hold together.
export function programPath(file: t.File): NodePath<t.Program> {
  let hub = {
    buildError: (node: t.Node, message: string) =>
      new ScopeError(message, node),
    getCode: () => undefined,
    getScope: () => undefined,
    addHelper: () => {
      throw new Error('the module IR parser adds no helpers');
    },
  };
  return (
    NodePath as unknown as {
      get(options: object): NodePath<t.Program>;
    }
  )
    .get({
      hub,
      parentPath: null,
      parent: file,
      container: file,
      key: 'program',
    })
    .setContext() as NodePath<t.Program>;
}

const FIELD_FUNCTIONS = [
  'contains',
  'containsMany',
  'linksTo',
  'linksToMany',
] as const;

// Every use of a platform function outside a static form (ADR 066 §1.3): one
// assigned to another binding, passed as an argument, wrapped in a function or
// reached through a computed member. Each is reported once, by `report`, with
// the node that uses it; the parser can't follow it, so a definition that
// depends on it is rejected. A use is found by the import binding it refers
// to, so a local of the same name that shadows the import is not one.
export function findNonStaticPlatformNames(
  program: NodePath<t.Program>,
  platform: PlatformNames,
  report: (node: t.Node) => void,
) {
  program.traverse({
    Identifier(path) {
      if (
        !path.isReferencedIdentifier() ||
        inTypePosition(path) ||
        isReexport(path) ||
        inIgnoredMember(path, platform) ||
        path.scope.getBinding(path.node.name)?.kind !== 'module'
      ) {
        return;
      }
      let name = platform.functionOf(path.node);
      if (name && !isStaticUse(path, name)) {
        report(path.node);
        return;
      }
      // A namespace of a platform module used as a value, other than to
      // reach a member of it, such as one destructured or passed along.
      if (
        platform.isPlatformNamespace(path.node.name) &&
        !(
          path.parentPath.isMemberExpression() &&
          (path.parent as t.MemberExpression).object === path.node
        )
      ) {
        report(path.node);
      }
    },
    MemberExpression(path) {
      let { object, property, computed } = path.node;
      if (
        object.type !== 'Identifier' ||
        inTypePosition(path) ||
        isReexport(path) ||
        inIgnoredMember(path, platform) ||
        path.scope.getBinding(object.name)?.kind !== 'module'
      ) {
        return;
      }
      if (computed) {
        // `ns['contains']`: a platform function, unless the key is a string
        // naming something else.
        if (
          platform.isPlatformNamespace(object.name) &&
          !(
            property.type === 'StringLiteral' &&
            !platform.functionOf({
              type: 'MemberExpression',
              object,
              property: { type: 'Identifier', name: property.value },
              computed: false,
            } as t.MemberExpression)
          )
        ) {
          report(path.node);
        }
        return;
      }
      let name = platform.functionOf(path.node);
      if (name && !isStaticUse(path, name)) {
        report(path.node);
      }
    },
  });
}

// `export { contains as c }` and `export default contains` re-export a
// platform name, which importers treat as ordinary code (ADR 066 §1.2).
function isReexport(path: NodePath): boolean {
  return (
    path.parentPath?.isExportSpecifier() === true ||
    path.parentPath?.isExportDefaultDeclaration() === true
  );
}

// Inside a class member that no index row depends on: a method, getter,
// static block, template or undecorated property (ADR 066 §1.6). Only
// `@field` and `@operation` members count.
function inIgnoredMember(path: NodePath, platform: PlatformNames): boolean {
  let member = path.findParent((p) => p.parentPath?.isClassBody() === true);
  if (!member) {
    return false;
  }
  // A name in the member's own decorators decides whether it is read at all.
  if (path.findParent((p) => p.isDecorator())?.parentPath === member) {
    return false;
  }
  let decorators =
    'decorators' in member.node
      ? ((member.node.decorators as t.Decorator[] | null | undefined) ?? [])
      : [];
  return !decorators.some(
    (d) =>
      platform.is(d.expression, 'card-api', 'field') ||
      platform.is(d.expression, 'operations', 'operation'),
  );
}

// `@field` and `@operation` applied directly; a field function, `enumField`,
// `markDefinition` or `bxl` (and its string-form aliases, reported as such
// where they are read) called directly; `bxl`, `fx` and `jq` as tags; and
// `bxl.with`.
function isStaticUse(path: NodePath, name: PlatformName) {
  let node = path.node;
  let parent = path.parent!;
  let fn = name.name;
  switch (parent.type) {
    case 'Decorator':
      return fn === 'field' || fn === 'operation';
    case 'CallExpression':
      if (parent.callee !== node) {
        return false;
      }
      // A field function or `enumField` is called where the parser reads it:
      // in a class body or at module level, never wrapped in a function.
      if (
        (name.module === 'card-api' &&
          (FIELD_FUNCTIONS as readonly string[]).includes(fn)) ||
        name.module === 'enum'
      ) {
        let scope = path.findParent((p) => p.isFunction() || p.isClassBody());
        return !scope || scope.isClassBody();
      }
      return (
        name.module === 'mark-definition' ||
        (name.module === 'bxl' && fn !== 'fx' && fn !== 'jq')
      );
    case 'TaggedTemplateExpression':
      return (
        parent.tag === node &&
        name.module === 'bxl' &&
        (fn === 'bxl' || fn === 'fx' || fn === 'jq')
      );
    case 'MemberExpression':
      return (
        parent.object === node &&
        !parent.computed &&
        fn === 'bxl' &&
        parent.property.type === 'Identifier' &&
        parent.property.name === 'with' &&
        // and `bxl.with` itself called
        path.parentPath!.parentPath?.isCallExpression() === true &&
        (path.parentPath!.parent as t.CallExpression).callee === parent
      );
    default:
      return false;
  }
}

// TypeScript's expression wrappers hold a value; every other TS node is a
// type, where a name says nothing about the value.
const TS_VALUE_NODES = new Set([
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
  'TSParameterProperty',
  'TSExportAssignment',
  'TSEnumDeclaration',
  'TSEnumMember',
  'TSModuleDeclaration',
  'TSModuleBlock',
]);

function inTypePosition(path: NodePath): boolean {
  return Boolean(
    path.findParent(
      (p) => p.node.type.startsWith('TS') && !TS_VALUE_NODES.has(p.node.type),
    ),
  );
}
