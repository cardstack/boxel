import type { Definition, FieldDefinition } from './definitions.ts';

// Stable JSON serialization for content-keyed interning. Keys sorted at
// every nesting level so logically-equal `FieldDefinition`s collapse to
// the same string regardless of property iteration order.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  let entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map(
      (k) =>
        JSON.stringify(k) +
        ':' +
        stableStringify((value as Record<string, unknown>)[k]),
    );
  return '{' + entries.join(',') + '}';
}

// A definition's `fields` and `fieldDefs`: each distinct field definition is
// stored once, under an id numbered in the order the fields first use it.
export function internFieldDefinitions(
  entries: Iterable<[fieldName: string, def: FieldDefinition]>,
): Pick<Definition, 'fields' | 'fieldDefs'> {
  let fields: Definition['fields'] = {};
  let fieldDefs: Definition['fieldDefs'] = {};
  let ids = new Map<string, string>();
  for (let [fieldName, def] of entries) {
    let contentKey = stableStringify(def);
    let id = ids.get(contentKey);
    if (id === undefined) {
      id = `f${ids.size}`;
      ids.set(contentKey, id);
      fieldDefs[id] = def;
    }
    fields[fieldName] = id;
  }
  return { fields, fieldDefs };
}
