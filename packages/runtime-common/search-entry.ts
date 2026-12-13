import {
  assertQuery,
  InvalidQueryError,
  type FacetRequest,
  type FacetResult,
  type Filter,
  type Query,
  type Sort,
} from './query.ts';
import { mergeFacetResults } from './query-engine/facets-card-meta.ts';
import { desugarWireQuery } from './query-engine/wire-desugar.ts';
import {
  emitSearchTiming,
  fanOutRealmSearch,
  SearchRequestError,
  type SearchOpts,
} from './search-utils.ts';
import { RequestTimings } from './request-timings.ts';
import type {
  EntryCollectionDocument,
  EntryIncludedResource,
} from './document-types.ts';
import {
  CssResourceType,
  HtmlResourceType,
  IconResourceType,
  EntryResourceType,
  htmlResourceId,
  resourceIdentity,
  type CardResource,
  type CardResourceType,
  type FileMetaResource,
  type FileMetaResourceType,
  type HtmlQuery,
  type HtmlResource,
  type IconResource,
  type Relationship,
  type Saved,
  type EntryResource,
} from './resource-types.ts';
import type { CodeRef, ResolvedCodeRef } from './code-ref.ts';
import {
  isValidPrerenderedHtmlFormat,
  PRERENDERED_HTML_FORMATS,
  type PrerenderedHtmlFormat,
} from './prerendered-html-format.ts';
import { isCodeRef, isResolvedCodeRef } from './card-document-shape.ts';
import {
  generalSortFields,
  MATCH_RELEVANCE_SORT_KEY,
} from './index-query-engine.ts';
import { ensureTrailingSlash } from './paths.ts';
import { parseUsedRenderType } from './search-resource-helpers.ts';

// ---------------------------------------------------------------------------
// The entry query.
//
// An entry request is one query rooted on `entry`. Entry MEMBERSHIP is
// addressed through `item.` (the card/file serialization) with the standard
// operator-keyed filter grammar (`eq` / `contains` / `in` / `range` / `any` /
// `every` / `not` / `matches`) — only the addressing changes:
//
//   - the type anchor is `item.on` (a node carrying only the anchor is the
//     pure card-type filter),
//   - field paths inside the operators are reached through `item.`
//     (`eq: { "item.status": "ready" }`),
//   - sort keys are `item.` paths, with `item.on` as a sort entry's own
//     anchor (a card-field sort without one inherits the filter's anchor).
//
// RENDERING SELECTION is bound through `htmlQuery` — a synthesized,
// single-valued field of `entry` (the `html` has-many is computed from
// it). It is bound with an ordinary `eq` in the filter's top-level node, and
// being single-valued it can be bound exactly once: binding it in a nested
// node, under `not`, or through any other operator is an unsatisfiable
// binding and is rejected. Its value is a boolean sub-query over the bare
// rendering dimensions (`format` / `renderType`): `eq` leaves composed with
// `every` / `any` / `not`, with real boolean semantics — `not(not(q))`
// selects exactly what `q` selects. It selects which renderings populate the
// `html` has-many; it never affects entry membership. Omitted, the default
// `{ eq: { format: "fitted" } }` applies; an unconstrained htmlQuery ("give
// me everything") is unsupported and rejected. When no `renderType` predicate
// appears anywhere in the htmlQuery, only each result's own native type
// (`types[0]`) is in play — an explicit predicate opens the full
// adoption-chain universe.
//
// `fields[entry]` is the sparse fieldset selecting which branches the
// response carries: `html`, `item` (the full serialization), or
// `item.<field>` entries (a field-limited serialization that ships
// `meta.sparseFields` and never enters the Store). No fieldset means the
// default resolution policy: the selected renderings, falling back to `item`
// where none match. A fieldset that excludes `html` makes the htmlQuery
// inert.
//
// The parser translates the wire query into the legacy `Query` the SQL core
// consumes (`item.` prefixes stripped) plus the captured htmlQuery and the
// parsed fieldset.
// ---------------------------------------------------------------------------

const ITEM_PREFIX = 'item.';
const ITEM_ANCHOR = 'item.on';
const HTML_QUERY = 'htmlQuery';

export const DEFAULT_HTML_QUERY = {
  eq: { format: 'fitted' },
} as const satisfies HtmlQuery;

export const SEARCH_ENTRY_QUERY_MEMBERS = [
  'type',
  'types',
  'filter',
  'sort',
  'facets',
  'collapse',
  'let',
  'federation',
  'page',
  'realms',
  'fields',
  'cardUrls',
  'scope',
  'select',
  'explain',
  'rerank',
  'timeZone',
];

// Which row kinds a search spans. Pins `boxel_index.type` directly, so it works
// for any filter shape and is independent of index-stamp state — unlike
// discriminating kind through a `{ type: … }` anchor or the
// `_isCardInstanceFile` dedup key. `'all'` (the default) returns both kinds,
// including both rows of a dual-indexed card `.json`; a caller that wants the
// `.json` file row dropped adds the dedup filter explicitly.
export type SearchEntryScope = 'cards' | 'files' | 'all';

const SEARCH_ENTRY_SCOPES: SearchEntryScope[] = ['cards', 'files', 'all'];

// The operator members whose value is an object keyed by field paths.
const FIELD_KEYED_OPERATORS = ['eq', 'contains', 'in', 'range'];

// Which form of the `item` serialization the fieldset selects.
export type SearchEntryItemSelection =
  | { kind: 'none' }
  | { kind: 'full' }
  | { kind: 'sparse'; fields: string[] };

export interface SearchEntryFieldset {
  html: boolean;
  item: SearchEntryItemSelection;
  // True only in the default (no `fields` member) mode: the `item` branch
  // appears per result, only where no rendering matched (and the empty `html`
  // relationship is omitted). An explicit fieldset always pins the branches
  // instead.
  itemAsFallback: boolean;
}

// The parsed form of an entry request: the legacy `Query` for the SQL core (the
// `item.` addressing stripped), the applied (bound or defaulted) htmlQuery,
// and the parsed sparse fieldset. The compat layer constructs this directly
// from a legacy request — it does not round-trip through the wire grammar.
export interface SearchEntryQuery {
  itemQuery: Query;
  htmlQuery: HtmlQuery;
  fieldset: SearchEntryFieldset;
  realms?: string[];
  cardUrls?: string[];
  scope?: SearchEntryScope;
  select?: string[];
  explain?: boolean;
  timeZone?: string;
  // The card types an entry must be one of to satisfy this query's filter, or
  // `undefined` when the filter admits an entry of any type — see
  // `wireFilterTypeAnchors`. Read off the wire filter, which carries the
  // `item.on` anchors the translation to `itemQuery` spreads across `on` and
  // `type`.
  typeAnchors?: CodeRef[];
}

function invalidQuery(message: string): SearchRequestError {
  return new SearchRequestError('invalid-query', `Invalid query: ${message}`);
}

function invalidHtmlQuery(message: string): SearchRequestError {
  return new SearchRequestError('invalid-render', message);
}

// The htmlQuery binding captured out of the filter's top-level `eq`. The
// value is validated by `assertHtmlQuery` after the walk.
interface HtmlQueryCapture {
  htmlQuery?: unknown;
}

function stripItemPrefix(fieldPath: string, pointer: string): string {
  if (
    !fieldPath.startsWith(ITEM_PREFIX) ||
    fieldPath.length <= ITEM_PREFIX.length
  ) {
    throw invalidQuery(
      `${pointer}: field paths must be addressed through item. (got "${fieldPath}")`,
    );
  }
  return fieldPath.slice(ITEM_PREFIX.length);
}

// Validates a bound htmlQuery value: one connective or `eq` leaf per node,
// leaves constrain at least one rendering dimension. An unconstrained query
// (an empty leaf or an empty connective) is unsupported — there is no "give
// me everything" spelling.
export function assertHtmlQuery(
  value: unknown,
  pointer = HTML_QUERY,
): asserts value is HtmlQuery {
  if (typeof value !== 'object' || value == null || Array.isArray(value)) {
    throw invalidHtmlQuery(`${pointer}: htmlQuery must be an object`);
  }
  let keys = Object.keys(value);
  if (keys.length !== 1) {
    throw invalidHtmlQuery(
      `${pointer}: an htmlQuery node must have exactly one of eq, every, any, not`,
    );
  }
  let [key] = keys;
  let inner = (value as Record<string, unknown>)[key];
  switch (key) {
    case 'eq': {
      if (typeof inner !== 'object' || inner == null || Array.isArray(inner)) {
        throw invalidHtmlQuery(`${pointer}/eq: eq must be an object`);
      }
      let leaf = inner as Record<string, unknown>;
      let leafKeys = Object.keys(leaf);
      if (leafKeys.length === 0) {
        throw invalidHtmlQuery(
          `${pointer}/eq: an unconstrained htmlQuery is unsupported — constrain format and/or renderType`,
        );
      }
      for (let leafKey of leafKeys) {
        if (leafKey === 'format') {
          if (
            typeof leaf.format !== 'string' ||
            !isValidPrerenderedHtmlFormat(leaf.format)
          ) {
            throw invalidHtmlQuery(
              `${pointer}/eq/format: format must be one of ${PRERENDERED_HTML_FORMATS.join(', ')}`,
            );
          }
        } else if (leafKey === 'renderType') {
          if (!isCodeRef(leaf.renderType)) {
            throw invalidHtmlQuery(
              `${pointer}/eq/renderType: renderType must be a CodeRef`,
            );
          }
        } else {
          throw invalidHtmlQuery(
            `${pointer}/eq: unknown rendering dimension "${leafKey}" — the dimensions are format and renderType`,
          );
        }
      }
      return;
    }
    case 'every':
    case 'any': {
      if (!Array.isArray(inner) || inner.length === 0) {
        throw invalidHtmlQuery(
          `${pointer}/${key}: ${key} must be a non-empty array`,
        );
      }
      inner.forEach((entry, i) =>
        assertHtmlQuery(entry, `${pointer}/${key}[${i}]`),
      );
      return;
    }
    case 'not': {
      assertHtmlQuery(inner, `${pointer}/not`);
      return;
    }
    default:
      throw invalidHtmlQuery(
        `${pointer}: unknown htmlQuery member "${key}" — an htmlQuery node has exactly one of eq, every, any, not`,
      );
  }
}

// Whether any renderType predicate appears in the htmlQuery (negated ones
// count). When none does, only each result's own native type is in play; an
// explicit predicate opens the full adoption-chain universe.
// The formats an htmlQuery names in its eq leaves (any polarity), deduped —
// the identities at which an errored row's failed renderings surface. An
// htmlQuery constraining only renderType names none; the default format
// stands in.
export function htmlQueryFormats(query: HtmlQuery): PrerenderedHtmlFormat[] {
  let formats = new Set<PrerenderedHtmlFormat>();
  let walk = (node: HtmlQuery) => {
    if ('eq' in node) {
      if (node.eq.format !== undefined) {
        formats.add(node.eq.format);
      }
    } else if ('every' in node) {
      node.every.forEach(walk);
    } else if ('any' in node) {
      node.any.forEach(walk);
    } else {
      walk(node.not);
    }
  };
  walk(query);
  if (formats.size === 0) {
    formats.add(DEFAULT_HTML_QUERY.eq.format);
  }
  return [...formats];
}

export function htmlQueryHasRenderTypePredicate(query: HtmlQuery): boolean {
  if ('eq' in query) {
    return query.eq.renderType !== undefined;
  }
  if ('every' in query) {
    return query.every.some(htmlQueryHasRenderTypePredicate);
  }
  if ('any' in query) {
    return query.any.some(htmlQueryHasRenderTypePredicate);
  }
  return htmlQueryHasRenderTypePredicate(query.not);
}

// ---------------------------------------------------------------------------
// htmlQuery evaluation. The engine enumerates each row's candidate renderings
// and evaluates the htmlQuery per candidate — proper boolean semantics over
// the rendering universe, so negation composes (involution holds). The
// renderType CodeRefs in the query are resolved to their `<module>/<name>`
// keys once (`resolveHtmlQuery`), then the pure evaluator runs per candidate.
// ---------------------------------------------------------------------------

// One candidate rendering of a row: a (format, renderType) point in the
// row's rendering set. A file rendering carries no renderTypeKey (files
// render natively), so a renderType predicate never matches it — positively
// or under an even number of negations.
export interface RenderingCandidate {
  format: PrerenderedHtmlFormat;
  renderTypeKey?: string;
}

export type ResolvedHtmlQuery =
  | { eq: { format?: PrerenderedHtmlFormat; renderTypeKey?: string } }
  | { every: ResolvedHtmlQuery[] }
  | { any: ResolvedHtmlQuery[] }
  | { not: ResolvedHtmlQuery };

export function resolveHtmlQuery(
  query: HtmlQuery,
  resolveRenderTypeKey: (ref: CodeRef) => string,
): ResolvedHtmlQuery {
  if ('eq' in query) {
    let { format, renderType } = query.eq;
    return {
      eq: {
        ...(format !== undefined ? { format } : {}),
        ...(renderType !== undefined
          ? { renderTypeKey: resolveRenderTypeKey(renderType) }
          : {}),
      },
    };
  }
  if ('every' in query) {
    return {
      every: query.every.map((q) => resolveHtmlQuery(q, resolveRenderTypeKey)),
    };
  }
  if ('any' in query) {
    return {
      any: query.any.map((q) => resolveHtmlQuery(q, resolveRenderTypeKey)),
    };
  }
  return { not: resolveHtmlQuery(query.not, resolveRenderTypeKey) };
}

export function htmlQueryMatches(
  query: ResolvedHtmlQuery,
  candidate: RenderingCandidate,
): boolean {
  if ('eq' in query) {
    let { format, renderTypeKey } = query.eq;
    if (format !== undefined && candidate.format !== format) {
      return false;
    }
    if (
      renderTypeKey !== undefined &&
      candidate.renderTypeKey !== renderTypeKey
    ) {
      return false;
    }
    return true;
  }
  if ('every' in query) {
    return query.every.every((q) => htmlQueryMatches(q, candidate));
  }
  if ('any' in query) {
    return query.any.some((q) => htmlQueryMatches(q, candidate));
  }
  return !htmlQueryMatches(query.not, candidate);
}

// ---------------------------------------------------------------------------
// Request parsing.
// ---------------------------------------------------------------------------

// Translate one filter node from `item.` addressing to the legacy grammar:
// `item.on` → `on`, field paths inside the operators stripped of their
// `item.` prefix, connectives recursed. The structure (which operators nest
// where) is untouched — `assertQuery` validates the translated result.
//
// `capture` is present only on the root node: an `htmlQuery` binding in the
// root node's `eq` is lifted into it. Anywhere else the binding is
// unsatisfiable (a single-valued field binds once) and rejected.
export function normalizeTypeRef(raw: unknown, realms?: string[]): unknown {
  if (typeof raw === 'string') {
    let hash = raw.lastIndexOf('#');
    if (hash > 0) {
      let mod = raw.slice(0, hash);
      let name = raw.slice(hash + 1);
      if (mod.startsWith('$REALM/') && realms && realms.length > 0) {
        let base = realms[0].endsWith('/') ? realms[0] : `${realms[0]}/`;
        mod = `${base}${mod.slice('$REALM/'.length)}`;
      }
      return { module: mod, name };
    }
  }
  return raw;
}

function translateFilterNode(
  node: unknown,
  pointer: string,
  capture?: HtmlQueryCapture,
  realms?: string[],
  hasRootType = false,
): Record<string, unknown> {
  if (typeof node !== 'object' || node == null || Array.isArray(node)) {
    throw invalidQuery(`${pointer}: filter must be an object`);
  }
  let out: Record<string, unknown> = {};
  for (let [key, value] of Object.entries(node)) {
    if (key === ITEM_ANCHOR || (key === 'on' && hasRootType)) {
      out.on = normalizeTypeRef(value, realms);
    } else if (key === 'any' || key === 'every') {
      if (!Array.isArray(value)) {
        throw invalidQuery(`${pointer}/${key}: ${key} must be an array`);
      }
      out[key] = value.map((entry, i) =>
        translateFilterNode(
          entry,
          `${pointer}/${key}[${i}]`,
          undefined,
          realms,
          hasRootType,
        ),
      );
    } else if (key === 'not') {
      out.not = translateFilterNode(
        value,
        `${pointer}/not`,
        undefined,
        realms,
        hasRootType,
      );
    } else if (FIELD_KEYED_OPERATORS.includes(key)) {
      let translated = translateFieldKeys(
        value,
        `${pointer}/${key}`,
        key === 'eq' ? capture : undefined,
        hasRootType,
      );
      // An eq that carried only the htmlQuery binding vanishes with the lift;
      // a user-authored empty operator is preserved for assertQuery to
      // reject.
      if (
        Object.keys(translated).length === 0 &&
        Object.keys(value as object).length > 0
      ) {
        continue;
      }
      out[key] = translated;
    } else if (key === 'matches') {
      // Full-text match over the whole document — no field path to address.
      out.matches = value;
    } else if (
      (key === 'prefix' ||
        key === 'scope' ||
        key === 'typos' ||
        key === 'minSimilarity') &&
      'matches' in node
    ) {
      // Query V2 shorthand modifiers on `matches` (e.g.
      // `{ matches: "blue", prefix: true, scope: "title" }`); lowered below
      // into a `text` filter.
      out[key] = value;
    } else if (key === 'paths') {
      // Realm paths, not field paths, so nothing is `item.`-prefixed.
      out.paths = value;
    } else if (key === 'type') {
      out.type = normalizeTypeRef(value, realms);
    } else if (key === 'within') {
      // `within` as an object is passage search; as a string alongside
      // `matches` (e.g. `within: 'item.segments'`) it scopes the match target.
      if (typeof value === 'object' && value != null) {
        out[key] = value;
      }
    } else if (key === 'near') {
      if (value != null && typeof value === 'object' && !Array.isArray(value)) {
        let nearObj = value as Record<string, unknown>;
        if ('vector' in nearObj) {
          out.near = nearObj;
        } else {
          // Field-keyed wire form: `{ near: { embedding: { to: [...], maxDistance? } } }`
          let entries = Object.entries(nearObj);
          if (entries.length === 1) {
            let [rawField, spec] = entries[0];
            let field = rawField.startsWith(ITEM_PREFIX)
              ? rawField.slice(ITEM_PREFIX.length)
              : rawField;
            if (
              spec != null &&
              typeof spec === 'object' &&
              !Array.isArray(spec)
            ) {
              let s = spec as Record<string, unknown>;
              let vec = s.to ?? s.vector;
              out.near = {
                field,
                vector: vec,
                ...(s.maxDistance !== undefined
                  ? { maxDistance: s.maxDistance }
                  : {}),
              };
            } else {
              out.near = nearObj;
            }
          } else {
            out.near = nearObj;
          }
        }
      } else {
        out.near = value;
      }
    } else if (
      key === 'expression' ||
      key === '$bxl' ||
      key === 'types' ||
      key === 'includePrerelease' ||
      key === 'hasField' ||
      key === 'links' ||
      key === 'text' ||
      key === 'pattern' ||
      key === 'logLines'
    ) {
      out[key] = value;
    } else if (key === HTML_QUERY) {
      throw invalidHtmlQuery(
        `${pointer}/${HTML_QUERY}: ${HTML_QUERY} is a field — bind it with eq: { "${HTML_QUERY}": … }`,
      );
    } else {
      throw invalidQuery(
        `${pointer}: unknown filter member "${key}" — the type anchor is item.on and field paths are addressed through item. inside the filter operators (${FIELD_KEYED_OPERATORS.join(
          '/',
        )})`,
      );
    }
  }
  // A node carrying only the type anchor is the entry spelling of a pure
  // card-type filter.
  // Upgrade `{ matches: q, prefix/scope/typos/minSimilarity }` shorthand into
  // a `text` filter so prefix searches work on
  // the unified retrieval operator.
  if (
    typeof out.matches === 'string' &&
    ('prefix' in out ||
      'scope' in out ||
      'typos' in out ||
      'minSimilarity' in out)
  ) {
    let textSpec: Record<string, unknown> = { query: out.matches };
    if (out.prefix !== undefined) textSpec.prefix = out.prefix;
    if (out.scope !== undefined) textSpec.scope = out.scope;
    if (out.typos !== undefined) textSpec.typos = out.typos;
    if (out.minSimilarity !== undefined)
      textSpec.minSimilarity = out.minSimilarity;
    delete out.matches;
    delete out.prefix;
    delete out.scope;
    delete out.typos;
    delete out.minSimilarity;
    out.text = textSpec;
  }

  let keys = Object.keys(out);
  if (keys.length === 1 && keys[0] === 'on') {
    return { type: out.on };
  }
  return out;
}

const RELATIVE_DATE_RE = /^now(?:([+-])(\d+)([yMd]))?(?:\/([yMd]))?$/;

function resolveRelativeDateValue(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  let m = RELATIVE_DATE_RE.exec(val.trim());
  if (!m) return val;
  let now = new Date();
  let sign = m[1] === '-' ? -1 : 1;
  let rawAmount = m[2] ? Number(m[2]) : 0;
  if (!Number.isFinite(rawAmount) || rawAmount > 10_000) {
    throw invalidQuery(`relative date offset out of range: "${val}"`);
  }
  let amount = rawAmount * sign;
  let unit = m[3];
  let roundTo = m[4];
  // Round day-of-month BEFORE shifting only when `unit` is at least as coarse
  // as `roundTo` (e.g. `now-1M/M` on March 31 -> Feb 1), never when `unit` is
  // finer than `roundTo` (e.g. `now-1d/M` on March 15 must stay March 1).
  if (roundTo === 'y' && unit === 'y') {
    now.setUTCMonth(0, 1);
    now.setUTCHours(0, 0, 0, 0);
  } else if (roundTo === 'M' && (unit === 'M' || unit === 'y')) {
    now.setUTCDate(1);
    now.setUTCHours(0, 0, 0, 0);
  }
  if (unit === 'y') now.setUTCFullYear(now.getUTCFullYear() + amount);
  else if (unit === 'M') now.setUTCMonth(now.getUTCMonth() + amount);
  else if (unit === 'd') now.setUTCDate(now.getUTCDate() + amount);
  if (roundTo === 'y') {
    now.setUTCMonth(0, 1);
    now.setUTCHours(0, 0, 0, 0);
  } else if (roundTo === 'M') {
    now.setUTCDate(1);
    now.setUTCHours(0, 0, 0, 0);
  } else if (roundTo === 'd') {
    now.setUTCHours(0, 0, 0, 0);
  }
  if (Number.isNaN(now.getTime())) {
    throw invalidQuery(`invalid relative date: "${val}"`);
  }
  return now.toISOString().slice(0, 10);
}

function translateFieldKeys(
  value: unknown,
  pointer: string,
  capture: HtmlQueryCapture | undefined,
  hasRootType = false,
): Record<string, unknown> {
  if (typeof value !== 'object' || value == null || Array.isArray(value)) {
    throw invalidQuery(
      `${pointer}: must be an object keyed by item. field paths`,
    );
  }
  let isRange = pointer.endsWith('/range');
  let out: Record<string, unknown> = {};
  for (let [fieldPath, fieldValue] of Object.entries(value)) {
    if (fieldPath === HTML_QUERY) {
      if (capture) {
        capture.htmlQuery = fieldValue;
      } else {
        throw invalidHtmlQuery(
          `${pointer}/${HTML_QUERY}: ${HTML_QUERY} is a single-valued synthesized field — bind it once, in the filter's top-level eq`,
        );
      }
      continue;
    }
    let stripped =
      fieldPath.startsWith('_') || hasRootType
        ? fieldPath.startsWith(ITEM_PREFIX)
          ? fieldPath.slice(ITEM_PREFIX.length)
          : fieldPath
        : stripItemPrefix(fieldPath, `${pointer}/${fieldPath}`);
    if (
      isRange &&
      fieldValue &&
      typeof fieldValue === 'object' &&
      !Array.isArray(fieldValue)
    ) {
      let resolvedRange: Record<string, unknown> = {};
      for (let [op, bound] of Object.entries(fieldValue)) {
        resolvedRange[op] = resolveRelativeDateValue(bound);
      }
      out[stripped] = resolvedRange;
    } else {
      out[stripped] = fieldValue;
    }
  }
  return out;
}

function translateSort(
  value: unknown,
  rootAnchor: unknown,
  hasRootType = false,
): unknown[] {
  if (!Array.isArray(value)) {
    throw invalidQuery(`sort: sort must be an array`);
  }
  return value.map((entry, i) => {
    let pointer = `sort[${i}]`;
    if (typeof entry !== 'object' || entry == null) {
      throw invalidQuery(`${pointer}: missing sort object`);
    }
    let out: Record<string, unknown> = {};
    for (let [key, v] of Object.entries(entry)) {
      if (key === 'by') {
        if (typeof v !== 'string') {
          throw invalidQuery(`${pointer}/by: by must be a string`);
        }
        out.by =
          hasRootType || v in generalSortFields || v.startsWith('_')
            ? v.startsWith(ITEM_PREFIX)
              ? v.slice(ITEM_PREFIX.length)
              : v
            : stripItemPrefix(v, `${pointer}/by`);
      } else if (key === ITEM_ANCHOR) {
        out.on = v;
      } else if (key === 'direction') {
        out.direction = v;
      } else if (key === 'blend' && Array.isArray(v)) {
        out.blend = v.map((sig) => {
          if (sig && typeof sig === 'object' && !Array.isArray(sig)) {
            let s = sig as Record<string, unknown>;
            let by =
              typeof s.by === 'string' && s.by.startsWith(ITEM_PREFIX)
                ? s.by.slice(ITEM_PREFIX.length)
                : s.by;
            return {
              ...s,
              ...(by !== undefined ? { by } : {}),
              ...(ITEM_ANCHOR in s ? { on: s[ITEM_ANCHOR] } : {}),
            };
          }
          return sig;
        });
      } else if (
        key === 'expression' ||
        key === 'method' ||
        key === 'k' ||
        key === 'top' ||
        key === 'compare' ||
        key === 'near'
      ) {
        out[key] = v;
      } else if (key === 'missing') {
        if (v !== 'first' && v !== 'last') {
          throw invalidQuery(
            `${pointer}/missing: missing must be "first" or "last"`,
          );
        }
        out.missing = v;
      } else if (key === 'on' && hasRootType) {
        out.on = v;
      } else if (key === 'relevance') {
        if (typeof v !== 'boolean') {
          throw invalidQuery(
            `${pointer}/relevance: relevance must be a boolean`,
          );
        }
        if (v) {
          out.by = MATCH_RELEVANCE_SORT_KEY;
          if (out.direction === undefined) {
            out.direction = 'desc';
          }
        }
      } else {
        throw invalidQuery(`${pointer}: unknown sort member "${key}"`);
      }
    }
    // A card-field sort entry without its own anchor inherits the filter's —
    // the sort resolves against the same type the query is anchored on.
    // General (non-card-field) sort keys need no anchor.
    if (
      out.on === undefined &&
      typeof out.by === 'string' &&
      !(out.by in generalSortFields) &&
      out.by !== MATCH_RELEVANCE_SORT_KEY &&
      rootAnchor !== undefined
    ) {
      out.on = rootAnchor;
    }
    return out;
  });
}

function parseFieldset(fields: unknown): SearchEntryFieldset {
  if (fields === undefined) {
    // No fieldset → the default resolution policy: the selected renderings,
    // falling back to the item serialization where none match.
    return { html: true, item: { kind: 'none' }, itemAsFallback: true };
  }
  if (typeof fields !== 'object' || fields == null || Array.isArray(fields)) {
    throw invalidQuery(`fields must be an object`);
  }
  let keys = Object.keys(fields);
  if (keys.length !== 1 || keys[0] !== 'entry') {
    throw invalidQuery(`fields supports only the "entry" type`);
  }
  let entries = (fields as Record<string, unknown>)['entry'];
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((entry) => typeof entry === 'string')
  ) {
    throw invalidQuery(`fields[entry] must be a non-empty array of strings`);
  }
  let html = false;
  let itemFull = false;
  let sparseFields: string[] = [];
  for (let entry of entries) {
    if (entry === 'html') {
      html = true;
    } else if (entry === 'item') {
      itemFull = true;
    } else if (
      entry.startsWith(ITEM_PREFIX) &&
      entry.length > ITEM_PREFIX.length
    ) {
      sparseFields.push(entry.slice(ITEM_PREFIX.length));
    } else {
      throw invalidQuery(
        `each fields[entry] entry must be "html", "item", or "item.<field>" (got "${entry}")`,
      );
    }
  }
  if (itemFull && sparseFields.length > 0) {
    throw invalidQuery(
      `fields[entry] cannot combine "item" (the full serialization) with item.<field> entries`,
    );
  }
  let item: SearchEntryItemSelection = itemFull
    ? { kind: 'full' }
    : sparseFields.length > 0
      ? { kind: 'sparse', fields: [...new Set(sparseFields)] }
      : { kind: 'none' };
  return { html, item, itemAsFallback: false };
}

export function parseSearchEntryQueryFromPayload(
  payload: unknown,
): SearchEntryQuery {
  if (
    payload == null ||
    typeof payload !== 'object' ||
    Array.isArray(payload)
  ) {
    throw invalidQuery(`request body must be a JSON object`);
  }
  let record = desugarWireQuery(payload) as Record<string, unknown>;
  for (let key of Object.keys(record)) {
    if (!SEARCH_ENTRY_QUERY_MEMBERS.includes(key)) {
      throw invalidQuery(`unknown member "${key}" in entry query`);
    }
  }

  let realms: string[] | undefined;
  if (record.realms !== undefined) {
    if (
      !Array.isArray(record.realms) ||
      !record.realms.every((realm) => typeof realm === 'string')
    ) {
      throw new SearchRequestError(
        'missing-realms',
        'realms must be an array of strings',
      );
    }
    realms = record.realms
      .map((realm) => realm.trim())
      .filter(Boolean)
      .map((realm) => ensureTrailingSlash(realm));
  }

  let cardUrls: string[] | undefined;
  if (record.cardUrls !== undefined) {
    if (typeof record.cardUrls === 'string') {
      cardUrls = [record.cardUrls];
    } else if (
      Array.isArray(record.cardUrls) &&
      record.cardUrls.every((url) => typeof url === 'string')
    ) {
      cardUrls = record.cardUrls;
    } else {
      throw invalidQuery(`cardUrls must be a string or array of strings`);
    }
  }

  let scope: SearchEntryScope | undefined;
  if (record.scope !== undefined) {
    if (!SEARCH_ENTRY_SCOPES.includes(record.scope as SearchEntryScope)) {
      throw invalidQuery(
        `scope must be one of ${SEARCH_ENTRY_SCOPES.map((s) => `"${s}"`).join(
          ', ',
        )}`,
      );
    }
    scope = record.scope as SearchEntryScope;
  }

  let hasRootType = record.type !== undefined;
  let rootType = hasRootType
    ? normalizeTypeRef(record.type, realms)
    : undefined;
  let capture: HtmlQueryCapture = {};
  let filter: Record<string, unknown> | undefined;
  if (record.filter !== undefined) {
    filter = translateFilterNode(
      record.filter,
      'filter',
      capture,
      realms,
      hasRootType,
    );
    // A filter that carried only the htmlQuery binding dissolves with the
    // lift — the residual query matches everything.
    if (Object.keys(filter).length === 0) {
      filter = undefined;
    }
  }
  if (rootType !== undefined) {
    let typeFilter = { type: rootType };
    filter = filter
      ? { on: rootType, every: [typeFilter, filter] }
      : typeFilter;
  }
  let htmlQuery: HtmlQuery;
  if (capture.htmlQuery !== undefined) {
    assertHtmlQuery(capture.htmlQuery);
    htmlQuery = capture.htmlQuery;
  } else {
    htmlQuery = DEFAULT_HTML_QUERY;
  }

  let rootAnchor = rootType ?? filter?.on ?? filter?.type;
  let sort =
    record.sort !== undefined
      ? translateSort(record.sort, rootAnchor, hasRootType)
      : undefined;

  let itemQuery: Record<string, unknown> = {};
  if (record.types !== undefined) {
    itemQuery.types = record.types;
    if (filter) {
      let propagateTypes = (node: Record<string, unknown>) => {
        if ('expression' in node || '$bxl' in node) {
          node.types =
            node.types && typeof node.types === 'object'
              ? {
                  ...(record.types as Record<string, unknown>),
                  ...(node.types as Record<string, unknown>),
                }
              : record.types;
        }
        if (Array.isArray(node.every)) {
          for (let c of node.every) {
            if (c && typeof c === 'object') {
              propagateTypes(c as Record<string, unknown>);
            }
          }
        }
        if (Array.isArray(node.any)) {
          for (let c of node.any) {
            if (c && typeof c === 'object') {
              propagateTypes(c as Record<string, unknown>);
            }
          }
        }
        if (node.not && typeof node.not === 'object') {
          propagateTypes(node.not as Record<string, unknown>);
        }
        for (let key of ['links', 'hasField'] as const) {
          let sub = node[key] as Record<string, unknown> | undefined;
          if (
            sub &&
            typeof sub === 'object' &&
            sub.where &&
            typeof sub.where === 'object'
          ) {
            propagateTypes(sub.where as Record<string, unknown>);
          }
        }
      };
      propagateTypes(filter);
    }
  }
  if (record.facets !== undefined) {
    if (!Array.isArray(record.facets)) {
      throw invalidQuery(`facets must be an array`);
    }
    itemQuery.facets = record.facets.map((raw, idx) => {
      if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw invalidQuery(`facets[${idx}] must be an object`);
      }
      let f = raw as Record<string, unknown>;
      let by = typeof f.by === 'string' ? f.by : '';
      if (by.startsWith(ITEM_PREFIX)) {
        by = by.slice(ITEM_PREFIX.length);
      }
      let { size, ...restFacet } = f;
      if (Array.isArray(restFacet.ranges)) {
        restFacet.ranges = restFacet.ranges.map((r) => {
          if (r && typeof r === 'object' && !Array.isArray(r)) {
            let rec = r as Record<string, unknown>;
            return {
              ...rec,
              ...(rec.from !== undefined
                ? { from: resolveRelativeDateValue(rec.from) }
                : {}),
              ...(rec.to !== undefined
                ? { to: resolveRelativeDateValue(rec.to) }
                : {}),
            };
          }
          return r;
        });
      }
      return {
        ...restFacet,
        by,
        ...(restFacet.limit === undefined && size !== undefined
          ? { limit: size }
          : {}),
        ...(ITEM_ANCHOR in f ? { on: f[ITEM_ANCHOR] } : {}),
      } as FacetRequest;
    });
  }
  if (record.collapse !== undefined) {
    if (
      record.collapse == null ||
      typeof record.collapse !== 'object' ||
      Array.isArray(record.collapse)
    ) {
      throw invalidQuery(`collapse must be an object`);
    }
    let c = record.collapse as Record<string, unknown>;
    let by = typeof c.by === 'string' ? c.by : '';
    if (by.startsWith(ITEM_PREFIX)) {
      by = by.slice(ITEM_PREFIX.length);
    }
    let { keep, ...restCollapse } = c;
    itemQuery.collapse = {
      ...restCollapse,
      by,
      ...(restCollapse.perGroup === undefined && keep !== undefined
        ? { perGroup: keep }
        : {}),
      ...(ITEM_ANCHOR in c ? { on: c[ITEM_ANCHOR] } : {}),
    };
  }
  if (record.let !== undefined) {
    if (
      record.let == null ||
      typeof record.let !== 'object' ||
      Array.isArray(record.let)
    ) {
      throw invalidQuery(`let: let must be an object`);
    }
    let translatedLet: Record<string, unknown> = {};
    for (let [name, rawBinding] of Object.entries(
      record.let as Record<string, unknown>,
    )) {
      if (
        rawBinding != null &&
        typeof rawBinding === 'object' &&
        !Array.isArray(rawBinding)
      ) {
        let b = rawBinding as Record<string, unknown>;
        if (
          b.from != null &&
          typeof b.from === 'object' &&
          !Array.isArray(b.from)
        ) {
          let f = b.from as Record<string, unknown>;
          let fromCopy: Record<string, unknown> = { ...f };
          if (f.filter !== undefined && !('log' in f) && !('logs' in f)) {
            let normalizeLetFilter = (node: unknown): unknown => {
              if (!node || typeof node !== 'object' || Array.isArray(node)) {
                return node;
              }
              let out: Record<string, unknown> = {};
              for (let [k, v] of Object.entries(
                node as Record<string, unknown>,
              )) {
                if (k === 'on') {
                  out[ITEM_ANCHOR] = v;
                } else if (k === 'every' || k === 'any') {
                  out[k] = Array.isArray(v)
                    ? v.map((c) => normalizeLetFilter(c))
                    : v;
                } else if (k === 'not') {
                  out.not = normalizeLetFilter(v);
                } else {
                  out[k] = v;
                }
              }
              return out;
            };
            let subCapture: HtmlQueryCapture = {};
            fromCopy.filter = translateFilterNode(
              normalizeLetFilter(f.filter),
              `let/${name}/from/filter`,
              subCapture,
              undefined,
              true,
            );
          }
          let letRootAnchor: ResolvedCodeRef | undefined;
          if (
            f.filter != null &&
            typeof f.filter === 'object' &&
            !Array.isArray(f.filter)
          ) {
            let ff = f.filter as Record<string, unknown>;
            let rawAnchor = ff[ITEM_ANCHOR] ?? ff.on;
            if (isResolvedCodeRef(rawAnchor as CodeRef | undefined)) {
              letRootAnchor = rawAnchor as ResolvedCodeRef;
            }
          }
          if (f.sort !== undefined && !('log' in f) && !('logs' in f)) {
            fromCopy.sort = translateSort(f.sort, letRootAnchor, true);
          }
          translatedLet[name] = { ...b, from: fromCopy };
        } else {
          translatedLet[name] = rawBinding;
        }
      } else {
        translatedLet[name] = rawBinding;
      }
    }
    itemQuery.let = translatedLet;
  }
  if (filter) {
    itemQuery.filter = filter;
  }
  if (sort) {
    itemQuery.sort = sort;
  }
  if (record.page !== undefined) {
    itemQuery.page = record.page;
  }
  try {
    assertQuery(itemQuery);
  } catch (e) {
    if (e instanceof InvalidQueryError) {
      throw invalidQuery(e.message);
    }
    throw e;
  }

  let fieldset = parseFieldset(record.fields);

  let select: string[] | undefined;
  if (record.select !== undefined) {
    if (
      !Array.isArray(record.select) ||
      !record.select.every((s) => typeof s === 'string')
    ) {
      throw invalidQuery(`select: select must be an array of field paths`);
    }
    select = record.select.map((s) =>
      s.startsWith(ITEM_PREFIX) ? s.slice(ITEM_PREFIX.length) : s,
    );
  }
  let explain: boolean | undefined;
  if (record.explain !== undefined) {
    if (typeof record.explain !== 'boolean') {
      throw invalidQuery(`explain: explain must be a boolean`);
    }
    explain = record.explain;
    itemQuery.explain = explain;
  }
  let timeZone: string | undefined;
  if (record.timeZone !== undefined) {
    if (typeof record.timeZone !== 'string' || !record.timeZone.trim()) {
      throw invalidQuery(`timeZone: timeZone must be a non-empty string`);
    }
    timeZone = record.timeZone;
  }
  return {
    itemQuery: itemQuery as Query,
    htmlQuery,
    fieldset,
    realms,
    cardUrls,
    scope,
    ...(select ? { select } : {}),
    ...(explain !== undefined ? { explain } : {}),
    ...(timeZone ? { timeZone } : {}),
    typeAnchors: wireFilterTypeAnchors(
      record.filter as SearchEntryWireFilter | undefined,
    ),
  };
}

// ---------------------------------------------------------------------------
// Composing a realm's policy into a search.
//
// A `query` grant's predicate compiled to a filter when the policy compiled,
// so a search the policy scopes runs that filter alongside the caller's own
// rather than judging each row it finds. Both must hold: the caller asked for
// a shape, and the grant admits a set of cards, and what comes back is the
// rows in both.
//
//   effectiveFilter = { every: [ callerFilter, { any: [ ...grantFilters ] } ] }
//
// Composing before the query is planned is the whole point. The engine pages
// over the rows the composed filter matches, so a page comes back full rather
// than sparse — a page filtered after the fact would be short by however many
// of its rows the policy removed, which reads as data loss rather than as a
// policy.
//
// A realm contributing no filter is left alone. Not wrapped in an `every` of
// one, not anchored, not touched: it runs the caller's query as the caller
// sent it, which is what every caller a realm reads coarsely gets.
// ---------------------------------------------------------------------------

// The filter a search runs for one realm, given what the caller asked for and
// what that realm's policy contributes.
//
// The grants are composed under `any` whether there is one of them or several.
// Grants union, so the shape says what it means, and it says the same thing
// however many rules happened to match — adding a second grant to a policy
// widens what comes back without reshaping the query that was already running.
export function composePolicyScopedFilter(
  callerFilter: Filter | undefined,
  grantFilters: Filter[],
): Filter | undefined {
  if (grantFilters.length === 0) {
    return callerFilter;
  }
  let granted: Filter = { any: grantFilters };
  return callerFilter === undefined
    ? granted
    : { every: [callerFilter, granted] };
}

// A policy's compiled filter in the grammar the engine runs. The fragment is
// stored as a wire filter, the same grammar a request carries, so it is read
// the way a request's filter is read — including the validation, which is what
// keeps a filter the compiler should never have produced from reaching the
// engine.
//
// A fragment binds no `htmlQuery`: it is compiled from a predicate over a
// card's fields, and the rendering a search asks for is the caller's to
// choose. So the whole fragment is membership, and it always reads as some
// filter. One that reads as none is refused rather than returned, since a
// grant that composed nothing into a search would leave the search running
// unscoped.
export function policyFilterFromWire(filter: SearchEntryWireFilter): Filter {
  let translated = parseSearchEntryQueryFromPayload({ filter }).itemQuery
    .filter;
  if (!translated) {
    throw new Error(
      `a policy filter translated to no filter at all: ${JSON.stringify(filter)}`,
    );
  }
  return translated;
}

// The query a realm runs for a caller its policy scopes: the caller's query,
// with the grants that admit them composed into its filter. Composed on the
// parsed query rather than on the wire filter, because the wire grammar binds
// the caller's rendering choice in the filter's top-level `eq`, and nesting
// that filter inside an `every` would carry the binding away from where it is
// read. Everything but the filter — page, sort, fieldset, rendering — is the
// caller's query as it stands.
export function policyScopedQuery(
  query: SearchEntryQuery,
  grantFilters: Filter[],
): SearchEntryQuery {
  if (grantFilters.length === 0) {
    throw new Error(
      'a policy-scoped search needs at least one grant filter; with none, the search would run unscoped',
    );
  }
  let scopedLet = query.itemQuery.let
    ? Object.fromEntries(
        Object.entries(query.itemQuery.let).map(([name, binding]) => [
          name,
          {
            ...binding,
            from: {
              ...binding.from,
              filter: composePolicyScopedFilter(
                binding.from.filter,
                grantFilters,
              ),
            },
          },
        ]),
      )
    : undefined;
  return {
    ...query,
    itemQuery: {
      ...query.itemQuery,
      ...(scopedLet ? { let: scopedLet } : {}),
      filter: composePolicyScopedFilter(query.itemQuery.filter, grantFilters),
    },
  };
}

// The realms of a search whose rows the result marks policy-scoped
// (`meta.policyScopedRealms`). A realm the caller does not read outright is
// scoped whatever it contributed. Its policy composed a grant, admitted
// nothing, or could not be judged, and the mark reads the same in each case,
// so it cannot tell a caller whether they hold a grant there. A declared query
// the server resolved from its own definition scopes every realm the request
// named, since what it matched is the server's resolution rather than the
// caller's. That includes a realm its declaration leaves out, which contributes
// no rows to it, so the mark never says which realms the declaration searched.
// `realms` are the ones the request named, and they are marked in that order,
// once each.
export function policyScopedRealms({
  realms,
  readable,
  resolvedByServer,
}: {
  realms: string[];
  readable: (realm: string) => boolean;
  resolvedByServer: boolean;
}): string[] {
  return [
    ...new Set(
      resolvedByServer ? realms : realms.filter((realm) => !readable(realm)),
    ),
  ];
}

// `doc` with `realms` marked policy-scoped, beside any it already marks. A
// document with no realm to mark is returned as it is, so a search of realms
// the caller reads outright carries no mark at all.
export function markPolicyScoped(
  doc: EntryCollectionDocument,
  realms: string[],
): EntryCollectionDocument {
  if (realms.length === 0) {
    return doc;
  }
  return {
    ...doc,
    meta: {
      ...doc.meta,
      policyScopedRealms: [
        ...new Set([...(doc.meta.policyScopedRealms ?? []), ...realms]),
      ],
    },
  };
}

// The document a realm answers with when it contributes no rows because the
// caller may not see any: the one a search matching nothing produces, so a
// realm that grants the caller nothing reads exactly as a realm holding
// nothing for them. The rendering choice is echoed whenever the html branch
// is in play, as the engine echoes it.
export function emptySearchEntryDocument(
  query: SearchEntryQuery,
): EntryCollectionDocument {
  return {
    data: [],
    meta: {
      page: { total: 0 },
      ...(query.fieldset.html ? { htmlQuery: query.htmlQuery } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// The single-instance GET's query-string surface. The card+html /
// file-meta+html GET sources one entry by URL, so it needs no membership
// query — only the rendering selection (`?format=` / `?renderType=`) and the
// sparse fieldset (`?fields=`), the query-string spelling of the html. branch's
// `htmlQuery` + `fields[entry]`. The two helpers translate those params into
// the same `HtmlQuery` / `SearchEntryFieldset` the engine consumes, reusing
// the wire grammar's validation.
// ---------------------------------------------------------------------------

// `?format=` (default `fitted`) + optional `?renderType=<module>/<name>` → the
// htmlQuery selecting the rendering. An absent `renderType` leaves only the
// card's native type in play (no renderType predicate), exactly like an
// htmlQuery that constrains format alone.
export function htmlQueryFromParams(params: {
  format?: string | null;
  renderType?: string | null;
}): HtmlQuery {
  // Empty or absent means "unspecified" for both dimensions, consistent with
  // an omitted `?fields=` — the universal query-string convention. So an empty
  // `?format=` falls back to fitted, and an empty `?renderType=` leaves only
  // the native type in play (no predicate). A genuinely malformed value still
  // fails: a bad format is rejected by `assertHtmlQuery` below, and a
  // renderType that isn't a `<module>/<name>` key throws here.
  let format = params.format || DEFAULT_HTML_QUERY.eq.format;
  let renderType: unknown;
  if (params.renderType) {
    renderType = parseUsedRenderType(params.renderType);
    if (renderType === undefined) {
      throw invalidHtmlQuery(
        `renderType must be a <module>/<name> key (got "${params.renderType}")`,
      );
    }
  }
  let htmlQuery = {
    eq: {
      format,
      ...(renderType !== undefined ? { renderType } : {}),
    },
  };
  // Validates the format is a known rendering format and the renderType is a
  // CodeRef — the same checks the wire grammar applies to a bound htmlQuery.
  assertHtmlQuery(htmlQuery);
  return htmlQuery;
}

// `?fields=` → the sparse fieldset. The single GET serves the three
// combinations `html`, `item`, and `html,item`; the wire grammar's sparse
// `item.<field>` selectors have no query-string spelling here. Omitted → the
// default resolution policy (the selected rendering, falling back to the item
// where none matched).
export function fieldsetFromParam(
  fields: string | null | undefined,
): SearchEntryFieldset {
  if (fields == null || fields.trim() === '') {
    return { html: true, item: { kind: 'none' }, itemAsFallback: true };
  }
  let html = false;
  let item = false;
  for (let part of fields.split(',').map((f) => f.trim())) {
    if (part === 'html') {
      html = true;
    } else if (part === 'item') {
      item = true;
    } else if (part !== '') {
      throw invalidQuery(
        `each fields entry must be "html" or "item" (got "${part}")`,
      );
    }
  }
  if (!html && !item) {
    throw invalidQuery(`fields must name at least one of "html" or "item"`);
  }
  return {
    html,
    item: item ? { kind: 'full' } : { kind: 'none' },
    itemAsFallback: false,
  };
}

// The (format, renderType) a single-leaf htmlQuery selects — the pair the
// card+html GET spells as `?format=` / `?renderType=`. Returns `undefined`
// whenever the htmlQuery has no query-string spelling, and the caller must
// fall back to a full search instead of refreshing one member in isolation:
// a composite htmlQuery (`every`/`any`/`not`), an `eq` leaf with no `format`
// (that leaves format UNCONSTRAINED — the row carries a rendering per format,
// which one GET's single `?format=` cannot reproduce), or an `eq` leaf whose
// renderType isn't a resolved `<module>/<name>` ref.
export function htmlQueryRenderingSelection(
  htmlQuery: HtmlQuery | undefined,
): { format: PrerenderedHtmlFormat; renderType?: ResolvedCodeRef } | undefined {
  // Structural guards, not just types: the input can come straight off a wire
  // document's `meta.htmlQuery`, whose shape the document guard does not
  // validate. A malformed value must read as "no single-leaf selection" (the
  // caller falls back to a full re-run) rather than throw.
  if (
    typeof htmlQuery !== 'object' ||
    htmlQuery == null ||
    !('eq' in htmlQuery) ||
    typeof htmlQuery.eq !== 'object' ||
    htmlQuery.eq == null
  ) {
    return undefined;
  }
  let { format, renderType } = htmlQuery.eq;
  if (!isValidPrerenderedHtmlFormat(format)) {
    return undefined;
  }
  if (
    renderType !== undefined &&
    // `isResolvedCodeRef` assumes an object (it probes with `in`), so the
    // structural check must come first for the same malformed-wire reason as
    // above.
    (typeof renderType !== 'object' ||
      renderType == null ||
      !isResolvedCodeRef(renderType))
  ) {
    return undefined;
  }
  return {
    format,
    ...(renderType !== undefined ? { renderType } : {}),
  };
}

// Whether a full-text `matches` predicate appears anywhere in the entry wire
// filter tree — the wire-grammar counterpart of `filterHasMatches`. A live
// search reads this to route a `prerender_html` event: a query whose membership
// depends on `markdown` (matches) needs a full re-run, a structured one only a
// targeted rendering refresh.
export function wireFilterHasMatches(
  filter: SearchEntryWireFilter | undefined,
): boolean {
  if (!filter) {
    return false;
  }
  if (filter.matches !== undefined) {
    return true;
  }
  if (filter.any) {
    return filter.any.some(wireFilterHasMatches);
  }
  if (filter.every) {
    return filter.every.some(wireFilterHasMatches);
  }
  if (filter.not) {
    return wireFilterHasMatches(filter.not);
  }
  return false;
}

// The card types an entry must be one of to satisfy this filter, or
// `undefined` when the filter admits an entry of any type. An over-
// approximation, and deliberately so: every entry the filter matches adopts
// from at least one of the returned refs, but not every entry adopting from
// one of them matches.
//
// That direction is what a live search needs. An index event names the types
// it touched; a query whose anchors are disjoint from them cannot have gained
// or lost a member, because a member would have to be of one of these types
// and a row of one of these types would have named it in the event. The
// reverse — narrowing the anchors — would let a real membership change slip
// past, so every shape whose anchors can't be established returns `undefined`
// and leaves the caller re-running unconditionally.
//
// The engine ANDs a node's own `item.on` with every branch it could take (see
// `filterCondition`), so an anchored node answers for its whole subtree
// whatever that subtree contains and whichever branch runs.
//
// An unanchored node is only readable when exactly one member decides what it
// matches. A node carrying several is compiled from just one of them and the
// rest are dead weight — and which one that is cannot be read off the node,
// because `filterCondition` and the query validator disagree about the order
// they choose in. Reading the wrong member would anchor a node the engine is
// running untyped, so a multi-member node anchors nothing.
//
// Given the one member: `every` is satisfied by any one branch's anchors (a
// match satisfies all the branches, so any one of them constrains it), `any`
// needs all of its branches anchored because an unanchored branch admits an
// entry of any type, and a bare `not` or operator member anchors nothing.
export function wireFilterTypeAnchors(
  filter: SearchEntryWireFilter | undefined,
): CodeRef[] | undefined {
  if (!filter) {
    return undefined;
  }
  let anchor = filter[ITEM_ANCHOR];
  if (anchor) {
    return [anchor];
  }
  let member = soleShapeMember(filter);
  if (member === 'every' && filter.every?.length) {
    for (let branch of filter.every) {
      let anchors = wireFilterTypeAnchors(branch);
      if (anchors) {
        return anchors;
      }
    }
    return undefined;
  }
  if (member === 'any' && filter.any?.length) {
    let anchors: CodeRef[] = [];
    for (let branch of filter.any) {
      let branchAnchors = wireFilterTypeAnchors(branch);
      if (!branchAnchors) {
        return undefined;
      }
      anchors.push(...branchAnchors);
    }
    return anchors;
  }
  return undefined;
}

// The card types a policy is asked about for an ad-hoc search with this
// filter, or `undefined` when the filter admits an entry of any type.
//
// Every entry the filter matches adopts from at least one of them, as with
// `wireFilterTypeAnchors`, and on the same readings of a node: an unanchored
// node is read only through its one deciding member, and `any` only when all
// of its branches are anchored. It differs in what it keeps. Where a live
// search needs only enough of a filter's anchors to bound its matches, a
// policy is asked about every type a match is known to adopt from, since each
// such type brings its own rules. So an `every` contributes the anchors of all
// of its anchored branches rather than the first one found, and an anchored
// node contributes its own anchor together with those its body names. Two
// filters that match the same cards are then asked about the same types,
// whichever order their branches are written in.
//
// A match of an `every` adopts from all of its anchors at once, so each of
// them brings rules the gate would consult for that match. A match of an `any`
// adopts from the anchors of one branch, and `policyQueryScope` confines what
// each type's rules admit to that type's cards, so the other branches' types
// admit nothing of it.
export function wireFilterGrantTypes(
  filter: SearchEntryWireFilter | undefined,
  options?: { hasRootType?: boolean; realms?: string[] },
): CodeRef[] | undefined {
  if (!filter) {
    return undefined;
  }
  let rawFilter = filter as Record<string, unknown>;
  let rawOwn =
    filter[ITEM_ANCHOR] ??
    (options?.hasRootType ? rawFilter.on : undefined) ??
    rawFilter.type;
  let own =
    rawOwn !== undefined
      ? (normalizeTypeRef(rawOwn, options?.realms) as CodeRef)
      : undefined;
  let body = grantTypesOfBody(filter, options);
  if (own) {
    return [own, ...(body ?? [])];
  }
  return body;
}

function grantTypesOfBody(
  filter: SearchEntryWireFilter,
  options?: { hasRootType?: boolean; realms?: string[] },
): CodeRef[] | undefined {
  let member = soleShapeMember(filter);
  if (member === 'every' && filter.every?.length) {
    let types = filter.every.flatMap(
      (branch) => wireFilterGrantTypes(branch, options) ?? [],
    );
    return types.length > 0 ? types : undefined;
  }
  if (member === 'any' && filter.any?.length) {
    let types: CodeRef[] = [];
    for (let branch of filter.any) {
      let branchTypes = wireFilterGrantTypes(branch, options);
      if (!branchTypes) {
        return undefined;
      }
      types.push(...branchTypes);
    }
    return types;
  }
  return undefined;
}

// The members that decide what a filter node matches, as opposed to the
// `item.on` anchor that gates whichever of them runs.
const SHAPE_MEMBERS = [
  'any',
  'every',
  'not',
  'eq',
  'in',
  'contains',
  'range',
  'matches',
] as const;

// The single member that decides what an unanchored node matches, or
// `undefined` when it carries none or several. An `eq` binding nothing but the
// `htmlQuery` rendering selection doesn't count: the parser lifts that binding
// out of the node, so it never decides anything.
function soleShapeMember(
  filter: SearchEntryWireFilter,
): (typeof SHAPE_MEMBERS)[number] | undefined {
  let members = SHAPE_MEMBERS.filter((member) => {
    let value = filter[member];
    if (value === undefined) {
      return false;
    }
    return !(member === 'eq' && bindsOnlyHtmlQuery(value));
  });
  return members.length === 1 ? members[0] : undefined;
}

function bindsOnlyHtmlQuery(eq: unknown): boolean {
  if (typeof eq !== 'object' || eq == null) {
    return false;
  }
  let keys = Object.keys(eq);
  return keys.length > 0 && keys.every((key) => key === HTML_QUERY);
}

// ---------------------------------------------------------------------------
// The wire grammar — what a client sends to `_search` /
// `_federated-search`. `SearchEntryWireQuery` is the entry-rooted
// request body: entry membership addressed through `item.` paths (`item.on`
// as the type anchor), the htmlQuery bound in the filter's top-level `eq`,
// and the sparse fieldset under `fields[entry]`.
//
// `searchEntryWireQueryFromQuery` translates a legacy card-rooted `Query`
// into that grammar — the exact inverse of the parser's addressing strip
// (round-trip parity is pinned by test) — so an instances-level caller can
// keep authoring the legacy query shape while the request runs against the
// entry engine.
// ---------------------------------------------------------------------------

export interface SearchEntryWireSortExpression {
  // an `item.`-prefixed field path (general sort fields included)
  by: string;
  'item.on'?: CodeRef;
  direction?: 'asc' | 'desc';
}

export type SearchEntryWireFilter = {
  'item.on'?: CodeRef;
  any?: SearchEntryWireFilter[];
  every?: SearchEntryWireFilter[];
  not?: SearchEntryWireFilter;
  // field paths inside the operators are `item.`-prefixed; the filter's
  // top-level `eq` may additionally bind the bare `htmlQuery` field
  eq?: Record<string, unknown>;
  contains?: Record<string, unknown>;
  in?: Record<string, unknown>;
  range?: Record<string, unknown>;
  matches?: string;
  within?: unknown;
  near?: unknown;
  // Realm paths the entries are stored under (see `PathsFilter`).
  paths?: string[];
};

export interface SearchEntryWireQuery {
  filter?: SearchEntryWireFilter;
  sort?: SearchEntryWireSortExpression[];
  page?: { number?: number; size: number; generation?: number };
  fields?: { entry: string[] };
  cardUrls?: string[];
  realms?: string[];
  scope?: SearchEntryScope;
}

// A filter in the grammar the engine runs, written back in the grammar a
// search request carries.
export function wireFilterFromFilter(filter: Filter): SearchEntryWireFilter {
  let out: SearchEntryWireFilter = {};
  for (let [key, value] of Object.entries(filter)) {
    if (key === 'type' || key === 'on') {
      // both legacy spellings of the type anchor (the standalone card-type
      // filter and a node's `on`) are the wire grammar's `item.on`
      out[ITEM_ANCHOR] = value as CodeRef;
    } else if (key === 'any' || key === 'every') {
      out[key] = (value as Filter[]).map(wireFilterFromFilter);
    } else if (key === 'not') {
      out.not = wireFilterFromFilter(value as Filter);
    } else if (FIELD_KEYED_OPERATORS.includes(key)) {
      out[key as 'eq' | 'contains' | 'in' | 'range'] = Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(
          ([fieldPath, fieldValue]) => [
            `${ITEM_PREFIX}${fieldPath}`,
            fieldValue,
          ],
        ),
      );
    } else if (key === 'matches') {
      out.matches = value as string;
    } else if (key === 'paths') {
      out.paths = value as string[];
    } else if (key === 'within') {
      // `within` as an object is passage search; as a string alongside
      // `matches` (e.g. `within: 'item.segments'`) it scopes the match target.
      if (typeof value === 'object' && value != null) {
        out[key] = value;
      }
    } else if (key === 'near') {
      if (value != null && typeof value === 'object' && !Array.isArray(value)) {
        let nearObj = value as Record<string, unknown>;
        if ('vector' in nearObj) {
          out.near = nearObj;
        } else {
          // Field-keyed wire form: `{ near: { embedding: { to: [...], maxDistance? } } }`
          let entries = Object.entries(nearObj);
          if (entries.length === 1) {
            let [rawField, spec] = entries[0];
            let field = rawField.startsWith(ITEM_PREFIX)
              ? rawField.slice(ITEM_PREFIX.length)
              : rawField;
            if (
              spec != null &&
              typeof spec === 'object' &&
              !Array.isArray(spec)
            ) {
              let s = spec as Record<string, unknown>;
              let vec = s.to ?? s.vector;
              out.near = {
                field,
                vector: vec,
                ...(s.maxDistance !== undefined
                  ? { maxDistance: s.maxDistance }
                  : {}),
              };
            } else {
              out.near = nearObj;
            }
          } else {
            out.near = nearObj;
          }
        }
      } else {
        out.near = value;
      }
    } else if (
      key === 'expression' ||
      key === '$bxl' ||
      key === 'types' ||
      key === 'includePrerelease' ||
      key === 'hasField' ||
      key === 'links' ||
      key === 'text' ||
      key === 'pattern' ||
      key === 'logLines'
    ) {
      (out as Record<string, unknown>)[key] = value;
    } else {
      throw new Error(
        `cannot translate filter member "${key}" to the entry wire grammar`,
      );
    }
  }
  return out;
}

export function searchEntryWireQueryFromQuery(
  query: Query,
  opts?: { fields?: string[]; scope?: SearchEntryScope },
): SearchEntryWireQuery {
  // the legacy `realm`/`realms` members are deliberately not carried — the
  // caller addresses realms at the request level; `asData`/`fields` are the
  // legacy data path's members and have no wire spelling here (the
  // projection is `opts.fields`, the `fields[entry]` sparse fieldset)
  let wire: SearchEntryWireQuery = {};
  if (query.filter) {
    wire.filter = wireFilterFromFilter(query.filter);
  }
  if (query.sort) {
    wire.sort = (query.sort as Sort)
      .filter(
        (entry): entry is Extract<Sort[number], { by: string }> =>
          'by' in entry,
      )
      .map((entry) => ({
        by: `${ITEM_PREFIX}${entry.by}`,
        ...('on' in entry && entry.on ? { [ITEM_ANCHOR]: entry.on } : {}),
        ...(entry.direction ? { direction: entry.direction } : {}),
      }));
  }
  if (query.page) {
    wire.page = query.page;
  }
  if (query.let) {
    (wire as Record<string, unknown>).let = query.let;
  }
  if (query.facets) {
    (wire as Record<string, unknown>).facets = query.facets;
  }
  if (query.collapse) {
    (wire as Record<string, unknown>).collapse = query.collapse;
  }
  if (query.explain !== undefined) {
    (wire as Record<string, unknown>).explain = query.explain;
  }
  if (opts?.fields) {
    wire.fields = { entry: [...opts.fields] };
  }
  if (opts?.scope) {
    wire.scope = opts.scope;
  }
  return wire;
}

// ---------------------------------------------------------------------------
// The federated merge + runner. Concatenate `data` in realm order, sum
// `meta.page.total`, and dedupe `included` by the JSON:API identity pair
// `(type, id)` — `html`/`css`/`card`/`file-meta` resources referenced by
// results from more than one realm travel exactly once (`css` ids are
// content hashes, so identical stylesheets across realms collapse). The
// applied htmlQuery is identical across the per-realm documents (one binding
// per request), so the first echo wins.
// ---------------------------------------------------------------------------

export function combineSearchEntryResults(
  docs: EntryCollectionDocument[],
  attemptedRealmCount?: number,
  facetRequests?: FacetRequest[],
  page?: Query['page'],
): EntryCollectionDocument {
  let combined: EntryCollectionDocument = {
    data: [],
    meta: { page: { total: 0 } },
  };
  let included: EntryIncludedResource[] = [];
  let includedByIdentity = new Set<string>();
  let perRealmFacets: FacetResult[][] = [];

  for (let doc of docs) {
    combined.data.push(...doc.data);
    combined.meta.page.total += doc.meta?.page?.total ?? 0;
    if ((doc.meta?.page as { hasMore?: boolean } | undefined)?.hasMore) {
      (combined.meta.page as { hasMore?: boolean }).hasMore = true;
    }
    let rawFacets = doc.meta?.facets as unknown;
    let rawFacetStats = (
      doc.meta as { facetStats?: Record<string, any> } | undefined
    )?.facetStats;
    if (Array.isArray(rawFacets) && rawFacets.length > 0) {
      perRealmFacets.push(rawFacets as FacetResult[]);
    } else if (rawFacets && typeof rawFacets === 'object') {
      let entries = Object.entries(
        rawFacets as Record<
          string,
          {
            value: string | number | boolean | null;
            count: number;
            label?: string;
          }[]
        >,
      );
      if (entries.length > 0) {
        perRealmFacets.push(
          entries.map(([by, buckets]) => ({
            by,
            buckets,
            ...(rawFacetStats?.[by] ? { stats: rawFacetStats[by] } : {}),
          })),
        );
      }
    }
    if (doc.meta?.realmTotals) {
      combined.meta.realmTotals = {
        ...combined.meta.realmTotals,
        ...doc.meta.realmTotals,
      };
    }
    if (combined.meta.htmlQuery == null && doc.meta?.htmlQuery != null) {
      combined.meta.htmlQuery = doc.meta.htmlQuery;
    }
    // Any realm that clipped its closure clips the merged one: the combined
    // `included[]` is the union, so a consumer holding it is short by whatever
    // that realm withheld. Each realm holds its own ceiling, which is why the
    // report is a fact rather than a figure — there is no single number here to
    // merge.
    if (doc.meta?.linkClosureTruncated) {
      combined.meta.linkClosureTruncated = true;
    }
    // A realm that scoped its own rows scopes them in the merge too: the mark
    // is per realm, so merging only collects which realms carry it.
    if (doc.meta?.policyScopedRealms?.length) {
      combined.meta.policyScopedRealms = [
        ...new Set([
          ...(combined.meta.policyScopedRealms ?? []),
          ...doc.meta.policyScopedRealms,
        ]),
      ];
    }
    for (let resource of doc.included ?? []) {
      if (resource.id) {
        // NUL-separated so a `(type, id)` pair can't alias another by
        // concatenation (no resource type or id contains a NUL byte).
        let identity = resourceIdentity(resource.type, resource.id);
        if (includedByIdentity.has(identity)) {
          continue;
        }
        includedByIdentity.add(identity);
      }
      included.push(resource);
    }
  }

  if (attemptedRealmCount != null && docs.length < attemptedRealmCount) {
    // Say the sum is short rather than letting it read as the match count. How
    // many instances the missing realm holds is exactly what its failure
    // withheld, so the total cannot be repaired here — only labelled.
    combined.meta.incomplete = true;
  }

  if (perRealmFacets.length > 0) {
    let merged = mergeFacetResults(perRealmFacets, facetRequests);
    let wireFacets: Record<
      string,
      {
        value: string | number | boolean | null;
        count: number;
        label?: string;
      }[]
    > = {};
    let wireFacetStats: Record<string, unknown> | undefined;
    for (let f of merged) {
      wireFacets[f.by] = f.buckets;
      if (f.stats) {
        wireFacetStats ??= {};
        wireFacetStats[f.by] = f.stats;
      }
    }
    combined.meta.facets = wireFacets as any;
    if (wireFacetStats) {
      (combined.meta as unknown as Record<string, unknown>).facetStats =
        wireFacetStats;
    }
  }
  if (docs.length > 1 && combined.data.length > 1) {
    let hasRelevance = combined.data.some(
      (e) =>
        typeof (e.meta as { _matchRelevance?: unknown } | undefined)
          ?._matchRelevance === 'number',
    );
    if (hasRelevance) {
      combined.data.sort((a, b) => {
        let ra =
          (a.meta as { _matchRelevance?: number } | undefined)
            ?._matchRelevance ?? -Infinity;
        let rb =
          (b.meta as { _matchRelevance?: number } | undefined)
            ?._matchRelevance ?? -Infinity;
        if (rb !== ra) return rb - ra;
        return a.id.localeCompare(b.id);
      });
    }
  }
  // Each realm has already applied the requested window. A second slice
  // here would discard rows from later realms on every page.
  if (page?.session) {
    (combined.meta.page as { session?: string }).session = page.session;
  }
  if (included.length > 0) {
    combined.included = included;
  }
  return combined;
}

type SearchEntrySearchableRealm = {
  searchEntries: (
    searchEntryQuery: SearchEntryQuery,
    opts?: SearchOpts,
  ) => Promise<EntryCollectionDocument>;
  url?: string;
};

export async function searchEntryRealms(
  realms: Array<SearchEntrySearchableRealm | null | undefined>,
  searchEntryQuery: SearchEntryQuery,
  opts?: SearchOpts,
  // The query one realm runs, where it differs from the one every other realm
  // runs. A realm whose policy scopes this caller searches the caller's query
  // with that realm's grants composed into it, and a policy governs the realm
  // it belongs to alone — so the fan-out is over one question asked several
  // ways, rather than one query run several times.
  queryForRealm?: (realm: SearchEntrySearchableRealm) => SearchEntryQuery,
): Promise<EntryCollectionDocument> {
  // Same instrumentation contract as `searchRealms`: a caller that threads
  // its own collector (the realm-server handler) emits the complete
  // request→response line itself; a caller that threads only a
  // `loggingCorrelationId` (the host-test realm-server mock) gets the
  // collector created — and the line emitted — here.
  let ownsTimings = Boolean(opts?.loggingCorrelationId) && !opts?.timings;
  let timings =
    opts?.timings ?? (ownsTimings ? new RequestTimings() : undefined);
  let perRealmOpts = ownsTimings && opts ? { ...opts, timings } : opts;
  let startedAt = ownsTimings ? Date.now() : 0;
  let docs = await fanOutRealmSearch(
    realms,
    searchEntryQuery.itemQuery,
    async (realm) => {
      let doc = await realm.searchEntries(
        queryForRealm ? queryForRealm(realm) : searchEntryQuery,
        perRealmOpts,
      );
      if (!realm.url) {
        return doc;
      }
      return {
        ...doc,
        meta: {
          ...doc.meta,
          realmTotals: { [realm.url]: doc.meta?.page?.total ?? 0 },
        },
      };
    },
    (label, queryLabel) =>
      `searchEntryRealms realm search failed: ${label} query=${queryLabel}`,
  );
  // `realms` is positional with the requested realm list: an entry is nullish
  // exactly when that realm could not be resolved to an instance. Passing the
  // full length therefore asks the merge to account for those too, rather than
  // letting a realm that never got as far as a search drop out of the tally
  // that decides whether the total is short.
  let combined = combineSearchEntryResults(
    docs,
    realms.length,
    searchEntryQuery.itemQuery.facets,
    searchEntryQuery.itemQuery.page,
  );
  if (timings) {
    timings.incr('results', combined.data?.length ?? 0);
  }
  if (ownsTimings && timings) {
    emitSearchTiming(
      `corr=${opts!.loggingCorrelationId}` +
        ` realms=${realms.filter((realm) => Boolean(realm)).length}` +
        ` total=${Date.now() - startedAt}ms ` +
        timings.toLogFragment(),
    );
  }
  return combined;
}

// ---------------------------------------------------------------------------
// Builders for the entry resources. The projection engine runs these per row
// when assembling an `entry` document; keeping them pure (no SQL, no
// realm state) lets the shapes be unit-tested directly. The `css` resource
// builder is shared with the pre-existing search paths (`buildCssResource`).
// ---------------------------------------------------------------------------

// One `entry` — the top-level `data` resource for a result. Which
// branches it carries is the resolution policy / sparse fieldset's call; this
// just assembles the linkage. The `item` shares the entry's URL as its id;
// each `html` member points at one specific rendering by its composite id.
// `htmlIds` undefined omits the relationship (the default mode's fallback
// rows); an empty array emits `data: []` (a pinned html branch with no
// matching rendering yet).
export function buildEntryResource(args: {
  url: string;
  htmlIds?: string[];
  itemType?: typeof CardResourceType | typeof FileMetaResourceType;
  // The id of the result's `icon` resource (its native-type internal key) —
  // omitted when the row carries no `icon_html`.
  iconId?: string;
  // The row's index-data generation (`boxel_index.generation`) — rides in
  // `meta.generation` so a consumer can tell fresh index data from stale.
  // Omitted only by callers with no generation to surface (unit tests); the
  // engine always supplies it.
  generation?: number;
  // Full-text relevance for the query's `matches` terms — present only on a
  // relevance-sorted query; rides in `meta._matchRelevance`. Omitted otherwise.
  matchRelevance?: number;
  // Per-row rank explanation when `explain: true` is requested on a blend sort.
  explain?: unknown;
}): EntryResource {
  let { url, htmlIds, itemType, iconId, generation, matchRelevance, explain } =
    args;
  let resource: EntryResource = {
    type: EntryResourceType,
    id: url,
    relationships: {},
  };
  if (htmlIds !== undefined) {
    resource.relationships.html = {
      data: htmlIds.map((id) => ({ type: HtmlResourceType, id })),
    };
  }
  if (itemType !== undefined) {
    resource.relationships.item = { data: { type: itemType, id: url } };
  }
  if (iconId !== undefined) {
    resource.relationships.icon = {
      data: { type: IconResourceType, id: iconId },
    };
  }
  if (
    generation !== undefined ||
    matchRelevance !== undefined ||
    explain !== undefined
  ) {
    resource.meta = {
      ...(generation !== undefined ? { generation } : {}),
      ...(matchRelevance !== undefined
        ? { _matchRelevance: matchRelevance }
        : {}),
      ...(explain !== undefined ? { _explain: explain } : {}),
    } as EntryResource['meta'];
  }
  return resource;
}

// One `html` rendering. Its id is the (card URL, format, renderType)
// composite — pass the same args the id derives from; `format`/`renderType`
// are also carried as attributes (the readable form; the id is an opaque
// cache key). `html` is absent only on an error rendering with no
// last-known-good markup. `styles` references the rendering's `css`
// resources by their content-hash ids.
export function buildHtmlResource(args: {
  url: string;
  format: PrerenderedHtmlFormat;
  renderType?: ResolvedCodeRef;
  html?: string;
  cardType: string;
  isError?: boolean;
  cssIds: string[];
  // The generation this rendering was produced at
  // (`prerendered_html.generation`) — rides in `meta.generation`, independent
  // of the owning entry's index-data generation. Omitted only by callers with
  // no generation to surface (unit tests); the engine always supplies it.
  generation?: number;
}): HtmlResource {
  let { url, format, renderType, html, cardType, isError, cssIds, generation } =
    args;
  let resource: HtmlResource = {
    type: HtmlResourceType,
    id: htmlResourceId({ url, format, renderType }),
    attributes: {
      ...(html !== undefined ? { html } : {}),
      cardType,
      ...(isError ? { isError: true } : {}),
      format,
      ...(renderType ? { renderType } : {}),
    },
    relationships: {
      styles: {
        data: cssIds.map((id) => ({ type: CssResourceType, id })),
      },
    },
  };
  if (generation !== undefined) {
    resource.meta = { generation };
  }
  return resource;
}

// One card-type `icon` resource (see `IconResource`): the per-type descriptor
// (icon, display name, code ref). Its `id` is the type's internal key — the
// `<module>/<name>` form a row already carries as `types[0]` — so the same type
// collapses to one resource in `included`. The `entry` → `icon`
// relationship points here, reachable for item-only rows that carry no `html`
// rendering.
export function buildIconResource(args: {
  internalKey: string;
  iconHtml: string;
  displayName: string;
  codeRef: ResolvedCodeRef;
}): IconResource {
  return {
    type: IconResourceType,
    id: args.internalKey,
    attributes: {
      iconHtml: args.iconHtml,
      displayName: args.displayName,
      codeRef: args.codeRef,
    },
  };
}

// A field-limited (`meta.sparseFields`) projection of a full serialization:
// only the requested fields' attributes (and the relationships rooted at a
// requested field) ride along, and the marker records exactly what was
// requested — so a consumer can tell "sparse" from "full but empty" and the
// Store can refuse it. id / type / links / meta are preserved per JSON:API;
// `meta.fields` is dropped since it describes per-field metadata for fields
// that may not be present.
export function buildSparseItemResource<
  T extends CardResource<Saved> | FileMetaResource,
>(resource: T, sparseFields: string[]): T {
  let attributes: Record<string, any> = {};
  for (let field of sparseFields) {
    let path = field.split('.');
    let value = pickAttributePath(resource.attributes, path);
    if (value !== undefined) {
      setAttributePath(attributes, path, value);
    }
  }
  // A requested field may be a relationship (linksTo / linksToMany — plural
  // entries serialize as `field.N` keys), keyed by its root segment.
  let requestedRoots = new Set(sparseFields.map((f) => f.split('.')[0]));
  let relationships: Record<string, Relationship | Relationship[]> = {};
  for (let [key, relationship] of Object.entries(
    resource.relationships ?? {},
  )) {
    if (requestedRoots.has(key.split('.')[0])) {
      setOwnMember(relationships, key, relationship);
    }
  }
  let { fields: _perFieldMeta, ...meta } = resource.meta;
  let sparse = {
    ...resource,
    attributes,
    meta: { ...meta, sparseFields: [...sparseFields] },
  };
  if (Object.keys(relationships).length > 0) {
    sparse.relationships = relationships;
  } else {
    delete sparse.relationships;
  }
  return sparse;
}

// The path segments come from the caller and the keys from stored JSON, so
// either can name a prototype member (`__proto__`, `constructor`). Both walks
// follow own members only and write own data properties, so a path never reads
// an inherited member or writes through to a prototype.
function pickAttributePath(
  source: Record<string, any> | undefined,
  path: string[],
): any {
  let value: any = source;
  for (let segment of path) {
    if (value == null || typeof value !== 'object') {
      return undefined;
    }
    value = Object.hasOwn(value, segment) ? value[segment] : undefined;
  }
  return value;
}

function setAttributePath(
  target: Record<string, any>,
  path: string[],
  value: any,
): void {
  let cursor = target;
  for (let segment of path.slice(0, -1)) {
    if (!Object.hasOwn(cursor, segment) || cursor[segment] == null) {
      setOwnMember(cursor, segment, {});
    }
    cursor = cursor[segment];
  }
  setOwnMember(cursor, path[path.length - 1], value);
}

// An own data property even for `__proto__`, which an assignment would take
// as the object's prototype.
function setOwnMember(target: Record<string, any>, key: string, value: any) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
