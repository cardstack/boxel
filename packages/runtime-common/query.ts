import { isEqual } from 'lodash-es';
import qs from 'qs';

import {
  assertJSONValue,
  assertJSONPrimitive,
  type JsonValue,
} from './json-validation.ts';
import { InvalidQueryError } from './invalid-query-error.ts';
import { parsePathSpecifier } from './path-specifier.ts';
import {
  type CodeRef,
  isCodeRef,
  generalSortFields,
  isMatchRelevanceSort,
  MATCH_RELEVANCE_SORT_KEY,
} from './index.ts';

// `query.ts` is where callers reach for the grammar's error, so it stays
// exported from here even though the class itself lives one module down.
export { InvalidQueryError };

// The same type `assertJSONValue` below holds a value to at run time, named
// here as the query grammar spells it.
type JSONValue = JsonValue;

export type SparseFieldsets = Record<string, string[]>;

export interface FacetRange {
  key?: string;
  label?: string;
  from?: number | string;
  to?: number | string;
}

export interface FacetRequest {
  by: string;
  on?: CodeRef;
  limit?: number;
  missing?: boolean;
  stats?: boolean;
  ranges?: FacetRange[];
  own?: 'ignore';
}

export interface FacetBucket {
  value: string | number | boolean | null;
  count: number;
  label?: string;
}

export interface FacetStats {
  min?: number;
  max?: number;
  sum?: number;
  avg?: number;
  count: number;
}

export interface FacetResult {
  by: string;
  buckets: FacetBucket[];
  hasMore?: boolean;
  stats?: FacetStats;
}

export interface CollapseSpec {
  by: string;
  on?: CodeRef;
  perGroup?: number;
}

export interface LetBinding {
  from: Query & {
    log?: string;
    logs?: string[] | { under: string };
  };
  select?: string;
  one?: boolean;
}

export interface ExpressionSortExpression {
  expression: string;
  direction?: 'asc' | 'desc';
  top?: number;
}

export interface BlendSignal {
  by?: string;
  expression?: string;
  on?: CodeRef;
  direction?: 'asc' | 'desc';
  weight?: number;
}

export interface BlendSortExpression {
  blend: BlendSignal[];
  method?: 'rrf' | 'weighted';
  k?: number;
  direction?: 'asc' | 'desc';
}

interface QueryCommon {
  types?: Record<string, CodeRef>;
  filter?: Filter;
  sort?: Sort;
  facets?: FacetRequest[];
  collapse?: CollapseSpec;
  let?: Record<string, LetBinding>;
  explain?: boolean;
  page?: {
    number?: number; // page.number is 0-based
    size: number;
    generation?: number;
    total?: 'exact' | 'capped' | 'none';
    session?: string;
  };
}

// fields is only valid when asData is true. This discriminated union
// makes it a compile-time error to specify fields without asData.
type QueryBase =
  | (QueryCommon & { asData?: false; fields?: never })
  | (QueryCommon & { asData: true; fields?: SparseFieldsets });

export type Query =
  | (QueryBase & { realm?: string; realms?: never })
  | (QueryBase & { realms?: string[]; realm?: never });

export type DataQuery = Query & { asData: true };

interface QueryWithInterpolationsBase {
  filter?: Filter;
  sort?: SortWithInterpolations;
  fields?: SparseFieldsets;
  page?: {
    number?: number; // page.number is 0-based
    size: number | string;
    generation?: number;
  };
}

// `realms` accepts a bare string here, unlike the resolved `Query`: an
// interpolation like `$this.someField` is a single placeholder standing in for
// the whole list, and resolves to an array before the query is executed.
export type QueryWithInterpolations =
  | (QueryWithInterpolationsBase & { realm?: string; realms?: never })
  | (QueryWithInterpolationsBase & {
      realms?: string | string[];
      realm?: never;
    });

export type CardURL = string;
export type Filter =
  | AnyFilter
  | EveryFilter
  | NotFilter
  | EqFilter
  | InFilter
  | ContainsFilter
  | RangeFilter
  | MatchesFilter
  | PathsFilter
  | ExpressionFilter
  | HasFieldFilter
  | LinksFilter
  | TextFilter
  | PatternFilter
  | WithinFilter
  | NearFilter
  | LogLinesFilter
  | CardTypeFilter;

export interface TypedFilter {
  on?: CodeRef;
}

// The anchorless sort keys: the column-backed general fields plus the
// synthetic `_matchRelevance` (computed per query, no stored column).
type GeneralSortField =
  | keyof typeof generalSortFields
  | typeof MATCH_RELEVANCE_SORT_KEY;

type SortExpressionWithoutCodeRef = {
  by: GeneralSortField;
  direction?: 'asc' | 'desc';
};

type SortExpressionWithCodeRef = {
  by: string;
  on: CodeRef;
  direction?: 'asc' | 'desc';
};

type SortExpressionWithoutCodeRefWithInterpolations = {
  by: GeneralSortField;
  direction?: string;
};

type SortExpressionWithCodeRefWithInterpolations = {
  by: string;
  on?: CodeRef;
  direction?: string;
};

type SortExpression =
  | SortExpressionWithoutCodeRef
  | SortExpressionWithCodeRef
  | ExpressionSortExpression
  | BlendSortExpression;
type SortExpressionWithInterpolations =
  | SortExpressionWithoutCodeRefWithInterpolations
  | SortExpressionWithCodeRefWithInterpolations
  | ExpressionSortExpression
  | BlendSortExpression;
export type Sort = SortExpression[];
type SortWithInterpolations = SortExpressionWithInterpolations[];

// The CardTypeFilter is used when you solely want to filter for all cards that
// adopt from some particular card type--no other predicates are included in
// this filter.
export interface CardTypeFilter {
  type: CodeRef;
}

export interface AnyFilter extends TypedFilter {
  any: Filter[];
}

export interface EveryFilter extends TypedFilter {
  every: Filter[];
}

export interface NotFilter extends TypedFilter {
  not: Filter;
}

export interface EqFilter extends TypedFilter {
  eq: { [fieldName: string]: JSONValue };
}

export const RANGE_OPERATORS: Record<RangeOperator, string> = {
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};
export type RangeOperator = 'gt' | 'gte' | 'lt' | 'lte';
export type RangeFilterValue = {
  [range in RangeOperator]?: JSONValue;
};

export interface RangeFilter extends TypedFilter {
  range: {
    [fieldName: string]: RangeFilterValue;
  };
}

export interface InFilter extends TypedFilter {
  // A string value is a `$this.<fieldPath>` interpolation (query-backed
  // fields), a placeholder standing in for the whole list that resolves to an
  // array before the query is executed; `assertQuery` accepts only the
  // resolved array form.
  in: { [fieldName: string]: JSONValue[] | string };
}

export interface ContainsFilter extends TypedFilter {
  contains: { [fieldName: string]: JSONValue };
}

/**
 * Full-text matches filter. The `matches` value is currently restricted to a
 * plain query string; the key is reserved so it can later be widened to an
 * object form (e.g. `{ query: string; fields?: string[]; operator?: 'and' | 'or' }`)
 * without breaking existing callers that pass a bare string.
 */
export interface MatchesFilter extends TypedFilter {
  matches: string;
}

// The entries stored at realm paths a path specifier names (ADR 037): a list
// of prefixes, relative to the root of each realm the search reads, and an
// entry matches when its file falls under any of them. `blog/` matches every
// entry stored in `blog/`, and `blog/post-1.json` that one card or file. An
// empty list has no path limit. A policy that limits a search grant to some
// paths composes one of these into the search it scopes.
export interface PathsFilter extends TypedFilter {
  paths: string[];
}

export type BxlExpressionSource =
  | string
  | { readonly $bxl: string }
  | { readonly source: string };

export type ExpressionFilter = TypedFilter & {
  types?: Record<string, CodeRef>;
  includePrerelease?: boolean;
} & (
    | { expression: BxlExpressionSource; $bxl?: never }
    | { readonly $bxl: string; expression?: never }
  );

export interface HasFieldFilter extends TypedFilter {
  hasField:
    | CodeRef
    | {
        type: CodeRef;
        path?: string;
        where?: Filter;
      };
}

export interface LinksFilter extends TypedFilter {
  links: {
    via?: string;
    type?: CodeRef;
    where?: Filter;
    hops?: number | { min?: number; max: number };
  };
}

export interface TextFilter extends TypedFilter {
  text: {
    query: string;
    prefix?: boolean;
    typos?: boolean;
    minSimilarity?: number;
    scope?: 'title' | 'all';
  };
}

export interface PatternFilter extends TypedFilter {
  pattern: {
    field: string;
    regex: string;
    caseInsensitive?: boolean;
  };
}

export interface WithinFilter extends TypedFilter {
  within: {
    query: string;
    heading?: string;
  };
}

export interface NearFilter extends TypedFilter {
  near: {
    vector: number[];
    field?: string;
    model?: string;
    maxDistance?: number;
  };
}

export interface LogLinesFilter extends TypedFilter {
  logLines: {
    level?: 'error' | 'warn' | 'info' | 'debug';
    contains?: string;
    pattern?: string;
  };
}

export function isCardTypeFilter(filter: Filter): filter is CardTypeFilter {
  return (filter as CardTypeFilter).type !== undefined;
}

export function isNotFilter(filter: Filter): filter is NotFilter {
  return (filter as NotFilter).not !== undefined;
}

export function isRangeFilter(filter: Filter): filter is RangeFilter {
  return (filter as RangeFilter).range !== undefined;
}

export function isEveryFilter(filter: Filter): filter is EveryFilter {
  return (filter as EveryFilter).every !== undefined;
}
export function isAnyFilter(filter: Filter): filter is AnyFilter {
  return (filter as AnyFilter).any !== undefined;
}
export function isInFilter(filter: Filter): filter is InFilter {
  return (filter as InFilter).in !== undefined;
}
export function isMatchesFilter(filter: Filter): filter is MatchesFilter {
  return (filter as MatchesFilter).matches !== undefined;
}

// Every positive-polarity `matches` string in a filter tree — the terms a
// `_matchRelevance` sort scores. Terms under an odd number of `not`s still
// filter rows out through their predicate but must not contribute to "how
// relevant", and whitespace-only terms rank nothing (mirroring the predicate's
// empty-query short-circuit), so both are excluded. Shared by `assertQuery`'s
// parse-time validation and the engine's rank expression so the two agree on
// what counts as a rankable term.
export function collectPositiveMatchTerms(
  filter: Filter | undefined,
  polarity: 'positive' | 'negated' = 'positive',
): string[] {
  if (!filter) {
    return [];
  }
  if ('matches' in filter) {
    return polarity === 'positive' && filter.matches.trim() !== ''
      ? [filter.matches]
      : [];
  }
  if ('text' in filter) {
    return polarity === 'positive' &&
      typeof filter.text?.query === 'string' &&
      filter.text.query.trim() !== ''
      ? [filter.text.query]
      : [];
  }
  if ('not' in filter) {
    return collectPositiveMatchTerms(
      filter.not,
      polarity === 'positive' ? 'negated' : 'positive',
    );
  }
  if ('every' in filter) {
    return filter.every.flatMap((f) => collectPositiveMatchTerms(f, polarity));
  }
  if ('any' in filter) {
    return filter.any.flatMap((f) => collectPositiveMatchTerms(f, polarity));
  }
  return [];
}

// True when a filter path's leaf is a card/file reference (`id` / `url`). Such
// leaves get canonical-RRI tolerance in `in` filters — a registered-prefix
// value also matches its equivalent real-URL / virtual-alias spellings — while
// `eq` and other operators stay exact. Both the index query engine and the
// client-side instance-filter matcher key that tolerance off this predicate so
// they agree on which paths it covers.
export function isReferenceFilterField(path: string): boolean {
  let leaf = path.split('.').pop();
  return leaf === 'id' || leaf === 'url';
}

export function buildQueryParamValue(query: Query): string {
  return qs.stringify(query, { strictNullHandling: true, encode: false });
}

export function assertQuery(
  query: any,
  pointer: string[] = [''],
): asserts query is Query {
  if (typeof query !== 'object' || query == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: missing query object`,
    );
  }

  if ('realm' in query && 'realms' in query) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: query cannot specify both realm and realms`,
    );
  }

  for (let [key, value] of Object.entries(query)) {
    switch (key) {
      case 'types':
        if (
          typeof value !== 'object' ||
          value == null ||
          Array.isArray(value)
        ) {
          throw new InvalidQueryError(
            `${pointer.concat('types').join('/') || '/'}: types must be an object mapping aliases to CodeRefs`,
          );
        }
        for (let [alias, ref] of Object.entries(value)) {
          assertCardType(ref, pointer.concat('types', alias));
        }
        break;
      case 'filter':
        assertFilter(value, pointer.concat('filter'));
        break;
      case 'sort':
        if (!Array.isArray(value)) {
          throw new InvalidQueryError(
            `${pointer.concat('sort').join('/') || '/'}: sort must be an array`,
          );
        }
        value.forEach((sort, i) => {
          assertSortExpression(sort, pointer.concat(`sort[${i}]`));
        });
        break;
      case 'queryString':
        if (typeof value !== 'string') {
          throw new InvalidQueryError(
            `${
              pointer.concat('queryString').join('/') || '/'
            }: queryString must be a string`,
          );
        }
        break;
      case 'page':
        assertPage(value, pointer.concat('page'));
        break;
      case 'facets':
        assertFacets(value, pointer.concat('facets'));
        break;
      case 'collapse':
        assertCollapse(value, pointer.concat('collapse'));
        break;
      case 'let':
        assertLetBindings(value, pointer.concat('let'));
        break;
      case 'realm':
        assertRealm(value, pointer.concat('realm'));
        break;
      case 'realms':
        assertRealms(value, pointer.concat('realms'));
        break;
      case 'fields':
        assertFields(value, pointer.concat('fields'));
        break;
      case 'asData':
        if (typeof value !== 'boolean') {
          throw new InvalidQueryError(
            `${pointer.concat('asData').join('/') || '/'}: asData must be a boolean`,
          );
        }
        break;

      default:
        throw new InvalidQueryError(`unknown field in query: ${key}`);
    }
  }

  if ('fields' in query && query.asData !== true) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: fields requires asData to be true`,
    );
  }

  // A `_matchRelevance` sort scores the filter's positive `matches` terms, so
  // a query with none has nothing to rank by. Validated here — where every
  // wire surface parses — so a bad request fails as an `InvalidQueryError`
  // (HTTP 400) rather than surfacing from the engine as a 500; the engine
  // re-checks as a backstop for callers that bypass `assertQuery`.
  if (
    Array.isArray(query.sort) &&
    query.sort.some(isMatchRelevanceSort) &&
    collectPositiveMatchTerms(query.filter).length === 0
  ) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: sort by "${MATCH_RELEVANCE_SORT_KEY}" requires at least one positive \`matches\` filter`,
    );
  }
}

function assertRealm(realm: any, pointer: string[]): asserts realm is string {
  if (typeof realm !== 'string') {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: realm must be a string`,
    );
  }
}

function assertRealms(
  realms: any,
  pointer: string[],
): asserts realms is string[] {
  if (!Array.isArray(realms)) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: realms must be an array of strings`,
    );
  }
  for (let realm of realms) {
    if (typeof realm !== 'string') {
      throw new InvalidQueryError(
        `${pointer.join('/') || '/'}: realms must be an array of strings`,
      );
    }
  }
}

function assertFields(
  fields: any,
  pointer: string[],
): asserts fields is SparseFieldsets {
  if (typeof fields !== 'object' || fields == null || Array.isArray(fields)) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: fields must be an object mapping type names to arrays of field names`,
    );
  }
  for (let [typeName, fieldNames] of Object.entries(fields)) {
    if (!Array.isArray(fieldNames)) {
      throw new InvalidQueryError(
        `${pointer.concat(typeName).join('/') || '/'}: fields value must be an array of field names`,
      );
    }
    for (let fieldName of fieldNames) {
      if (typeof fieldName !== 'string') {
        throw new InvalidQueryError(
          `${pointer.concat(typeName).join('/') || '/'}: each field name must be a string`,
        );
      }
    }
  }
}

function assertDirection(dir: unknown, pointer: string[]) {
  if (dir === undefined) return;
  if (dir !== 'asc' && dir !== 'desc') {
    throw new InvalidQueryError(
      `${pointer.concat('direction').join('/')}: direction must be "asc" or "desc"`,
    );
  }
}

function assertSortExpression(
  sort: any,
  pointer: string[],
): asserts sort is Query['sort'] {
  if (typeof sort !== 'object' || sort == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: missing sort object`,
    );
  }
  if ('expression' in sort) {
    if (typeof sort.expression !== 'string' || !sort.expression.trim()) {
      throw new InvalidQueryError(
        `${pointer.concat('expression').join('/')}: sort expression must be a non-empty string`,
      );
    }
    assertDirection(sort.direction, pointer);
    return;
  }
  if ('blend' in sort) {
    if (!Array.isArray(sort.blend) || sort.blend.length === 0) {
      throw new InvalidQueryError(
        `${pointer.concat('blend').join('/')}: blend sort must be a non-empty array`,
      );
    }
    if (sort.blend.length > 8) {
      throw new InvalidQueryError(
        `${pointer.concat('blend').join('/')}: blend supports at most 8 signals`,
      );
    }
    if (
      sort.k !== undefined &&
      (typeof sort.k !== 'number' || !Number.isFinite(sort.k) || sort.k <= 0)
    ) {
      throw new InvalidQueryError(
        `${pointer.concat('k').join('/')}: blend.k must be a finite positive number`,
      );
    }
    assertDirection(sort.direction, pointer);
    sort.blend.forEach((sig: any, idx: number) => {
      if (sig && typeof sig === 'object') {
        assertDirection(sig.direction, pointer.concat(`blend[${idx}]`));
        if (
          sig.weight !== undefined &&
          (typeof sig.weight !== 'number' || !Number.isFinite(sig.weight))
        ) {
          throw new InvalidQueryError(
            `${pointer.concat(`blend[${idx}]/weight`).join('/')}: weight must be a finite number`,
          );
        }
      }
    });
    return;
  }
  if (!('by' in sort)) {
    throw new InvalidQueryError(
      `${pointer.concat('by').join('/') || '/'}: missing by object`,
    );
  }
  if (typeof sort.by !== 'string') {
    throw new InvalidQueryError(
      `${pointer.concat('by').join('/') || '/'}: by must be a string`,
    );
  }
  // Every sort entry carries a direction, whether or not it names a type: a
  // general sort field is anchored by the column it maps to rather than by
  // `on`, so it takes the same `asc`/`desc` constraint. Checked ahead of the
  // branching below so neither shape can reach a `return` with it unchecked.
  if ('direction' in sort) {
    if (sort.direction !== 'asc' && sort.direction !== 'desc') {
      throw new InvalidQueryError(
        `${
          pointer.concat('direction').join('/') || '/'
        }: direction must be either 'asc' or 'desc'`,
      );
    }
  }

  // A relevance sort needs no `on` and ignores one, though a present `on`
  // must still be a well-formed ref.
  if (isMatchRelevanceSort(sort)) {
    if ('on' in sort) {
      assertCardType(sort.on, pointer.concat('on'));
    }
    return;
  }
  if (!('on' in sort)) {
    if (Object.keys(generalSortFields).includes(sort.by)) {
      return;
    }
    throw new InvalidQueryError(
      `${pointer.concat('on').join('/') || '/'}: missing on object`,
    );
  }
  assertCardType(sort.on, pointer.concat('on'));
}

function assertPage(
  page: any,
  pointer: string[],
): asserts page is Query['page'] {
  if (typeof page !== 'object' || page == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: missing page object`,
    );
  }

  if ('size' in page) {
    let n = Number(page.size);
    if (
      (typeof page.size !== 'number' && typeof page.size !== 'string') ||
      !Number.isFinite(n) ||
      n < 0
    ) {
      throw new InvalidQueryError(
        `${pointer.concat('size').join('/') || '/'}: size must be a finite non-negative number`,
      );
    }
  }

  if ('number' in page && page.number !== undefined) {
    let n = Number(page.number);
    if (
      (typeof page.number !== 'number' && typeof page.number !== 'string') ||
      !Number.isFinite(n) ||
      n < 0
    ) {
      throw new InvalidQueryError(
        `${pointer.concat('number').join('/') || '/'}: number must be a finite non-negative number`,
      );
    }
  }

  if ('cursor' in page && typeof page.cursor !== 'string') {
    throw new InvalidQueryError(
      `${pointer.concat('cursor').join('/') || '/'}: cursor must be a string`,
    );
  }

  if (
    'total' in page &&
    page.total !== undefined &&
    page.total !== 'exact' &&
    page.total !== 'capped' &&
    page.total !== 'none'
  ) {
    throw new InvalidQueryError(
      `${pointer.concat('total').join('/') || '/'}: total must be "exact", "capped", or "none"`,
    );
  }
}

function assertFacets(
  facets: any,
  pointer: string[],
): asserts facets is FacetRequest[] {
  if (!Array.isArray(facets)) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: facets must be an array`,
    );
  }
  if (facets.length > 20) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: facets supports at most 20 requests per query`,
    );
  }
  facets.forEach((f, idx) => {
    let at = pointer.concat(`facets[${idx}]`);
    if (typeof f !== 'object' || f == null || Array.isArray(f)) {
      throw new InvalidQueryError(
        `${at.join('/')}: facet entry must be an object`,
      );
    }
    if (typeof f.by !== 'string' || !f.by.trim()) {
      throw new InvalidQueryError(
        `${at.concat('by').join('/')}: facet "by" must be a non-empty string`,
      );
    }
    if ('on' in f && f.on !== undefined) {
      assertCardType(f.on, at.concat('on'));
    }
    if (
      'limit' in f &&
      f.limit !== undefined &&
      (typeof f.limit !== 'number' || !Number.isInteger(f.limit) || f.limit < 1)
    ) {
      throw new InvalidQueryError(
        `${at.concat('limit').join('/')}: facet "limit" must be a positive integer`,
      );
    }
    if (
      'missing' in f &&
      f.missing !== undefined &&
      typeof f.missing !== 'boolean'
    ) {
      throw new InvalidQueryError(
        `${at.concat('missing').join('/')}: facet "missing" must be a boolean`,
      );
    }
    if ('stats' in f && f.stats !== undefined && typeof f.stats !== 'boolean') {
      throw new InvalidQueryError(
        `${at.concat('stats').join('/')}: facet "stats" must be a boolean`,
      );
    }
    if ('ranges' in f && f.ranges !== undefined) {
      if (!Array.isArray(f.ranges) || f.ranges.length > 50) {
        throw new InvalidQueryError(
          `${at.concat('ranges').join('/')}: facet "ranges" must be an array of at most 50 ranges`,
        );
      }
      f.ranges.forEach((r: unknown, rIdx: number) => {
        if (typeof r !== 'object' || r == null || Array.isArray(r)) {
          throw new InvalidQueryError(
            `${at.concat(`ranges[${rIdx}]`).join('/')}: range must be an object`,
          );
        }
        let rec = r as Record<string, unknown>;
        if (
          rec.from !== undefined &&
          typeof rec.from !== 'number' &&
          typeof rec.from !== 'string'
        ) {
          throw new InvalidQueryError(
            `${at.concat(`ranges[${rIdx}]`, 'from').join('/')}: range "from" must be a number or string`,
          );
        }
        if (
          rec.to !== undefined &&
          typeof rec.to !== 'number' &&
          typeof rec.to !== 'string'
        ) {
          throw new InvalidQueryError(
            `${at.concat(`ranges[${rIdx}]`, 'to').join('/')}: range "to" must be a number or string`,
          );
        }
      });
    }
  });
}

function assertCollapse(
  collapse: any,
  pointer: string[],
): asserts collapse is CollapseSpec {
  if (
    typeof collapse !== 'object' ||
    collapse == null ||
    Array.isArray(collapse)
  ) {
    throw new InvalidQueryError(
      `${pointer.join('/')}: collapse must be an object`,
    );
  }
  if (typeof collapse.by !== 'string' || !collapse.by.trim()) {
    throw new InvalidQueryError(
      `${pointer.concat('by').join('/')}: collapse "by" must be a non-empty string`,
    );
  }
  if (
    'perGroup' in collapse &&
    collapse.perGroup !== undefined &&
    (typeof collapse.perGroup !== 'number' ||
      !Number.isInteger(collapse.perGroup) ||
      collapse.perGroup < 1)
  ) {
    throw new InvalidQueryError(
      `${pointer.concat('perGroup').join('/')}: perGroup must be a positive integer`,
    );
  }
}

function assertLetBindings(
  lets: any,
  pointer: string[],
): asserts lets is Record<string, LetBinding> {
  if (typeof lets !== 'object' || lets == null || Array.isArray(lets)) {
    throw new InvalidQueryError(
      `${pointer.join('/')}: let must be a map of $name -> { from, select?, one? }`,
    );
  }
  for (let [name, binding] of Object.entries(lets)) {
    let at = pointer.concat(name);
    if (!name.startsWith('$') || name.length < 2) {
      throw new InvalidQueryError(
        `${at.join('/')}: let binding name must start with "$"`,
      );
    }
    if (
      typeof binding !== 'object' ||
      binding == null ||
      Array.isArray(binding)
    ) {
      throw new InvalidQueryError(
        `${at.join('/')}: let binding must be an object`,
      );
    }
    let from = (binding as LetBinding).from;
    if (typeof from !== 'object' || from == null || Array.isArray(from)) {
      throw new InvalidQueryError(
        `${at.concat('from').join('/')}: let binding "from" must be an object`,
      );
    }
    if ('log' in from || 'logs' in from) {
      let { log, logs, ...rest } = from as Record<string, unknown>;
      if (log !== undefined && typeof log !== 'string') {
        throw new InvalidQueryError(
          `${at.concat('from', 'log').join('/')}: log must be a string URL or path`,
        );
      }
      if (logs !== undefined) {
        let validArray =
          Array.isArray(logs) && logs.every((l) => typeof l === 'string');
        let validUnder =
          typeof logs === 'object' &&
          logs != null &&
          !Array.isArray(logs) &&
          typeof (logs as Record<string, unknown>).under === 'string';
        if (!validArray && !validUnder) {
          throw new InvalidQueryError(
            `${at.concat('from', 'logs').join('/')}: logs must be an array of strings or { under: string }`,
          );
        }
      }
      if (Object.keys(rest).length > 0) {
        assertQuery(rest, at.concat('from'));
      }
    } else {
      assertQuery(from, at.concat('from'));
    }
  }
}

// Maps each filter operator to its validator. `assertFilter` derives both
// the operator list and its dispatch from this one map, so an operator cannot
// be recognized by one without the other.
const FILTER_OPERATOR_ASSERTS: Record<
  string,
  (filter: any, pointer: string[]) => void
> = {
  any: assertAnyFilter,
  every: assertEveryFilter,
  not: assertNotFilter,
  eq: assertEqFilter,
  in: assertInFilter,
  contains: assertContainsFilter,
  range: assertRangeFilter,
  matches: assertMatchesFilter,
  paths: assertPathsFilter,
  expression: assertExpressionFilter,
  $bxl: assertExpressionFilter,
  hasField: assertHasFieldFilter,
  links: assertLinksFilter,
  text: assertTextFilter,
  pattern: assertPatternFilter,
  within: assertWithinFilter,
  near: assertNearFilter,
  logLines: assertLogLinesFilter,
};

function assertExpressionFilter(filter: any, pointer: string[]) {
  let raw =
    typeof filter.$bxl === 'string'
      ? filter.$bxl
      : typeof filter.expression === 'string'
        ? filter.expression
        : filter.expression && typeof filter.expression === 'object'
          ? (filter.expression.$bxl ?? filter.expression.source)
          : undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: expression must be a non-empty BXL/jq string or bxl\`...\` template`,
    );
  }
  if ('types' in filter && filter.types !== undefined) {
    if (
      typeof filter.types !== 'object' ||
      filter.types == null ||
      Array.isArray(filter.types)
    ) {
      throw new InvalidQueryError(
        `${pointer.concat('types').join('/') || '/'}: types must be a map of alias -> CodeRef`,
      );
    }
    for (let [alias, ref] of Object.entries(filter.types)) {
      assertCardType(ref, pointer.concat('types', alias));
    }
  }
}

function assertHasFieldFilter(filter: any, pointer: string[]) {
  let hf = filter.hasField;
  if (isCodeRef(hf)) return;
  if (typeof hf !== 'object' || hf == null || Array.isArray(hf)) {
    throw new InvalidQueryError(
      `${pointer.concat('hasField').join('/') || '/'}: hasField must be a CodeRef or { type, path?, where? }`,
    );
  }
  assertCardType(hf.type, pointer.concat('hasField', 'type'));
  if ('where' in hf && hf.where !== undefined) {
    assertFilter(hf.where, pointer.concat('hasField', 'where'));
  }
}

function assertLinksFilter(filter: any, pointer: string[]) {
  let l = filter.links;
  if (typeof l !== 'object' || l == null || Array.isArray(l)) {
    throw new InvalidQueryError(
      `${pointer.concat('links').join('/') || '/'}: links must be an object`,
    );
  }
  if ('type' in l && l.type !== undefined) {
    assertCardType(l.type, pointer.concat('links', 'type'));
  }
  if ('where' in l && l.where !== undefined) {
    assertFilter(l.where, pointer.concat('links', 'where'));
  }
}

function assertTextFilter(filter: any, pointer: string[]) {
  let t = filter.text;
  if (typeof t !== 'object' || t == null || Array.isArray(t)) {
    throw new InvalidQueryError(
      `${pointer.concat('text').join('/')}: text must be an object`,
    );
  }
  if (typeof t.query !== 'string' || !t.query.trim()) {
    throw new InvalidQueryError(
      `${pointer.concat('text', 'query').join('/')}: text.query must be a non-empty string`,
    );
  }
}

function assertPatternFilter(filter: any, pointer: string[]) {
  let p = filter.pattern;
  if (typeof p !== 'object' || p == null || Array.isArray(p)) {
    throw new InvalidQueryError(
      `${pointer.concat('pattern').join('/')}: pattern must be an object`,
    );
  }
  if (typeof p.field !== 'string' || !p.field.trim()) {
    throw new InvalidQueryError(
      `${pointer.concat('pattern', 'field').join('/')}: pattern.field must be a non-empty string`,
    );
  }
  if (typeof p.regex !== 'string' || !p.regex) {
    throw new InvalidQueryError(
      `${pointer.concat('pattern', 'regex').join('/')}: pattern.regex must be a non-empty string`,
    );
  }
}

function assertWithinFilter(filter: any, pointer: string[]) {
  let w = filter.within;
  if (typeof w !== 'object' || w == null || Array.isArray(w)) {
    throw new InvalidQueryError(
      `${pointer.concat('within').join('/')}: within must be an object`,
    );
  }
  if (typeof w.query !== 'string' || !w.query.trim()) {
    throw new InvalidQueryError(
      `${pointer.concat('within', 'query').join('/')}: within.query must be a non-empty string`,
    );
  }
}

function assertNearFilter(filter: any, pointer: string[]) {
  let n = filter.near;
  if (typeof n !== 'object' || n == null || Array.isArray(n)) {
    throw new InvalidQueryError(
      `${pointer.concat('near').join('/')}: near must be an object`,
    );
  }
  if (
    !(typeof n.vector === 'string' && n.vector.startsWith('$')) &&
    (!Array.isArray(n.vector) || n.vector.length === 0)
  ) {
    throw new InvalidQueryError(
      `${pointer.concat('near', 'vector').join('/')}: near.vector must be a non-empty number array`,
    );
  }
}

function assertLogLinesFilter(filter: any, pointer: string[]) {
  let l = filter.logLines;
  if (typeof l !== 'object' || l == null || Array.isArray(l)) {
    throw new InvalidQueryError(
      `${pointer.concat('logLines').join('/')}: logLines must be an object`,
    );
  }
}

export const FILTER_OPERATORS = Object.keys(FILTER_OPERATOR_ASSERTS);

// The operator keys present on a filter node, in the canonical operator
// order. Exactly one is legal; the client-side matcher consults this too
// (`isClientEvaluable`), so both sides read the same list.
export function filterOperators(filter: object): string[] {
  return FILTER_OPERATORS.filter((key) => key in filter);
}

// The operator validators below report a failure by throwing and return
// nothing on success, so a collection of them is walked with `forEach`.
// `every` reads each callback's `undefined` as false and stops, which would
// check a collection's first entry and silently accept the rest.
function assertFilter(
  filter: any,
  pointer: string[],
): asserts filter is Filter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: missing filter object`,
    );
  }

  if ('type' in filter) {
    assertCardType(filter.type, pointer.concat('type'));
    if (isEqual(Object.keys(filter), ['type'])) {
      return; // This is a pure card type filter
    }
  }

  if ('on' in filter) {
    assertCardType(filter.on, pointer.concat('on'));
  }

  // Each consumer — this validator, the SQL compiler (`filterCondition`) and
  // the client-side matcher — picks a single operator from a node in its own
  // order, so a node carrying several would be read differently by each. All
  // three reject it, the engine through its own backstop for the
  // query-backed-field path that never reaches this validator, so they agree by
  // construction. Only `type`/`on` may sit beside one operator.
  let operators = filterOperators(filter);
  if (operators.length > 1) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: a filter may use only one operator, but found ${operators
        .map((key) => `"${key}"`)
        .join(', ')}; combine operators by nesting them under "every" or "any"`,
    );
  }

  let operator = operators[0];
  if (!operator) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: cannot determine the type of filter`,
    );
  }
  FILTER_OPERATOR_ASSERTS[operator](filter, pointer);
}

function assertCardType(type: any, pointer: string[]) {
  if (!isCodeRef(type)) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: type is not valid`,
    );
  }
  // An empty module passes the shape check but cannot be resolved, so the
  // engine throws on it in every realm the query reaches. A model that fills
  // every schema property sends `{ module: '', name: '' }` for a type it does
  // not mean to set; naming the key tells it to leave the key out.
  if (!('type' in type) && (type.module === '' || type.name === '')) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: module and name must not be empty; omit the key when you do not filter by it`,
    );
  }
}

function assertAnyFilter(
  filter: any,
  pointer: string[],
): asserts filter is AnyFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let anyPointer = pointer.concat('any');
  if (!('any' in filter)) {
    throw new InvalidQueryError(
      `${anyPointer.join('/') || '/'}: AnyFilter must have any property`,
    );
  }

  if (!Array.isArray(filter.any)) {
    throw new InvalidQueryError(
      `${anyPointer.join('/') || '/'}: any must be an array of Filters`,
    );
  } else {
    filter.any.forEach((value: any, index: number) => {
      assertFilter(value, anyPointer.concat(`[${index}]`));
    });
  }
}

function assertEveryFilter(
  filter: any,
  pointer: string[],
): asserts filter is EveryFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let everyPointer = pointer.concat('every');
  if (!('every' in filter)) {
    throw new InvalidQueryError(
      `${everyPointer.join('/') || '/'}: EveryFilter must have every property`,
    );
  }

  if (!Array.isArray(filter.every)) {
    throw new InvalidQueryError(
      `${everyPointer.join('/') || '/'}: every must be an array of Filters`,
    );
  } else {
    filter.every.forEach((value: any, index: number) => {
      assertFilter(value, everyPointer.concat(`[${index}]`));
    });
  }
}

function assertNotFilter(
  filter: any,
  pointer: string[],
): asserts filter is NotFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let notPointer = pointer.concat('not');
  if (!('not' in filter)) {
    throw new InvalidQueryError(
      `${notPointer.join('/') || '/'}: NotFilter must have not property`,
    );
  }

  assertFilter(filter.not, notPointer);
}

function assertEqFilter(
  filter: any,
  pointer: string[],
): asserts filter is EqFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let eqPointer = pointer.concat('eq');
  if (!('eq' in filter)) {
    throw new InvalidQueryError(
      `${eqPointer.join('/') || '/'}: EqFilter must have eq property`,
    );
  }
  if (typeof filter.eq !== 'object' || filter.eq == null) {
    throw new InvalidQueryError(
      `${eqPointer.join('/') || '/'}: eq must be an object`,
    );
  }
  Object.entries(filter.eq).forEach(([key, value]) => {
    assertKey(key, eqPointer);
    assertJSONValue(value, eqPointer.concat(key));
  });
}

function assertInFilter(
  filter: any,
  pointer: string[],
): asserts filter is InFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let inPointer = pointer.concat('in');
  if (!('in' in filter)) {
    throw new InvalidQueryError(
      `${inPointer.join('/') || '/'}: InFilter must have in property`,
    );
  }
  if (typeof filter.in !== 'object' || filter.in == null) {
    throw new InvalidQueryError(
      `${inPointer.join('/') || '/'}: in must be an object`,
    );
  }
  Object.entries(filter.in).forEach(([key, value]) => {
    assertKey(key, inPointer);
    // Allow `$var` let-binding reference strings, which `resolveLetBindings`
    // expands into arrays before SQL compilation.
    if (typeof value === 'string' && value.startsWith('$')) {
      return;
    }
    if (!Array.isArray(value)) {
      throw new InvalidQueryError(
        `${inPointer.concat(key).join('/') || '/'}: in values must be arrays`,
      );
    }
    value.forEach((item, index) => {
      assertJSONValue(item, inPointer.concat(key, `[${index}]`));
    });
  });
}

function assertContainsFilter(
  filter: any,
  pointer: string[],
): asserts filter is ContainsFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let containsPointer = pointer.concat('contains');
  if (!('contains' in filter)) {
    throw new InvalidQueryError(
      `${containsPointer.join('/') || '/'}: ContainsFilter must have contains property`,
    );
  }
  if (typeof filter.contains !== 'object' || filter.contains == null) {
    throw new InvalidQueryError(
      `${containsPointer.join('/') || '/'}: contains must be an object`,
    );
  }
  Object.entries(filter.contains).forEach(([key, value]) => {
    assertKey(key, containsPointer);
    assertJSONValue(value, containsPointer.concat(key));
  });
}

function assertRangeFilter(
  filter: any,
  pointer: string[],
): asserts filter is RangeFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let rangePointer = pointer.concat('range');
  if (!('range' in filter)) {
    throw new InvalidQueryError(
      `${rangePointer.join('/') || '/'}: RangeFilter must have range property`,
    );
  }
  if (typeof filter.range !== 'object' || filter.range == null) {
    throw new InvalidQueryError(
      `${rangePointer.join('/') || '/'}: range must be an object`,
    );
  }
  Object.entries(filter.range).forEach(([fieldPath, constraints]) => {
    let innerPointer = [...rangePointer, fieldPath];
    if (typeof constraints !== 'object' || constraints == null) {
      throw new InvalidQueryError(
        `${innerPointer.join('/') || '/'}: range constraint must be an object`,
      );
    }
    Object.entries(constraints).forEach(([key, value]) => {
      switch (key) {
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte':
          assertJSONPrimitive(value, innerPointer.concat(key));
          return;
        default:
          throw new InvalidQueryError(
            `${
              innerPointer.concat(key).join('/') || '/'
            }: range item must be gt, gte, lt, or lte`,
          );
      }
    });
  });
}

function assertPathsFilter(
  filter: any,
  pointer: string[],
): asserts filter is PathsFilter {
  let pathsPointer = pointer.concat('paths');
  if (
    !Array.isArray(filter.paths) ||
    filter.paths.some((path: unknown) => typeof path !== 'string')
  ) {
    throw new InvalidQueryError(
      `${pathsPointer.join('/')}: paths must be a list of path prefixes`,
    );
  }
  let parsed = parsePathSpecifier(filter.paths);
  if (!parsed.ok) {
    let [first] = parsed.errors;
    throw new InvalidQueryError(
      `${pathsPointer.concat(String(first.prefixIndex)).join('/')}: ${first.message}`,
    );
  }
}

function assertMatchesFilter(
  filter: any,
  pointer: string[],
): asserts filter is MatchesFilter {
  if (typeof filter !== 'object' || filter == null) {
    throw new InvalidQueryError(
      `${pointer.join('/') || '/'}: filter must be an object`,
    );
  }
  let matchesPointer = pointer.concat('matches');
  if (!('matches' in filter)) {
    throw new InvalidQueryError(
      `${matchesPointer.join('/') || '/'}: MatchesFilter must have matches property`,
    );
  }
  if (typeof filter.matches !== 'string') {
    throw new InvalidQueryError(
      `${matchesPointer.join('/') || '/'}: matches must be a string`,
    );
  }
}

export function assertKey(key: string, pointer: string[]) {
  if (key.startsWith('[') && key.endsWith(']')) {
    throw new InvalidQueryError(
      `${pointer.join('/')}: field names cannot be wrapped in brackets: ${key}`,
    );
  }
}

export const parseQuery = (queryString: string) => {
  return qs.parse(queryString, {
    depth: 10,
    strictDepth: true,
    strictNullHandling: true,
  });
};

export function normalizeQueryForSignature(query: Query): Query {
  let cloned = sortKeysDeep(JSON.parse(JSON.stringify(query)));

  if (cloned.page) {
    let page: any = cloned.page;
    if (typeof page.size === 'string') {
      let parsedSize = Number(page.size);
      page.size = Number.isFinite(parsedSize) ? parsedSize : page.size;
    }
    if (typeof page.number === 'string') {
      let parsedNumber = Number(page.number);
      page.number = Number.isFinite(parsedNumber) ? parsedNumber : page.number;
    }
  }

  return cloned;
}

export function sortKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    let sorted = Object.keys(value)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
        return acc;
      }, {});
    return sorted as unknown as T;
  }
  return value;
}

export function parseSearchURL(searchURL: string | URL): {
  query: Query;
  realm: URL;
} {
  let url = new URL(searchURL);
  let queryParam = url.searchParams.get('query');
  let query = queryParam
    ? parseQuery(queryParam)
    : parseQuery(url.search.slice(1));

  // Strip the trailing `/_search` path segment — with or without a trailing
  // slash — to recover the realm URL. Matching the segment's leading slash
  // and substituting a single `/` leaves exactly one separator (a trailing-
  // slash input like `/realm/_search/` must not collapse to `/realm//`).
  url.pathname = url.pathname.replace(/\/_search\/?$/, '/');
  url.search = '';

  return { query, realm: url };
}
