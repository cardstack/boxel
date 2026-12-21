import _traverse, { type NodePath } from '@babel/traverse';
import type * as t from '@babel/types';

import type { PlatformName, PlatformNames } from './platform-names.ts';

// Babel's traverse is a CommonJS module, whose default export arrives wrapped
// under some loaders.
type Traverse = (typeof import('@babel/traverse'))['default'];
const traverse = ((_traverse as unknown as { default?: Traverse }).default ??
  _traverse) as unknown as Traverse;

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
  file: t.File,
  platform: PlatformNames,
  report: (node: t.Node) => void,
) {
  traverse(file, {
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
      return (
        parent.callee === node &&
        ((name.module === 'card-api' &&
          (FIELD_FUNCTIONS as readonly string[]).includes(fn)) ||
          name.module === 'enum' ||
          name.module === 'mark-definition' ||
          (name.module === 'bxl' && fn !== 'fx' && fn !== 'jq'))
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
