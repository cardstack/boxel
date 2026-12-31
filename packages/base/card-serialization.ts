// --- Type Imports ---

import type {
  CardDocument,
  CardResource,
  CardResourceMeta,
  FileMetaResource,
  LooseCardResource,
  LooseFileMetaResource,
  LooseSingleCardDocument,
  LooseSingleFileMetaDocument,
  Meta,
  RealmResourceIdentifier,
  RuntimeDependencyTrackingContext,
  SingleFileMetaDocument,
} from '@cardstack/runtime-common';
import type { BaseDef, BaseDefConstructor, CardDef } from './card-api';
import type { FileDef } from './file-api';
import type { ResourceID } from '@cardstack/runtime-common';

// --- Runtime Imports ---

import { isEqual, merge } from 'lodash-es';
import {
  assertIsSerializerName,
  CardResourceType,
  fieldSerializer,
  FileMetaResourceType,
  getSerializer,
  humanReadable,
  identifyCard,
  isSingleCardDocument,
  isSingleFileMetaDocument,
  isPrefixForm,
  loadCardDef,
  localId,
  maybeRelativeReference,
  meta,
  primitive,
  relativeTo,
  resolveRRIReference,
  rri,
} from '@cardstack/runtime-common';
import {
  getFieldOverrides,
  getFields,
  isQueryTaintedField,
  peekAtField,
  serializedGet,
} from './field-support';

// --- Type Exports ---

export type JSONAPIResource =
  | {
      attributes: Record<string, any>;
      relationships?: Record<string, any>;
      meta?: Record<string, any>;
    }
  | {
      attributes?: Record<string, any>;
      relationships: Record<string, any>;
      meta?: Record<string, any>;
    };

export interface JSONAPISingleResourceDocument {
  data: Partial<JSONAPIResource> & { type: string } & { id?: string } & {
    lid?: string;
  };
  included?: (Partial<JSONAPIResource> & ResourceID)[];
}

export interface SerializeOpts {
  includeComputeds?: boolean;
  // Include link fields the card does not actually have. By default
  // serialization keeps only the relationships present in the card's data — a
  // set target or an authored empty `{ self: null }` — plus contained fields
  // (always present); set this to serialize every declared relationship,
  // including never-authored ones (as `{ self: null }`).
  includeUnrenderedFields?: boolean;
  useAbsoluteURL?: boolean;
  omitFields?: [typeof BaseDef];
  omitQueryFields?: boolean;
  // How much of the linked graph rides along in `included[]`. 'all' — the
  // default, and what a direct `serializeCard` call gets — serializes every
  // resident link target. 'local' serializes only the local (unsaved,
  // `lid`-bearing) targets reachable without crossing an excluded one: the
  // write shape, where `included` is a co-creation manifest and saved targets
  // are reference-only. 'none' serializes no link targets at all.
  //
  // An excluded target contributes its relationship entry only, and its own
  // linked graph is not traversed — which is the point: a new card linking
  // into a large saved graph serializes none of that graph on save. Under
  // 'local' that also bounds what a write co-creates to the local targets it
  // reaches directly. An unsaved card hanging off a saved link is not
  // co-created, because nothing the write persists could reference it: the
  // saved link's own file is not rewritten, and the write's response names
  // only the primary card, so its id would never reach the client.
  includedScope?: 'all' | 'local' | 'none';
  maybeRelativeReference?: (possibleReference: string) => string;
  overrides?: Map<string, typeof BaseDef>;
}

export interface DeserializeOpts {
  ignoreBrokenLinks?: true;
  dependencyTrackingContext?: RuntimeDependencyTrackingContext;
  // Opt-in per-field hydration timing. When a caller supplies the collector,
  // `_updateFromSerialized` accumulates each field's inclusive
  // deserialization wall-clock into it, keyed by dotted path, and threads
  // `hydrateFieldPath` down the recursion so a nested field's key names its
  // whole path from the root. Absent for every other caller, which then pays
  // one property read per field and allocates nothing — the interactive app
  // deserializes on its hot path too.
  hydrateFieldsMs?: Record<string, number>;
  // The path of the field whose value is currently being deserialized, i.e.
  // the prefix the next level down qualifies its own field names with. Set
  // only alongside `hydrateFieldsMs`; the root call leaves it unset.
  hydrateFieldPath?: string;
  // The document's `data` is what the card's file holds, which leaves out the
  // fields that have no value. An instance the store already has, loaded from
  // the card's index row, then keeps none of its own values.
  fromFile?: true;
}

// --- Serialization Symbols ---

export const serialize = Symbol.for('cardstack-serialize');
export const deserialize = Symbol.for('cardstack-deserialize');

// --- Serialization Functions ---

// The error for a definition that serialization has to name and can't, because
// it has no identity. Only the module that exports a definition can give it
// one, so the message says how to make that happen.
export function unidentifiedDefinitionError(
  definition: { name: string },
  context: string,
): Error {
  return new Error(
    `${context}: ${definition.name || 'an anonymous class'} has no identity. ` +
      `A card or field definition gets its identity from the module that exports it. ` +
      `A module that exports one made by a call, other than a direct enumField(...), must wrap the call in ` +
      `markDefinition from '@cardstack/base/mark-definition'. ` +
      `A definition declared inside a test gets one from shimTestModule or tagTestModuleExports ` +
      `(host tests/helpers/identity-tags.ts).`,
  );
}

export async function cardClassFromResource<CardT extends BaseDefConstructor>(
  resource: LooseCardResource | CardResource | FileMetaResource | undefined,
  fallback: CardT,
  relativeTo: RealmResourceIdentifier | URL | undefined,
): Promise<CardT> {
  let cardIdentity = identifyCard(fallback);
  if (!cardIdentity) {
    throw unidentifiedDefinitionError(fallback, 'cannot deserialize a card');
  }
  if (resource && !isEqual(resource.meta.adoptsFrom, cardIdentity)) {
    let card: typeof BaseDef | undefined = await loadCardDef(
      resource.meta.adoptsFrom,
      {
        // @ts-expect-error TS1470: tsc checks base as CommonJS, which has no `import.meta`
        loader: import.meta.loader,
        // Every reference in a resource — its `adoptsFrom.module` and its
        // relationship links alike — is transmitted relative to the resource's
        // OWN id, independent of the document that delivered it. So a resource
        // with an id resolves its module against that id, even when it arrived
        // embedded in another document's `included[]`. The caller's `relativeTo`
        // is the base only for an id-less resource (a contained field), which
        // shares its parent's base.
        relativeTo: resource.id ? rri(resource.id) : relativeTo,
      },
    );
    if (!card) {
      throw new Error(
        `could not find card: '${humanReadable(resource.meta.adoptsFrom)}'`,
      );
    }
    return card as CardT;
  }
  return fallback;
}

export function callSerializeHook(
  card: typeof BaseDef,
  value: any,
  doc: JSONAPISingleResourceDocument,
  visited: Set<string> = new Set(),
  opts?: any,
): any {
  if (value != null) {
    if (primitive in card && fieldSerializer in card) {
      assertIsSerializerName(card[fieldSerializer]);
      let serializer = getSerializer(card[fieldSerializer]);
      return serializer.serialize(value, doc, visited, opts);
    } else {
      return card[serialize](value, doc, visited, opts);
    }
  } else {
    return null;
  }
}

export function getCardMeta<K extends keyof CardResourceMeta>(
  card: BaseDef,
  metaKey: K,
): CardResourceMeta[K] | undefined {
  return card[meta]?.[metaKey] as CardResourceMeta[K] | undefined;
}

export function makeMetaForField(
  meta: Partial<Meta> | undefined,
  fieldName: string,
  fallback: typeof BaseDef,
): Meta {
  let adoptsFrom = meta?.adoptsFrom ?? identifyCard(fallback);
  if (!adoptsFrom) {
    throw unidentifiedDefinitionError(
      fallback,
      `cannot serialize field '${fieldName}'`,
    );
  }
  let fields: NonNullable<LooseCardResource['meta']['fields']> = {
    ...(meta?.fields ?? {}),
  };
  return {
    adoptsFrom,
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  };
}

export function makeRelativeURL(
  maybeURL: string,
  opts?: SerializeOpts,
): string {
  return opts?.maybeRelativeReference && !opts?.useAbsoluteURL
    ? opts.maybeRelativeReference(maybeURL)
    : maybeURL;
}

export function resourceFrom(
  doc: CardDocument | SingleFileMetaDocument | undefined,
  resourceId: string | undefined,
): CardResource | FileMetaResource | undefined {
  if (doc == null) {
    return;
  }
  let data: (CardResource | FileMetaResource)[];
  if (isSingleCardDocument(doc) || isSingleFileMetaDocument(doc)) {
    if (resourceId === undefined) {
      return undefined;
    }
    if (resourceId === null) {
      return doc.data;
    }
    data = [doc.data];
  } else {
    data = doc.data;
  }
  let res = [...data, ...(doc.included ?? [])].find(
    (resource) => resource.id === resourceId,
  );
  return res;
}

// Build the reference-relativizer for `model`. Every reference a resource
// carries — its `adoptsFrom.module` and its relationship links — is
// transmitted relative to that resource's OWN id, so each resource in a
// document needs its own relativizer. `rebaseReferencesFor` re-binds this at
// the boundary where a link target becomes an `included[]` resource.
export function relativeReferenceFor(
  model: CardDef | FileDef,
): (possibleReference: string) => string {
  let modelRelativeTo: RealmResourceIdentifier | URL | undefined =
    model.id ?? model[relativeTo];
  return (possibleReference: string) => {
    // Prefix-form RRIs (e.g. @cardstack/catalog/foo) are already in their
    // canonical portable form — return as-is.
    if (isPrefixForm(possibleReference)) {
      return possibleReference;
    }
    // Identifiers are canonical RRI, so resolve relative refs to their
    // absolute form with plain path math (no VirtualNetwork), then
    // relativize against the model's own id.
    let absolute = resolveRRIReference(possibleReference, modelRelativeTo);
    if (!modelRelativeTo) {
      return absolute;
    }
    const realmURLString = getCardMeta(model, 'realmURL');
    const realmURL = realmURLString ? new URL(realmURLString) : undefined;
    return maybeRelativeReference(rri(absolute), modelRelativeTo, realmURL);
  };
}

// Re-base `opts`'s relativizer onto `value`, for serializing a link target as
// its own `included[]` resource. A target without an id has no base of its
// own and keeps the parent's, matching the index engine's `relativizeResource`
// (`resource.id ? toURL(resource.id) : primaryURL`).
export function rebaseReferencesFor(
  value: CardDef | FileDef,
  opts?: SerializeOpts,
): SerializeOpts | undefined {
  if (!opts?.maybeRelativeReference || opts.useAbsoluteURL || !value.id) {
    return opts;
  }
  return { ...opts, maybeRelativeReference: relativeReferenceFor(value) };
}

export function serializeCard(
  model: CardDef,
  opts: SerializeOpts,
): LooseSingleCardDocument {
  let doc = {
    data: {
      type: 'card',
      ...(model.id != null ? { id: model.id } : { lid: model[localId] }),
    },
  };
  let data = serializeCardResource(model, doc, {
    ...opts,
    maybeRelativeReference: relativeReferenceFor(model),
  });
  merge(doc, { data });
  if (!isSingleCardDocument(doc)) {
    throw new Error(
      `Expected serialized card to be a SingleCardDocument, but is was: ${JSON.stringify(
        doc,
        null,
        2,
      )}`,
    );
  }
  return doc;
}

export function serializeCardResource(
  model: CardDef | FileDef,
  doc: JSONAPISingleResourceDocument,
  opts?: SerializeOpts,
  visited: Set<string> = new Set(),
  resourceType: string = CardResourceType,
): LooseCardResource | LooseFileMetaResource {
  let adoptsFrom = identifyCard(
    model.constructor,
    opts?.useAbsoluteURL ? undefined : opts?.maybeRelativeReference,
  );
  if (!adoptsFrom) {
    throw unidentifiedDefinitionError(
      model.constructor,
      'cannot serialize a card instance',
    );
  }
  let { includeUnrenderedFields: _includeUnrenderedFields, ...fieldOpts } =
    opts ?? {};
  let { id: _id, ...fields } = getFields(model, {
    ...fieldOpts,
    usedLinksToFieldsOnly: !opts?.includeUnrenderedFields,
  });
  let overrides = getFieldOverrides(model);
  // `serializeCardResource` is reachable without opts — both directly and
  // through the `serialize` symbol, whose `opts` parameter is optional.
  // That path doesn't read `opts.virtualNetwork`, so the synthesized
  // working opts can lack it; cast through SerializeOpts | undefined to
  // satisfy the required-VN type while preserving runtime behavior.
  opts = { ...(opts ?? {}), overrides } as SerializeOpts | undefined;
  let fieldResources = Object.entries(fields)
    .filter(
      ([_fieldName, field]) =>
        !(opts?.omitQueryFields && field.queryDefinition !== undefined),
    )
    .filter(([_fieldName, field]) =>
      opts?.omitFields ? !opts.omitFields.includes(field.card) : true,
    )
    .map(([fieldName, field]) => {
      // A computed that read a query-backed field derives from a live search
      // this document's invalidation never covers, so it is left out on the
      // same terms the query field itself is. Which computeds those are is only
      // knowable by running them, so the value is peeked here — before
      // `serializedGet`, which would otherwise pull a link target into
      // `included` for a field about to be dropped — and a tainted one skipped.
      // An untainted one serializes from the value already in hand rather than
      // routing back through `serializedGet`, whose second `peekAtField` would
      // land as a pass-memo hit and inflate `computedCacheHitCount` on the very
      // route (`render/meta`) that snapshots it into diagnostics.
      if (opts?.omitQueryFields && field.computeVia) {
        let value = peekAtField(model, fieldName);
        if (isQueryTaintedField(model, fieldName)) {
          return {};
        }
        return field.serialize(value, doc, visited, opts);
      }
      return serializedGet(model, fieldName, doc, visited, opts);
    });
  let realmURL = getCardMeta(model, 'realmURL');
  let resource = merge(
    {
      attributes: {},
    },
    ...fieldResources,
    {
      type: resourceType,
      meta: { adoptsFrom, ...(realmURL ? { realmURL } : {}) },
    },
    // Only CardDef instances can be unsaved (without an id), so when model.id
    // is falsy we know the model is a CardDef which has [localId].
    model.id ? { id: model.id } : { lid: (model as CardDef)[localId] },
  );
  // A computed link that resolved to nothing contributes `{ relationships: {} }`
  // (it omits its own entry, see `LinksTo`/`LinksToMany` `serialize`), which the
  // merge above can leave behind as an empty `relationships` object on a card
  // that has no other relationships. That empty object is not a shape the wire
  // format ever otherwise carries — a card without relationships has no key at
  // all — so drop it to keep serialization a pure function of the card's data.
  if (
    (resource as LooseCardResource).relationships &&
    Object.keys((resource as LooseCardResource).relationships!).length === 0
  ) {
    delete (resource as LooseCardResource).relationships;
  }
  return resource;
}

export function serializeFileDef(
  model: FileDef,
  opts: SerializeOpts,
): LooseSingleFileMetaDocument {
  let doc = {
    data: {
      type: FileMetaResourceType,
      ...(model.id != null ? { id: model.id } : {}),
    },
  };
  let data = serializeCardResource(
    model,
    doc,
    {
      ...opts,
      maybeRelativeReference: relativeReferenceFor(model),
    },
    undefined,
    FileMetaResourceType,
  );
  merge(doc, { data });
  if (!isSingleFileMetaDocument(doc)) {
    throw new Error(
      `Expected serialized file def to be a SingleFileMetaDocument, but it was: ${JSON.stringify(
        doc,
        null,
        2,
      )}`,
    );
  }
  return doc as LooseSingleFileMetaDocument;
}
