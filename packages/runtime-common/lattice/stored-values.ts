// The stored fields of a written card, in the forms its index row holds them.
//
// An index row is normally built by rendering the card. A few field types have
// a search-doc form that is the stored value itself, so the row can be given
// the new value from the written document alone. Only those are produced here.
// Every other field is left out and named, and the card's index pass fills it.

import { baseRRI } from '../constants.ts';
import { trimExecutableExtension } from '../executable-extensions.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';

type Plain = 'string' | 'number' | 'boolean';

const PLAIN: Record<string, Plain> = {
  [baseRRI('string')]: 'string',
  [baseRRI('number')]: 'number',
  [baseRRI('boolean')]: 'boolean',
};

// The parts of a card document a write can change.
export interface CardFields {
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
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
  // The changed fields that are in the three maps above.
  patched: string[];
  // The changed fields that are not, and why.
  leftOut: { field: string; reason: string }[];
}

function plainKind(field: FieldDefinition): Plain | undefined {
  if (field.type !== 'contains' || !field.isPrimitive || field.isComputed) {
    return undefined;
  }
  let ref = field.fieldOrCard as { module?: unknown; name?: unknown };
  if (typeof ref?.module !== 'string' || ref.name !== 'default') {
    return undefined;
  }
  return PLAIN[trimExecutableExtension(ref.module)];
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

export function storedValues(
  definition: Definition | undefined,
  fields: CardFields,
  changed: ChangedFields,
  // The card's own URL, which a relative link is resolved against.
  cardURL: string,
): StoredValues {
  let result: StoredValues = {
    searchDoc: {},
    attributes: {},
    relationships: {},
    patched: [],
    leftOut: [],
  };
  let leave = (field: string, reason: string) =>
    result.leftOut.push({ field, reason });
  let fieldOf = (name: string): FieldDefinition | undefined => {
    let id = definition?.fields[name];
    return id === undefined ? undefined : definition?.fieldDefs[id];
  };

  for (let name of changed.attributes) {
    let field = fieldOf(name);
    if (!field) {
      leave(name, definition ? 'not a field of the type' : 'type not known');
      continue;
    }
    let kind = plainKind(field);
    if (!kind) {
      leave(name, 'not a stored string, number or boolean');
      continue;
    }
    let attributes = fields.attributes ?? {};
    if (!(name in attributes)) {
      leave(name, 'removed from the document');
      continue;
    }
    let value = attributes[name];
    if (value === null) {
      // An empty number or boolean has a search-doc form of its own, which
      // the render decides. An empty string is null in both places.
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
