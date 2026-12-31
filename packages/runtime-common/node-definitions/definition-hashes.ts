import { computeContentHash } from '../content-hash.ts';
import type { Definition, FieldDefinition } from '../definitions.ts';
import { isPlainObject } from '../is-plain-object.ts';

// What definition parity compares, and the hashes a Node entry and a verdict
// record of it, which tell what changed since a definition was checked.
// `indexer_version` covers this file, so a change to what is compared rebuilds
// every Node entry, and gives each definition a new hash where what it now
// covers differs.

// The parts of a definition that are compared, each with the code a
// difference in it is recorded with.
export const DEFINITION_CODES = {
  type: 'kind',
  codeRef: 'code-ref',
  displayName: 'display-name',
  operations: 'operations',
} as const satisfies Record<
  Exclude<keyof Definition, 'fields' | 'fieldDefs'>,
  string
>;

// The parts of each field's definition that are compared. Fields are compared
// by name.
export const FIELD_CODES = {
  type: 'field-kind',
  isPrimitive: 'is-primitive',
  isComputed: 'is-computed',
  fieldOrCard: 'field-type',
  serializerName: 'serializer-name',
  query: 'query',
  searchable: 'searchable',
  ownRealm: 'own-realm',
} as const satisfies Record<keyof FieldDefinition, string>;

// The code a difference in `types`, the adoption chain recorded beside a
// definition, is recorded with. Its entries are compared in order.
export const TYPES_CODE = 'types';

// A hash of what parity covers in a definition, and of `types`. Two
// definitions have the same hash when they agree on all of it, whatever the
// order of their keys. It covers the codes too, so that comparing one more
// part gives every definition a new hash, and a `match` recorded before that
// part was compared is checked again.
export function definitionHash(
  definition: Definition,
  types: string[],
): string {
  let fields: Record<string, unknown> = {};
  for (let name of Object.keys(definition.fields)) {
    let field = definition.fieldDefs[definition.fields[name]];
    fields[name] = field ? pick(field, Object.keys(FIELD_CODES)) : null;
  }
  return computeContentHash(
    canonicalJSON({
      ...pick(definition, Object.keys(DEFINITION_CODES)),
      fields,
      types,
      compared: {
        definition: DEFINITION_CODES,
        field: FIELD_CODES,
        types: TYPES_CODE,
      },
    }),
  );
}

// A hash of a definition's operations alone, which decide who may do what, so
// that an edit to them can be told from any other (ADR 075 §1.4).
export function operationsHash({ operations }: Definition): string {
  return computeContentHash(canonicalJSON(operations ?? {}));
}

// A hash of the sources a Node build read: each module it reached, by URL,
// with the content hash of its source, or 'missing' for one that doesn't
// exist. A Node entry hashes the realms' modules and the base realm's apart:
// the base realm's change only with a deploy, so a definition a deploy changes
// from the same realm sources reads as a builder change, which isn't trusted
// until it is checked, and one it leaves the same is only due a check.
export function sourceHash(sources: Map<string, string>): string {
  return computeContentHash(
    JSON.stringify([...sources].sort(([a], [b]) => (a < b ? -1 : 1))),
  );
}

function pick(value: object, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.map((key) => [key, (value as Record<string, unknown>)[key]]),
  );
}

// JSON with each object's keys sorted and its `undefined` keys left out, as a
// value is once stored.
function canonicalJSON(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    isPlainObject(inner)
      ? Object.fromEntries(
          Object.keys(inner)
            .sort()
            .map((key) => [key, inner[key]]),
        )
      : inner,
  );
}
