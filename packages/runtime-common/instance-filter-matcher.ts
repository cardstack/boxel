import { isEqual } from 'lodash-es';

import { canonicalModuleKey, getField, identifyCard } from './code-ref.ts';
import { fieldSerializer } from './constants.ts';
import {
  filterOperators,
  isAnyFilter,
  isCardTypeFilter,
  isEveryFilter,
  isInFilter,
  isMatchesFilter,
  isNotFilter,
  isRangeFilter,
  isReferenceFilterField,
  type Filter,
  type RangeFilterValue,
  type RangeOperator,
  type Sort,
} from './query.ts';
// query-values and query-check import each other. Loading query-check first
// lets query-values finish before query-check's rule tables read its bounds.
import './query-v2/query-check.ts';
import {
  isRelevanceSort,
  isRelativeDate,
  absoluteDateForField,
  relativeDateForField,
  isExprSort,
  isNearFilter,
} from './query-v2/query-values.ts';
import {
  isBlendSort,
  isMatchRelevanceSort,
  isNearSort,
} from './query-v2/sort-kinds.ts';
import { cosineSimilarity, isVector } from './serializers/vector.ts';

import {
  CARD_INSTANCE_FILE_KEY,
  CARD_TITLE_KEY,
  CARD_TYPE_KEY,
  isSyntheticSearchDocKey,
} from './search-doc-keys.ts';
import { friendlyCardType } from './helpers/card-type-display-name.ts';

import type { CodeRef } from './code-ref.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import type { BaseDef, CardDef, Field } from '@cardstack/base/card-api';

// The client-side counterpart to the server's `filterCondition()` /
// `orderExpression()` in `index-query-engine.ts`. Those compile a `Query` to
// SQL that runs against the flattened `search_doc`; the primitives here
// evaluate the same `Filter` / `Sort` against a hydrated card-api instance by
// reading its field values through the card-api module.
//
// A leaf comparison is kept faithful to the server by computing the field's
// queryable value (`getQueryableValue`) and formatting the filter's value the
// same way the server binds its parameters (`formatQueryValue`) before
// comparing — i.e. both sides pass through the field's serializer, exactly as
// they do in `handleFieldValue`.

// The slice of the card-api module the matcher and comparator depend on. Card
// instances are loaded at runtime, so the module is injected rather than
// imported — runtime-common has no static dependency on `base/card-api`.
export interface CardAPIForMatching {
  getQueryableValue(fieldOrCard: any, value: any, stack?: BaseDef[]): any;
  formatQueryValue(field: Field<any>, queryValue: any): any;
  peekAtField(instance: BaseDef, fieldName: string): any;
  // Whether `fieldName` was computed from a query-backed field — i.e. the value
  // `peekAtField` just returned derives from a live search the index does not
  // hold, so it is omitted from the server's search doc. Reads the taint the
  // preceding `peekAtField` recorded, so it is only meaningful right after one.
  isQueryTaintedField(instance: BaseDef, fieldName: string): boolean;
  isNonPresentLink(value: any): boolean;
  getCardMeta(
    card: BaseDef,
    metaKey: 'lastModified' | 'resourceCreatedAt',
  ): any;
  primitive: symbol;
  // Resolves a module reference's URL aliases so a type gate compares refs by
  // their resolved identity rather than raw spelling. The server tolerates
  // equivalent spellings (RRI / real-URL / virtual-alias) via `internalKeyFor`
  // in index-query-engine.ts; this is the client-side counterpart, and without
  // it a type-gated filter drops a server-returned instance whose class was
  // identified under a different-but-equivalent module spelling.
  virtualNetwork: VirtualNetwork;
}

// Three-valued result, deliberately not a boolean. The integration layer needs
// to tell "the instance fails the filter" apart from "the filter can't be
// evaluated from loaded state" (e.g. a `linksTo` target absent from the Store),
// so it never removes a server-returned card on the basis of a predicate it
// couldn't actually resolve.
export type MatchResult = 'match' | 'no-match' | 'unresolvable';

// Inside the matcher a comparison has a fourth outcome: `unknown`, SQL's NULL.
// The server compares a card with no value at a path as neither true nor
// false, and `not`, `every` and `any` carry that through, so neither
// `eq: { f: 'x' }` nor `not: { eq: { f: 'x' } }` returns a card with no `f`.
// A list field is different: its filter holds when SOME element satisfies
// it, which is plainly true or false, so `not` keeps an empty list. At the
// top `unknown` is a `no-match`, as a NULL WHERE drops the row.
type Truth = MatchResult | 'unknown';

const GENERAL_SORT_FIELDS = new Set(['lastModified', 'createdAt', 'cardURL']);

// Operators the matcher can replicate in JS. `matches` (full-text) and any
// operator not in this set force the caller to fall back to server-only
// evaluation.
// Whether a live query's sort can be re-applied to the instances the client
// holds. A `_blend` sort ranks each signal over the server's whole match set,
// which a client holding a subset cannot reproduce, so it defers to the server.
export function isClientSortable(sort: Sort | undefined): boolean {
  return !(sort ?? []).some(
    (s) =>
      isBlendSort(s) ||
      isRelevanceSort(s) ||
      isExprSort(s) ||
      // the request grammar's signal sorts, before the engine lowers them
      ['blend', 'expression', 'relevance'].some((k) => k in (s as object)) ||
      (s as { by?: string }).by === 'textRelevance',
  );
}

export function isClientEvaluable(filter: Filter): boolean {
  // A node carrying more than one operator is invalid (`assertFilter` rejects
  // it), but live local queries don't pass through `assertQuery`. Declining
  // the node defers to the server, so the caller gets the server's rejection
  // instead of results from a silently-picked operator.
  if (filterOperators(filter).length > 1) {
    return false;
  }
  if (isMatchesFilter(filter)) {
    return false;
  }
  // Near filters read the server's vector index; the client defers to it.
  if (isNearFilter(filter)) {
    return false;
  }
  if (isAnyFilter(filter)) {
    return filter.any.every(isClientEvaluable);
  }
  if (isEveryFilter(filter)) {
    return filter.every.every(isClientEvaluable);
  }
  if (isNotFilter(filter)) {
    return isClientEvaluable(filter.not);
  }
  if (
    'eq' in filter ||
    isInFilter(filter) ||
    'contains' in filter ||
    isRangeFilter(filter) ||
    isCardTypeFilter(filter)
  ) {
    // A synthetic underscore-prefixed key that the matcher doesn't shim (see
    // resolveSyntheticKey) can't be evaluated locally without silently
    // diverging from the server, so force server-only evaluation for it. This
    // makes a future synthetic key added on the server without a matcher shim
    // degrade to "no instant results" rather than "reconciler blanks correct
    // server results".
    for (let op of ['eq', 'contains', 'in', 'range'] as const) {
      let operator = (filter as unknown as Record<string, unknown>)[op];
      if (
        operator &&
        typeof operator === 'object' &&
        !operatorPathsClientEvaluable(operator as Record<string, unknown>)
      ) {
        return false;
      }
    }
    return true;
  }
  // Unknown / non-replicable operator.
  return false;
}

// A filter operator object is keyed by field paths. An underscore-prefixed path
// head is a synthetic search-doc key; only the ones the matcher shims are
// client-evaluable.
function operatorPathsClientEvaluable(
  operator: Record<string, unknown>,
): boolean {
  return Object.keys(operator).every((path) => {
    let head = path.split('.')[0];
    return !head.startsWith('_') || isSyntheticSearchDocKey(head);
  });
}

// Whether a filter holds a relative date (`now-1d/d`) anywhere. The matcher
// reckons one in UTC; a search answered in another zone (`meta.timeZone`)
// leaves such a filter to the server.
export function readsRelativeDates(filter: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof filter === 'string') return isRelativeDate(filter);
  if (filter == null || typeof filter !== 'object') return false;
  return Object.values(filter as Record<string, unknown>).some((v) =>
    readsRelativeDates(v, depth + 1),
  );
}

export function matchInstanceAgainstFilter(
  instance: BaseDef,
  filter: Filter,
  api: CardAPIForMatching,
): MatchResult {
  let truth = evaluate(instance, filter, api);
  return truth === 'unknown' ? 'no-match' : truth;
}

function evaluate(
  instance: BaseDef,
  filter: Filter,
  api: CardAPIForMatching,
): Truth {
  // A node may carry an `on`/`type` that gates which instances the predicate
  // applies to, mirroring the server's `every([typeCondition, …])` wrapping.
  // `on` takes precedence over `type` for the gate, matching `filterCondition`.
  let onProp = 'on' in filter ? filter.on : undefined;
  let typeRef = (filter as { type?: CodeRef }).type;
  let typeGate: CodeRef | undefined = onProp ?? typeRef;

  // Pure card-type filter — `{ type }` with no other predicate. A node that
  // carries `type` *and* an operator (e.g. `{ type, eq }`) is not pure; there
  // `type` only gates, exactly as the server treats it.
  if (typeRef && Object.keys(filter).length === 1) {
    return instanceIsType(instance, typeRef, api) ? 'match' : 'no-match';
  }

  // Any other node with an `on`/`type` is gated: if the instance isn't of that
  // type the whole node is a no-match before we look at fields.
  if (typeGate && !instanceIsType(instance, typeGate, api)) {
    return 'no-match';
  }

  if (isEveryFilter(filter)) {
    return combineAnd(filter.every.map((f) => evaluate(instance, f, api)));
  }
  if (isAnyFilter(filter)) {
    return combineOr(filter.any.map((f) => evaluate(instance, f, api)));
  }
  if (isNotFilter(filter)) {
    return negate(evaluate(instance, filter.not, api));
  }
  if ('eq' in filter) {
    return combineAnd(
      Object.entries(filter.eq).map(([path, value]) =>
        matchEq(instance, path, value, api),
      ),
    );
  }
  if (isInFilter(filter)) {
    return combineAnd(
      Object.entries(filter.in).map(([path, values]) =>
        matchIn(instance, path, values as any[], api),
      ),
    );
  }
  if ('contains' in filter) {
    return combineAnd(
      Object.entries(filter.contains).map(([path, value]) =>
        matchContains(instance, path, value, api),
      ),
    );
  }
  if (isRangeFilter(filter)) {
    return combineAnd(
      Object.entries(filter.range).map(([path, constraints]) =>
        matchRange(instance, path, constraints as RangeFilterValue, api),
      ),
    );
  }

  // A `matches` filter, or anything else, isn't client-evaluable. Callers are
  // expected to gate on `isClientEvaluable` first; treat as unresolvable rather
  // than silently failing.
  return 'unresolvable';
}

// -- field path resolution ---------------------------------------------------

interface PathResolution {
  // Queryable leaf values gathered across every resolvable branch of the path.
  // Plural fields fan out, so this can hold more than one value even for a
  // single starting instance — predicates match existentially over it.
  values: any[];
  // The leaf field definition, used to format the filter's value through the
  // same serializer. Undefined when the path doesn't resolve to a field on the
  // instance's type.
  leafField: Field<any> | undefined;
  // True if some branch couldn't be followed from loaded state (a `linksTo` /
  // `linksToMany` target not in the Store). Lets predicates report
  // `unresolvable` instead of a false `no-match`.
  sawUnresolvable: boolean;
  // True if the path runs through a list field (containsMany / linksToMany),
  // at the leaf or before it. A filter on such a path asks whether some
  // element matches, which is never unknown; on a path with no list a missing
  // value makes a comparison unknown.
  plural?: boolean;
}

// Client-side counterpart to the engine's `getField` synthetic-key shim
// (index-query-engine.ts) plus the `_isCardInstanceFile` special case in
// `fieldEqFilter`. These keys are stamped into a row's search_doc at index time
// (see search-doc-keys.ts), so they are not real fields on a hydrated instance;
// resolve them to the value the server agrees they denote. Kept in sync with the
// engine and the parity differ (searchable-parity.ts) — a synthetic key added
// on the server without a shim here re-introduces the reconciler-blanks-results
// bug this guards against (see `isClientEvaluable`).
function resolveSyntheticKey(
  instance: BaseDef,
  path: string,
  api: CardAPIForMatching,
): PathResolution | undefined {
  if (!isSyntheticSearchDocKey(path)) {
    return undefined;
  }
  // A CardDef instance can reproduce all three keys; a file-meta instance
  // cannot derive them from its attributes (the stamp lives in the search doc,
  // not the file's fields), so it is 'unresolvable' — which the reconciler
  // treats as "trust the server" rather than dropping a correct result.
  let isCard = Boolean(getField(instance, 'cardTitle'));
  if (!isCard) {
    return { values: [], leafField: undefined, sawUnresolvable: true };
  }
  if (path === CARD_TITLE_KEY) {
    // Stamped as `searchDoc.cardTitle`; `cardTitle` is a real CardDef field, so
    // resolve it the normal way (identical value, correct leafField for
    // formatting).
    return resolvePath(instance, 'cardTitle', api);
  }
  if (path === CARD_TYPE_KEY) {
    let ctor = instance.constructor as { displayName: string; name: string };
    return {
      values: [friendlyCardType(ctor)],
      leafField: undefined,
      sawUnresolvable: false,
    };
  }
  if (path === CARD_INSTANCE_FILE_KEY) {
    // The stamp marks a card `.json`'s *file* row, which hydrates as a FileDef
    // (handled by the non-card branch above), never as this CardDef — so a
    // hydrated card is definitively not a card-instance file. The value is
    // `false`, so the canonical dedup filter `eq: { …: false }` matches.
    return { values: [false], leafField: undefined, sawUnresolvable: false };
  }
  return { values: [], leafField: undefined, sawUnresolvable: true };
}

// Whether `segments`, read from the card class `card`, crosses or ends at a
// containsMany / linksToMany field, judged from the field definitions alone.
function pathReachesList(card: typeof BaseDef, segments: string[]): boolean {
  for (let segment of segments) {
    let field = getField(card, segment);
    if (!field) {
      return false;
    }
    if (
      field.fieldType === 'containsMany' ||
      field.fieldType === 'linksToMany'
    ) {
      return true;
    }
    card = field.card;
  }
  return false;
}

function resolvePath(
  instance: BaseDef,
  path: string,
  api: CardAPIForMatching,
): PathResolution {
  let synthetic = resolveSyntheticKey(instance, path, api);
  if (synthetic) {
    return synthetic;
  }
  let segments = path.split('.');
  let nodes: BaseDef[] = [instance];

  // Walk interior segments, descending into contained / linked instances.
  let sawUnresolvable = false;
  let plural = false;
  // Count branches that bottom out at a null/unset interior segment. The
  // server's JSON-path traversal yields a NULL leaf in that case (e.g.
  // `search_doc -> 'bestFriend' -> 'name'` with `bestFriend` null is SQL
  // NULL), so each such branch contributes one `null` leaf value below — only
  // a null-valued predicate (`eq`/`in`/`contains` null) can match it.
  let nullLeafCount = 0;
  for (let i = 0; i < segments.length - 1; i++) {
    let segment = segments[i];
    let next: BaseDef[] = [];
    for (let node of nodes) {
      if (node == null) {
        continue;
      }
      let field = getField(node, segment);
      if (!field) {
        // Field absent on this (possibly polymorphic) instance — this branch
        // contributes no values.
        continue;
      }
      let raw = api.peekAtField(node, segment);
      // A computed derived from a query-backed field is omitted from the
      // server's search doc (the index can't invalidate it), so the server
      // never matches or orders on it. Resolving a path *through* one here
      // would let the client inject or reorder a card the server's result set
      // can't include. Treat the branch as unresolvable and stop descending, so
      // the three-valued result leaves the server's answer untouched.
      if (field.computeVia && api.isQueryTaintedField(node, segment)) {
        sawUnresolvable = true;
        continue;
      }
      let isPlural =
        field.fieldType === 'containsMany' || field.fieldType === 'linksToMany';
      if (isPlural) {
        plural = true;
      }
      let isPrimitiveCard = (api.primitive as any) in field.card;
      // Can't traverse deeper into a primitive value.
      if (isPrimitiveCard) {
        continue;
      }
      let elements = isPlural ? (Array.isArray(raw) ? raw : []) : [raw];
      for (let element of elements) {
        if (api.isNonPresentLink(element)) {
          // A not-loaded link can't be followed — distinct from present-and-null.
          sawUnresolvable = true;
          continue;
        }
        if (element == null) {
          // Behind an unset compound, a path that reaches a list reads as an
          // empty list on the server, not a NULL leaf. Decide that from the
          // field definitions, since there is no instance left to walk.
          if (!isPlural && pathReachesList(field.card, segments.slice(i + 1))) {
            plural = true;
            continue;
          }
          nullLeafCount++;
          continue;
        }
        next.push(element);
      }
    }
    nodes = next;
  }

  // Leaf segment.
  let leaf = segments[segments.length - 1];
  let values: any[] = [];
  let leafField: Field<any> | undefined;
  for (let i = 0; i < nullLeafCount; i++) {
    values.push(null);
  }
  for (let node of nodes) {
    if (node == null) {
      continue;
    }
    let field = getField(node, leaf);
    if (!field) {
      continue;
    }
    leafField = field;
    let raw = api.peekAtField(node, leaf);
    // Same as the interior segments above: a query-derived computed is absent
    // from the server's search doc, so contribute no value for it and mark the
    // resolution unresolvable rather than matching/sorting on a value the
    // server does not hold. Covers the sort path too — `sortValue` reads these
    // same `values`, so an omitted leaf sorts as null (NULLS LAST), which is
    // how the server orders a row missing that key.
    if (field.computeVia && api.isQueryTaintedField(node, leaf)) {
      sawUnresolvable = true;
      continue;
    }
    let queryable = api.getQueryableValue(field, raw);
    let isPlural =
      field.fieldType === 'containsMany' || field.fieldType === 'linksToMany';
    if (isPlural) {
      plural = true;
    }
    if (isPlural && Array.isArray(queryable)) {
      values.push(...queryable);
    } else {
      values.push(queryable);
    }
  }

  return { values, leafField, sawUnresolvable, plural };
}

// Equivalent spellings of a reference value, mirroring the index engine's
// `expandReferenceFilterValues` exactly: match the value as given by default,
// and expand to the full RRI / real-URL / virtual-alias set ONLY for a
// registered-prefix RRI. URL-form values (and ordinary strings on an `id`/`url`
// path) stay exact — expanding them would let client reconciliation match a
// virtual/RRI spelling the server, which only expands prefixes, would not
// return.
function referenceForms(
  value: unknown,
  virtualNetwork: VirtualNetwork,
): string[] {
  if (typeof value !== 'string') {
    return [];
  }
  let forms = new Set<string>([value]);
  if (virtualNetwork.isRegisteredPrefix(value)) {
    try {
      for (let form of virtualNetwork.equivalentURLForms(
        virtualNetwork.toURL(value).href,
      )) {
        forms.add(form);
      }
    } catch {
      // Unresolvable prefix — match the value as given.
    }
  }
  return [...forms];
}

// Compare a resolved leaf value against a formatted filter value. For reference
// leaves (`id` / `url`) the comparison is spelling-tolerant: a card whose id is
// in URL form matches a filter value in canonical RRI (prefix) form, and vice
// versa. Non-reference leaves use exact equality.
function leafMatches(
  leafValue: unknown,
  filterValue: unknown,
  path: string,
  virtualNetwork: VirtualNetwork,
): boolean {
  if (isEqual(leafValue, filterValue)) {
    return true;
  }
  if (
    isReferenceFilterField(path) &&
    typeof leafValue === 'string' &&
    typeof filterValue === 'string' &&
    // Only a registered-prefix RRI expands to alternate spellings; when neither
    // side is one, `referenceForms` returns each value unchanged and the sets
    // can only intersect on an exact match, which `isEqual` above already ruled
    // out. Skip the allocation in that (common) case.
    (virtualNetwork.isRegisteredPrefix(leafValue) ||
      virtualNetwork.isRegisteredPrefix(filterValue))
  ) {
    let leafForms = new Set(referenceForms(leafValue, virtualNetwork));
    return referenceForms(filterValue, virtualNetwork).some((form) =>
      leafForms.has(form),
    );
  }
  return false;
}

// -- per-operator predicates -------------------------------------------------

function matchEq(
  instance: BaseDef,
  path: string,
  value: any,
  api: CardAPIForMatching,
): Truth {
  let resolution = asNumbers(resolvePath(instance, path, api));
  let { leafField } = resolution;
  // `eq: null` (and `missing`) is the card having no value there. It is true
  // or false, never unknown.
  if (value === null) {
    return noValue(resolution);
  }
  let formatted = formatFilterValue(leafField, value, api);
  // Exact match, including for reference (`id`/`url`) leaves: the server's
  // `fieldEqFilter` deliberately keeps `eq` exact (so a singular `.id` eq is
  // served by the `@>` GIN path) and applies canonical-RRI tolerance to `in`
  // filters only. Mirror that here — tolerant `eq` would diverge from the
  // authoritative search response during client reconciliation.
  return existential(resolution, (leafValue) => isEqual(leafValue, formatted), {
    unknownWhenMissing: true,
  });
}

function matchIn(
  instance: BaseDef,
  path: string,
  rawValues: any[],
  api: CardAPIForMatching,
): Truth {
  // The server compiles an empty `in` list to FALSE.
  if (rawValues.length === 0) {
    return 'no-match';
  }
  let resolution = asNumbers(resolvePath(instance, path, api));
  let { leafField } = resolution;
  let hasNull = rawValues.some((v) => v === null);
  let formatted = rawValues
    .filter((v) => v !== null)
    .map((v) => formatFilterValue(leafField, v, api));
  if (hasNull && resolution.plural) {
    // On a list, the null member is "no element has a value", as `eq: null`.
    return combineOr([
      noValue(resolution),
      existential(resolution, (leafValue) =>
        formatted.some((fv) =>
          leafMatches(leafValue, fv, path, api.virtualNetwork),
        ),
      ),
    ]);
  }
  return existential(
    resolution,
    (leafValue) =>
      (hasNull && leafValue == null) ||
      formatted.some((fv) =>
        leafMatches(leafValue, fv, path, api.virtualNetwork),
      ),
    // With null in the list a missing value is a match, not unknown.
    { unknownWhenMissing: !hasNull },
  );
}

function matchContains(
  instance: BaseDef,
  path: string,
  value: any,
  api: CardAPIForMatching,
): Truth {
  let resolution = resolvePath(instance, path, api);
  let { leafField } = resolution;
  // Server treats `contains: null` like `eq: null`.
  if (value === null) {
    return noValue(resolution);
  }
  let formatted = formatValue(leafField, value, api);
  let needle = String(formatted).toLowerCase();
  // Mirrors the server's case-insensitive `ILIKE %value%` substring match.
  return existential(
    resolution,
    (lv) => typeof lv === 'string' && lv.toLowerCase().includes(needle),
    { unknownWhenMissing: true },
  );
}

function matchRange(
  instance: BaseDef,
  path: string,
  constraints: RangeFilterValue,
  api: CardAPIForMatching,
): Truth {
  let resolution = asNumbers(resolvePath(instance, path, api));
  let { leafField } = resolution;
  let formattedConstraints = Object.entries(constraints).map(
    ([operator, bound]) => {
      if (bound == null) {
        throw new Error(`'null' is not a permitted value in a 'range' filter`);
      }
      return [
        operator as RangeOperator,
        formatFilterValue(leafField, bound, api, operator as RangeOperator),
      ] as [RangeOperator, any];
    },
  );
  return existential(
    resolution,
    (leafValue) => {
      if (leafValue == null) {
        return false;
      }
      return formattedConstraints.every(([operator, bound]) =>
        compareRange(leafValue, operator, bound),
      );
    },
    { unknownWhenMissing: true },
  );
}

function compareRange(
  value: any,
  operator: RangeOperator,
  bound: any,
): boolean {
  switch (operator) {
    case 'gt':
      return value > bound;
    case 'gte':
      return value >= bound;
    case 'lt':
      return value < bound;
    case 'lte':
      return value <= bound;
  }
}

// -- helpers -----------------------------------------------------------------

function formatValue(
  leafField: Field<any> | undefined,
  value: any,
  api: CardAPIForMatching,
): any {
  if (!leafField || value == null) {
    return value;
  }
  return api.formatQueryValue(leafField, value);
}

// A value compared with the leaf, as the server spells it: a relative date
// on a date or date-time field is resolved in the field's own format (see
// `relativeDateForField`), anything else goes through the field's serializer.
function formatFilterValue(
  leafField: Field<any> | undefined,
  value: any,
  api: CardAPIForMatching,
  bound?: RangeOperator,
): any {
  let serializerName = serializerOf(leafField);
  return (
    relativeDateForField(value, serializerName) ??
    absoluteDateForField(value, serializerName, bound) ??
    asNumber(serializerName, formatValue(leafField, value, api))
  );
}

function serializerOf(field: Field<any> | undefined): string | undefined {
  return field ? (field.card as any)[fieldSerializer] : undefined;
}

const NUMERIC_TEXT = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
const INTEGER_TEXT = /^\s*[-+]?\d+\s*$/;

// On a number or big-integer field both sides compare as numbers, as the
// server's `::numeric` does: a number written as a string reads as the
// number, and a big integer (held as a string) as a `bigint`, so values past
// 2^53 compare exactly. Anything else is left as it is.
function asNumber(serializerName: string | undefined, value: any): any {
  if (serializerName === 'number') {
    return typeof value === 'string' && NUMERIC_TEXT.test(value)
      ? Number(value)
      : value;
  }
  if (serializerName === 'big-integer') {
    if (typeof value === 'string' && INTEGER_TEXT.test(value)) {
      return BigInt(value.trim());
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === 'string' && NUMERIC_TEXT.test(value)) {
      return Number(value);
    }
  }
  return value;
}

function asNumbers(resolution: PathResolution): PathResolution {
  let serializerName = serializerOf(resolution.leafField);
  if (serializerName !== 'number' && serializerName !== 'big-integer') {
    return resolution;
  }
  return {
    ...resolution,
    values: resolution.values.map((v) => asNumber(serializerName, v)),
  };
}

// No value at the path, as the server's `eq: null` reads it. On a scalar path
// the leaf is null or unset. On a path through a list no element holds a
// value, so an empty list (and a list of nulls) is missing; `exists`, its
// `not`, is some element having one.
function noValue(resolution: PathResolution): Truth {
  if (!resolution.plural) {
    return existential(resolution, (lv) => lv == null);
  }
  if (resolution.values.some((v) => v != null)) {
    return 'no-match';
  }
  return resolution.sawUnresolvable ? 'unresolvable' : 'match';
}

// `unknownWhenMissing`: the comparison is with a value (`eq: 'x'`, a range),
// so on a path with no list a card with no value there is unknown rather
// than a no-match (SQL compares NULL as neither true nor false).
function existential(
  resolution: PathResolution,
  predicate: (value: any) => boolean,
  { unknownWhenMissing = false }: { unknownWhenMissing?: boolean } = {},
): Truth {
  let { values, sawUnresolvable, plural } = resolution;
  if (values.some(predicate)) {
    return 'match';
  }
  if (sawUnresolvable) {
    return 'unresolvable';
  }
  if (unknownWhenMissing && !plural && values.every((v) => v == null)) {
    return 'unknown';
  }
  return 'no-match';
}

// SQL's AND: false wins, then a value the client cannot read (which may be
// false), then unknown.
function combineAnd(results: Truth[]): Truth {
  if (results.some((r) => r === 'no-match')) {
    return 'no-match';
  }
  if (results.some((r) => r === 'unresolvable')) {
    return 'unresolvable';
  }
  if (results.some((r) => r === 'unknown')) {
    return 'unknown';
  }
  return 'match';
}

// SQL's OR: true wins, then a value the client cannot read, then unknown.
function combineOr(results: Truth[]): Truth {
  if (results.some((r) => r === 'match')) {
    return 'match';
  }
  if (results.some((r) => r === 'unresolvable')) {
    return 'unresolvable';
  }
  if (results.some((r) => r === 'unknown')) {
    return 'unknown';
  }
  return 'no-match';
}

// NOT of unknown is unknown, as in SQL.
function negate(result: Truth): Truth {
  if (result === 'match') {
    return 'no-match';
  }
  if (result === 'no-match') {
    return 'match';
  }
  return result;
}

function instanceIsType(
  instance: BaseDef,
  ref: CodeRef,
  api: CardAPIForMatching,
): boolean {
  let klass: typeof BaseDef | null =
    (instance.constructor as typeof BaseDef) ?? null;
  while (klass) {
    let codeRef = identifyCard(klass);
    if (codeRef && codeRefEquals(codeRef, ref, api.virtualNetwork)) {
      return true;
    }
    klass = Object.getPrototypeOf(klass) as typeof BaseDef | null;
  }
  return false;
}

function codeRefEquals(
  a: CodeRef,
  b: CodeRef,
  virtualNetwork: VirtualNetwork,
): boolean {
  if (a && b && 'module' in a && 'name' in a && 'module' in b && 'name' in b) {
    if (a.name !== b.name) {
      return false;
    }
    if (a.module === b.module) {
      return true;
    }
    // The class is identified under the module spelling it was loaded from,
    // while the filter ref can carry an equivalent spelling (prefix RRI /
    // real-URL / virtual-alias). Reduce both to a single canonical key before
    // comparing so the type gate doesn't drop an instance over a cosmetic URL
    // difference — the tolerance the server applies in `internalKeyFor`.
    return (
      canonicalModuleKey(a.module, virtualNetwork) ===
      canonicalModuleKey(b.module, virtualNetwork)
    );
  }
  return isEqual(a, b);
}

// -- sort comparator ---------------------------------------------------------

// Produces a comparator over instances that mirrors the server's ORDER BY:
// each sort key in turn, NULLS LAST (independent of direction) unless the key
// says `missing: 'first'`, with the card
// URL (id) as the final, ascending tiebreak for deterministic ordering.
export function makeInstanceComparator(
  sort: Sort | undefined,
  api: CardAPIForMatching,
): (a: CardDef, b: CardDef) => number {
  return (a: CardDef, b: CardDef) => {
    for (let expression of sort ?? []) {
      // A near sort ranks by similarity, most similar first unless asked
      // otherwise — the server's default for it.
      let direction =
        (expression.direction ?? (isNearSort(expression) ? 'desc' : 'asc')) ===
        'desc'
          ? -1
          : 1;
      let valueA = sortValue(a, expression, api);
      let valueB = sortValue(b, expression, api);
      let nullA = valueA == null;
      let nullB = valueB == null;
      if (nullA && nullB) {
        continue;
      }
      // NULLS LAST regardless of direction, unless the sort asks for them
      // first (`missing: 'first'`, the server's NULLS FIRST).
      let missingFirst =
        (expression as { missing?: string }).missing === 'first';
      if (nullA) {
        return missingFirst ? -1 : 1;
      }
      if (nullB) {
        return missingFirst ? 1 : -1;
      }
      let base = rawCompare(valueA, valueB);
      if (base !== 0) {
        return base * direction;
      }
    }
    // Final deterministic tiebreak on the card URL, ascending.
    return rawCompare(a.id, b.id);
  };
}

function sortValue(
  instance: CardDef,
  expression: Sort[number],
  api: CardAPIForMatching,
): any {
  // `_matchRelevance` is computed per query, never a card field, so — as in
  // the engine's ORDER BY builders — the key wins over any `on` beside it
  // rather than being resolved as a field path. It has no client-side value
  // (null → URL-order), which is safe only because a relevance sort requires
  // a `matches` filter and `matches` fails `isClientEvaluable`, so those
  // queries never reach this comparator (server results pass through
  // unsorted). If `matches` ever becomes client-evaluable, this needs a
  // relevance shim.
  if (
    isMatchRelevanceSort(expression) ||
    isBlendSort(expression) ||
    isRelevanceSort(expression)
  ) {
    return null;
  }
  // A near sort mirrors the server's cosine similarity, so a live query
  // re-sorts its instances the way the index would. Plural fields take their
  // nearest vector, as the server's MAX does; a card with no vector, or one of
  // another dimension, sorts last.
  if (isNearSort(expression)) {
    let { values } = resolvePath(instance, expression.by, api);
    let similarities = values
      .filter((v): v is NonNullable<typeof v> => isVector(v))
      .filter((v) => v.dims === nearLength(expression.near))
      .map((v) => cosineSimilarity(v, expression.near));
    return similarities.length ? Math.max(...similarities) : null;
  }
  if ('on' in expression && expression.on) {
    let { values } = resolvePath(instance, expression.by, api);
    return values.find((v) => v != null) ?? null;
  }
  switch (expression.by) {
    case 'lastModified':
      return api.getCardMeta(instance, 'lastModified') ?? null;
    case 'createdAt':
      return api.getCardMeta(instance, 'resourceCreatedAt') ?? null;
    case 'cardURL':
      return instance.id ?? null;
    default:
      // An unshimmed synthetic key lands here (null → URL-order); real card
      // fields arrive with `on` and take the branch above.
      return null;
  }
}

function nearLength(near: unknown): number {
  return isVector(near) ? near.dims : (near as ArrayLike<number>).length;
}

function rawCompare(a: any, b: any): number {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  let sa = String(a);
  let sb = String(b);
  if (sa < sb) {
    return -1;
  }
  if (sa > sb) {
    return 1;
  }
  return 0;
}

export { GENERAL_SORT_FIELDS };
