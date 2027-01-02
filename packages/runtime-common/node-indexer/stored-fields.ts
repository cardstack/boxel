import type { CardStore } from '@cardstack/base/card-api';

import { isCardResource, isRelationship } from '../card-document-shape.ts';
import type { CodeRef } from '../code-ref.ts';
import type { ResolvedDefinition } from '../definition-resolver/types.ts';
import type { FieldDefinition } from '../definitions.ts';
import { internalKeyOf } from '../internal-key.ts';
import {
  isPrefixForm,
  isUrlLike,
  resolveRRIReference,
  type RealmResourceIdentifier,
} from '../realm-identifiers.ts';
import type {
  CardFields,
  LooseCardResource,
  Meta,
  Relationship,
} from '../resource-types.ts';
import { getSerializer, type SerializerName } from '../serializers/index.ts';

import { DefinitionUnsupportedError } from './definition-errors.ts';

// Reads a card's stored fields from its file, by the rules card-api hydrates
// an instance with (`_updateFromSerialized` and each field class's
// `deserialize` in `packages/base/card-api.gts`), without loading the card's
// code. A change to those rules needs the same change here; the row-parity
// tests compare the two.

export interface CardContext {
  // The card's canonical identifier, without `.json`. References in its file
  // are relative to it.
  id: RealmResourceIdentifier;
  // The realm the card is in, whose `realm.json` an `ownRealm` link leads to.
  // Absent when that can't be told, as for a card on a server that didn't say.
  realmURL?: URL;
  // The resolved definition a code ref names. The ref's module is absolute, in
  // URL or prefix form, and may have its extension. The ref may be a `fieldOf`
  // or `ancestorOf` one, which `resolveDefinition` builds. Throws when there is
  // no such definition, or when the Node indexer can't use it: one marked
  // `rejected` can lack fields.
  lookupDefinition(codeRef: CodeRef): Promise<ResolvedDefinition>;
}

// A card, or a compound value inside one, as its file holds it.
export interface StoredFields {
  // The value's own definition, which is a subtype of its field's when the
  // file says so.
  definition: ResolvedDefinition;
  isCard: boolean;
  // The id of the card whose file holds the value, which its references are
  // relative to. A formula can put a compound value of a linked card in
  // another card's field.
  base: RealmResourceIdentifier;
  // By field name. The file has no computed fields: `evaluateComputedFields`
  // adds those that have a value. A primitive or a link the file
  // doesn't have is left out, where one it holds `null` for is `null`. A
  // computed primitive that is `undefined` in JavaScript is present, as that. A
  // missing compound value is present, as an empty one, and a missing
  // `containsMany` as an empty list.
  values: Map<string, StoredValue>;
  // The subtypes the file names for contained values, by field name, or
  // `field.N` for an item of a list.
  subtypes: Map<string, ResolvedDefinition>;
  // The computed fields that have no value because it would depend on a
  // query's results. Empty until `evaluateComputedFields` runs.
  queryDependent: Set<string>;
}

export type StoredValue =
  | { kind: 'primitive'; value: unknown }
  | { kind: 'primitives'; values: unknown[] | null }
  | { kind: 'compound'; value: StoredFields }
  | { kind: 'compounds'; values: StoredFields[] | null }
  // A link's reference as the file spells it, or `null` for an empty link.
  | { kind: 'link'; reference: string | null }
  | { kind: 'links'; references: (string | null)[] };

const booleanFieldKey = '@cardstack/base/boolean/default';

export async function readStoredFields(
  resource: LooseCardResource,
  context: CardContext,
): Promise<StoredFields> {
  let definition = await lookup(resource.meta.adoptsFrom, context);
  return await readFields(definition, resource, true, context, []);
}

async function readFields(
  definition: ResolvedDefinition,
  resource: LooseCardResource,
  isCard: boolean,
  context: CardContext,
  // The definitions of the missing compound values this one is inside of.
  emptyWithin: string[],
): Promise<StoredFields> {
  let subtypes: StoredFields['subtypes'] = new Map();
  let values: StoredFields['values'] = new Map();
  let entries = Object.entries({
    ...resource.attributes,
    ...linksByField(resource.relationships),
  });
  for (let [name, value] of entries) {
    let field = fieldNamed(definition, name);
    // An entry the definition has no field for is left out of the row. So is
    // one for a computed field, though card-api reads it, and fails the card
    // when it is malformed.
    if (field && !field.isComputed && !(isCard && name === 'id')) {
      values.set(
        name,
        await readField(name, field, value, resource, subtypes, context),
      );
    }
  }
  for (let name of Object.keys(definition.fields)) {
    let field = fieldNamed(definition, name)!;
    if (field.ownRealm) {
      // Without a realm the link has no target, and is left out.
      if (context.realmURL) {
        values.set(name, {
          kind: 'link',
          reference: `${context.realmURL.href}realm`,
        });
      }
    } else if (!field.isComputed && !values.has(name)) {
      let value = await missingValue(name, field, context, emptyWithin);
      if (value) {
        values.set(name, value);
      }
    }
  }
  return {
    definition,
    isCard,
    base: context.id,
    values,
    subtypes,
    queryDependent: new Set(),
  };
}

// The resource's own links by field name, those of a `linksToMany` gathered
// from their `field.N` keys in the order the file has them. A key of a nested
// field's link is left out.
function linksByField(
  relationships: LooseCardResource['relationships'],
): Record<string, unknown> {
  let single: Record<string, unknown> = Object.create(null);
  let lists: Record<string, unknown[]> = Object.create(null);
  for (let [key, relationship] of Object.entries(relationships ?? {})) {
    let [name, index, ...rest] = key.split('.');
    if (index === undefined) {
      single[name] = relationship;
    } else if (rest.length === 0 && /^\d+$/.test(index)) {
      (lists[name] ??= []).push(relationship);
    }
  }
  return { ...single, ...lists };
}

async function readField(
  name: string,
  field: FieldDefinition,
  value: any,
  resource: LooseCardResource,
  subtypes: StoredFields['subtypes'],
  context: CardContext,
): Promise<StoredValue> {
  let meta = resource.meta.fields?.[name];
  switch (field.type) {
    case 'linksTo':
      return { kind: 'link', reference: linkReference(name, value) || null };
    case 'linksToMany':
      return {
        kind: 'links',
        references: linkList(name, value).map((item) =>
          linkReference(name, item),
        ),
      };
    case 'contains': {
      let subtype = Array.isArray(meta)
        ? undefined
        : await subtypeOf(meta, context);
      if (field.isPrimitive) {
        // A subtype of some other type is ignored.
        if (subtype && isSubtypeOf(subtype, field)) {
          subtypes.set(name, subtype);
        }
        return {
          kind: 'primitive',
          value: await deserialize(field.serializerName, value, context),
        };
      }
      if (Array.isArray(meta)) {
        throw new Error(`meta.fields for contains field '${name}' is an array`);
      }
      if (subtype) {
        assertSubtype(name, subtype, field);
        subtypes.set(name, subtype);
      }
      return {
        kind: 'compound',
        value: await readCompound(
          subtype ?? (await context.lookupDefinition(field.fieldOrCard)),
          await deserialize(field.serializerName, value, context),
          nestedRelationships(resource.relationships, `${name}.`),
          meta,
          context,
        ),
      };
    }
    case 'containsMany': {
      // Read before the list is, since card-api loads the type of every entry,
      // those past the end of the list included.
      let itemTypes: (ResolvedDefinition | undefined)[] = [];
      if (!field.isPrimitive && Array.isArray(meta)) {
        for (let itemMeta of meta) {
          itemTypes.push(await subtypeOf(itemMeta, context));
        }
      }
      if (value === null) {
        return field.isPrimitive
          ? { kind: 'primitives', values: null }
          : { kind: 'compounds', values: null };
      }
      if (!Array.isArray(value)) {
        throw new Error(`Expected array for field value ${name}`);
      }
      if (meta && !Array.isArray(meta)) {
        throw new Error(
          `meta.fields for containsMany field '${name}' is not an array`,
        );
      }
      if (field.isPrimitive) {
        let values: unknown[] = [];
        for (let [i, item] of value.entries()) {
          let key = `${name}.${i}`;
          let itemMeta = resource.meta.fields?.[key];
          let subtype = Array.isArray(itemMeta)
            ? undefined
            : await subtypeOf(itemMeta, context);
          if (subtype && isSubtypeOf(subtype, field)) {
            subtypes.set(key, subtype);
          }
          values.push(await deserialize(field.serializerName, item, context));
        }
        return { kind: 'primitives', values };
      }
      let declared = await context.lookupDefinition(field.fieldOrCard);
      let values: StoredFields[] = [];
      for (let [i, item] of value.entries()) {
        let subtype = itemTypes[i];
        if (subtype) {
          assertSubtype(name, subtype, field);
        }
        values.push(
          await readCompound(
            subtype ?? declared,
            await deserialize(field.serializerName, item, context),
            nestedRelationships(
              resource.relationships,
              `${name}.`,
              `${name}.${i}.`,
            ),
            meta?.[i],
            context,
          ),
        );
      }
      return { kind: 'compounds', values };
    }
  }
}

async function readCompound(
  definition: ResolvedDefinition,
  attributes: any,
  relationships: LooseCardResource['relationships'],
  meta: Partial<Meta> | undefined,
  context: CardContext,
): Promise<StoredFields> {
  let resource: LooseCardResource = {
    attributes,
    ...(relationships ? { relationships } : {}),
    meta: {
      adoptsFrom: definition.codeRef,
      ...(meta?.fields ? { fields: meta.fields } : {}),
    },
  };
  // card-api reads a value that isn't shaped like one as an empty value.
  if (!isCardResource(resource)) {
    resource = { meta: { adoptsFrom: definition.codeRef } };
  }
  return await readFields(definition, resource, false, context, []);
}

// The links of a value inside this resource, keyed as the value's own. With
// `itemPrefix`, the value is an item of a list, and the other items' links
// keep their keys, which name none of its fields.
function nestedRelationships(
  relationships: LooseCardResource['relationships'],
  fieldPrefix: string,
  itemPrefix = fieldPrefix,
): LooseCardResource['relationships'] {
  return (
    relationships &&
    Object.fromEntries(
      Object.entries(relationships)
        .filter(([key]) => key.startsWith(fieldPrefix))
        .map(([key, relationship]) => [
          key.startsWith(itemPrefix) ? key.slice(itemPrefix.length) : key,
          relationship,
        ]),
    )
  );
}

// What card-api gives for a field the file doesn't have, or undefined for one
// that has no value.
export async function missingValue(
  name: string,
  field: FieldDefinition,
  context: CardContext,
  emptyWithin: string[],
): Promise<StoredValue | undefined> {
  if (field.type === 'containsMany') {
    return field.isPrimitive
      ? { kind: 'primitives', values: [] }
      : { kind: 'compounds', values: [] };
  }
  if (field.type !== 'contains') {
    return undefined;
  }
  if (field.isPrimitive) {
    // `BooleanField` is the one base field with an `emptyValue`, `false`. A
    // realm's own field may use its serializer without extending it.
    return field.serializerName === 'boolean' &&
      typeKeys(await context.lookupDefinition(field.fieldOrCard)).includes(
        booleanFieldKey,
      )
      ? { kind: 'primitive', value: false }
      : undefined;
  }
  let key = internalKeyOf(field.fieldOrCard);
  if (emptyWithin.includes(key)) {
    throw new Error(`field '${name}' contains its own type, without end`);
  }
  let definition = await context.lookupDefinition(field.fieldOrCard);
  return {
    kind: 'compound',
    value: await readFields(
      definition,
      { meta: { adoptsFrom: definition.codeRef } },
      false,
      context,
      [...emptyWithin, key],
    ),
  };
}

async function deserialize(
  serializerName: SerializerName | undefined,
  value: unknown,
  context: CardContext,
): Promise<any> {
  return serializerName
    ? await getSerializer(serializerName).deserialize(
        value,
        context.id,
        undefined,
        // `absolute-code-ref` leaves a relative module as it is when it gets
        // no store. None of the serializers reads from it.
        {} as CardStore,
      )
    : value;
}

function linkList(name: string, value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  assertRelationship(name, value);
  return Array.isArray(value.data)
    ? value.data.map((item) => ({
        links: { self: item && 'id' in item ? (item.id ?? null) : null },
      }))
    : [];
}

function linkReference(name: string, value: unknown): string | null {
  assertRelationship(name, value);
  if (Array.isArray(value.data)) {
    throw new Error(
      `field '${name}' cannot deserialize a list of resource ids`,
    );
  }
  let id = value.data && 'id' in value.data ? value.data.id : undefined;
  return value.links?.self ?? id ?? null;
}

function assertRelationship(
  name: string,
  value: unknown,
): asserts value is Relationship {
  if (!isRelationship(value)) {
    throw new Error(
      `field '${name}' cannot deserialize a value that isn't a relationship`,
    );
  }
}

function fieldNamed(
  { fields, fieldDefs }: ResolvedDefinition,
  name: string,
): FieldDefinition | undefined {
  return Object.hasOwn(fields, name) ? fieldDefs[fields[name]] : undefined;
}

// The definition a contained value's own `adoptsFrom` names.
async function subtypeOf(
  meta: CardFields[string] | undefined,
  context: CardContext,
): Promise<ResolvedDefinition | undefined> {
  return meta && !Array.isArray(meta) && meta.adoptsFrom
    ? await lookup(meta.adoptsFrom, context)
    : undefined;
}

async function lookup(
  ref: CodeRef,
  context: CardContext,
): Promise<ResolvedDefinition> {
  return await context.lookupDefinition(absoluteRef(ref, context.id));
}

// A ref that a card's file names, with its module absolute.
export function absoluteRef(
  ref: CodeRef,
  cardId: RealmResourceIdentifier,
): CodeRef {
  return mapModule(ref, (module) => {
    // A file names a module by URL, by prefix or by a path that starts with
    // a dot or slash. Anything else is a package, which no realm serves.
    if (!isUrlLike(module) && !isPrefixForm(module)) {
      throw new Error(`Cannot resolve bare package specifier "${module}"`);
    }
    // A path that ends in a folder names the module beside it: a card in
    // `trip/Trip/` whose module is `trip.gts` names it as `..`.
    return resolveRRIReference(module, cardId).replace(/\/$/, '');
  });
}

export function mapModule(
  ref: CodeRef,
  map: (module: string) => string,
): CodeRef {
  return 'type' in ref
    ? { ...ref, card: mapModule(ref.card, map) }
    : { ...ref, module: map(ref.module) as RealmResourceIdentifier };
}

// The keys of a definition's type and of each type it adopts from.
export function typeKeys(definition: ResolvedDefinition): string[] {
  return [definition.codeRef, ...definition.extends].map((ref) =>
    internalKeyOf(ref),
  );
}

function isSubtypeOf(
  definition: ResolvedDefinition,
  { fieldOrCard }: FieldDefinition,
): boolean {
  if (typeKeys(definition).includes(internalKeyOf(fieldOrCard))) {
    return true;
  }
  if ('type' in fieldOrCard) {
    // A class its module doesn't export has a different name from each place
    // that reaches it, so a subtype can't be told from an unrelated type. The
    // browser, which has the classes, can tell.
    throw new DefinitionUnsupportedError(
      `cannot tell whether ${internalKeyOf(definition.codeRef)} is a ${internalKeyOf(fieldOrCard)}, which its module does not export`,
      ['unexported-field-type'],
    );
  }
  return false;
}

function assertSubtype(
  name: string,
  subtype: ResolvedDefinition,
  field: FieldDefinition,
) {
  if (!isSubtypeOf(subtype, field)) {
    throw new Error(
      `field '${name}' holds a ${internalKeyOf(subtype.codeRef)}, which is not a ${internalKeyOf(field.fieldOrCard)}`,
    );
  }
}
