// The stored fields of a written card, in the forms its index row holds them.
//
// An index row is normally built by rendering the card. A few field types have
// forms that follow from the stored value alone, so the row can be given the
// new value from the written document. Only those are produced here: a plain
// string, number or boolean, a list of one of them, a compound field whose
// every leaf is one of them, a list of such compounds, and a link to one
// card. Every other field is left out and named, and the card's index pass
// fills it.
//
// A row holds a field twice, and the two forms differ where a value is empty.
// The forms here are the ones a pass was seen to write, field by field:
//
//                         search doc         card resource
//   string, null          null               null
//   string, no key        no key             null
//   number, null/no key   no key             null
//   boolean, null/no key  false              false
//   compound, null/no key as an empty one    as an empty one
//   list, empty           null               []
//   list, null            null               null
//   list, no key          null               []
//   list item, null       left out           null (a boolean: false)
//
// A top-level field is merged into the row by its key, so "no key" cannot be
// written there and such a field is left to the pass. Inside a compound the
// whole value is replaced, so it can.

import type { Definition, FieldDefinition } from '../definitions.ts';
import { plainTypeOf, type Plain } from './plain-fields.ts';

// The parts of a card document a write can change.
export interface CardFields {
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
  // The fields the document names a type for in `meta.fields`, as it spells
  // them: `address`, `lines.0`. Such a field holds a subtype of the declared
  // one, whose fields the declaration does not list.
  typed?: string[];
}

// The definition of a compound field's type, or undefined when it is not
// known. Given by `compoundDefinitions`.
export type CompoundLookup = (
  ref: FieldDefinition['fieldOrCard'],
) => Definition | undefined;

function refKey(ref: FieldDefinition['fieldOrCard']): string | undefined {
  let { module, name } = ref as { module?: unknown; name?: unknown };
  return typeof module === 'string' && typeof name === 'string'
    ? `${module}\n${name}`
    : undefined;
}

// Finds the definition of every compound type the fields of `definition`
// hold, at any depth, so the forms can then be built without waiting. A type
// that cannot be found is left unknown, and a field of it is left to the pass.
export async function compoundDefinitions(
  definition: Definition | undefined,
  lookup: (ref: {
    module: string;
    name: string;
  }) => Promise<Definition | undefined>,
): Promise<CompoundLookup> {
  let found = new Map<string, Definition | undefined>();
  let walk = async (within: Definition | undefined): Promise<void> => {
    for (let field of Object.values(within?.fieldDefs ?? {})) {
      let key = refKey(field.fieldOrCard);
      if (
        key === undefined ||
        field.isPrimitive ||
        field.isComputed ||
        (field.type !== 'contains' && field.type !== 'containsMany') ||
        found.has(key)
      ) {
        continue;
      }
      found.set(key, undefined);
      let compound = await lookup(
        field.fieldOrCard as { module: string; name: string },
      ).catch(() => undefined);
      found.set(key, compound);
      await walk(compound);
    }
  };
  await walk(definition);
  return (ref) => {
    let key = refKey(ref);
    return key === undefined ? undefined : found.get(key);
  };
}

// The top-level names whose values differ between two versions of a card.
export interface ChangedFields {
  attributes: string[];
  relationships: string[];
}

export interface StoredValues {
  // Merged into the row's search doc.
  searchDoc: Record<string, unknown>;
  // Merged into the `attributes` of the row's card resource.
  attributes: Record<string, unknown>;
  // Merged into the `relationships` of the row's card resource.
  relationships: Record<string, unknown>;
  // Removed from the row's search doc: a pass gives an empty number no key.
  searchRemoved: string[];
  // The changed fields that are in the three maps above.
  patched: string[];
  // The changed fields that are not, and why.
  leftOut: { field: string; reason: string }[];
}

function plainKind(field: FieldDefinition): Plain | undefined {
  if (field.type !== 'contains' || !field.isPrimitive || field.isComputed) {
    return undefined;
  }
  return plainTypeOf(field);
}

// The card a `linksTo` names, as the absolute URL a search doc holds, or
// undefined when the reference is in a spelling this cannot resolve.
function linkedCardURL(self: string, cardURL: string): string | undefined {
  if (!/^(\.\.?\/|\/|https?:\/\/)/.test(self)) {
    return undefined;
  }
  try {
    return new URL(self, cardURL).href;
  } catch {
    return undefined;
  }
}

// The relationship name a document key belongs to: `friends.0` is `friends`.
export function relationshipName(key: string): string {
  let dot = key.indexOf('.');
  return dot < 0 ? key : key.slice(0, dot);
}

// A value in the two forms a row holds it.
interface Forms {
  // Absent where the search doc has no key for the value.
  search?: unknown;
  stored: unknown;
}

// Why a value has no form here. The field it belongs to is left to the pass.
class Unformed extends Error {}

const present = (forms: Forms) => 'search' in forms && forms.search !== null;

// A plain value. `value` is undefined where the document has no key for it.
function plainForms(kind: Plain, value: unknown, at: string): Forms {
  if (value === undefined || value === null) {
    if (kind === 'boolean') {
      return { search: false, stored: false };
    }
    return kind === 'string' && value === null
      ? { search: null, stored: null }
      : { stored: null };
  }
  if (typeof value !== kind || (kind === 'number' && !Number.isFinite(value))) {
    throw new Unformed(`${at} is not a ${kind}`);
  }
  return { search: value, stored: value };
}

// A list: empty and absent are null in the search doc, and an item with no
// search form is left out of it.
function listForms(
  value: unknown,
  at: string,
  item: (value: unknown, at: string) => Forms,
): Forms {
  if (value === undefined) {
    return { search: null, stored: [] };
  }
  if (value === null) {
    return { search: null, stored: null };
  }
  if (!Array.isArray(value)) {
    throw new Unformed(`${at} is not a list`);
  }
  let items = value.map((each, n) => item(each, `${at}.${n}`));
  let search = items.filter(present).map((forms) => forms.search);
  return {
    search: search.length > 0 ? search : null,
    stored: items.map((forms) => forms.stored),
  };
}

// How deep compounds may nest. A type that holds itself has no end.
const DEPTH = 12;

// One field, of a card or of a compound, from the value its document holds.
function fieldForms(
  field: FieldDefinition,
  value: unknown,
  at: string,
  compounds: CompoundLookup | undefined,
  depth = 0,
): Forms {
  if (depth > DEPTH) {
    throw new Unformed(`${at} is nested too deep`);
  }
  if (
    field.isComputed ||
    (field.type !== 'contains' && field.type !== 'containsMany')
  ) {
    throw new Unformed(`${at} is not a stored value`);
  }
  let one: (value: unknown, at: string) => Forms;
  if (field.isPrimitive) {
    let kind = plainTypeOf(field);
    if (!kind) {
      throw new Unformed(`${at} is not a stored string, number or boolean`);
    }
    one = (value, at) => plainForms(kind, value, at);
  } else {
    let compound = compounds?.(field.fieldOrCard);
    if (compound?.type !== 'field-def') {
      throw new Unformed(`the type of ${at} is not known`);
    }
    one = (value, at) =>
      compoundForms(compound, value, at, compounds, depth + 1);
  }
  if (field.type === 'contains') {
    return one(value, at);
  }
  // The type is looked through whatever the list holds, so a list is left
  // to the pass or not by its type alone, and an empty one is no exception.
  one(undefined, at);
  return listForms(value, at, (item, at) => {
    // A compound in a list is always an object. One that is not is the
    // pass's to make sense of.
    if (!field.isPrimitive && (item === null || item === undefined)) {
      throw new Unformed(`${at} is empty`);
    }
    return one(item, at);
  });
}

// A compound: every field its type declares, whatever the document holds for
// it. Null and absent are a compound with nothing set.
function compoundForms(
  definition: Definition,
  value: unknown,
  at: string,
  compounds: CompoundLookup | undefined,
  depth: number,
): Forms {
  if (
    value !== null &&
    value !== undefined &&
    (typeof value !== 'object' || Array.isArray(value))
  ) {
    throw new Unformed(`${at} is not a compound value`);
  }
  let held = (value ?? {}) as Record<string, unknown>;
  let search: Record<string, unknown> = {};
  let stored: Record<string, unknown> = {};
  for (let [name, id] of Object.entries(definition.fields)) {
    let forms = fieldForms(
      definition.fieldDefs[id],
      Object.prototype.hasOwnProperty.call(held, name) ? held[name] : undefined,
      `${at}.${name}`,
      compounds,
      depth,
    );
    if ('search' in forms) {
      search[name] = forms.search;
    }
    stored[name] = forms.stored;
  }
  return { search, stored };
}

export function storedValues(
  definition: Definition | undefined,
  fields: CardFields,
  changed: ChangedFields,
  // The card's own URL, which a relative link is resolved against.
  cardURL: string,
  // The definitions of the compound types the card's fields hold. Without
  // them a compound field is left to the pass.
  compounds?: CompoundLookup,
): StoredValues {
  let result: StoredValues = {
    searchDoc: {},
    attributes: {},
    relationships: {},
    searchRemoved: [],
    patched: [],
    leftOut: [],
  };
  let leave = (field: string, reason: string) =>
    result.leftOut.push({ field, reason });
  let fieldOf = (name: string): FieldDefinition | undefined => {
    let id = definition?.fields[name];
    return id === undefined ? undefined : definition?.fieldDefs[id];
  };
  let typed = fields.typed ?? [];

  for (let name of changed.attributes) {
    let field = fieldOf(name);
    if (!field) {
      leave(name, definition ? 'not a field of the type' : 'type not known');
      continue;
    }
    let kind = plainKind(field);
    if (!kind) {
      if (
        field.isComputed ||
        (field.type !== 'contains' && field.type !== 'containsMany') ||
        (field.isPrimitive && !plainTypeOf(field))
      ) {
        leave(name, 'not a stored string, number or boolean');
        continue;
      }
      // A compound, a list of compounds or a list of plain values.
      let attributes = fields.attributes ?? {};
      if (!(name in attributes)) {
        leave(name, 'removed from the document');
        continue;
      }
      if (typed.some((key) => key === name || key.startsWith(`${name}.`))) {
        leave(name, 'the document names a type of its own for it');
        continue;
      }
      try {
        let forms = fieldForms(field, attributes[name], name, compounds);
        result.searchDoc[name] = forms.search ?? null;
        result.attributes[name] = forms.stored;
        result.patched.push(name);
      } catch (error) {
        if (!(error instanceof Unformed)) {
          throw error;
        }
        leave(name, error.message);
      }
      continue;
    }
    let attributes = fields.attributes ?? {};
    if (!(name in attributes)) {
      leave(name, 'removed from the document');
      continue;
    }
    let value = attributes[name];
    if (value === null) {
      // An empty number has no key in the search doc a pass builds, and is
      // null in the document. An empty boolean has a search-doc form the
      // render decides, so the pass fills it. An empty string is null in
      // both places.
      if (kind === 'number') {
        result.searchRemoved.push(name);
        result.attributes[name] = null;
        result.patched.push(name);
        continue;
      }
      if (kind !== 'string') {
        leave(name, `an empty ${kind}`);
        continue;
      }
    } else if (
      typeof value !== kind ||
      (kind === 'number' && !Number.isFinite(value))
    ) {
      leave(name, `not a ${kind}`);
      continue;
    }
    result.searchDoc[name] = value;
    result.attributes[name] = value;
    result.patched.push(name);
  }

  for (let name of changed.relationships) {
    let field = fieldOf(name);
    if (!field) {
      leave(name, definition ? 'not a field of the type' : 'type not known');
      continue;
    }
    if (field.type !== 'linksTo' || field.isComputed || field.query) {
      leave(name, 'not a stored link to one card');
      continue;
    }
    let relationship = (fields.relationships ?? {})[name] as
      | { links?: { self?: unknown } }
      | undefined;
    let self = relationship?.links?.self;
    if (self === null) {
      result.searchDoc[name] = null;
    } else if (typeof self === 'string') {
      let id = linkedCardURL(self, cardURL);
      if (!id) {
        leave(name, 'a link this cannot resolve');
        continue;
      }
      // The linked card's own fields, which a search doc also carries for a
      // link the type searches through, are the pass's to fill.
      result.searchDoc[name] = { id };
    } else {
      leave(name, 'removed from the document');
      continue;
    }
    result.relationships[name] = relationship;
    result.patched.push(name);
  }
  return result;
}
