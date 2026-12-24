import {
  codeRefWithAbsoluteIdentifier,
  getImmediateFieldDef,
  isResolvedCodeRef,
  type CodeRef,
  type Definition,
  type FieldDefinition,
} from './index.ts';
import {
  type LooseSingleCardDocument,
  type CardResource,
  type Relationship,
  relationshipEntries,
  isCodeRef,
} from './index.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import { isPrefixForm } from './realm-identifiers.ts';
import { isMeta, type CardFields, type Meta } from './resource-types.ts';
import type { DefinitionLookup } from './definition-lookup.ts';
import { serialize as serializeCodeRef } from './serializers/code-ref.ts';
import {
  isScopedReference,
  maybeRelativeReference as makeRelativeReference,
  portableReference,
} from './url.ts';

// A field the caller sent that the card's type doesn't declare, which the
// serializer leaves out of what it stores. An attribute is named by its path,
// a nested field with dots and without the index of a list item, so a field
// misspelled in every item of a list is named once (`addresses.stret`). A
// relationship is named the same way, by its key without list indexes, so a
// field of many links is named once however many links it carries. A compound
// or link field sent as something other than an object is named itself.
//
// `path` holds the names one by one (a relationship's as its single name), so
// a caller can compare them against what was sent without joining them; they
// are joined with dots only for the name a caller is shown.
export interface DroppedField {
  kind: 'attribute' | 'relationship';
  path: string[];
}

// A relationship key without its list indexes (`friends.1` is `friends`,
// `items.0.author` is `items.author`), the name a dropped relationship is
// reported by.
export function relationshipFieldName(key: string): string {
  return key.replace(/\.\d+/g, '');
}

export default async function serialize({
  doc,
  definition,
  relativeTo,
  definitionLookup,
  virtualNetwork,
  onDropped,
}: {
  doc: LooseSingleCardDocument;
  definition: Definition;
  relativeTo: URL;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  // Told of each field left out because the type doesn't declare it. A
  // computed field is left out too, and isn't told of: its value comes from
  // the card, so sending one is not a mistake in what the caller meant to save.
  onDropped?: (dropped: DroppedField) => void;
}): Promise<LooseSingleCardDocument> {
  // `meta.realmURL` is a `RealmIdentifier`, so it may be a registered prefix
  // rather than a URL. Resolve it through the VirtualNetwork this function is
  // already handed, which is what turns either form into a URL.
  const realmURL = doc.data.meta?.realmURL
    ? virtualNetwork.toURL(doc.data.meta.realmURL)
    : undefined;

  const codeRefOpts = {
    relativeTo,
    trimExecutableExtension: true as true,
    virtualNetwork,
  };
  const metaCodeRefOpts = {
    ...codeRefOpts,
    allowRelative: true as true,
    maybeRelativeReference: (reference: string) =>
      portableReference(
        new URL(reference, relativeTo),
        relativeTo,
        realmURL,
        virtualNetwork,
      ),
  };

  const result: LooseSingleCardDocument = {
    data: {
      ...doc.data,
    },
  };

  if (result.data.meta?.adoptsFrom) {
    result.data.meta.adoptsFrom = serializeCodeRef(
      result.data.meta.adoptsFrom,
      doc,
      undefined,
      metaCodeRefOpts,
    ) as any;
  }

  if (result.data.meta?.fields) {
    result.data.meta.fields = processMetaFields({
      fields: result.data.meta.fields,
      doc,
      relativeTo,
      codeRefOpts: metaCodeRefOpts,
    });
  }

  if (doc.data.attributes) {
    result.data.attributes = await processAttributes({
      attributes: doc.data.attributes,
      definition,
      metaFields: doc.data.meta?.fields,
      doc,
      relativeTo,
      codeRefOpts: metaCodeRefOpts,
      definitionLookup,
      virtualNetwork,
      onDropped,
    });
  }

  if (doc.data.relationships) {
    const processedRelationships = await processRelationships({
      relationships: doc.data.relationships,
      definition,
      metaFields: doc.data.meta?.fields,
      relativeTo,
      realmURL,
      definitionLookup,
      virtualNetwork,
      onDropped,
    });
    // `result` starts as a copy of the document, so a card none of whose
    // relationships the type declares would otherwise keep them as sent.
    if (processedRelationships) {
      result.data.relationships = processedRelationships;
    } else {
      delete result.data.relationships;
    }
  }

  delete result.data.id;
  delete result.data.lid;
  delete result.data.meta.realmInfo;
  delete result.data.meta.realmURL;
  delete result.data.meta.lastModified;
  delete result.data.meta.resourceCreatedAt;
  // The fingerprint of the file's own bytes, reported on a write response.
  // Storing it inside those bytes would make it a statement about the file as
  // it was before this write, and change the very content it describes.
  delete result.data.meta.version;
  // Serve-time join output (the durable capture URLs of whatever instance
  // the doc was GET from) — persisting an echo would pin a copied card's
  // source file to the original's captures.
  delete result.data.meta.captures;
  // How a search row carrying this card was served, not a fact about the card:
  // a client writing back a row whose relationships were withheld echoes it.
  delete result.data.meta.relationshipsWithheld;
  delete result.included;
  delete result.data.links;
  result.data.type = 'card';

  if (result.data.relationships) {
    for (let { relationship } of relationshipEntries(
      result.data.relationships,
    )) {
      delete relationship.data;
    }
  }

  return result;
}

// Recurse one level at a time, switching to the child `Definition`
// whenever we descend into a non-primitive field. Each segment of a
// nested path is resolved via the *current* definition's immediate
// field map; this matches the new top-level-only `Definition.fields`
// shape and avoids relying on dotted-path materialization.
//
// `metaFields` carries the doc's `meta.fields` sub-tree at the current
// recursion level. For fields whose stored value is a polymorphic
// override (a `FieldDef` subclass that's not the field's declared
// type — common for `containsMany(FieldDef)` / `contains(FieldDef)`
// holders), the per-item meta entry's `adoptsFrom` names the actual
// type. We use that override in preference to the field's declared
// `fieldOrCard` when fetching the child definition; otherwise nested
// fields on the polymorphic subtype would be missing from the child
// definition lookup and the values would silently drop.
//
// A compound field's child definition is not always resolvable: when
// the field's declared type is an unexported class, its `fieldOrCard`
// is a `fieldOf`/`ancestorOf` ref and the definition store only holds
// entries for exports. Values under such a field can't be walked
// schema-aware, so they pass through verbatim — this serializer's
// output overwrites the stored source, and unnormalized inner code
// refs are recoverable where dropped field data is not.
async function processAttributes({
  attributes,
  definition,
  metaFields,
  doc,
  relativeTo,
  codeRefOpts,
  definitionLookup,
  virtualNetwork,
  onDropped,
  path = [],
}: {
  attributes: Record<string, any>;
  definition: Definition;
  metaFields: CardFields | undefined;
  doc: LooseSingleCardDocument;
  relativeTo: URL;
  codeRefOpts: {
    relativeTo: URL;
    trimExecutableExtension: true;
    virtualNetwork: VirtualNetwork;
    allowRelative?: true;
    maybeRelativeReference?: (reference: string) => string;
  };
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  onDropped?: (dropped: DroppedField) => void;
  // The names of the fields these attributes sit in, for naming a dropped one.
  path?: string[];
}): Promise<Record<string, any>> {
  const result: Record<string, any> = {};

  for (const [fieldName, fieldValue] of Object.entries(attributes)) {
    const fieldDefinition = getImmediateFieldDef(definition, fieldName);

    if (!fieldDefinition) {
      onDropped?.({ kind: 'attribute', path: [...path, fieldName] });
      continue;
    }
    if (fieldDefinition.isComputed) {
      continue;
    }

    // if we have new primitives that are serialized with URL's besides
    // code-refs, then we need to handle them here...
    if (
      fieldDefinition.serializerName === 'code-ref' &&
      isCodeRef(fieldValue)
    ) {
      result[fieldName] = serializeCodeRef(
        fieldValue,
        doc,
        undefined,
        codeRefOpts,
      ) as any;
      continue;
    }

    // `null` is a value any field can hold, a compound or plural one included.
    // It has no nested fields to walk, so it's stored as it is.
    if (fieldValue === null) {
      result[fieldName] = null;
      continue;
    }

    let metaForField = metaFields?.[fieldName];

    if (fieldDefinition.type === 'containsMany') {
      if (!Array.isArray(fieldValue)) {
        throw new Error(
          `Field '${fieldName}' is containsMany but value is not an array`,
        );
      }
      if (fieldDefinition.isPrimitive) {
        result[fieldName] = fieldValue;
      } else {
        let metaArray = Array.isArray(metaForField) ? metaForField : undefined;
        result[fieldName] = await Promise.all(
          fieldValue.map(async (item, index) => {
            if (item === null) {
              return null;
            }
            let itemMeta = metaArray?.[index];
            let itemAdoptsFrom = isMeta(itemMeta)
              ? itemMeta.adoptsFrom
              : undefined;
            let itemNestedFields = isMeta(itemMeta)
              ? itemMeta.fields
              : undefined;
            let childDef = await resolveChildDef(
              fieldDefinition,
              itemAdoptsFrom,
              relativeTo,
              definitionLookup,
              virtualNetwork,
            );
            if (!childDef) {
              return item;
            }
            if (!isFieldObject(item)) {
              onDropped?.({ kind: 'attribute', path: [...path, fieldName] });
              return {};
            }
            return await processAttributes({
              attributes: item,
              definition: childDef,
              metaFields: itemNestedFields,
              doc,
              relativeTo,
              codeRefOpts,
              definitionLookup,
              virtualNetwork,
              onDropped,
              path: [...path, fieldName],
            });
          }),
        );
      }
    } else if (fieldDefinition.isPrimitive) {
      result[fieldName] = fieldValue;
    } else {
      let polymorphicAdoptsFrom = isMeta(metaForField)
        ? metaForField.adoptsFrom
        : undefined;
      let nestedMetaFields = isMeta(metaForField)
        ? metaForField.fields
        : undefined;
      let childDef = await resolveChildDef(
        fieldDefinition,
        polymorphicAdoptsFrom,
        relativeTo,
        definitionLookup,
        virtualNetwork,
      );
      if (!childDef) {
        result[fieldName] = fieldValue;
        continue;
      }
      if (!isFieldObject(fieldValue)) {
        onDropped?.({ kind: 'attribute', path: [...path, fieldName] });
        result[fieldName] = {};
        continue;
      }
      result[fieldName] = await processAttributes({
        attributes: fieldValue,
        definition: childDef,
        metaFields: nestedMetaFields,
        doc,
        relativeTo,
        codeRefOpts,
        definitionLookup,
        virtualNetwork,
        onDropped,
        path: [...path, fieldName],
      });
    }
  }

  return result;
}

// Whether a compound or link field's value is an object whose fields can be
// walked. Anything else (text, a number, a list) holds none of the fields its
// type declares, so the field is stored empty and named as dropped once,
// rather than walked as if each character or item were a field. `null` is
// left to the walk.
function isFieldObject(value: unknown): boolean {
  return value === null || (typeof value === 'object' && !Array.isArray(value));
}

// Pick the child Definition for a non-primitive field. If the doc
// supplies a polymorphic `adoptsFrom` (per-instance override), use
// that. Otherwise fall back to the field's declared `fieldOrCard`
// type. Either source's CodeRef may be relative; resolve to absolute
// before looking up.
//
// Returns undefined ONLY for a code ref that can't name an export (a
// `fieldOf`/`ancestorOf` ref for an unexported class) — the callers'
// preserve-verbatim handling is scoped to exactly that case. A
// resolved ref whose definition is genuinely missing never gets here:
// `lookupDefinition` throws for it, failing the write loudly instead
// of silently preserving under a stale schema.
async function resolveChildDef(
  fieldDefinition: FieldDefinition,
  polymorphicAdoptsFrom: CodeRef | undefined,
  relativeTo: URL,
  definitionLookup: DefinitionLookup,
  virtualNetwork: VirtualNetwork,
): Promise<Definition | undefined> {
  let codeRef = polymorphicAdoptsFrom
    ? codeRefWithAbsoluteIdentifier(
        polymorphicAdoptsFrom,
        relativeTo,
        undefined,
        virtualNetwork,
      )
    : fieldDefinition.fieldOrCard;
  if (!isResolvedCodeRef(codeRef)) {
    return undefined;
  }
  return await definitionLookup.lookupDefinition(codeRef);
}

// What a relationship's `links.self` should be stored as.
//
// Inside the writing realm a link is stored relative, whichever form the
// client sent. Outside it, a scoped reference is stored exactly as sent, and a
// URL is stored by its realm's registered prefix when that realm has one, so
// the catalog is written as `@cardstack/catalog/…` however the client spelled
// it. A URL in a realm with no registered prefix is stored resolved.
//
// Whether a link is inside the realm is decided in URL space, so the link is
// resolved before the question is asked: `relativeTo` is always a URL here,
// and `relativeReference` refuses a mixed RRI/URL pair rather than resolve
// across forms — handing it a scoped reference returns that reference
// unchanged, which looks like "cannot be relativized" even for a link into
// this very realm.
//
// Storing a resolved URL for a link into a realm that has a registered prefix
// is the bug this exists to prevent: it bakes whatever URL the linked realm answers to in this
// environment into a realm that is version controlled.
export function storedRelationshipLink(
  selfLink: string,
  relativeTo: URL,
  realmURL: URL,
  virtualNetwork: VirtualNetwork,
): string {
  // A scoped reference whose prefix this process has not registered cannot be
  // resolved, and asking anyway is worse than not asking: `resolveURL` treats
  // it as a relative reference and joins it against the base, so
  // `@scope/name/x` comes back as a URL *inside* the writing realm and then
  // relativizes to `./@scope/name/x`. It is absolute and cross-realm by
  // construction, so store it exactly as sent.
  if (!virtualNetwork.isRegisteredPrefix(selfLink) && isPrefixForm(selfLink)) {
    return selfLink;
  }
  let resolved: URL;
  try {
    resolved = virtualNetwork.resolveURL(selfLink, relativeTo);
  } catch (e) {
    // A reference that will not resolve is left exactly as it arrived.
    return selfLink;
  }
  let relative = makeRelativeReference(resolved, relativeTo, realmURL);
  if (
    relative === resolved.href &&
    isScopedReference(selfLink, virtualNetwork)
  ) {
    return selfLink;
  }
  if (relative === resolved.href) {
    return virtualNetwork.unresolveURL(resolved.href);
  }
  return relative;
}

// The card a stored relationship's `links.self` names.
//
// The inverse of `storedRelationshipLink`, and it has to be the realm's own
// resolution rather than URL math for the same reasons that one is: a link
// inside the writing realm is stored relative to the file that holds it, and a
// scoped reference is stored exactly as sent. A reader that resolved either by
// hand would get a URL inside the wrong realm.
//
// A reference that will not resolve comes back as it was stored, which is what
// `storedRelationshipLink` does with the same input — one unresolvable link is
// not a reason to refuse a read of every other one.
export function resolvedRelationshipLink(
  selfLink: string,
  relativeTo: URL,
  virtualNetwork: VirtualNetwork,
): string {
  try {
    return virtualNetwork.resolveURL(selfLink, relativeTo).href;
  } catch (e) {
    return selfLink;
  }
}

async function processRelationships({
  relationships,
  definition,
  metaFields,
  relativeTo,
  realmURL,
  definitionLookup,
  virtualNetwork,
  onDropped,
}: {
  relationships: NonNullable<CardResource['relationships']>;
  definition: Definition;
  metaFields: CardFields | undefined;
  relativeTo: URL;
  realmURL?: URL;
  definitionLookup: DefinitionLookup;
  virtualNetwork: VirtualNetwork;
  onDropped?: (dropped: DroppedField) => void;
}): Promise<NonNullable<CardResource['relationships']> | undefined> {
  const result: NonNullable<CardResource['relationships']> = {};

  const normalizeRelationship = (relationship: Relationship): Relationship => {
    const processedValue = { ...relationship };

    if (processedValue.links && 'self' in processedValue.links) {
      // Handle both truthy and null values for links.self
      if (processedValue.links.self !== null) {
        let selfLink = processedValue.links.self;
        if (realmURL && selfLink) {
          selfLink = storedRelationshipLink(
            selfLink,
            relativeTo,
            realmURL,
            virtualNetwork,
          );
        }
        processedValue.links = {
          self: selfLink,
        };
      } else {
        // Preserve null values
        processedValue.links = { self: null };
      }
    } else if (
      processedValue.data &&
      !Array.isArray(processedValue.data) &&
      'id' in processedValue.data
    ) {
      processedValue.links = { self: processedValue.data.id };
      delete processedValue.data;
    } else if (
      processedValue.data &&
      !Array.isArray(processedValue.data) &&
      'lid' in processedValue.data
    ) {
      processedValue.links = { self: null };
      delete processedValue.data;
    } else {
      delete processedValue.links;
    }

    delete processedValue.data;

    return processedValue;
  };

  for (const [relationshipKey, value] of Object.entries(relationships)) {
    // Relationship paths are emitted by the host with optional `.N`
    // suffixes for linksToMany entries (e.g. `friends.0`) and
    // intermediate-card prefixes for nested relationships
    // (e.g. `inners.0.other`). The path is resolved through the
    // immediate field maps, descending into linked card definitions on
    // demand. Polymorphic overrides live in
    // `metaFields[fieldName].adoptsFrom`, or in the entry for the item an
    // index names; when a segment has one, the traversal uses it for the
    // next lookup.
    const fieldDefinition = await resolveDottedFieldDef(
      definition,
      relationshipKey,
      metaFields,
      relativeTo,
      definitionLookup,
      virtualNetwork,
    );

    if (fieldDefinition === 'unresolvable') {
      // The path crosses a compound field whose child definition can't
      // be resolved (an unexported class). We can't tell what kind of
      // relationship this is, but we know the card declares the holder
      // field — preserve the relationship rather than dropping it.
      if (Array.isArray(value)) {
        result[relationshipKey] = value.map((entry) =>
          normalizeRelationship(entry),
        );
      } else if (Array.isArray(value.data)) {
        // JSON:API to-many `data: [...]` form. `normalizeRelationship`
        // only derives links from a single-resource `data`, so expand to
        // the indexed keys to-many relationships are stored under, one
        // entry per resource identifier, before normalizing each.
        value.data.forEach((item, index) => {
          result[`${relationshipKey}.${index}`] = normalizeRelationship({
            ...(value.meta ? { meta: value.meta } : {}),
            data: item,
          });
        });
      } else {
        result[relationshipKey] = normalizeRelationship(value);
      }
      continue;
    }

    if (!fieldDefinition) {
      onDropped?.({
        kind: 'relationship',
        path: [relationshipFieldName(relationshipKey)],
      });
      continue;
    }
    if (fieldDefinition.isComputed) {
      continue;
    }

    if (Array.isArray(value)) {
      result[relationshipKey] = value.map((entry) =>
        normalizeRelationship(entry),
      );
      continue;
    }

    if (
      fieldDefinition.type === 'linksToMany' &&
      value.data &&
      Array.isArray(value.data)
    ) {
      // Fan the JSON:API to-many `data: [...]` form out into indexed
      // keys, deriving each entry from its own resource identifier —
      // normalizeRelationship only converts a single-resource `data`,
      // so normalizing the array-valued relationship as one unit would
      // lose every target that has no relationship-level links.
      value.data.forEach((item, index) => {
        result[`${relationshipKey}.${index}`] = normalizeRelationship({
          ...(value.links ? { links: value.links } : {}),
          ...(value.meta ? { meta: value.meta } : {}),
          data: item,
        });
      });
    } else {
      result[relationshipKey] = normalizeRelationship(value);
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

// Walk a (possibly-dotted) relationship path from the root definition,
// descending one immediate field at a time and looking up the linked
// card's definition between segments. `metaFields` is the doc's
// `meta.fields` sub-tree at the root; we walk it in parallel with the
// path segments so polymorphic per-segment overrides drive the
// definition lookup. An index after a field (`items.0.author`) picks that
// item's entry when the field's `meta.fields` entry is a list, so each item
// of a list of subtypes is resolved by its own type.
//
// Returns `undefined` when a segment does not exist on its definition
// (or descends past a primitive) — the path names nothing the card
// declares. Returns `'unresolvable'` when a segment exists but its
// child definition can't be resolved (an unexported class), so the
// caller can preserve the value rather than treat it as unknown.
async function resolveDottedFieldDef(
  rootDefinition: Definition,
  dottedPath: string,
  metaFields: CardFields | undefined,
  relativeTo: URL,
  definitionLookup: DefinitionLookup,
  virtualNetwork: VirtualNetwork,
): Promise<FieldDefinition | 'unresolvable' | undefined> {
  let segments = dottedPath.split('.');
  let current: Pick<Definition, 'fields' | 'fieldDefs'> = rootDefinition;
  let currentMeta = metaFields;
  for (let i = 0; i < segments.length; i++) {
    let name = segments[i];
    let fieldDef = getImmediateFieldDef(current, name);
    if (!fieldDef) {
      return undefined;
    }
    let index: number | undefined;
    if (/^\d+$/.test(segments[i + 1] ?? '')) {
      index = Number(segments[++i]);
    }
    if (i === segments.length - 1) {
      return fieldDef;
    }
    if (fieldDef.isPrimitive) {
      return undefined;
    }
    let fieldMeta = currentMeta?.[name];
    let metaForSeg = Array.isArray(fieldMeta)
      ? index !== undefined
        ? fieldMeta[index]
        : undefined
      : fieldMeta;
    let polymorphicAdoptsFrom = isMeta(metaForSeg)
      ? metaForSeg.adoptsFrom
      : undefined;
    let next = await resolveChildDef(
      fieldDef,
      polymorphicAdoptsFrom,
      relativeTo,
      definitionLookup,
      virtualNetwork,
    );
    if (!next) {
      return 'unresolvable';
    }
    current = next;
    currentMeta = isMeta(metaForSeg) ? metaForSeg.fields : undefined;
  }
  return undefined;
}

function processMetaFields({
  fields,
  doc,
  relativeTo,
  codeRefOpts,
}: {
  fields: CardFields;
  doc: LooseSingleCardDocument;
  relativeTo: URL;
  codeRefOpts: {
    relativeTo: URL;
    trimExecutableExtension: true;
    virtualNetwork: VirtualNetwork;
    allowRelative?: true;
    maybeRelativeReference?: (reference: string) => string;
  };
}): CardFields {
  const result: CardFields = {};
  for (const [fieldName, fieldValue] of Object.entries(fields)) {
    if (Array.isArray(fieldValue)) {
      result[fieldName] = fieldValue.map((item) =>
        processMetaField({
          field: item,
          doc,
          relativeTo,
          codeRefOpts,
        }),
      );
    } else {
      result[fieldName] = processMetaField({
        field: fieldValue,
        doc,
        relativeTo,
        codeRefOpts,
      });
    }
  }

  return result;
}

function processMetaField({
  field,
  doc,
  relativeTo,
  codeRefOpts,
}: {
  field: Partial<Meta>;
  doc: LooseSingleCardDocument;
  relativeTo: URL;
  codeRefOpts: {
    relativeTo: URL;
    trimExecutableExtension: true;
    virtualNetwork: VirtualNetwork;
    allowRelative?: true;
    maybeRelativeReference?: (reference: string) => string;
  };
}): Partial<Meta> {
  const result = { ...field };
  if (result.adoptsFrom && isCodeRef(result.adoptsFrom)) {
    result.adoptsFrom = serializeCodeRef(
      result.adoptsFrom,
      doc,
      undefined,
      codeRefOpts,
    ) as any;
  }
  if (result.fields) {
    result.fields = processMetaFields({
      fields: result.fields,
      doc,
      relativeTo,
      codeRefOpts,
    });
  }

  return result;
}
