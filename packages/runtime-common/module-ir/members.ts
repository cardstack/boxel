import type * as t from '@babel/types';

import { readComputeVia } from './formula.ts';
import { readIcon } from './icons.ts';
import { readOperationDeclaration } from './operation-declaration.ts';
import {
  memberName,
  spanOf,
  stringValue,
  unwrap,
  type ReaderContext,
} from './syntax.ts';
import type {
  ClassIR,
  FieldIR,
  JsonLike,
  OperationIR,
  Ref,
  Span,
  Unread,
} from './types.ts';

type Members = Pick<
  ClassIR,
  | 'icon'
  | 'captures'
  | 'fields'
  | 'operations'
  | 'unreadMembers'
  | 'otherMembers'
  | 'primitive'
  | 'serializerName'
  | 'overrides'
>;

const FIELD_CALLS = [
  'contains',
  'containsMany',
  'linksTo',
  'linksToMany',
] as const;
type FieldCall = (typeof FIELD_CALLS)[number];

const OVERRIDES = [
  'serialize',
  'deserialize',
  'queryableValue',
  'formatQuery',
] as const;
type Override = (typeof OVERRIDES)[number];

// A class body's members, as far as the index row depends on them: `@field`
// and `@operation` members, `static [primitive]`, `static [fieldSerializer]`,
// overrides of the serialization hooks, `static icon` and `static captures`.
// `static displayName` is read with the class header. Of methods, getters and
// plain properties only the name is read, and templates and other statics are
// ignored. `owner` is the class's local name, which names an `enumField(…)`
// written as a field's type.
export function readClassMembers(
  body: t.ClassBody,
  owner: string,
  ctx: ReaderContext,
): Members {
  let fields: FieldIR[] = [];
  let operations: OperationIR[] = [];
  let unreadMembers: { name: string; span: Span }[] = [];
  let otherMembers = new Set<string>();
  let overrides: Override[] = [];
  let icon: ClassIR['icon'];
  let captures: ClassIR['captures'];
  let primitive = false;
  let serializerName: string | Unread | undefined;

  for (let member of body.body) {
    if (member.type === 'StaticBlock') {
      for (let applied of compiledDecorators(member, ctx)) {
        ctx.marker('compiled-decorator', applied.call);
        unreadMembers.push({ name: applied.name, span: spanOf(member) });
      }
      continue;
    }
    if (
      member.type !== 'ClassProperty' &&
      member.type !== 'ClassMethod' &&
      member.type !== 'ClassAccessorProperty'
    ) {
      continue;
    }
    if ('declare' in member && member.declare) {
      continue;
    }
    let decorators = member.decorators ?? [];
    if (
      decorators.some((d) => ctx.platform.is(d.expression, 'card-api', 'field'))
    ) {
      let field = readField(member, owner, ctx);
      if (field) {
        putLast(fields, field);
      }
      continue;
    }
    if (
      decorators.some((d) =>
        ctx.platform.is(d.expression, 'operations', 'operation'),
      )
    ) {
      let operation = readOperation(member, ctx);
      if (operation) {
        putLast(operations, operation);
      }
      continue;
    }
    let lookalike = platformLookalike(decorators, ctx);
    if (lookalike) {
      ctx.marker('platform-name-not-imported', lookalike);
      let name = memberName(member);
      if (name !== undefined) {
        unreadMembers.push({ name, span: spanOf(member) });
      }
      continue;
    }
    if (!member.static) {
      let name = memberName(member);
      if (
        name !== undefined &&
        !(
          member.type === 'ClassMethod' &&
          (member.kind === 'set' || member.kind === 'constructor')
        )
      ) {
        otherMembers.add(name);
      }
      continue;
    }
    if (member.computed) {
      let symbol = ctx.platform.symbolOf(member.key);
      if (symbol === 'primitive') {
        primitive = true;
      } else if (symbol === 'fieldSerializer') {
        let value =
          member.type === 'ClassProperty' && member.value
            ? unwrap(member.value)
            : undefined;
        serializerName =
          (value?.type === 'StringLiteral' ? value.value : undefined) ??
          ctx.marker('non-literal-serializer', member);
      } else if (symbol && (OVERRIDES as readonly string[]).includes(symbol)) {
        if (!overrides.includes(symbol as Override)) {
          overrides.push(symbol as Override);
        }
        if (!ctx.inBaseRealm) {
          ctx.marker('serializer-override', member);
        }
      }
      continue;
    }
    let name = memberName(member);
    if (name === 'icon') {
      icon = readIcon(
        member.type === 'ClassProperty' ? member.value : undefined,
        member,
        ctx,
      );
    } else if (
      name === 'captures' &&
      // One with no value, as in `static captures?: Captures`, declares none.
      !(member.type === 'ClassProperty' && !member.value)
    ) {
      captures =
        (member.type === 'ClassProperty'
          ? capturesOf(member.value!)
          : undefined) ?? ctx.marker('non-literal-captures', member);
    }
  }

  return {
    ...(icon ? { icon } : {}),
    ...(captures ? { captures } : {}),
    fields,
    operations,
    ...(unreadMembers.length > 0 ? { unreadMembers } : {}),
    ...(otherMembers.size > 0 ? { otherMembers: [...otherMembers] } : {}),
    ...(primitive ? { primitive: true as const } : {}),
    ...(serializerName !== undefined ? { serializerName } : {}),
    overrides,
  };
}

// A decorator spelled `field` or `operation` that isn't the platform's. The
// browser runs such a member as a field or an operation when the name reaches
// the card API some way the parser doesn't follow, such as a realm module that
// re-exports it, so leaving it out would lose it without saying so. Only the
// decorator decides: `@tracked has = contains(…)` is never a field.
function platformLookalike(
  decorators: t.Decorator[],
  ctx: ReaderContext,
): t.Decorator | undefined {
  return decorators.find((d) => {
    let name = ctx.platform.spelledName(d.expression);
    return name === 'field' || name === 'operation';
  });
}

// The members a static block decorates with `field` or `operation` the way
// compiled output does: `static { dt7948.g(this.prototype, "name", [field],
// function () { return contains(StringField); }); }`. Source a realm stores
// already compiled runs in the browser with the fields, so each is reported
// rather than skipped.
function compiledDecorators(
  block: t.StaticBlock,
  ctx: ReaderContext,
): { name: string; call: t.CallExpression }[] {
  let found: { name: string; call: t.CallExpression }[] = [];
  for (let statement of block.body) {
    let call =
      statement.type === 'ExpressionStatement'
        ? unwrap(statement.expression)
        : undefined;
    if (
      call?.type !== 'CallExpression' ||
      call.callee.type !== 'MemberExpression' ||
      call.callee.computed ||
      call.callee.property.type !== 'Identifier' ||
      call.callee.property.name !== 'g'
    ) {
      continue;
    }
    let [, nameArg, decoratorsArg] = call.arguments;
    let name = nameArg ? stringValue(nameArg) : undefined;
    let decorators =
      decoratorsArg && unwrap(decoratorsArg).type === 'ArrayExpression'
        ? (unwrap(decoratorsArg) as t.ArrayExpression).elements
        : [];
    let decorates = decorators.some((d) => {
      if (!d || d.type === 'SpreadElement') {
        return false;
      }
      let spelled = ctx.platform.of(d)?.name ?? ctx.platform.spelledName(d);
      return spelled === 'field' || spelled === 'operation';
    });
    if (name !== undefined && decorates) {
      found.push({ name, call });
    }
  }
  return found;
}

// The names in a `static captures`, and which of them feeds the thumbnail. The
// rest of a declaration, such as its size and its capture-only component, may
// be any JavaScript. Undefined when a spread, a computed key or a value that
// isn't written there could hide a name or the flag.
function capturesOf(
  node: t.Node,
): Exclude<ClassIR['captures'], Unread | undefined> | undefined {
  let captures: Record<string, { useAsThumbnail: boolean }> = {};
  for (let [name, value] of propertiesOf(node) ?? [[undefined, node]]) {
    let spec = name === undefined ? undefined : propertiesOf(value);
    if (name === undefined || !spec) {
      return undefined;
    }
    let useAsThumbnail = false;
    for (let [key, option] of spec) {
      if (key === 'useAsThumbnail') {
        let flag = unwrap(option);
        if (flag.type !== 'BooleanLiteral') {
          return undefined;
        }
        useAsThumbnail = flag.value;
      }
    }
    captures[name] = { useAsThumbnail };
  }
  return captures;
}

// An object literal's keys and values, or undefined for any other expression
// and for one with a spread or a key that isn't written plainly.
function propertiesOf(node: t.Node): [string, t.Node][] | undefined {
  let object = unwrap(node);
  if (object.type !== 'ObjectExpression') {
    return undefined;
  }
  let properties: [string, t.Node][] = [];
  for (let property of object.properties) {
    let key =
      property.type === 'SpreadElement' ? undefined : memberName(property);
    if (key === undefined || property.type === 'SpreadElement') {
      return undefined;
    }
    properties.push([
      key,
      property.type === 'ObjectMethod' ? property : property.value,
    ]);
  }
  return properties;
}

// A later member of the same name replaces an earlier one where it stood, as
// a class property's key keeps its first position and takes its last value.
function putLast<T extends { name: string }>(list: T[], item: T) {
  let i = list.findIndex((existing) => existing.name === item.name);
  if (i === -1) {
    list.push(item);
  } else {
    list[i] = item;
  }
}

// `@field name = contains(Type, options?)`, and the same for `containsMany`,
// `linksTo` and `linksToMany`, called directly or through a namespace import.
// `Type` may also be an `enumField(…)` call, read as a class private to the
// module named `Owner.name` (ADR 066 §1.5): a `.` can't appear in a binding,
// so that name never collides with one. Any other initializer is a `field-initializer` marker, and the field is left
// out: the marker sits inside the class's span.
function readField(
  member: t.ClassProperty | t.ClassMethod | t.ClassAccessorProperty,
  owner: string,
  ctx: ReaderContext,
): FieldIR | undefined {
  let name = memberName(member);
  let value =
    member.type !== 'ClassMethod' && member.value
      ? unwrap(member.value)
      : undefined;
  let call: FieldCall | undefined;
  if (value?.type === 'CallExpression') {
    let callee = ctx.platform.of(value.callee);
    if (
      callee?.module === 'card-api' &&
      (FIELD_CALLS as readonly string[]).includes(callee.name)
    ) {
      call = callee.name as FieldCall;
    }
  }
  if (name === undefined || !call || value?.type !== 'CallExpression') {
    // A field call that a realm module re-exports, say, is spelled as one.
    let spelled =
      value?.type === 'CallExpression'
        ? ctx.platform.spelledName(value.callee)
        : undefined;
    ctx.marker(
      (FIELD_CALLS as readonly (string | undefined)[]).includes(spelled)
        ? 'platform-name-not-imported'
        : 'field-initializer',
      value ?? member,
    );
    return undefined;
  }

  let [typeArg, optionsArg] = value.arguments;
  let thunk = false;
  let type: Ref | Unread;
  let typeNode = typeArg ? unwrap(typeArg) : undefined;
  if (
    typeNode?.type === 'ArrowFunctionExpression' &&
    // A base realm module may defer a contained type too: the card API
    // resolves the thunk, though its type accepts only the class.
    (call === 'linksTo' || call === 'linksToMany' || ctx.inBaseRealm) &&
    typeNode.params.length === 0 &&
    typeNode.body.type !== 'BlockStatement'
  ) {
    thunk = true;
    typeNode = unwrap(typeNode.body);
  }
  type =
    (typeNode &&
    (typeNode.type === 'Identifier' || typeNode.type === 'MemberExpression')
      ? ctx.refOf(typeNode)
      : undefined) ??
    (typeNode && !thunk
      ? ctx.inlineDefinition(typeNode, `${owner}.${name}`)
      : undefined) ??
    ctx.marker('non-reference-type', typeArg ?? value);

  let { options, unknownOptions } = optionsArg
    ? readOptions(optionsArg, call, ctx)
    : { options: {}, unknownOptions: [] };

  return {
    name,
    call,
    type,
    thunk,
    options,
    unknownOptions,
    span: spanOf(member),
  };
}

type Options = FieldIR['options'];

// The field options: an object literal with no spread. Keys outside the
// supported options become `unknown-option` markers; `configuration` is not
// recorded, since it shapes editing and rendering rather than the row. A
// supported key holding a value the format doesn't take is a
// `non-literal-option` marker, and the option is left out.
function readOptions(
  arg: t.Node,
  call: FieldCall,
  ctx: ReaderContext,
): { options: Options; unknownOptions: Unread[] } {
  let object = unwrap(arg);
  if (
    object.type !== 'ObjectExpression' ||
    object.properties.some((p) => p.type === 'SpreadElement')
  ) {
    ctx.marker('options-not-literal', arg);
    return { options: {}, unknownOptions: [] };
  }
  let read: Partial<Record<keyof Options, Options[keyof Options] | null>> = {};
  let unknownOptions: Unread[] = [];
  let ownRealmProperty: t.Node | undefined;
  for (let property of object.properties) {
    if (property.type === 'SpreadElement') {
      continue;
    }
    let key = memberName(property);
    let value: t.Node =
      property.type === 'ObjectMethod' ? property : property.value;
    switch (key) {
      case 'configuration':
        break;
      case 'computeVia':
        read.computeVia = readComputeVia(value, ctx);
        break;
      case 'searchable':
        read.searchable = literalOption(searchableOf(value), property, ctx);
        break;
      case 'query': {
        let query = unwrap(value);
        read.query = literalOption(
          query.type === 'ObjectExpression' ? jsonLikeOf(query) : undefined,
          property,
          ctx,
        );
        break;
      }
      case 'description':
        read.description = literalOption(stringValue(value), property, ctx);
        break;
      case 'eager': {
        let eager = unwrap(value);
        read.eager = literalOption(
          eager.type === 'BooleanLiteral' ? eager.value : undefined,
          property,
          ctx,
        );
        break;
      }
      case 'ownRealm': {
        let ownRealm = unwrap(value);
        ownRealmProperty = property;
        read.ownRealm = literalOption(
          ownRealm.type === 'BooleanLiteral' && ownRealm.value
            ? true
            : undefined,
          property,
          ctx,
        );
        break;
      }
      default:
        unknownOptions.push(ctx.marker('unknown-option', property));
    }
  }
  // Only a `linksTo` can lead to one realm's config. card-api throws on
  // `ownRealm` beside these options, since each decides what the field links to.
  if (
    ownRealmProperty &&
    (call !== 'linksTo' ||
      read.computeVia !== undefined ||
      read.query !== undefined)
  ) {
    unknownOptions.push(ctx.marker('unknown-option', ownRealmProperty));
    read.ownRealm = null;
  }
  // A fixed key order, whatever the source's, so the IR is byte for byte.
  let options: Options = {};
  for (let key of [
    'computeVia',
    'searchable',
    'query',
    'description',
    'eager',
    'ownRealm',
  ] as const) {
    if (read[key] !== undefined && read[key] !== null) {
      (options as Record<string, unknown>)[key] = read[key];
    }
  }
  return { options, unknownOptions };
}

// The value, or null with a `non-literal-option` marker when there is none.
// A later duplicate key replaces an earlier one, as in JavaScript.
function literalOption<T>(
  value: T | undefined,
  property: t.Node,
  ctx: ReaderContext,
): T | null {
  if (value === undefined) {
    ctx.marker('non-literal-option', property);
    return null;
  }
  return value;
}

// `true`, a string literal, or an array of string literals, each kept as
// written.
function searchableOf(node: t.Node): true | string | string[] | undefined {
  let value = unwrap(node);
  if (value.type === 'BooleanLiteral') {
    return value.value ? true : undefined;
  }
  let single = stringValue(value);
  if (single !== undefined) {
    return single;
  }
  if (value.type !== 'ArrayExpression') {
    return undefined;
  }
  let items: string[] = [];
  for (let element of value.elements) {
    let item = element ? stringValue(element) : undefined;
    if (item === undefined) {
      return undefined;
    }
    items.push(item);
  }
  return items;
}

// A JSON-like literal. `$this.<path>` interpolations are plain strings, and
// kept as they are; any other expression makes the whole value unreadable.
function jsonLikeOf(node: t.Node): JsonLike | undefined {
  let value = unwrap(node);
  switch (value.type) {
    case 'NullLiteral':
      return null;
    case 'BooleanLiteral':
    case 'NumericLiteral':
      return value.value;
    case 'UnaryExpression':
      return value.operator === '-' && value.argument.type === 'NumericLiteral'
        ? -value.argument.value
        : undefined;
    case 'StringLiteral':
    case 'TemplateLiteral':
      return stringValue(value);
    case 'ArrayExpression': {
      let items: JsonLike[] = [];
      for (let element of value.elements) {
        let item =
          element && element.type !== 'SpreadElement'
            ? jsonLikeOf(element)
            : undefined;
        if (item === undefined) {
          return undefined;
        }
        items.push(item);
      }
      return items;
    }
    case 'ObjectExpression': {
      let object: { [key: string]: JsonLike } = {};
      for (let property of value.properties) {
        let key =
          property.type === 'ObjectProperty'
            ? property.key.type === 'NumericLiteral' && !property.computed
              ? String(property.key.value)
              : memberName(property)
            : undefined;
        let item =
          key !== undefined && property.type === 'ObjectProperty'
            ? jsonLikeOf(property.value)
            : undefined;
        if (key === undefined || item === undefined) {
          return undefined;
        }
        object[key] = item;
      }
      return object;
    }
    default:
      return undefined;
  }
}

// `@operation static name = { … } satisfies OperationDeclaration`. A
// declaration the parser can't read statically, or an `@operation` on
// anything but a static property, is an `operation-form` marker in place of
// the declaration.
function readOperation(
  member: t.ClassProperty | t.ClassMethod | t.ClassAccessorProperty,
  ctx: ReaderContext,
): OperationIR | undefined {
  let name = memberName(member);
  if (name === undefined) {
    // The marker sits inside the class's span.
    ctx.marker('operation-form', member.key);
    return undefined;
  }
  let declaration: JsonLike | Unread;
  if (member.type !== 'ClassProperty' || !member.static || !member.value) {
    declaration = ctx.marker('operation-form', member);
  } else {
    let read = readOperationDeclaration(member.value, ctx);
    declaration =
      'value' in read
        ? read.value
        : ctx.marker('operation-form', read.unreadable);
  }
  return { name, declaration, span: spanOf(member) };
}
