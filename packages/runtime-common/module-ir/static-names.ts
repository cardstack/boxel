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
        path.parentPath.isExportSpecifier()
      ) {
        return;
      }
      let name = platform.functionOf(path.node);
      if (
        name &&
        path.scope.getBinding(path.node.name)?.kind === 'module' &&
        !isStaticUse(path.node, path.parent, name)
      ) {
        report(path.node);
      }
    },
    MemberExpression(path) {
      let { object, property, computed } = path.node;
      if (
        object.type !== 'Identifier' ||
        inTypePosition(path) ||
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
      if (name && !isStaticUse(path.node, path.parent, name)) {
        report(path.node);
      }
    },
  });
}

// `@field` and `@operation` applied directly; a field function, `enumField`,
// `markDefinition` or `bxl` (and its string-form aliases, reported as such
// where they are read) called directly; `bxl`, `fx` and `jq` as tags; and
// `bxl.with`.
function isStaticUse(node: t.Node, parent: t.Node, name: PlatformName) {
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
        parent.property.name === 'with'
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
]);

function inTypePosition(path: NodePath): boolean {
  return Boolean(
    path.findParent(
      (p) => p.node.type.startsWith('TS') && !TS_VALUE_NODES.has(p.node.type),
    ),
  );
}
