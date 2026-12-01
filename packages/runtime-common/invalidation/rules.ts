// Lowers the derived fields a realm's card types declare into the rules the
// write path and the refresh read. The declaration is data on the field:
//
//   @field openCount = contains(NumberField, {
//     deriveVia: {
//       query: { type: Task, filter: { eq: { listId: '$this.listId' } } },
//       transform: bxl`map(.points) | add`,
//       lag: 0,
//     },
//   });
//
// The module route copies the declaration onto the field's definition
// (capture.ts) and this file does the rest from definitions alone, with no
// card code loaded.
//
// The checks themselves are the kernel's `lowerSchema`. This file builds the
// schema it reads from stored definitions, names types the way the index does,
// and adds what only the server knows: which rules can use the index's fast
// equality lookup.

import type { Definition, FieldDefinition } from '../definitions.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import { resolveRRIReference, rri } from '../realm-identifiers.ts';
import {
  isBxlTransform,
  isInvalidDerived,
  type DerivedDeclaration,
} from './capture.ts';
import {
  derivedDeclarationOf,
  derivedFieldsRead,
  expressionPlan,
  type InspectExpression,
  type PlannedExpression,
} from './expressions.ts';
import { lowerSchema } from './kernel.ts';
import { plainTypeOf } from './plain-fields.ts';
import { mentionsToday } from './transform.ts';
import type {
  FieldSpec,
  LoweredRule,
  Refusal,
  RuleDecl,
  Schema,
} from './kernel.ts';

export type RuleRefusal =
  | Refusal
  | 'bad-declaration'
  | 'use-deriveVia'
  | 'transform-not-bxl-tagged';

// A lowered rule as the server uses it.
export interface DerivedFieldRule extends LoweredRule {
  // The author asked for the rule at once, and it has no equality with the
  // owner to look owners up by, so each refresh is a search of the whole
  // queried type. It runs at once while that type is small and at most once
  // a second once it is not (see `type-sizes.ts`). Lowering leaves `lag` as
  // written; the refresher gives the rule the lag the type's size calls for.
  holdable?: boolean;
  // The rule is held to once a second now. Always false as lowered; set by
  // the refresher, and by lowering before lags were held by size, in rules
  // the database kept from then (whose `lag` is the held one).
  lagHeld: boolean;
  // The filter or the transform reads `$today`, so the value can change when
  // the day does with nothing written. Such a rule's fields are due again
  // each new day.
  readsToday: boolean;
  // The rule is a live query held by tabs, and its owner is the query's
  // stand-in record rather than a card (see `live-queries.ts`). Its value is
  // the page of ids and the total count.
  standIn?: true;
}

export interface RefusedRule {
  id: string;
  ownerType: string;
  field: string;
  code: RuleRefusal;
  message: string;
}

// A card type the realm has instances of whose definition could not be had,
// so whether it declares rules is not known.
export interface UnresolvedType {
  type: string;
  message: string;
}

export interface LoweredRealmRules {
  rules: Map<string, DerivedFieldRule>;
  refused: RefusedRule[];
  // Set by the realm's registry: the types it could not look up, and every
  // type it looked at.
  unresolved?: UnresolvedType[];
  types?: string[];
  // Set by the realm's registry: a type whose rules matter here could not be
  // looked up, so this is not the whole of the realm's rules. Rules known
  // before for such a type are still in `rules`.
  degraded?: boolean;
}

// One type as lowering sees it: its definition, and the realm it lives in.
export interface RuleType {
  definition: Definition;
  realm: string;
}

const MESSAGES: Record<RuleRefusal, string> = {
  'bad-declaration': 'the deriveVia object does not declare a derived field',
  'transform-not-bxl-tagged':
    'a transform is written with the bxl tag from @cardstack/base/operations (bxl`map(.points) | add`), not as a plain string',
  'use-deriveVia':
    'computeVia does not declare a derived field: a field filled from a query is declared with deriveVia',
  'nested-field':
    'a derived field is a top-level field, not a field inside another',
  'field-type':
    'a derived field is a number, string or boolean field, one compound field, or a list of one',
  'reads-js-computed':
    'the derived field reads a computed field the server cannot evaluate: one computed by a function, or by an expression that reads anything but the string, number, boolean and derived fields of its own card. Its value is known only by running card code',
  'transform-profile': 'the transform uses something a transform may not',
  'transform-size': 'the transform is too large',
  'bad-lag':
    'lag is 0, a period such as "5s", "with-reader" or "on-read", and nothing else',
  'select-required':
    'a derived field with a transform must name the fields it selects',
  'downstream-unread':
    'a field with lag "with-reader" is refreshed for its reader, and no derived field reads this one',
  'rule-cycle':
    'the derived field reads its own value through other derived fields',
  'other-realm-unreadable': 'the queried type is in another realm',
  'undisclosed-aggregate':
    'the queried type is restricted and the derived field does not say it discloses it',
  'unknown-type': 'the queried type could not be found',
  'limit-without-sort': 'a limit needs a sort to say which rows it keeps',
  'bad-limit': 'limit is a whole number of at least 1',
  'bad-sort':
    'sort names one field of the queried type and a direction of "asc" or "desc"',
};

// A type's name everywhere in invalidation: its module without the extension, a
// slash, and its export. The same string the definition cache keys by.
export function ruleTypeKey(ref: { module: string; name: string }): string {
  return `${trimExecutableExtension(ref.module)}/${ref.name}`;
}

export function ruleTypeRef(key: string): { module: string; name: string } {
  let at = key.lastIndexOf('/');
  return { module: key.slice(0, at), name: key.slice(at + 1) };
}

// A declaration names the type it queries as an export of the owner's own
// module (`'Task'`), as a module and export relative to the owner's module
// (`'./cards/Task'`), or as `{ module, name }`, which is also what a class
// written in the declaration was recorded as.
export function resolveRuleType(
  declared: unknown,
  ownerModule: string,
): string | undefined {
  let ref: { module: string; name: string };
  if (typeof declared === 'string' && declared.length > 0) {
    let at = declared.lastIndexOf('/');
    ref =
      at < 0
        ? { module: ownerModule, name: declared }
        : { module: declared.slice(0, at), name: declared.slice(at + 1) };
  } else if (
    declared !== null &&
    typeof declared === 'object' &&
    typeof (declared as any).module === 'string' &&
    typeof (declared as any).name === 'string'
  ) {
    ref = declared as { module: string; name: string };
  } else {
    return undefined;
  }
  if (!ref.name) {
    return undefined;
  }
  try {
    return ruleTypeKey({
      module: resolveRRIReference(ref.module, rri(ownerModule)),
      name: ref.name,
    });
  } catch {
    return undefined;
  }
}

function refOf(
  field: FieldDefinition,
): { module: string; name: string } | undefined {
  let ref = field.fieldOrCard as any;
  return ref && typeof ref.module === 'string' && typeof ref.name === 'string'
    ? { module: trimExecutableExtension(ref.module), name: ref.name }
    : undefined;
}

// What a rule may fill, read off the field's own declaration.
function valueKind(field: FieldDefinition): FieldSpec['value'] {
  // A derived field is recorded as computed. One that is not derived is
  // filled by card code or by its own expression and holds nothing a rule
  // could fill.
  if (field.isComputed && !derivedDeclarationOf(field)) {
    return 'other';
  }
  if (field.type === 'contains') {
    if (!field.isPrimitive) {
      return 'object';
    }
    return plainTypeOf(field) ?? 'other';
  }
  if (field.type === 'containsMany' && !field.isPrimitive) {
    return 'rows';
  }
  return 'other';
}

function plainField(field: FieldDefinition, evaluated: boolean): FieldSpec {
  // A computed the server evaluates at the write (expressions.ts) is in the
  // card's index row when the write lands, so a rule reads it as it reads a
  // stored field. Any other computed has a value only a render gives, and a
  // rule may not read it.
  if (field.isComputed && !evaluated) {
    return { kind: 'js' };
  }
  if (field.isComputed) {
    return { kind: 'stored' };
  }
  let ref = refOf(field);
  if (ref && (field.type === 'linksTo' || field.type === 'linksToMany')) {
    return { kind: 'stored', link: ruleTypeKey(ref) };
  }
  return { kind: 'stored' };
}

// Whether a type's definition says anything of derived fields: it declares
// one, or a declaration of one was refused where its class was read.
export function declaresDerivedFields(definition: Definition): boolean {
  return (
    derivedFieldsOf(definition).length > 0 ||
    Object.keys(definition.derivedRefused ?? {}).length > 0
  );
}

// What each derived field of a type was declared with, as recorded.
export function derivedFieldsOf(
  definition: Definition,
): (DerivedDeclaration | { invalid: string })[] {
  return Object.values(definition.fields).flatMap((id) => {
    let derived = derivedDeclarationOf(definition.fieldDefs[id]);
    return derived === undefined ? [] : [derived];
  });
}

// The lag an author writes, in the kernel's words. Its words for the two
// lags that wait are `downstream` and `read`.
const KERNEL_LAG: Record<string, string> = {
  'with-reader': 'downstream',
  'on-read': 'read',
};

// A recorded declaration as the kernel reads one, or undefined when it is not
// one. The transform is written with the `bxl` tag and recorded as
// `{ $bxl }`; the kernel reads the program's source. A transform written as a
// plain string is answered with `bxlTagged: false`, to be refused: a string
// loses the backslashes a program needs, and invites values spliced into
// program text.
function ruleDecl(
  derived: DerivedDeclaration,
): RuleDecl | { bxlTagged: false } | undefined {
  let { query, transform, lag } = derived;
  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    return undefined;
  }
  if (typeof transform === 'string') {
    return { bxlTagged: false };
  }
  let source: string | undefined;
  if (transform !== undefined) {
    if (!isBxlTransform(transform)) {
      return undefined;
    }
    source = transform.$bxl;
  }
  let { transform: _recorded, ...rest } = derived;
  return {
    ...rest,
    query: { ...query },
    ...(source !== undefined ? { transform: source } : {}),
    ...(typeof lag === 'string' && KERNEL_LAG[lag]
      ? { lag: KERNEL_LAG[lag] }
      : {}),
  } as RuleDecl;
}

// The operators a rule's filter is built from. The kernel reads any other
// node as a range and fails on it at every refresh, so a filter with one is
// refused here instead, saying what it found.
const FILTER_NODES = ['every', 'any', 'not', 'eq', 'in', 'range'];

// Says what is wrong with the first node of `filter` that is not one of
// those, or undefined when there is none.
function strangeFilterNode(filter: unknown): string | undefined {
  if (filter === undefined) {
    return undefined;
  }
  if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
    return 'its filter is not an object';
  }
  let node = filter as Record<string, unknown>;
  let keys = Object.keys(node);
  let operator = keys.find((key) => FILTER_NODES.includes(key));
  if (operator === undefined || keys.length !== 1) {
    return `a filter node is one of ${FILTER_NODES.join(', ')}, and this one has ${keys.map((key) => `"${key}"`).join(', ') || 'nothing'} (a bound such as "gt" goes inside "range": { range: { field: { gt: value } } })`;
  }
  let inner = node[operator];
  if (operator === 'every' || operator === 'any') {
    if (!Array.isArray(inner)) {
      return `"${operator}" takes a list of filters`;
    }
    for (let part of inner) {
      let found = strangeFilterNode(part);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  }
  if (operator === 'not') {
    return (
      strangeFilterNode(inner) ??
      (inner === undefined ? '"not" takes a filter' : undefined)
    );
  }
  if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
    return `"${operator}" takes an object of field paths`;
  }
  return undefined;
}

export interface LowerOptions {
  // Says whether a transform source stays inside the transform profile.
  checkTransform?: (source: string) => boolean;
  // The owner fields a transform reads through `$this`.
  ownerReads?: (source: string) => string[];
  // Whether a transform reads `$today`. Without it, a transform that names
  // `$today` anywhere in its source counts as reading it.
  readsToday?: (source: string) => boolean;
  // What a same-card expression reads, for the ones the server evaluates.
  // Without it none is evaluated and a rule may read no computed.
  inspectExpression?: InspectExpression;
}

// Lower every rule the given types declare. `types` holds each type that
// declares rules and each type one of them queries, keyed by `ruleTypeKey`. A
// queried type that is missing from it is refused as `unknown-type`.
export function lowerRealmRules(
  types: Map<string, RuleType>,
  options: LowerOptions = {},
): LoweredRealmRules {
  let schema: Schema = {};
  let refused: RefusedRule[] = [];
  let refuse = (
    ownerType: string,
    field: string,
    code: RuleRefusal,
    detail?: string,
  ) =>
    refused.push({
      id: `${ownerType}.${field}`,
      ownerType,
      field,
      code,
      message: detail ? `${MESSAGES[code]}: ${detail}` : MESSAGES[code],
    });

  let plans = new Map<string, PlannedExpression[]>();
  for (let [key, { definition, realm }] of types) {
    let plan = expressionPlan(definition, options.inspectExpression);
    plans.set(key, plan);
    let evaluated = new Set(plan.map((planned) => planned.field));
    let fields: Record<string, FieldSpec> = {};
    for (let [name, id] of Object.entries(definition.fields)) {
      let field = definition.fieldDefs[id];
      if (field) {
        fields[name] = plainField(field, evaluated.has(name));
      }
    }
    schema[key] = { realm, fields };
  }

  for (let [key, { definition }] of types) {
    // The declarations refused where the type's class was read.
    for (let [field, refusal] of Object.entries(
      definition.derivedRefused ?? {},
    )) {
      // `use-rollupVia` is the code a definition recorded before the
      // option's rename carries.
      let code: RuleRefusal =
        (refusal.code as string) === 'use-rollupVia'
          ? 'use-deriveVia'
          : refusal.code;
      refuse(key, field, code, refusal.detail);
    }
    let ownerModule = ruleTypeRef(key).module;
    for (let [field, id] of Object.entries(definition.fields)) {
      let fieldDef = definition.fieldDefs[id];
      let derived = derivedDeclarationOf(fieldDef);
      if (!fieldDef || derived === undefined) {
        continue;
      }
      if (isInvalidDerived(derived)) {
        refuse(key, field, 'bad-declaration', derived.invalid);
        continue;
      }
      let decl = ruleDecl(derived);
      if (!decl) {
        refuse(
          key,
          field,
          'bad-declaration',
          'it needs a query object, and a transform written with the bxl tag',
        );
        continue;
      }
      if ('bxlTagged' in decl) {
        refuse(key, field, 'transform-not-bxl-tagged');
        continue;
      }
      let strange = strangeFilterNode(decl.query.filter);
      if (strange !== undefined) {
        refuse(key, field, 'bad-declaration', strange);
        continue;
      }
      if (decl.query.type !== undefined) {
        // An unresolvable name is left as the kernel's `unknown-type`.
        decl.query.type =
          resolveRuleType(decl.query.type, ownerModule) ??
          `unresolved:${JSON.stringify(decl.query.type)}`;
      }
      schema[key].fields[field] = {
        kind: 'rule',
        rule: decl,
        value: valueKind(fieldDef),
      };
    }
  }

  let lowered = lowerSchema(schema, {
    checkTransform: options.checkTransform,
    ownerReads: options.ownerReads,
  });
  for (let [id, code] of lowered.refused) {
    let ownerType = [...types.keys()]
      .filter((key) => id.startsWith(`${key}.`))
      .sort((a, b) => b.length - a.length)[0];
    refuse(ownerType, id.slice(ownerType.length + 1), code);
  }

  // An expression that reads a derived field stands between that field's
  // rule and any rule that reads the expression: when the lower rule's value
  // moves, so does the expression, and the rule above is due. The kernel saw
  // the expression as a stored field, so the link is added here, the levels
  // are counted again, and a rule that reads its own value this way is
  // refused as any other circle is.
  let top = (path: string) => path.split('.')[0];
  for (let rule of lowered.rules.values()) {
    let through = (type: string | undefined, paths: string[]) => {
      let definition = type === undefined ? undefined : types.get(type);
      let plan = type === undefined ? undefined : plans.get(type);
      if (!definition || !plan || plan.length === 0) {
        return;
      }
      let planned = new Set(plan.map((p) => p.field));
      let read = [...new Set(paths.map(top))].filter((n) => planned.has(n));
      for (let field of derivedFieldsRead(definition.definition, plan, read)) {
        let id = `${type}.${field}`;
        if (lowered.rules.has(id) && !rule.reads.includes(id)) {
          rule.reads.push(id);
        }
      }
    };
    through(rule.queriedType, [
      ...rule.readsPaths,
      ...rule.joinKeys.map((k) => k.queriedPath),
      ...(rule.sort ? [rule.sort.by] : []),
    ]);
    through(rule.ownerType, [...rule.ownerPaths, ...rule.ownerReads]);
  }
  for (let circled = true; circled; ) {
    circled = false;
    let levels = new Map<string, number>();
    let walking = new Set<string>();
    let level = (id: string): number => {
      let known = levels.get(id);
      if (known !== undefined) {
        return known;
      }
      let rule = lowered.rules.get(id);
      if (!rule) {
        return 0;
      }
      if (walking.has(id)) {
        throw id;
      }
      walking.add(id);
      let own = 1 + Math.max(0, ...rule.reads.map(level));
      walking.delete(id);
      levels.set(id, own);
      return own;
    };
    try {
      for (let rule of lowered.rules.values()) {
        rule.level = level(rule.id);
      }
    } catch (id) {
      let rule = lowered.rules.get(id as string)!;
      lowered.rules.delete(rule.id);
      for (let other of lowered.rules.values()) {
        other.reads = other.reads.filter((read) => read !== rule.id);
      }
      refuse(rule.ownerType, rule.field, 'rule-cycle');
      circled = true;
    }
  }

  let rules = new Map<string, DerivedFieldRule>();
  for (let [id, rule] of lowered.rules) {
    rule.fingerprint = withInputs(rule, types);
    let holdable =
      rule.source === 'cards' &&
      rule.joinKeys.length === 0 &&
      rule.lag.kind === 'zero';
    rules.set(id, {
      ...rule,
      holdable,
      lagHeld: false,
      readsToday:
        rule.usesToday ||
        (rule.transform !== undefined &&
          (options.readsToday ?? mentionsToday)(rule.transform)),
    });
  }
  refused.sort((a, b) => a.id.localeCompare(b.id));
  return { rules, refused };
}

// A rule's fingerprint, with the definitions of the field it fills and of
// every field it reads folded in. The kernel's fingerprint covers the query,
// the transform and the lag. A module can change more than those under an
// unchanged declaration: the type the field holds, or the type of a field the
// query or the transform reads, which changes the form its rows are read in.
// Either one makes every value of the rule due again, as an edit of the
// declaration does; an edit that changes neither leaves the rule's values
// alone. The version of the engine that computes the values is folded in
// too (see `DERIVED_FIELDS_ENGINE`).
function withInputs(rule: LoweredRule, types: Map<string, RuleType>): string {
  let defs = (type: string | undefined, paths: string[]) => {
    let definition = type === undefined ? undefined : types.get(type);
    let names = [...new Set(paths.map((path) => path.split('.')[0]))].sort();
    return names.map((name) => {
      let id = definition?.definition.fields[name];
      return [
        name,
        id === undefined
          ? null
          : fingerprintedDef(definition!.definition.fieldDefs[id]),
      ];
    });
  };
  let inputs = {
    owner: defs(rule.ownerType, [
      rule.field,
      ...rule.ownerPaths,
      ...rule.ownerReads,
      ...rule.joinKeys.map((key) => key.ownerPath),
    ]),
    queried: defs(rule.queriedType, [
      ...rule.readsPaths,
      ...rule.select,
      ...rule.joinKeys.map((key) => key.queriedPath),
      ...(rule.sort ? [rule.sort.by] : []),
    ]),
  };
  return `${rule.fingerprint}:${digest(stableJSON(inputs))}:engine-${DERIVED_FIELDS_ENGINE}`;
}

// A field's definition as a fingerprint takes it in. A derived field's
// declaration is taken in under `rollupVia`, the option's name before it was
// renamed `deriveVia`: a definition recorded under either name fingerprints
// the same, and the fingerprints kept from before the rename do not move, so
// the rename makes no kept value due.
function fingerprintedDef(
  def: FieldDefinition | undefined,
): FieldDefinition | null {
  if (!def) {
    return null;
  }
  let { deriveVia, ...rest } = def;
  return deriveVia === undefined ? def : { ...rest, rollupVia: deriveVia };
}

// The version of how a refresh computes a value from the index. A value is
// kept beside the index across deploys, and the fingerprint its watch was
// stamped with is how the next process tells whether it was computed the way
// this one computes it. A change to the engine that makes a rule compute
// something else from the same cards under the same declaration, such as
// which rows its search admits or how it reads a row's fields, bumps this. Every
// rule's fingerprint moves with it, so the first reconcile of the next process
// makes every kept value due, and a read before that reconcile says so (see
// `fieldStates`), instead of calling a value current that this build would
// not compute.
//
// 1: a card whose render failed is counted (the search reads the index
//    channel alone, `indexErrorsOnly`). Values kept before then left such a
//    card out.
export const DERIVED_FIELDS_ENGINE = 1;

export function stableJSON(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((name) => [name, inner[name]]),
        )
      : inner,
  );
}

// A short digest of a string (53-bit cyrb53), enough to tell two inputs
// apart in a fingerprint; this runs in the browser too, so no crypto module.
export function digest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    let ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
