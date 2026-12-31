import type * as t from '@babel/types';

import type { PlatformNames } from './platform-names.ts';
import type { JsonLike, Ref, Span, Unread, UnreadReason } from './types.ts';

// What the member-level readers need from the module reader.
export interface ReaderContext {
  platform: PlatformNames;
  // An identifier bound to an import or to a class in this module, or
  // `ns.Name` on a namespace import; undefined for any other expression.
  refOf(node: t.Node): Ref | undefined;
  // An identifier bound to an exported BXL helper declared above the code
  // being read; undefined for any other expression.
  localHelper(node: t.Node): Ref | undefined;
  // Records an `unread` marker for `node` and returns it, to be placed in the
  // IR as well when the form has a slot for it.
  marker(reason: UnreadReason, node: t.Node): Unread;
  // Each module-level `const`'s initializer and where its declaration ends,
  // by name.
  consts: Map<string, { init: t.Expression; end: number }>;
  // The node that changes the object a module-level `const` holds, if the
  // module has one. `value` is what the parser reads of the object.
  changeTo(name: string, value: JsonLike): t.Node | undefined;
  // An `enumField(…)` call, alone or inside `markDefinition(…)`, written as a
  // field's type: recorded as a class private to the module under `local`,
  // and referenced by it. Undefined, and nothing recorded, for any other
  // expression.
  inlineDefinition(node: t.Node, local: string): Ref | undefined;
  // Whether the module is served by the base realm, where the serialization
  // hooks may be overridden (ADR 065).
  inBaseRealm: boolean;
}

export function spanOf(node: t.Node): Span {
  return { start: node.start!, end: node.end! };
}

// Type-only wrappers say nothing about the value.
export function unwrap(node: t.Node): t.Node {
  while (
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion' ||
    // `Base<T>`, which a class's `extends` is when a line break follows it.
    node.type === 'TSInstantiationExpression' ||
    node.type === 'ParenthesizedExpression'
  ) {
    node = node.expression;
  }
  return node;
}

export function keyName(key: t.Node): string | undefined {
  if (key.type === 'Identifier') {
    return key.name;
  }
  if (key.type === 'StringLiteral') {
    return key.value;
  }
  return undefined;
}

// The name of an object or class member's key: an identifier or a string,
// written plainly or as a computed string literal.
export function memberName(member: {
  key: t.Node;
  computed?: boolean;
}): string | undefined {
  if (member.computed) {
    return member.key.type === 'StringLiteral' ? member.key.value : undefined;
  }
  return keyName(member.key);
}

// A string literal, or a template literal with no substitutions.
export function stringValue(node: t.Node): string | undefined {
  let value = unwrap(node);
  if (value.type === 'StringLiteral') {
    return value.value;
  }
  if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
    return value.quasis[0].value.cooked ?? value.quasis[0].value.raw;
  }
  return undefined;
}

// The text of a tagged literal as written, so BXL's own `\(…)` and every other
// escape are kept verbatim.
export function rawText(literal: t.TemplateLiteral): string {
  return literal.quasis.map((q) => q.value.raw).join('');
}
