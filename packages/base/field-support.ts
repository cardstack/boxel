import {
  assertIsSerializerName,
  fieldSerializer,
  getField,
  getSerializer,
  isBaseInstance,
  isCardInstance,
  isFieldInstance,
  localId,
  primitive,
  type SerializedError,
} from '@cardstack/runtime-common';
import type {
  BaseDef,
  BaseDefConstructor,
  BaseInstanceType,
  CardDef,
  Field,
  FieldDef,
} from './card-api';
import {
  getCardMeta,
  type JSONAPIResource,
  type JSONAPISingleResourceDocument,
  type SerializeOpts,
} from './card-serialization';
import {
  dropComputedTurnMemoIfHeld,
  readComputedThroughTurnMemo,
} from './computed-turn-memo';
import { initSharedState } from './shared-state';
import { rawArrayValues } from './watched-array';
import { flatMap } from 'lodash-es';
import { TrackedMap, TrackedWeakMap } from 'tracked-built-ins';
import type { ConfigurationInput, FieldConfiguration } from './card-api';

export interface NotLoadedValue {
  type: 'not-loaded';
  reference: string;
}

export interface LinkErrorValue {
  type: 'link-error';
  reference: string;
  errorDoc: SerializedError;
}

export interface LinkNotFoundValue {
  type: 'link-not-found';
  reference: string;
  errorDoc: SerializedError;
}

export type LinkSentinel = NotLoadedValue | LinkErrorValue | LinkNotFoundValue;

export const realmContext = Symbol.for('cardstack-realm-context');

// our place for notifying Glimmer when a card is ready to re-render
const cardTracking = initSharedState(
  'cardTracking',
  () => new TrackedWeakMap<object, any>(),
);
const deserializedData = initSharedState(
  'deserializedData',
  () => new WeakMap<BaseDef, Map<string, any>>(),
);
// Cache for resolved field configurations per instance/field. Keyed by the field
// itself, not its name: the fields inside a card's contained fields and linked
// cards resolve against that same card, and may share a name with one of its own
// fields. The inner map is weak because `getField` builds a new `Field` on every
// lookup of a polymorphic field.
const fieldConfigurationCache = initSharedState(
  'fieldConfigurationCache',
  () => new WeakMap<BaseDef, WeakMap<Field, FieldConfiguration | undefined>>(),
);
const fieldDescriptions = initSharedState(
  'fieldDescriptions',
  () => new WeakMap<typeof BaseDef, Map<string, string>>(),
);
const fieldOverrides = initSharedState(
  'fieldOverrides',
  () => new WeakMap<BaseDef, Map<string, any>>(),
);

// A tracked, observe-only invalidation signal per (instance, field). It carries
// no truth of its own — `getRelationshipMembershipState(...).isLoading` reads it only to
// entangle, and consults the real in-flight state (in-flight link loads / the
// search resource's running flag) separately. `lazilyLoadLink` and the query
// search lifecycle bump it when a load starts / settles, so a bound spinner
// re-renders; because only `getRelationshipMembershipState` consumers read it, the bump
// re-renders just those spinners, not every holder of the field.
const fieldLoadingSignal = initSharedState(
  'fieldLoadingSignal',
  () => new TrackedWeakMap<BaseDef, TrackedMap<string, number>>(),
);

// Entangle the caller's render with a field's loading signal (read-only).
export function readFieldLoadingSignal(
  instance: BaseDef,
  fieldName: string,
): void {
  fieldLoadingSignal.get(instance)?.get(fieldName);
}

// Invalidate a field's loading signal so `getRelationshipMembershipState` re-evaluates. The
// write is deferred a microtask: the load that triggers it starts inside the
// field getter mid-render, and a synchronous tracked write would backtrack a
// `getRelationshipMembershipState` read from the same render. A monotonic version counter (not
// a refcount) keeps it a pure invalidation trigger.
export function bumpFieldLoadingSignal(
  instance: BaseDef,
  fieldName: string,
): void {
  Promise.resolve().then(() => {
    let counts = fieldLoadingSignal.get(instance);
    if (!counts) {
      counts = new TrackedMap<string, number>();
      fieldLoadingSignal.set(instance, counts);
    }
    counts.set(fieldName, (counts.get(fieldName) ?? 0) + 1);
  });
}

// Pass-scoped computed-field memo. When non-null, `getter` consults a
// per-instance Map before invoking `computeVia` and stores the result for
// the duration of the synchronous traversal that opened the pass (see
// `beginComputePass`). Off-pass reads go through the turn-scoped memo in
// `computed-turn-memo.ts` instead.
let passComputeMemo: WeakMap<BaseDef, Map<string, any>> | null = null;
// Counters snapshotted by the render/meta route to populate
// `boxel_index.diagnostics`. They are unconditional integer
// increments inside `getter` — cheap enough to keep on in production, but
// only meaningful between `beginComputePass`/`endComputePass`.
let computedCallCount = 0;
let computedCacheHitCount = 0;

export interface ComputePassSnapshot {
  calls: number;
  cacheHits: number;
}

// A query-backed field resolves against a live search the index cannot
// invalidate, which is why the serializers omit one outright. A computed that
// READS such a field derives from the same unwatched result set, so indexing
// leaves it unpopulated for the same reason — it would otherwise bake in a
// value nothing will ever recompute.
//
// The relation is observed rather than declared: `computeVia` is an ordinary
// function and nothing about its source says which fields it reads. Every
// query-field read raises `markQueryFieldRead`, which marks each `computeVia`
// running at that moment, and the two serializers ask `isQueryTaintedField`
// after evaluating a field. Taint therefore reaches a computed that reads a
// query field through another computed, on the same terms.
//
// Both live in shared state rather than in module scope, because the compute
// that records a taint and the serializer that reads it need not resolve the
// same instance of this module while several loaders cooperate in one
// environment. A split there loses the record silently — the serializer finds
// nothing and stores the derived value — which is the one outcome this is here
// to prevent. (`passComputeMemo` above stays module-local: a miss on a memo
// costs a recompute, not a wrong answer.)
interface ComputeFrame {
  tainted: boolean;
}
const computeFrames = initSharedState(
  'queryTaintComputeFrames',
  () => [] as ComputeFrame[],
);
const queryTaintedFields = initSharedState(
  'queryTaintedFields',
  () => new WeakMap<BaseDef, Set<string>>(),
);

// Raised by every read of a query-backed field (`ensureQueryFieldSearchResource`
// is the single funnel for the getters and the relationship probe alike). Marks
// the whole open stack rather than its top, so an outer computed that reaches a
// query field through an inner one is tainted too.
export function markQueryFieldRead(): void {
  for (let frame of computeFrames) {
    frame.tainted = true;
  }
}

// Whether a computed field is being evaluated right now.
export function isComputing(): boolean {
  return computeFrames.length > 0;
}

// Whether `fieldName` on this instance was computed from a query-backed field.
// Read in two roles: the two serializers consult it under `omitQueryFields` to
// decide which computeds to drop, and `getter` / `computeWithTaintFrame` replay
// it on every computed read — re-raising `markQueryFieldRead` so a value served
// from a compute memo (which skips the query-field read that first raised the
// taint) still taints the compute reading it. That replay marks whatever frames
// are open and can record a fresh taint against them, so it is the conservative
// propagation the omission relies on, not a free read. Off the indexing pass no
// frame is open, so the re-raise is a no-op beyond the map lookup.
export function isQueryTaintedField(
  instance: BaseDef,
  fieldName: string,
): boolean {
  return queryTaintedFields.get(instance)?.has(fieldName) ?? false;
}

// Run a field's `computeVia` under a taint frame. A compute that read a query
// field is recorded against the instance, and the taint is re-raised after the
// pop so it reaches the compute that asked for this one.
function computeWithTaintFrame<CardT extends BaseDefConstructor>(
  instance: BaseDef,
  field: Field<CardT>,
): any {
  let frame: ComputeFrame = { tainted: false };
  computeFrames.push(frame);
  let value: any;
  try {
    value = field.computeVia!.bind(instance)();
  } finally {
    computeFrames.pop();
  }
  if (frame.tainted) {
    let tainted = queryTaintedFields.get(instance);
    if (!tainted) {
      tainted = new Set();
      queryTaintedFields.set(instance, tainted);
    }
    tainted.add(field.name);
  }
  // Re-raise the mark from the record, not just from this frame. A compute
  // factory may serve its result from its own memo without re-running the
  // expression (BXL's `computeVia` caches per instance per compute cycle), so
  // the query-field read that first raised the taint does not recur on a later
  // read — this frame stays clean even though the field is query-derived. A
  // chained computed reads the inner one after it is already memoized (fields
  // serialize in declaration order), so replaying from the recorded taint is
  // what carries it outward; relying on the read recurring would drop it.
  if (isQueryTaintedField(instance, field.name)) {
    markQueryFieldRead();
  }
  if (value === undefined) {
    value = field.emptyValue(instance);
  }
  return value;
}

// Open a synchronous compute-memo pass. Callers MUST pair this with
// `endComputePass()` and must not await between the two — the WeakMap
// would otherwise be observable across reactive cycles. Intended for
// pure traversals like `serializeCard` + `searchDoc` inside one
// `render.meta` capture.
export function beginComputePass(): void {
  passComputeMemo = new WeakMap();
  computedCallCount = 0;
  computedCacheHitCount = 0;
}

// Close the pass and return the per-traversal counter delta. The memo
// is dropped so subsequent `getter` calls run `computeVia` fresh.
export function endComputePass(): ComputePassSnapshot {
  passComputeMemo = null;
  let snapshot = {
    calls: computedCallCount,
    cacheHits: computedCacheHitCount,
  };
  computedCallCount = 0;
  computedCacheHitCount = 0;
  return snapshot;
}

export function getter<CardT extends BaseDefConstructor>(
  instance: BaseDef,
  field: Field<CardT>,
): BaseInstanceType<CardT> {
  let deserialized = getDataBucket(instance);
  // this establishes that our field should rerender when cardTracking for this card changes
  cardTracking.get(instance);

  // An `ownRealm` link is read as a declared one is: its `emptyValue` is the
  // link to the realm's config, which loads into the data bucket.
  if (field.computeVia && !field.ownRealm) {
    // No pass open (a format render, or any other read in the host): the
    // turn memo collapses repeated reads until the next microtask checkpoint
    // into a single `computeVia`, and leaves the pass counters alone.
    if (passComputeMemo === null) {
      let value = readComputedThroughTurnMemo(instance, field.name, () =>
        computeWithTaintFrame(instance, field),
      );
      // A memo hit skips `computeWithTaintFrame`, and with it the replay of a
      // recorded query taint, so replay it here for the compute reading this
      // one. On a miss the replay has already run; raising it twice is
      // harmless.
      if (isQueryTaintedField(instance, field.name)) {
        markQueryFieldRead();
      }
      return value as BaseInstanceType<CardT>;
    }
    let perInstance = passComputeMemo.get(instance);
    if (perInstance && perInstance.has(field.name)) {
      computedCacheHitCount++;
      // A memoized value is returned without running `computeVia`, so the
      // reading compute would miss a taint the first evaluation raised. Replay
      // it from the record instead.
      if (isQueryTaintedField(instance, field.name)) {
        markQueryFieldRead();
      }
      return perInstance.get(field.name);
    }
    computedCallCount++;
    let value = computeWithTaintFrame(instance, field);
    if (!perInstance) {
      perInstance = new Map();
      passComputeMemo.set(instance, perInstance);
    }
    perInstance.set(field.name, value);
    return value as BaseInstanceType<CardT>;
  } else {
    if (deserialized.has(field.name)) {
      return deserialized.get(field.name);
    }
    let value = field.emptyValue(instance);
    // Don't persist a nullish empty value (an unset `linksTo`): writing it would
    // fabricate a bucket entry for a link the caller merely read, making an
    // unset link indistinguishable from an authored `{ self: null }` when the
    // card serializes. Recomputing the nullish empty on the next read is free;
    // identity only matters for the mutable empties (arrays / composite fields),
    // which are non-null and still persist for reactivity.
    if (value != null) {
      deserialized.set(field.name, value);
    }
    return value;
  }
}

export function entangleWithCardTracking(instance: BaseDef) {
  cardTracking.get(instance);
}

export function notifyCardTracking(instance: BaseDef) {
  cardTracking.set(instance, true);
  // Invalidate cached field configuration for this instance so it recomputes on next access
  fieldConfigurationCache.delete(instance);
}

export function getDataBucket<T extends BaseDef>(
  instance: T,
): Map<string, any> {
  let deserialized = deserializedData.get(instance);
  if (!deserialized) {
    deserialized = new Map();
    deserializedData.set(instance, deserialized);
  }
  return deserialized;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// One-level shallow merge with array replacement semantics; undefined keys do not overwrite
export function shallowMerge<T extends Record<string, any>>(
  a?: T,
  b?: T,
): T | undefined {
  if (!a && !b) return undefined;
  if (!a) return b;
  if (!b) return a;
  let out: Record<string, any> = { ...a };
  for (let [k, v] of Object.entries(b)) {
    if (v === undefined) continue; // ignore undefined values
    if (isObject(v) && isObject(out[k])) {
      out[k] = { ...(out[k] as Record<string, unknown>), ...v };
    } else {
      out[k] = v; // replace (includes null and arrays)
    }
  }
  return out as T;
}

export function mergeConfigurations<T extends object>(
  ...fragments: (T | undefined)[]
): T | undefined {
  return fragments.reduce<T | undefined>(
    (acc, next) => shallowMerge(acc as any, next as any) as any,
    undefined,
  );
}

// Resolves and merges configuration from FieldDef static configuration and per-usage configuration
// Handles NotLoaded by treating the fragment as undefined for this render and relying on re-render later
export function resolveFieldConfiguration(
  field: Field,
  instance: BaseDef,
): FieldConfiguration | undefined {
  // ensure reactive recomputation
  entangleWithCardTracking(instance);

  let cacheForInstance = fieldConfigurationCache.get(instance);
  if (!cacheForInstance) {
    cacheForInstance = new WeakMap();
    fieldConfigurationCache.set(instance, cacheForInstance);
  }
  let cached = cacheForInstance.get(field);
  if (cached !== undefined) {
    return cached;
  }

  function evalInput<T>(
    input: ConfigurationInput<T> | undefined,
  ): FieldConfiguration | undefined {
    if (!input) return undefined;
    if (typeof input === 'function') {
      return (
        input as (this: Readonly<T>) => FieldConfiguration | undefined
      ).call(instance as unknown as T);
    } else {
      return input as FieldConfiguration;
    }
  }

  // field.card is the FieldDef subclass; it may optionally define a static configuration
  let fromFieldDef = evalInput(
    (field.card as any).configuration as ConfigurationInput<any> | undefined,
  );
  // per-usage configuration stored on the field descriptor
  let fromFieldUsage = evalInput(
    field.configuration as ConfigurationInput<any> | undefined,
  );

  let merged = mergeConfigurations<FieldConfiguration>(
    fromFieldDef,
    fromFieldUsage,
  );
  // Cache result for this tick; will be invalidated on notifyCardTracking
  cacheForInstance.set(field, merged);
  return merged;
}

export function getFieldDescription(
  card: BaseDef | typeof BaseDef,
  fieldName: string,
): string | undefined {
  let klass: typeof BaseDef;
  if (isCardOrField(card)) {
    klass = card.constructor;
  } else {
    klass = card;
  }
  return lookupFieldDescription(klass, fieldName);
}

function lookupFieldDescription(
  klass: typeof BaseDef,
  fieldName: string,
): string | undefined {
  let proto: object | null = klass.prototype;
  while (proto && proto.constructor && proto.constructor !== Object) {
    let currentClass = proto.constructor as typeof BaseDef;
    let descriptionsMap = fieldDescriptions.get(currentClass);
    if (descriptionsMap) {
      let description = descriptionsMap.get(fieldName);
      if (description !== undefined) {
        return description;
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return undefined;
}

export function getFieldOverrides<T extends BaseDef>(
  instance: T,
): Map<string, any> {
  let overrides = fieldOverrides.get(instance);
  if (!overrides) {
    overrides = new Map();
    fieldOverrides.set(instance, overrides);
  }
  return overrides;
}

// Replaces the types an instance's data gave its fields, and returns the ones
// it had.
export function replaceFieldOverrides(
  instance: BaseDef,
  overrides: Map<string, any>,
): Map<string, any> {
  let previous = getFieldOverrides(instance);
  fieldOverrides.set(instance, overrides);
  renderFieldsCache.delete(instance);
  return previous;
}

// Drops the values an instance holds for the named fields.
export function clearFieldValues(instance: BaseDef, names: string[]) {
  let values = getDataBucket(instance);
  for (let name of names) {
    values.delete(name);
  }
  renderFieldsCache.delete(instance);
}

// A render/indexing pass reads the same instances' field maps over and over —
// per serialize, per searchDoc, per getDeps/findInstances recursion — and
// `computeFields` walks the prototype chain and resolves every field on each
// call. The result is determined by the prototype chain plus, for an instance,
// its polymorphic field overrides and — under `usedLinksToFieldsOnly` — the set
// of links it has (authored or set): a link joins the map as its data-bucket
// entry appears. A read-only render only ever GROWS both, except through
// `replaceFieldOverrides` and `clearFieldValues`, which drop the memoized maps, so
// their sizes are a sound validity token: an unchanged token means an identical
// result. Gated to the render context so the live app — where instances mutate
// freely (same-size override swaps, field clears) — is never served a memoized
// map. Keyed on the instance/class via a WeakMap so entries fall away with
// their subjects; the token guards reuse across passes.
const renderFieldsCache = new WeakMap<
  object,
  Map<
    string,
    {
      token: string;
      fields: { [fieldName: string]: Field<BaseDefConstructor> };
    }
  >
>();

function renderFieldsCacheToken(
  subject: object,
  isInstance: boolean,
  usedLinksToFieldsOnly: boolean,
): string {
  if (!isInstance) {
    // A class's field map is static; a module reload yields a new class object,
    // which is a fresh WeakMap key, so no token is needed.
    return '';
  }
  let overrideSize = fieldOverrides.get(subject as BaseDef)?.size ?? 0;
  if (!usedLinksToFieldsOnly) {
    // The full field map lists every declared field, so it depends only on the
    // prototype chain and polymorphic overrides — not on what the instance set.
    return `o${overrideSize}`;
  }
  // A link is kept only when the card actually has it (authored or set), so
  // this map — unlike the full map — also depends on the instance's data. The
  // data bucket only grows within a render pass, so its size is a sound
  // validity token for that dependency.
  let usedSize = deserializedData.get(subject as BaseDef)?.size ?? 0;
  return `o${overrideSize}:u${usedSize}`;
}

export function getFields(
  card: typeof BaseDef,
  opts?: { usedLinksToFieldsOnly?: boolean; includeComputeds?: boolean },
): { [fieldName: string]: Field<BaseDefConstructor> };
export function getFields<T extends BaseDef>(
  card: T,
  opts?: { usedLinksToFieldsOnly?: boolean; includeComputeds?: boolean },
): { [P in keyof T]?: Field<BaseDefConstructor> };
export function getFields(
  cardInstanceOrClass: BaseDef | typeof BaseDef,
  opts?: { usedLinksToFieldsOnly?: boolean; includeComputeds?: boolean },
): { [fieldName: string]: Field<BaseDefConstructor> } {
  if (!(globalThis as any).__boxelRenderContext) {
    return computeFields(cardInstanceOrClass, opts);
  }
  // `cardInstanceOrClass` is a valid WeakMap key whether it's an instance or a
  // class; an instance keys per-instance so polymorphic overrides aren't shared
  // across instances of the same class.
  let subject: object = cardInstanceOrClass;
  let isInstance = isCardOrField(cardInstanceOrClass);
  let usedLinksToFieldsOnly = opts?.usedLinksToFieldsOnly ?? false;
  let optsKey = `${usedLinksToFieldsOnly ? 1 : 0}${opts?.includeComputeds ? 1 : 0}`;
  let token = renderFieldsCacheToken(
    subject,
    isInstance,
    usedLinksToFieldsOnly,
  );
  let perSubject = renderFieldsCache.get(subject);
  let entry = perSubject?.get(optsKey);
  if (entry && entry.token === token) {
    return entry.fields;
  }
  let fields = computeFields(cardInstanceOrClass, opts);
  if (!perSubject) {
    perSubject = new Map();
    renderFieldsCache.set(subject, perSubject);
  }
  perSubject.set(optsKey, { token, fields });
  return fields;
}

// The ambient half of the @cardstack/bxl field-metadata bridge. BXL cannot
// import this module — it also loads outside a realm (node tooling, the
// realm-server), where `https:` module specifiers are rejected at load time —
// so it reads `getFields` out-of-band. The primary bridge is instance-carried
// (card-api stamps `getFields` onto `BaseDef.prototype` under a cross-realm
// symbol, so each value resolves the card-api copy that created it); this
// well-known global is the fallback for consumers that hold no instance,
// e.g. BXL's mutation adapter resolving field metadata at plan time.
(globalThis as any).__cardstackGetFields = getFields;

function computeFields(
  cardInstanceOrClass: BaseDef | typeof BaseDef,
  opts?: { usedLinksToFieldsOnly?: boolean; includeComputeds?: boolean },
): { [fieldName: string]: Field<BaseDefConstructor> } {
  let obj: object | null;
  let instance: BaseDef | undefined;
  if (isCardOrField(cardInstanceOrClass)) {
    // this is a card instance
    instance = cardInstanceOrClass;
    obj = Reflect.getPrototypeOf(cardInstanceOrClass);
  } else {
    // this is a card class
    obj = (cardInstanceOrClass as typeof BaseDef).prototype;
  }
  let fields: { [fieldName: string]: Field<BaseDefConstructor> } = {};
  while (obj?.constructor.name && obj.constructor.name !== 'Object') {
    let descs = Object.getOwnPropertyDescriptors(obj);
    let currentFields = flatMap(Object.keys(descs), (maybeFieldName) => {
      if (maybeFieldName === 'constructor') {
        return [];
      }
      let maybeField = getField(cardInstanceOrClass, maybeFieldName, {
        untracked: true,
      });
      if (!maybeField) {
        return [];
      }

      if (
        !(primitive in maybeField.card) ||
        maybeField.computeVia ||
        !['contains', 'containsMany'].includes(maybeField.fieldType)
      ) {
        // `usedLinksToFieldsOnly` keeps only the link fields the card actually
        // has — an authored empty (`{ self: null }`) or a set target — and drops
        // never-authored links. This is a property of the card's data, not of
        // searchability (searchable annotations drive the search doc, not this
        // serialization). Callers wanting every declared link pass
        // `includeUnrenderedFields`; contained fields are always kept.
        //
        // A computed link is exempt from this check: `isFieldUsed` reads the
        // data bucket, which a `computeVia` getter never writes to, so a
        // computed `linksTo`/`linksToMany` would always look "never authored"
        // and be dropped — leaving its relationship out of the indexed
        // document even though the field derives real targets. Whether a
        // computed link serializes is governed solely by `includeComputeds`
        // below, the same as a computed contained field.
        //
        // Caveat, same as a computed contained field: a computed link whose
        // `computeVia` reads a query-backed field derives from a live search
        // the index cannot invalidate (its `queryDefinition` is undefined, so
        // `omitQueryFields` does not filter it, and the deps reached through a
        // query context are not the row's own). Such a value serializes here
        // with no invalidation edge to keep it true, so it can go stale — a
        // known limitation, not addressed by exempting the field.
        //
        // Once in the document, a resolved computed link is a first-class
        // relationship, not just a stored-row entry: `loadLinks` walks every
        // relationship carrying a `links.self` and side-loads its target into
        // `included[]` on every served card document and search-result item,
        // spending the same expansion budget authored links spend. That is
        // intended — a resolved computed link names a real target and should
        // serve like an authored one — but it does widen the served closure,
        // so a card sitting near the budget can now trade an authored target
        // out of `included[]` for a computed one.
        if (
          opts?.usedLinksToFieldsOnly &&
          !maybeField.computeVia &&
          !isFieldUsed(instance, maybeFieldName) &&
          !['contains', 'containsMany'].includes(maybeField.fieldType)
        ) {
          return [];
        }
        if (maybeField.computeVia && !opts?.includeComputeds) {
          return [];
        }
      }
      return [[maybeFieldName, maybeField]];
    });
    fields = Object.assign(
      Object.create(null),
      fields,
      Object.fromEntries(currentFields),
    );
    obj = Reflect.getPrototypeOf(obj);
  }
  return fields;
}

// Empty `linksToMany` backing arrays that came from an authored-empty
// relationship (`{ self: null }` / `{ data: [] }` in the source), tagged by
// `LinksToMany.deserialize`, or assigned to the field, tagged by
// `LinksToMany.validate`. An empty array in the data bucket is ambiguous —
// it may be an authored empty or one a mere render fabricated (the plural
// getter persists a backing array on read, unlike `linksTo`) — so this tag is
// what lets serialization keep the authored empty and drop the fabricated one.
const authoredEmptyLinks = new WeakSet<object>();

// Tag an empty `linksToMany` backing array as an authored empty so serialization
// treats it as a relationship the card has (`isFieldUsed`). No-op for a
// non-empty array (already "had" by length) or a non-array value.
export function markAuthoredEmptyLink(value: unknown): void {
  if (Array.isArray(value) && value.length === 0) {
    authoredEmptyLinks.add(value);
  }
}

// Whether a link field is "used" for `usedLinksToFieldsOnly` serialization: the
// card actually has the relationship. A link enters the data bucket only when
// it was authored (deserialized from the source — a set target, or an empty
// `{ self: null }` that lands as a `null` entry) or set on the instance; a
// never-authored `linksTo` has no bucket entry, because the getter skips
// persisting its nullish empty value, so a mere render can't mark it "used".
//
// A `linksToMany` getter must persist its (mutable) backing array even when
// empty, so a never-set plural link merely read fabricates an empty array in
// the bucket. An empty array is therefore ambiguous: authored empty vs.
// render-fabricated. `LinksToMany.deserialize` and `LinksToMany.validate`
// disambiguate by tagging the arrays they produce from an authored-empty
// relationship or an assigned empty list (`markAuthoredEmptyLink`); an
// untagged empty array is treated as never-set and omitted. So an authored
// empty plural link round-trips as `{ self: null }` while a never-set one stays
// off the wire — matching the `linksTo` fidelity.
//
// This is pure card data, independent of searchability. Contained fields never
// reach here (always kept).
function isFieldUsed(
  instance: BaseDef | undefined,
  fieldName: string,
): boolean {
  if (!instance) {
    return false;
  }
  let bucket = getDataBucket(instance);
  if (!bucket.has(fieldName)) {
    return false;
  }
  let value = bucket.get(fieldName);
  // A non-empty array is a set plural link. An empty array is "had" only when
  // `deserialize` or `validate` tagged it as an authored empty;
  // a render-fabricated empty (an unset plural link merely read) is untagged
  // and dropped. `null` is an authored empty `linksTo` and is kept.
  if (Array.isArray(value)) {
    return value.length > 0 || authoredEmptyLinks.has(value);
  }
  return true;
}

export function isArrayOfCardOrField(
  cardsOrFields: any,
): cardsOrFields is BaseDef[] {
  return (
    Array.isArray(cardsOrFields) &&
    (cardsOrFields.length === 0 ||
      cardsOrFields.every((item) => isCardOrField(item)))
  );
}

export function isArrayOfField(fields: any): fields is FieldDef[] {
  return (
    Array.isArray(fields) &&
    (fields.length === 0 || fields.every((item) => isFieldDef(item)))
  );
}

export function isCardOrField(card: any): card is BaseDef {
  return card && typeof card === 'object' && isBaseInstance in card;
}

export function isCard(card: any): card is CardDef {
  return isCardOrField(card) && !('isFieldDef' in card.constructor);
}

export function isFieldDef(field: any): field is FieldDef {
  return isCardOrField(field) && 'isFieldDef' in field.constructor;
}

export function isCompoundField(card: any) {
  return (
    isCardOrField(card) &&
    'isFieldDef' in card.constructor &&
    !(primitive in card)
  );
}

function hasSentinelShape(
  val: any,
): val is { type: string; reference: string } {
  if (!val || typeof val !== 'object') {
    return false;
  }
  if (!('type' in val) || !('reference' in val)) {
    return false;
  }
  let { type, reference } = val;
  return typeof type === 'string' && typeof reference === 'string';
}

function hasErrorDoc(val: any): val is { errorDoc: SerializedError } {
  if (!val || typeof val !== 'object' || !('errorDoc' in val)) {
    return false;
  }
  let { errorDoc } = val;
  if (!errorDoc || typeof errorDoc !== 'object') {
    return false;
  }
  return (
    typeof errorDoc.message === 'string' &&
    typeof errorDoc.status === 'number' &&
    (errorDoc.additionalErrors === null ||
      Array.isArray(errorDoc.additionalErrors))
  );
}

export function isNotLoadedValue(val: any): val is NotLoadedValue {
  return hasSentinelShape(val) && val.type === 'not-loaded';
}

export function isLinkError(val: any): val is LinkErrorValue {
  return hasSentinelShape(val) && val.type === 'link-error' && hasErrorDoc(val);
}

export function isLinkNotFound(val: any): val is LinkNotFoundValue {
  return (
    hasSentinelShape(val) && val.type === 'link-not-found' && hasErrorDoc(val)
  );
}

export function isNonPresentLink(val: any): val is LinkSentinel {
  return isNotLoadedValue(val) || isLinkError(val) || isLinkNotFound(val);
}

export function peekAtField(instance: BaseDef, fieldName: string): any {
  let field = getField(instance, fieldName);
  if (!field) {
    throw new Error(
      `the card ${instance.constructor.name} does not have a field '${fieldName}'`,
    );
  }
  return getter(instance, field);
}

// Public typed read surface for `linksTo` / `linksToMany` relationship state.
// All consumers outside card-api.gts query relationship state through this API
// rather than reading the data bucket directly. The five discriminators cover
// every state a linked field can be in; callers branch on `kind` and read the
// fields the union narrows to.
// `kind` is the single discriminator — `isLoaded` / `isError` are derivable
// from it (`present` is loaded; `error` / `not-found` are errors), so they are
// not carried as redundant fields.
export type RelationshipState<T extends CardDef = CardDef> =
  | {
      kind: 'present';
      value: T;
      // Fully-qualified URL once the linked card is saved; the card's local id
      // before then. Both resolve through the store's identity map, which
      // correlates the local id to the remote URL when the server assigns one.
      reference: string;
    }
  | {
      kind: 'not-loaded';
      value: undefined;
      reference: string;
    }
  | {
      kind: 'error';
      value: undefined;
      reference: string;
      errorDoc: SerializedError;
    }
  | {
      kind: 'not-found';
      value: undefined;
      reference: string;
      errorDoc: SerializedError;
    }
  | {
      kind: 'not-set';
      value: undefined;
      reference: undefined;
    };

export function relationshipStateForEntry<T extends CardDef>(
  entry: unknown,
): RelationshipState<T> {
  if (isNotLoadedValue(entry)) {
    return {
      kind: 'not-loaded',
      value: undefined,
      reference: entry.reference,
    };
  }
  if (isLinkError(entry)) {
    return {
      kind: 'error',
      value: undefined,
      reference: entry.reference,
      errorDoc: entry.errorDoc,
    };
  }
  if (isLinkNotFound(entry)) {
    return {
      kind: 'not-found',
      value: undefined,
      reference: entry.reference,
      errorDoc: entry.errorDoc,
    };
  }
  if (entry == null) {
    return {
      kind: 'not-set',
      value: undefined,
      reference: undefined,
    };
  }
  return {
    kind: 'present',
    value: entry as T,
    // Saved cards carry a URL `id`; unsaved cards carry only a local id. Both
    // are resolvable references through the store's identity map.
    reference: (entry as CardDef).id ?? (entry as CardDef)[localId],
  };
}

// The relationship status of a `linksTo` / `linksToMany` field — one consistent
// object shape for every arity, query-backed or not.
//
// `isLoading` is a whole-field, observe-only flag: true while the field's data
// is actually being fetched. Reading it never starts the fetch — the template's
// field getter does that. If nothing accesses the field, `isLoading` stays
// `false`.
//
// `membership` is the per-element resolution(s), in document order:
//   - declared `linksTo`: a one-element array;
//   - declared `linksToMany`: one entry per element;
//   - query-backed `linksTo`: a one-element array, matching the arity of the
//     field getter, which surfaces the query's first result;
//   - query-backed `linksToMany`: one entry per result;
//   - query-backed (either arity): `undefined` until the search has produced a
//     result set — membership is not yet known. A re-triggered live query
//     returns it to `undefined` while running, then back to an array.
//
// `isLoaded` says membership is known and nothing is in flight. It is the pair
// `isLoading` needs: a query-backed field whose search has not begun reports
// `isLoading: false` with no membership, so `isLoading` alone cannot tell "no
// answer yet" from "the answer is empty". The three states are:
//   - `isLoading: true`                    — a fetch or search is running;
//   - `isLoading: false, isLoaded: false`  — nothing has resolved this field;
//   - `isLoading: false, isLoaded: true`   — membership is settled (possibly `[]`).
//
// `isLoaded` alone is not enough to trust a rollup, because a settled
// membership can still be short of the match set. Two ways it gets there: a
// query-backed field resolves through a page-bounded search, so a query
// matching more instances than the page allows settles holding the first page
// of them; and a field spanning several realms keeps the rows from the realms
// that answered when one of them fails. `isPartial` covers both — it is the
// check a rollup that must be exact makes before reducing.
//
// `totalMatchCount` then says how short. A number is the count the query
// matches, so the shortfall is exactly that count minus the rows. `undefined`
// is unknown rather than zero: nothing has resolved the field, or a realm
// failed and took its share of the count with it. So `isPartial` without a
// count means rows are missing and the gap is not measurable.
//
// A count-shaped rollup sidesteps all of it by reading `totalMatchCount` and
// never touching the rows:
//
//   get activityCount() {
//     // `undefined` is unknown, not zero — see below. Returning it renders
//     // nothing, which reads as "no answer"; `?? 0` would render a confident
//     // nought over a set nobody counted.
//     return getRelationshipMembershipState(this, 'everyActivity')
//       .totalMatchCount;
//   }
//
// It is a getter because a `computeVia` is a BXL formula, which can't call this
// function, and indexing leaves out a field computed from a query-backed one.
//
// `isPartial` and `totalMatchCount` are query-only. A declared link holds
// exactly what its document names, so it reports `totalMatchCount: undefined`
// and `isPartial: false`.
export interface RelationshipStatus<T extends CardDef = CardDef> {
  isLoading: boolean;
  isLoaded: boolean;
  membership: RelationshipState<T>[] | undefined;
  // How many instances the field's query matches, independent of how many
  // membership carries. `undefined` for a declared link, and for a query-backed
  // field until its search has reported one.
  totalMatchCount: number | undefined;
  // Membership is not the whole match set, so reducing over it undercounts.
  // True two ways: the count is known and exceeds the rows, or the count is
  // unknowable because a realm the query targets failed — that realm's
  // instances are missing and its share of the count went with them. Read
  // `totalMatchCount` to tell them apart: present means the shortfall is
  // measurable, absent means only that there is one. Stays false while
  // membership is unresolved, and for a singular query-backed field, whose one
  // slot is the field working as declared.
  isPartial: boolean;
}

// `getRelationshipMembershipState` reports `isLoading` and query-field membership, both of
// which derive from state that lives above this module (in-flight link loads
// and per-field search resources). Card-api registers a probe that supplies
// them, keeping `getRelationshipMembershipState` here (where its declared-link consumers live)
// without a circular import.
export interface RelationshipProbeResult<T extends CardDef = CardDef> {
  isLoading: boolean;
  isQueryField: boolean;
  // Resolved membership for a query-backed field (`undefined` while in flight).
  // Ignored for declared fields, whose membership comes from the data bucket.
  queryMembership?: RelationshipState<T>[] | undefined;
  // The match count the field's search reported, which the page ceiling does
  // not bound. Ignored for declared fields.
  queryTotalMatchCount?: number | undefined;
  // Whether that search's result set is a bounded prefix of the match set.
  // Supplied rather than derived from `queryMembership`, because only the
  // search resource holds the match count and the server's own result set in
  // the same terms. Ignored for declared fields.
  queryIsPartial?: boolean;
  // Whether a realm the query targets failed to answer. Such a realm
  // contributes no rows and no count, so membership is short and the shortfall
  // is not measurable. Ignored for declared fields.
  queryHasUnreachableRealms?: boolean;
}
type RelationshipProbe = (
  instance: CardDef,
  field: Field,
) => RelationshipProbeResult;
let relationshipProbe: RelationshipProbe | undefined;
export function registerRelationshipProbe(probe: RelationshipProbe): void {
  relationshipProbe = probe;
}

// Read the relationship status for a `linksTo` or `linksToMany` field. Always
// returns a `Relationship` object (never a bare array): `isLoading` plus
// `membership` (per the type above). Entangles with card tracking via the
// shared field getter, so templates re-render when sentinels change.
//
// A declared relationship is observed and never loaded: this does not trigger
// `lazilyLoadLink`. A query-backed one is resolved, because asking such a field
// for its state is the only demand a card ever makes of it — a card that shows
// a pending state until `isLoaded` and reads its rows only afterwards never
// touches the field itself, and would wait on a search nobody sent. Resolving
// builds the field's search resource and mirrors any error it is already
// carrying into the data bucket; it is idempotent, so reading the status
// repeatedly observes rather than restarts.
//
// Render stability: this returns a fresh envelope on every call, so the
// envelope's identity is NOT stable across renders. The stable anchors are each
// member's `reference` (a string) and `value` (the underlying card instance).
// Templates that render editable inputs per element MUST key `{{#each}}` on
// `reference` and bind inputs to `value` — never to envelope identity.
export function getRelationshipMembershipState<T extends CardDef = CardDef>(
  instance: CardDef,
  fieldName: string,
): RelationshipStatus<T> {
  let field = getField(instance, fieldName);
  if (!field) {
    throw new Error(
      `the card ${instance.constructor.name} does not have a field '${fieldName}'`,
    );
  }
  if (field.fieldType !== 'linksTo' && field.fieldType !== 'linksToMany') {
    throw new Error(
      `getRelationshipMembershipState requires a 'linksTo' or 'linksToMany' field; '${fieldName}' on ${instance.constructor.name} is '${field.fieldType}'`,
    );
  }

  let probe = relationshipProbe?.(instance, field);
  let isLoading = probe?.isLoading ?? false;

  if (field.queryDefinition) {
    // Query-backed: membership and loading both come from the field's search
    // resource (supplied by the probe), not the data bucket. `membership` is
    // `undefined` until the search has produced a result set.
    let resolved = probe?.queryMembership as RelationshipState<T>[] | undefined;
    // A singular query-backed field surfaces the query's first result, so its
    // membership is that one slot — not the whole result set the search
    // returned. A result set with nothing in it is a slot with no target, the
    // same `not-set` a declared `linksTo` reports when it holds none.
    let membership =
      resolved && field.fieldType === 'linksTo'
        ? [resolved[0] ?? relationshipStateForEntry<T>(null)]
        : resolved;
    // A singular field reports neither: its query is forced to `page.size = 1`
    // and it surfaces the first match by design, so a total above one describes
    // the query rather than a shortfall in the field — and a realm that failed
    // leaves it holding the same one slot it was declared to hold.
    let isSingular = field.fieldType === 'linksTo';
    let totalMatchCount = isSingular ? undefined : probe?.queryTotalMatchCount;
    return {
      isLoading,
      isLoaded: !isLoading && membership !== undefined,
      membership,
      totalMatchCount,
      // Two questions, asked in the order the evidence allows. A known count
      // is compared in the search resource, not here: `membership` is the
      // server's result set after reconciliation against local Store state, so
      // measuring against it would call a field partial because the user
      // edited one of its cards out of the filter. Where no count survives,
      // the comparison is impossible and an unreachable realm answers instead
      // — rows are missing, just not countably. A known count supersedes an
      // earlier realm failure, because it describes the set the field holds
      // now.
      isPartial:
        isSingular || membership === undefined
          ? false
          : totalMatchCount != null
            ? Boolean(probe?.queryIsPartial)
            : Boolean(probe?.queryHasUnreachableRealms),
    };
  }

  // Declared link: membership comes from the data bucket (pure read).
  let related = peekAtField(instance, field.name);
  let membership: RelationshipState<T>[];
  if (field.fieldType === 'linksToMany') {
    // A computed `linksToMany` can surface as a single sentinel when it
    // consumes an unresolved upstream link. Wrap it as a one-element array so
    // callers branch uniformly on the plural shape.
    if (isNonPresentLink(related)) {
      membership = [relationshipStateForEntry<T>(related)];
    } else if (!Array.isArray(related)) {
      throw new Error(
        `expected ${fieldName} to be an array but was ${typeof related}`,
      );
    } else {
      // Read the raw backing array: per-slot index access hides the broken-link
      // sentinels (surfacing them as `undefined`), but `membership` is the typed
      // surface whose whole job is to report each slot's true state.
      membership = rawArrayValues(related).map((entry) =>
        relationshipStateForEntry<T>(entry),
      );
    }
  } else {
    // Singular `linksTo` — a one-element membership keeps the shape consistent.
    membership = [relationshipStateForEntry<T>(related)];
  }
  // A declared link's membership comes straight from the data bucket, so it is
  // known as soon as the owner deserializes; only an in-flight target load
  // holds it back from final. It holds every target its document names — there
  // is no query behind it and so no page that could cut one short.
  return {
    isLoading,
    isLoaded: !isLoading,
    membership,
    totalMatchCount: undefined,
    isPartial: false,
  };
}

export interface BrokenLinkFinding {
  // The declared `linksTo` / `linksToMany` field holding the broken reference.
  fieldName: string;
  // `'error'` for a generic upstream failure, `'not-found'` for an HTTP 404.
  kind: 'error' | 'not-found';
  // The broken target reference, preserved from the relationship state.
  reference: string;
  // The upstream error captured when the lazy load failed.
  errorDoc: SerializedError;
}

// Walk the rendered instance graph and collect every `linksTo` / `linksToMany`
// relationship currently in an `'error'` or `'not-found'` state. This is the
// read surface for the indexer's broken-link error capture: the prerender and
// render route scan the instance after the store has settled and build a
// structured failure payload from the findings.
//
// The walk recurses so a broken link anywhere in the rendered graph is
// captured, not just one held directly by the root card:
//   - present `linksTo` / `linksToMany` values are recursed into, since a
//     loaded linked card can itself hold a link that was dereferenced (and
//     failed) during this render;
//   - `contains` / `containsMany` values are recursed into, since a contained
//     card has no index entry of its own — a broken link inside one is only
//     catchable here.
// A `visited` WeakSet guards against cycles (e.g. a `linksTo` to self).
//
// Pure read: only fields already materialized in the data bucket are inspected.
// A broken link is always present in the bucket (the failed `lazilyLoadLink`
// planted a sentinel there), and an unmaterialized field holds neither a broken
// link nor a nested card — so skipping absent fields loses nothing and avoids
// the getter's side effect of initializing them with `emptyValue` (which would
// pollute the data-bucket-driven `isFieldUsed` signal / serialization).
// Relationship state is then read
// through `getRelationshipMembershipState`, which never triggers `lazilyLoadLink`, so a
// recursed value surfaces only states that genuinely failed during this render.
// `'present'`, `'not-loaded'`, and `'not-set'` are not terminal failures; a
// `'not-loaded'` slot is an in-flight fetch, so callers must scan only after
// the store has settled.
//
// Computed fields are skipped, apart from an `ownRealm` link, which loads as a
// declared link does: `lazilyLoadLink` only plants sentinels on such a field's
// bucket, and a computed read derives from its
// declared fields anyway, so the declared field is the single place a real
// broken-link state can live.
export function getBrokenLinks(
  instance: BaseDef,
  visited: WeakSet<object> = new WeakSet(),
): BrokenLinkFinding[] {
  if (visited.has(instance)) {
    return [];
  }
  visited.add(instance);
  let findings: BrokenLinkFinding[] = [];
  let bucket = getDataBucket(instance);
  let fields = getFields(instance, { includeComputeds: true });
  for (let [fieldName, field] of Object.entries(fields)) {
    // An `ownRealm` link keeps its target in the data bucket, as a declared
    // link does, so its broken state is found here too.
    if (!field || (field.computeVia && !field.ownRealm)) {
      continue;
    }
    // Query-backed `linksTo` / `linksToMany` fields (the `{ query }` form
    // resolved through `_federated-search`) sit outside the
    // broken-link / declared-`linksTo` scan: their failure surface is
    // `getRelationshipMembershipState`, not the indexer-side cascade. A search resource
    // can fail for "soft" reasons that should not classify the consuming
    // card as instance-error (cross-realm assertions, transient federated
    // failures), and the field getter already routes them through a
    // structured state machine. Skip them here so a planted resource-level
    // sentinel does not flow into a render error.
    if (field.queryDefinition) {
      continue;
    }
    // Only inspect fields already in the data bucket — reading an absent field
    // through the getter would initialize it (see above).
    if (!bucket.has(fieldName)) {
      continue;
    }
    if (field.fieldType === 'linksTo' || field.fieldType === 'linksToMany') {
      // Declared fields (query-backed are skipped above) always have an array
      // membership built from the data bucket.
      let { membership } = getRelationshipMembershipState(
        instance as CardDef,
        fieldName,
      );
      for (let entry of membership ?? []) {
        if (entry.kind === 'error' || entry.kind === 'not-found') {
          findings.push({
            fieldName,
            kind: entry.kind,
            reference: entry.reference,
            errorDoc: entry.errorDoc,
          });
        } else if (entry.kind === 'present') {
          findings.push(...getBrokenLinks(entry.value, visited));
        }
      }
    } else if (
      field.fieldType === 'contains' ||
      field.fieldType === 'containsMany'
    ) {
      let value = bucket.get(fieldName);
      for (let item of Array.isArray(value) ? value : [value]) {
        if (isCardOrField(item)) {
          findings.push(...getBrokenLinks(item, visited));
        }
      }
    }
  }
  return findings;
}

export function serializedGet<CardT extends BaseDefConstructor>(
  model: InstanceType<CardT>,
  fieldName: string,
  doc: JSONAPISingleResourceDocument,
  visited: Set<string>,
  opts?: SerializeOpts,
): JSONAPIResource {
  let field = getField(model, fieldName);
  if (!field) {
    throw new Error(
      `tried to serializedGet field ${fieldName} which does not exist in card ${model.constructor.name}`,
    );
  }
  return field.serialize(peekAtField(model, fieldName), doc, visited, opts);
}

type Scalar =
  | string
  | number
  | boolean
  | null
  | undefined
  | (string | null | undefined)[]
  | (number | null | undefined)[]
  | (boolean | null | undefined)[];

export function assertScalar(
  scalar: any,
  fieldCard: typeof BaseDef,
): asserts scalar is Scalar {
  if (fieldSerializer in fieldCard) {
    let name = fieldCard[fieldSerializer];
    assertIsSerializerName(name);
    if (getSerializer(name).wholeJsonQueryableValue) {
      return;
    }
  }
  if (Array.isArray(scalar)) {
    if (
      scalar.find(
        (i) =>
          !['undefined', 'string', 'number', 'boolean'].includes(typeof i) &&
          i !== null,
      )
    ) {
      throw new Error(
        `expected queryableValue for field type ${
          fieldCard.name
        } to be scalar but was ${typeof scalar}`,
      );
    }
  } else if (
    !['undefined', 'string', 'number', 'boolean'].includes(typeof scalar) &&
    scalar !== null
  ) {
    throw new Error(
      `expected queryableValue for field type ${
        fieldCard.name
      } to be scalar but was ${typeof scalar}`,
    );
  }
}

export function setFieldDescription(
  cardOrFieldKlass: typeof BaseDef,
  fieldName: string,
  description: string,
) {
  let descriptionsMap = fieldDescriptions.get(cardOrFieldKlass);
  if (!descriptionsMap) {
    descriptionsMap = new Map();
    fieldDescriptions.set(cardOrFieldKlass, descriptionsMap);
  }
  descriptionsMap.set(fieldName, description);
}

export function setRealmContextOnField(
  instance: FieldDef,
  realmURLString: string,
) {
  // Computeds read a field's realm context untracked, so a change drops the
  // turn memo when it holds this instance's computeds.
  if (instance[realmContext] !== realmURLString) {
    instance[realmContext] = realmURLString;
    dropComputedTurnMemoIfHeld(instance);
  }
}

function getRealmURLString(realmOrInstance: string | BaseDef | undefined) {
  if (!realmOrInstance) {
    return undefined;
  }
  if (typeof realmOrInstance === 'string') {
    return realmOrInstance;
  }
  if (isFieldInstance(realmOrInstance)) {
    return realmOrInstance[realmContext];
  }
  if (isCardInstance(realmOrInstance)) {
    return getCardMeta(realmOrInstance, 'realmURL');
  }
  return undefined;
}

export function propagateRealmContext(
  target: BaseDef | BaseDef[] | Scalar,
  realmURLString: string | undefined,
): void;
export function propagateRealmContext(
  target: BaseDef | BaseDef[] | Scalar,
  source: BaseDef,
): void;
export function propagateRealmContext(
  target: BaseDef | BaseDef[] | Scalar,
  realmOrSource: string | BaseDef | undefined,
): void {
  let realmURLString = getRealmURLString(realmOrSource);
  if (!realmURLString) {
    return;
  }
  if (isFieldDef(target)) {
    setRealmContextOnField(target, realmURLString);
  } else if (isArrayOfField(target)) {
    for (let v of target) {
      setRealmContextOnField(v, realmURLString);
    }
  }
}
