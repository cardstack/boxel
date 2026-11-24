// Lowers the rules a realm's card types declare into what the write path and
// the refresh read. The declaration is data on the class:
//
//   static latticeRules = {
//     openCount: {
//       query: { type: 'Task', filter: { eq: { listId: '$this.listId' } } },
//       lag: 0,
//     },
//   };
//
// The field it names is an ordinary declared field of the card. The rule is
// what fills it. The module route copies the declaration onto the type's
// definition (capture.ts) and this file does the rest from definitions alone,
// with no card code loaded.
//
// The checks themselves are the kernel's `lowerSchema`. This file builds the
// schema it reads from stored definitions, names types the way the index does,
// and adds what only the server knows: which rules can use the index's fast
// equality lookup.

import { baseRRI } from '../constants.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import { resolveRRIReference, rri } from '../realm-identifiers.ts';
import { lowerSchema } from './kernel.ts';
import { plainTypeOf } from './plain-fields.ts';
import type {
  FieldSpec,
  LoweredRule,
  Refusal,
  RuleDecl,
  Schema,
} from './kernel.ts';

export type RuleRefusal = Refusal | 'bad-declaration' | 'unknown-field';

// A lowered rule as the server uses it.
export interface ServerRule extends LoweredRule {
  // The lag the author wrote was at once, but the rule has no equality with
  // the owner to look owners up by, so each change would mean a scan of the
  // queried type. It is refreshed at most once a second.
  lagHeld: boolean;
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
  rules: Map<string, ServerRule>;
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

export const HELD_LAG_MS = 1000;

const MESSAGES: Record<RuleRefusal, string> = {
  'bad-declaration': 'the declaration is not a rule',
  'unknown-field': 'the card type declares no field of this name',
  'nested-field': 'a rule fills a top-level field, not a field inside another',
  'field-type':
    'a rule fills a stored number, string or boolean field, one compound field, or a list of one',
  'reads-js-computed':
    'the rule reads a computed field, whose value the server cannot know without running card code',
  'transform-profile': 'the transform uses something a transform may not',
  'transform-size': 'the transform is too large',
  'bad-lag':
    'lag is 0, a period such as "5s", "downstream" or "read", and nothing else',
  'select-required': 'a rule with a transform must name the fields it selects',
  'downstream-unread':
    'a downstream field is refreshed for its reader, and no rule reads this one',
  'rule-cycle': 'the rule reads its own value through other rules',
  'log-not-linked': 'the rule reads a log the card does not link to',
  'other-realm-unreadable': 'the queried type is in another realm',
  'undisclosed-aggregate':
    'the queried type is restricted and the rule does not say it discloses it',
  'unknown-type': 'the queried type could not be found',
  'limit-without-sort': 'a limit needs a sort to say which rows it keeps',
  'bad-limit': 'limit is a whole number of at least 1',
  'bad-sort':
    'sort names one field of the queried type and a direction of "asc" or "desc"',
};

// A type's name everywhere in Lattice: its module without the extension, a
// slash, and its export. The same string the definition cache keys by.
export function ruleTypeKey(ref: { module: string; name: string }): string {
  return `${trimExecutableExtension(ref.module)}/${ref.name}`;
}

export function ruleTypeRef(key: string): { module: string; name: string } {
  let at = key.lastIndexOf('/');
  return { module: key.slice(0, at), name: key.slice(at + 1) };
}

// A rule names the type it queries as an export of the owner's own module
// (`'Task'`), as a module and export relative to the owner's module
// (`'./cards/Task'`), or as `{ module, name }`.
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

const LOG_MODULES = new Set<string>([
  baseRRI('log-file-def'),
  baseRRI('jsonl-file-def'),
]);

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
  if (field.isComputed) {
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

function plainField(field: FieldDefinition): FieldSpec {
  // Main records that a field is computed, not how. Until a computed's BXL
  // source is captured the server cannot tell one it could evaluate from one
  // it could not, so every computed is one a rule may not read.
  if (field.isComputed) {
    return { kind: 'js' };
  }
  let ref = refOf(field);
  if (ref && (field.type === 'linksTo' || field.type === 'linksToMany')) {
    return LOG_MODULES.has(ref.module)
      ? { kind: 'stored', log: true }
      : { kind: 'stored', link: ruleTypeKey(ref) };
  }
  return { kind: 'stored' };
}

function isRuleDecl(raw: unknown): raw is RuleDecl {
  let decl = raw as any;
  return (
    decl !== null &&
    typeof decl === 'object' &&
    decl.query !== null &&
    typeof decl.query === 'object' &&
    !Array.isArray(decl.query) &&
    (decl.transform === undefined || typeof decl.transform === 'string')
  );
}

export interface LowerOptions {
  // Says whether a transform source stays inside the transform profile.
  checkTransform?: (source: string) => boolean;
  // The owner fields a transform reads through `$this`.
  ownerReads?: (source: string) => string[];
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

  for (let [key, { definition, realm }] of types) {
    let fields: Record<string, FieldSpec> = {};
    for (let [name, id] of Object.entries(definition.fields)) {
      let field = definition.fieldDefs[id];
      if (field) {
        fields[name] = plainField(field);
      }
    }
    schema[key] = { realm, fields };
  }

  for (let [key, { definition }] of types) {
    let declared = definition.latticeRules;
    if (declared === undefined) {
      continue;
    }
    if (typeof declared === 'string') {
      refuse(key, '*', 'bad-declaration', declared);
      continue;
    }
    let ownerModule = ruleTypeRef(key).module;
    for (let [field, raw] of Object.entries(declared)) {
      if (!isRuleDecl(raw)) {
        refuse(key, field, 'bad-declaration', 'it needs a query object');
        continue;
      }
      let decl: RuleDecl = { ...raw, query: { ...raw.query } };
      if (decl.query.type !== undefined) {
        // An unresolvable name is left as the kernel's `unknown-type`.
        decl.query.type =
          resolveRuleType(decl.query.type, ownerModule) ??
          `unresolved:${JSON.stringify(decl.query.type)}`;
      }
      let top = field.split('.')[0];
      let id = definition.fields[top];
      let fieldDef = id === undefined ? undefined : definition.fieldDefs[id];
      if (!fieldDef) {
        refuse(key, field, 'unknown-field');
        continue;
      }
      schema[key].fields[field] = {
        kind: 'rule',
        rule: decl,
        value: field === top ? valueKind(fieldDef) : 'other',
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

  let rules = new Map<string, ServerRule>();
  for (let [id, rule] of lowered.rules) {
    let lagHeld =
      rule.source === 'cards' &&
      rule.joinKeys.length === 0 &&
      rule.lag.kind === 'zero';
    rules.set(id, {
      ...rule,
      lag: lagHeld ? { kind: 'period', ms: HELD_LAG_MS } : rule.lag,
      lagHeld,
    });
  }
  refused.sort((a, b) => a.id.localeCompare(b.id));
  return { rules, refused };
}
