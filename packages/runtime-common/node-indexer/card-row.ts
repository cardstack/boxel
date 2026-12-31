import type { SerializeOpts } from '@cardstack/base/card-api';

import type { CodeRef } from '../code-ref.ts';
import { captureNameURLFor } from '../capture-name-url.ts';
import { baseRef } from '../constants.ts';
import type { ResolvedDefinition } from '../definition-resolver/types.ts';
import type { SingleCardDocument } from '../document-types.ts';
import { internalKeyOf } from '../internal-key.ts';
import {
  isPrefixForm,
  resolveRRIReference,
  rri,
} from '../realm-identifiers.ts';
import type { CardFields, Meta, Relationship } from '../resource-types.ts';
import { getSerializer, type SerializerName } from '../serializers/index.ts';
import { maybeRelativeReference } from '../url.ts';
import {
  evaluateComputedFields,
  type ComputedFieldFacts,
  type ComputedFieldsInput,
} from './computed-fields.ts';
import {
  mapModule,
  readStoredFields,
  type StoredFields,
  type StoredValue,
} from './stored-fields.ts';

export interface CardRowInput extends ComputedFieldsInput {
  realmURL: URL;
}

// The part of a card's index row that comes from its file and its types alone.
export interface CardRow extends ComputedFieldFacts {
  // The card's document, without a computed field whose value depends on a
  // query's results.
  serialized: SingleCardDocument;
  // The card's own type, then each type it adopts from, through `BaseDef`.
  types: string[];
  displayNames: string[];
}

// Computes a card's row without loading its code. It writes the document the
// browser's index visit does (`packages/host/app/routes/render/meta.ts`,
// through `serializeCard` in `packages/base/card-serialization.ts`), but for
// the links whose targets the browser loaded (see `relativeTo`), and the search
// doc, which spells the links it doesn't expand the same way, made absolute.
//
// Throws when the file holds a value its field can't, as hydrating the card
// does; when the card, or a linked card its formulas read, has a computed field
// the Node indexer can't compute; when a linked card indexed without error has
// a file the Node indexer can't read; and when a formula runs out of time,
// which says nothing about its value.
export async function computeCardRow(input: CardRowInput): Promise<CardRow> {
  let stored = await readStoredFields(input.resource, input);
  let meta = metaOf(stored.definition, input);
  let { searchDoc, undefinedReads, errorRowReads, ...facts } =
    await evaluateComputedFields(stored, { ...input, meta });
  let {
    attributes,
    relationships,
    meta: fieldMeta,
  } = serializeFields(stored, {
    id: input.id,
    relativize: (reference) => relativeTo(input, reference),
  });
  return {
    serialized: {
      data: {
        type: 'card',
        id: input.id,
        attributes,
        ...(Object.keys(relationships).length > 0 ? { relationships } : {}),
        meta: { ...fieldMeta, realmURL: input.realmURL.href },
      },
    } as SingleCardDocument,
    types: typesOf(stored.definition),
    displayNames: stored.definition.displayNames,
    ...facts,
    // What the browser's index visit adds to every card's search doc, so that
    // one search can match the types and titles of cards and files alike.
    searchDoc: {
      ...searchDoc,
      _cardType: cardTypeName(stored.definition),
      ...('cardTitle' in searchDoc ? { _title: searchDoc.cardTitle } : {}),
    },
    undefinedReads: withTitle(undefinedReads),
    errorRowReads: errorRowReads.map(({ id, fields }) => ({
      id,
      fields: withTitle(fields),
    })),
  };
}

// The card's metadata, with the capture its type marks as its thumbnail. The URL
// is the one the capture will have, whether or not it has been taken yet, as the
// browser's index visit gives it (`declarationCapturesMeta` in
// `packages/host/app/routes/render.ts`).
function metaOf(
  { thumbnailCapture }: ResolvedDefinition,
  { id, realmURL, resolveURL, meta }: CardRowInput,
): CardRowInput['meta'] {
  let url = resolveURL(id, undefined)?.href;
  if (thumbnailCapture === undefined || !url?.startsWith(realmURL.href)) {
    return meta;
  }
  return {
    ...meta,
    captures: {
      [thumbnailCapture]: {
        url: captureNameURLFor({
          realmURL: realmURL.href,
          instanceLocalPath: url.slice(realmURL.href.length),
          name: thumbnailCapture,
        }),
        useAsThumbnail: true,
      },
    },
  };
}

// A definition's own type, then each type it adopts from, through `BaseDef`.
export function lineageOf({
  codeRef,
  extends: ancestors,
}: ResolvedDefinition): CodeRef[] {
  let refs = [codeRef, ...ancestors];
  return internalKeyOf(refs.at(-1)!) === internalKeyOf(baseRef)
    ? refs
    : [...refs, baseRef];
}

export function typesOf(definition: ResolvedDefinition): string[] {
  return lineageOf(definition).map((ref) => internalKeyOf(ref));
}

// Field paths, with that of the search doc's `_title` when the title it copies is
// one of them.
function withTitle(paths: readonly string[]): string[] {
  return paths.includes('cardTitle') ? ['_title', ...paths] : [...paths];
}

// The type's display name, or its class name when that is `Card`, as
// `friendlyCardType` in `packages/runtime-common/helpers/card-type-display-name.ts`
// gives it.
function cardTypeName({
  codeRef,
  typeName,
  displayNames,
}: ResolvedDefinition): string {
  if (typeName !== null && typeName !== 'Card') {
    return typeName;
  }
  // `displayNames` has the class name of every class that goes by `Card` but one
  // named `CardDef`, which is `Card` there. A class can be named `Card` too, and
  // is told apart by the name it is exported under.
  return displayNames[0] === 'Card' &&
    !('name' in codeRef && codeRef.name === 'Card')
    ? 'CardDef'
    : displayNames[0];
}

// How the document spells a reference: a prefix-form one as it is, and any
// other relative to the card when both are in its realm. This is
// `relativeReferenceFor` in `packages/base/card-serialization.ts`.
//
// `reference` is a link as the file spells it. The browser does the same for a
// link it didn't load, but spells a loaded target by the target's own `id`,
// which has no `.json` and is in prefix form for a realm that has one.
function relativeTo({ id, realmURL }: CardRowInput, reference: string): string {
  return isPrefixForm(reference)
    ? reference
    : maybeRelativeReference(
        rri(resolveRRIReference(reference, id)),
        id,
        realmURL,
      );
}

interface SerializeContext {
  id: string;
  relativize(reference: string): string;
}

interface SerializedFields {
  attributes: Record<string, unknown>;
  // Keyed by path: `field`, `field.N`, and `field.nested` or `field.N.nested`
  // for a link inside a compound value.
  relationships: Record<string, Relationship>;
  meta: Meta;
}

function serializeFields(
  stored: StoredFields,
  context: SerializeContext,
): SerializedFields {
  let attributes: SerializedFields['attributes'] = {};
  let relationships: SerializedFields['relationships'] = {};
  let fields: CardFields = {};
  let adoptsFrom = ({ codeRef }: ResolvedDefinition) =>
    mapModule(codeRef, context.relativize);

  for (let [name, id] of Object.entries(stored.definition.fields)) {
    let field = stored.definition.fieldDefs[id];
    // `id` is the resource's, not an attribute. A query's results change
    // without the card changing, so the index leaves them out.
    if (name === 'id' || field.query) {
      continue;
    }
    let value: StoredValue | undefined = stored.values.get(name);
    if (!value) {
      if (field.type === 'contains' && !field.isComputed) {
        attributes[name] = null;
      }
      continue;
    }
    switch (value.kind) {
      case 'primitive': {
        // A computed compound value can be `null`, and card-api leaves such a
        // field out of the document.
        if (!field.isPrimitive) {
          break;
        }
        // Only a card's own fields take on the subtype the file names.
        let subtype = stored.isCard ? stored.subtypes.get(name) : undefined;
        attributes[name] = serialize(
          subtype ? subtype.serializerName : field.serializerName,
          value.value,
          context,
        );
        if (subtype) {
          fields[name] = { adoptsFrom: adoptsFrom(subtype) };
        }
        break;
      }
      case 'primitives':
        attributes[name] =
          value.values?.map(
            (item) => serialize(field.serializerName, item, context) ?? null,
          ) ?? null;
        for (let i of value.values?.keys() ?? []) {
          let key = `${name}.${i}`;
          let subtype = stored.subtypes.get(key);
          if (subtype) {
            fields[key] = { adoptsFrom: adoptsFrom(subtype) };
          }
        }
        break;
      case 'compound': {
        let nested = serializeFields(value.value, context);
        attributes[name] = nested.attributes;
        addNested(relationships, name, nested);
        let meta = nestedMeta(
          nested,
          isDeclaredType(value.value, field.fieldOrCard) &&
            !(stored.isCard && stored.subtypes.has(name)),
        );
        if (Object.keys(meta).length > 0) {
          fields[name] = meta;
        }
        break;
      }
      case 'compounds': {
        let items = value.values?.map((item) => serializeFields(item, context));
        attributes[name] = items?.map((item) => item.attributes) ?? null;
        let metas = (items ?? []).map((item, i) => {
          addNested(relationships, `${name}.${i}`, item);
          return nestedMeta(
            item,
            isDeclaredType(value.values![i], field.fieldOrCard),
          );
        });
        if (metas.some((meta) => Object.keys(meta).length > 0)) {
          fields[name] = metas;
        }
        break;
      }
      case 'link':
        relationships[name] = linkTo(value.reference, stored, context);
        break;
      case 'links':
        if (value.references.length === 0) {
          relationships[name] = linkTo(null, stored, context);
        }
        for (let [i, reference] of value.references.entries()) {
          relationships[`${name}.${i}`] = linkTo(reference, stored, context);
        }
        break;
    }
  }
  if (
    lineageOf(stored.definition).some((ref) => internalKeyOf(ref) === routeKey)
  ) {
    compactRoute(attributes);
    relationships.instance ??= { links: { self: null } };
  }
  return {
    attributes,
    relationships,
    meta: {
      adoptsFrom: adoptsFrom(stored.definition),
      ...(Object.keys(fields).length > 0 ? { fields } : {}),
    },
  };
}

const routeKey = '@cardstack/base/realm-config/RoutingRuleField';

// Leaves out of a host route what it doesn't use, as `RoutingRuleField` does in
// its `[serialize]` (`packages/base/realm-config.gts`). That is the one override
// of `[serialize]` in the base realm, and a realm's own definition can't have
// one. A change to either needs the same change to the other.
function compactRoute(attributes: SerializedFields['attributes']) {
  for (let [key, value] of Object.entries(attributes)) {
    let { module, name } = (value ?? {}) as {
      module?: unknown;
      name?: unknown;
    };
    let isUnused =
      value == null ||
      (key === 'type' && typeof value === 'object' && !module && !name) ||
      (key === 'routes' && Array.isArray(value) && value.length === 0) ||
      ((key === 'match' || key === 'where') &&
        typeof value === 'object' &&
        Object.keys(value).length === 0);
    if (isUnused) {
      delete attributes[key];
    }
  }
}

function serialize(
  serializerName: SerializerName | undefined,
  value: unknown,
  { id, relativize }: SerializeContext,
): unknown {
  if (value == null) {
    return null;
  }
  return serializerName
    ? getSerializer(serializerName).serialize(
        value,
        { data: { type: 'card', id, attributes: {} } },
        undefined,
        { maybeRelativeReference: relativize } satisfies SerializeOpts,
      )
    : value;
}

// `owner` is the value whose link it is.
function linkTo(
  reference: string | null,
  { base }: StoredFields,
  { id, relativize }: SerializeContext,
): Relationship {
  if (reference !== null && base !== id) {
    reference = resolveRRIReference(reference, base);
  }
  return { links: { self: reference === null ? null : relativize(reference) } };
}

function addNested(
  relationships: SerializedFields['relationships'],
  path: string,
  nested: SerializedFields,
) {
  for (let [key, relationship] of Object.entries(nested.relationships)) {
    relationships[`${path}.${key}`] = relationship;
  }
}

// What the document says of a compound value's type: nothing when it is the
// one its field declares.
function nestedMeta({ meta }: SerializedFields, asDeclared: boolean) {
  let { adoptsFrom, ...rest } = meta;
  return asDeclared ? rest : { adoptsFrom, ...rest };
}

function isDeclaredType(
  { definition }: StoredFields,
  declared: Parameters<typeof internalKeyOf>[0],
): boolean {
  return internalKeyOf(definition.codeRef) === internalKeyOf(declared);
}
