import type * as JSONTypes from 'json-typescript';
import { flatten } from 'lodash-es';
import stringify from 'safe-stable-stringify';
import {
  type CardResource,
  type CodeRef,
  type Diagnostics,
  type ResolvedCodeRef,
  type PgPrimitive,
  baseCardRef,
  internalKeyFor,
  isResolvedCodeRef,
  baseRealmRRI,
  getSerializer,
} from './index.ts';
import { isValidPrerenderedHtmlFormat } from './prerendered-html-format.ts';
import { verdictCoversRow } from './index-writer.ts';
import {
  type Expression,
  type CardExpression,
  type FieldQuery,
  type FieldValue,
  type FieldArity,
  type JsonContainsQuery,
  type TypeCondition,
  param,
  isParam,
  tableValuedTree,
  typesContains,
  typeCondition as typeConditionNode,
  separatedByCommas,
  addExplicitParens,
  any,
  every,
  fieldQuery,
  fieldValue,
  fieldArity,
  jsonContainsQuery,
  tableValuedFunctionsPlaceholder,
  query,
  expressionToSql,
  dbExpression,
  isDbExpression,
  sortDirection,
} from './expression.ts';
import type {
  RangeOperator,
  RangeFilterValue,
  ExpressionFilter,
  FacetResult,
  HasFieldFilter,
  LinksFilter,
  TextFilter,
  PatternFilter,
  WithinFilter,
  NearFilter,
  LogLinesFilter,
} from './query.ts';
import {
  isCardMetaRoutingDisabled,
  tryRewriteSqlToCardMetaWithValues,
} from './query-engine/narrow-meta-rewrite.ts';
import { tryExecuteNarrowSearchPostgres } from './query-engine/narrow-search-plan.ts';
import { recordQueryPlanObservation } from './query-engine/query-plan-guard.ts';
import {
  CAPPED_TOTAL_LIMIT,
  executeFacetsPostgres,
} from './query-engine/facets-card-meta.ts';
import { executeFacetsSqlite } from './query-engine/facets-sqlite.ts';
import { executeLogLetBindingSqlite } from './query-engine/log-query-sqlite.ts';
import { compileScoreExpressionSql } from './query-engine/score-expression-sql.ts';
import {
  executeAlgebraicPlanPostgres,
  executeLogLetBindingPostgres,
  isAlgebraicPlanQuery,
  resolveLetBindings,
} from './query-engine/plan-operators.ts';
import {
  executeLogQueryPostgres,
  type LogQueryPayload,
  type LogQueryResult,
} from './query-engine/log-query-pg.ts';
import { compileBxlObjectFilter } from './query-engine/bxl-object-filter.ts';
import {
  compileHasFieldCondition,
  compileLinksCondition,
} from './query-engine/object-navigation-sql.ts';
import {
  compileLogLinesCondition,
  compileNearCondition,
  compilePatternCondition,
  compileTextCondition,
  compileWithinCondition,
  createLetVectorRef,
} from './query-engine/retrieval-operators.ts';
import {
  type Query,
  type Filter,
  type EqFilter,
  type InFilter,
  type NotFilter,
  type ContainsFilter,
  type MatchesFilter,
  type Sort,
  type RangeFilter,
  RANGE_OPERATORS,
  InvalidQueryError,
  collectPositiveMatchTerms,
  filterOperators,
  isCardTypeFilter,
  isReferenceFilterField,
} from './query.ts';
import {
  renderErrorSummary,
  type RenderErrorSummary,
  type SerializedError,
  ungatedRenderErrorSQL,
} from './error.ts';
import type { CaptureManifest } from './capture-spec.ts';
import type { DBAdapter } from './db.ts';
import { parsePathSpecifier, pathLimitOf } from './path-specifier.ts';
import { RealmPaths } from './paths.ts';
import {
  coerceTypes,
  normalizeRealmMetaValue,
  storedHostRoutes,
  type BoxelIndexTable,
  type StoredHostRoutes,
  type PrerenderedHtmlTable,
  type RealmMetaValue,
} from './index-structure.ts';
import {
  getFieldDef,
  type Definition,
  type FieldDefinition,
} from './definitions.ts';
import { matchSearchableRoutes, routesForField } from './searchable-routes.ts';
import {
  CARD_INSTANCE_FILE_KEY,
  isSyntheticSearchDocKey,
} from './search-doc-keys.ts';
import {
  DefinitionReadScope,
  isFilterRefersToNonexistentTypeError,
  isTransientDefinitionLookupError,
  type DefinitionLookup,
} from './definition-lookup.ts';
import { DefinitionNotReadyError } from './search-bounds.ts';
import type { FileMetaResource } from './resource-types.ts';
import type { VirtualNetwork } from './virtual-network.ts';
import type { RequestTimings } from './request-timings.ts';

// A filter path resolves in the schema but crosses a `linksTo`/`linksToMany`
// hop whose target is not in the search doc, so the query would silently match
// nothing. Raised by the query compiler (see `walkFilterFieldPath`) and
// kept distinct from the "nonexistent field" error so a forgotten `searchable`
// annotation surfaces at the point of use as an actionable message rather than
// as mysteriously-empty results. `reason` distinguishes a link that simply was
// never made searchable (fixable by annotating it) from a query-backed
// relationship, which is never in the doc at all and cannot be filtered
// through.
export class FilterRefersToNonsearchableFieldError extends Error {
  type: CodeRef;
  // The full filter path as written (e.g. `bestFriend.friends.name`).
  path: string;
  // The dotted path to the offending relationship hop (e.g. `bestFriend.friends`).
  relationshipPath: string;
  reason: 'not-searchable' | 'query-backed';

  constructor(opts: {
    type: CodeRef;
    path: string;
    relationshipPath: string;
    reason: 'not-searchable' | 'query-backed';
  }) {
    super(buildNonsearchableFieldMessage(opts));
    this.name = 'FilterRefersToNonsearchableFieldError';
    this.type = opts.type;
    this.path = opts.path;
    this.relationshipPath = opts.relationshipPath;
    this.reason = opts.reason;
    // make sure instances of this Error subclass behave like instances of the subclass should
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isFilterRefersToNonsearchableFieldError(
  error: unknown,
): error is FilterRefersToNonsearchableFieldError {
  return error instanceof FilterRefersToNonsearchableFieldError;
}

function buildNonsearchableFieldMessage(opts: {
  type: CodeRef;
  path: string;
  relationshipPath: string;
  reason: 'not-searchable' | 'query-backed';
}): string {
  let { type, path, relationshipPath, reason } = opts;
  if (reason === 'query-backed') {
    return (
      `Your filter on ${stringify(type)} refers to "${path}", but the ` +
      `"${relationshipPath}" relationship is query-backed and is never ` +
      `included in the search doc (query-backed relationships can't be kept ` +
      `current as matching cards change), so it cannot be filtered through.`
    );
  }
  // `searchable` routes are seeded from the queried card's own fields, so the
  // fix is always to extend the head field's annotation. For a single-hop path
  // the head field IS the relationship (annotate it `searchable: true`); for a
  // deeper hop the head field's annotation gains the remaining route.
  let [headField, ...rest] = relationshipPath.split('.');
  let hint =
    rest.length === 0 ? `searchable: true` : `searchable: '${rest.join('.')}'`;
  return (
    `Your filter on ${stringify(type)} refers to "${path}", but the ` +
    `"${relationshipPath}" relationship is not searchable, so its target is ` +
    `not in the search doc and the filter would silently match nothing. To ` +
    `query through it, make it searchable: add \`${hint}\` to the ` +
    `"${headField}" field (combine multiple routes in an array if it already ` +
    `has a searchable annotation).`
  );
}

// A boxel_index row (`i`) joined with its prerendered_html row's (`ph`)
// rendered output — the shape the single-entry read paths project
// (`SELECT i.*` plus `PRERENDERED_HTML_SELECTS`). The HTML/markdown columns
// live only on prerendered_html; a row with no prerendered_html row reads
// them as NULL.
type IndexRowWithHtml = BoxelIndexTable &
  Pick<
    PrerenderedHtmlTable,
    | 'isolated_html'
    | 'head_html'
    | 'embedded_html'
    | 'fitted_html'
    | 'atom_html'
    | 'markdown'
    | 'captures'
  > & {
    // `getInstance`'s `RENDER_ERROR_SELECT`; absent from the other paths.
    render_error_doc?: SerializedError | null;
  };

export interface IndexedFile {
  type: 'file';
  canonicalURL: string;
  lastModified: number | null;
  resourceCreatedAt: number | null;
  searchDoc: Record<string, any> | null;
  resource: FileMetaResource | null;
  types: string[] | null;
  displayNames: string[] | null;
  deps: string[] | null;
  isolatedHtml: string | null;
  headHtml: string | null;
  embeddedHtml: { [refURL: string]: string } | null;
  fittedHtml: { [refURL: string]: string } | null;
  atomHtml: string | null;
  iconHtml: string | null;
  markdown: string | null;
  // The file row's declared-capture manifest
  // (`prerendered_html.captures`, type 'file') — joined into the served
  // file-meta resource's `meta.captures` the way an instance row's
  // manifest is joined into a card's.
  captures: CaptureManifest | null;
  generation: number;
  // The generation the file's prerendered HTML was produced at
  // (`prerendered_html.generation`; a file with no prerendered row falls back
  // to its index-data generation). Distinct from `generation`, the file's
  // index-data generation. Only populated on the search-entry read path
  // (`fileEntryFromResult`); undefined on the single-file `getFile` path.
  htmlGeneration?: number;
  realmURL: string;
  indexedAt: number | null;
}

// What link expansion reads off a side-loaded link target. Deliberately not
// an `IndexedInstance`: that shape promises the prerendered formats, the
// search doc and both dependency graphs, and a read that selects them on
// this path fetches bytes no caller can have asked for. A narrower type is
// what keeps the next caller from quietly depending on fields this read does
// not fetch.
// The file-row counterpart of `LinkTargetInstance`, and narrow for the same
// reason: `IndexedFile` promises the prerendered formats, the icon, the
// display names and the dependency graph, none of which building a
// side-loaded file-meta resource reads. Kept structurally a subset of
// `IndexedFile` so the paths that do hold a full one can still be assembled
// through the same function.
export interface LinkTargetFile {
  canonicalURL: string;
  // The file row's stored document, and the search doc it falls back to for
  // any attribute the document does not carry.
  resource: FileMetaResource | null;
  searchDoc: Record<string, any> | null;
  // `types[0]` names the adopted FileDef ref; the resource's own
  // `meta.adoptsFrom` is the fallback.
  types: string[] | null;
  lastModified: number | null;
  resourceCreatedAt: number | null;
  // Both the resource's `meta.realmURL` and the prefix test that decides
  // whether the capture manifest applies to this URL.
  realmURL: string;
  captures: CaptureManifest | null;
}

export interface LinkTargetInstance {
  // The row's own spelling of its URL — a lookup may have addressed it by
  // `file_alias`, and the resource's local path is derived from this.
  canonicalURL: string;
  // The stored card resource, as `pristine_doc` holds it: relationships
  // carrying relative `links.self` and no `data`, which link expansion
  // resolves and rewrites.
  resource: CardResource;
  // Rides the prerendered_html channel and is joined into the side-loaded
  // resource's `meta`, so it is read here even though the formats are not.
  captures: CaptureManifest | null;
}

export interface IndexedInstance {
  type: 'instance';
  instance: CardResource;
  canonicalURL: string;
  lastModified: number | null;
  resourceCreatedAt: number;
  isolatedHtml: string | null;
  headHtml: string | null;
  embeddedHtml: { [refURL: string]: string } | null;
  fittedHtml: { [refURL: string]: string } | null;
  atomHtml: string | null;
  markdown: string | null;
  searchDoc: Record<string, any> | null;
  types: string[] | null;
  deps: string[] | null;
  // The row's declared-capture manifest (`prerendered_html.captures`)
  // — like the HTML columns, whatever rendering currently exists, which may
  // trail the index-data generation until the row's prerender pass lands.
  captures: CaptureManifest | null;
  generation: number;
  realmURL: string;
  indexedAt: number | null;
  // The content hash of the stored source `instance` was serialized from, as
  // the pass that indexed those bytes recorded it. The card+json GET serves it
  // as `meta.version`; a client sends it back as the base its next write is
  // computed against.
  //
  // Null when the row predates the stamp or its pass produced no fingerprint,
  // in which case the GET reports no version at all. Never substitute
  // `realm_file_meta.content_hash` for a null here: that column describes
  // whatever the file holds now rather than the bytes behind this row's
  // document, and it is empty for every file that reached disk outside the
  // realm's own write API.
  sourceContentHash: string | null;
  // The error the card's current render recorded on the prerendered_html
  // channel, while its index visit succeeded. The card's data is intact —
  // `instance` is what that visit read — and only its prerendered output is
  // affected: the HTML columns above hold the last-known-good rendering, or
  // nothing when no render ever succeeded. A consumer serving the card's data
  // reports this alongside it, and a consumer serving the prerendered output
  // treats the card as errored. Null when the render channel holds no current
  // error.
  renderError: RenderErrorSummary | null;
}

// An instance's row as its index visit left it, and nothing from its render.
// `error` is set when the visit itself failed, and `instance` otherwise.
export interface IndexedInstanceSource {
  // The row's own URL: the file the instance is stored in, which is what an
  // index visit of it is asked to visit.
  url: string;
  realmURL: string;
  generation: number;
  sourceContentHash: string | null;
  types: string[] | null;
  instance: CardResource | null;
  error: SerializedError | null;
  // Whether the latest visit failed for a reason that is not the card's: a
  // stale host shell or a gateway failure on a fetch the visit made (the
  // prerender server's verdicts), or a render that did not finish, timing out
  // or losing its prerender request (`transientRenderFailure`). The index keeps
  // such a failure off the row, so the row reads as healthy, and everything on
  // it, `instance` and `sourceContentHash` included, is what an earlier visit
  // recorded. The card's source may have changed since.
  failureWithheld: boolean;
}

interface InstanceError extends Partial<
  Omit<
    IndexedInstance,
    | 'type'
    | 'generation'
    | 'realmURL'
    | 'instance'
    | 'lastModified'
    | 'resourceCreatedAt'
  >
> {
  type: 'instance-error';
  error: SerializedError;
  generation: number;
  realmURL: string;
  instance: CardResource | null;
  lastModified: number | null;
  resourceCreatedAt: number | null;
}

export type InstanceOrError = IndexedInstance | InstanceError;

type GetEntryOptions = WIPOptions;
export type QueryOptions = WIPOptions & {
  includeErrors?: true;
  // Restrict the result set to this subset of URLs (SQL `i.url IN (...)`) —
  // instance rows by their `.json` file URL, file rows by their canonical URL.
  cardUrls?: string[];
  timings?: RequestTimings;
  // Run the data query first, and count the matches only when its page comes
  // back full. A page that comes back short holds the last match, so the
  // total is the page's offset plus its rows and needs no `COUNT(*)`. The
  // total is the same either way; a caller that expects few matches, such as
  // a host route's search, saves a statement, and one that fills its page
  // waits for the count after the data query rather than beside it.
  totalFromShortPage?: true;
  // The read scope the search's definition lookups share (see
  // `DefinitionReadScope`). A search without one makes its own, so a caller
  // sets this only to share the reads of several searches.
  definitionReadScope?: DefinitionReadScope;
};

// The part of a definition lookup the engine calls.
type EngineDefinitionLookup = Pick<DefinitionLookup, 'lookupDefinition'>;

// Selects which columns `search()` projects, and which error state keeps an
// instance row out. `dataOnly` projects the live serialization only
// (pristine_doc / error_doc) and checks an instance row's index channel alone
// (a file row always checks the effective state); `renderSet`
// projects each row's full rendering set (every per-format HTML column, JSONB
// maps whole) plus the live serialization on every row — the caller selects
// renderings from the set (the htmlQuery evaluation) — and uses the effective
// state: it keeps an errored row out or, under `includeErrors`, flags it.
export type SearchProjection = { kind: 'dataOnly' } | { kind: 'renderSet' };

export interface WIPOptions {
  // Read one index pass's staged rows — its `boxel_index_pending` rows, with
  // its own `prerendered_html_pending` rows joined — instead of the committed
  // index. Takes the pass's `Batch.stagingId`, so a read sees that pass's
  // uncommitted work and no other pass's.
  pendingStagingId?: string;
}

export interface QueryResultsMeta {
  // TODO SQLite doesn't let us use cursors in the classic sense so we need to
  // keep track of page size and index number
  page: {
    total: number;
  };
  facets?: FacetResult[];
  // The result set omits rows nobody counted, so `page.total` covers less than
  // the query asked about and is a floor rather than the match count. Two
  // things leave a result set that way: a realm the query fanned out to did not
  // answer, so the total sums only the realms that did; or the search failed as
  // a unit, so nothing was counted and the total describes an empty result set
  // rather than an empty match set. A consumer that reports a count must treat
  // the total as unknown while this is set — publishing it claims a number over
  // the very rows whose absence made it unknowable.
  incomplete?: boolean;
}

// A mapper for fields that can be sorted on but are not an attribute of a card
// SQL fragments consumed by `_search`'s ORDER BY, which runs with the
// boxel_index alias `i` in scope (and the joined prerendered_html `ph`).
// `cardURL` sorts on the primary-key `url`, which exists in both joined
// tables — qualify it to `i` so it is unambiguous. Callers outside the
// query engine (query.ts, search-entry.ts) use only the keys of this map.
// Full-text `matches` builds its tsvector from `markdown_search_text(markdown)`,
// an IMMUTABLE Postgres function (defined in the prerendered_html migration)
// that strips long base64-alphabet runs and caps length. Postgres caps a single
// tsvector at 1,048,575 bytes and throws SQLSTATE 54000 (`make_tsvector`) above
// it — which, for a plain GIN expression index, aborts the whole index build.
// Some instances carry multi-megabyte markdown (base64 image data embedded by
// image cards), so the raw column can't be indexed. prerendered_html's markdown
// GIN index is built on `to_tsvector('english', markdown_search_text(markdown))`,
// so the query predicate below must call the same function or the planner
// won't use it.
export const generalSortFields: Record<string, string> = {
  lastModified: 'i.last_modified',
  createdAt: 'i.resource_created_at',
  cardURL: 'i.url COLLATE "POSIX"',
};

// A synthetic sort key (not a column in `generalSortFields`): the full-text
// relevance score of a `matches` query, computed per query from the filter's
// match terms. The leading underscore follows the synthetic-key convention
// (`_isCardInstance`, `_isCardInstanceFile`) — it is derived, not a stored
// field. Recognized by the sort validators (`assertSortExpression`,
// `translateSort`) and handled specially by the order builders below; it never
// flows through `generalFieldSortColumn` (it has no static column). Sorting by
// it defaults to `desc` (best match first).
export const MATCH_RELEVANCE_SORT_KEY = '_matchRelevance';

// A relevance sort is recognized by its key alone. The score belongs to the
// query, not to any card type, so an `on` beside it anchors nothing and is
// ignored rather than sending the key down the card-field path, where it
// would resolve as a nonexistent field.
export function isMatchRelevanceSort(sort: { by: string }): boolean {
  return sort.by === MATCH_RELEVANCE_SORT_KEY;
}

export { isValidPrerenderedHtmlFormat };

// Whether a predicate sits under an even (`positive`) or odd (`negated`) number
// of enclosing `not` filters. The `@>` containment rewrite is only equivalent
// to `->>` extraction at positive polarity: on an absent path `->>` yields SQL
// NULL while `@>` yields FALSE, and `NOT NULL` vs `NOT FALSE` diverge.
type FilterPolarity = 'positive' | 'negated';

function flipPolarity(polarity: FilterPolarity): FilterPolarity {
  return polarity === 'positive' ? 'negated' : 'positive';
}

// Architectural guidance for this module — the two-pass compilation pipeline,
// the Postgres/SQLite dual-adapter constraints, the semantics of table-valued
// fan-out, and the parity contract with the client-side
// `instance-filter-matcher.ts` — lives in
// `.claude/skills/index-query-engine/SKILL.md`. Read it before changing how
// queries compile or adding a filter operator / synthetic search-doc key.
export class IndexQueryEngine {
  #dbAdapter: DBAdapter;
  #definitionLookup: EngineDefinitionLookup;
  #virtualNetwork: VirtualNetwork;

  constructor(
    dbAdapter: DBAdapter,
    definitionLookup: EngineDefinitionLookup,
    virtualNetwork: VirtualNetwork,
  ) {
    this.#dbAdapter = dbAdapter;
    this.#definitionLookup = definitionLookup;
    this.#virtualNetwork = virtualNetwork;
  }

  // This engine with every definition lookup reading through one read scope:
  // the one `opts` names, or a new one. A search compiles its filter for the
  // data query and again for the count, and each type and field the filter
  // names is a definition lookup, so without a scope every one of them reads
  // the realm's permissions and the module's cached definitions again.
  #inReadScope(opts: QueryOptions): IndexQueryEngine {
    let readScope = opts.definitionReadScope ?? new DefinitionReadScope();
    let definitionLookup = this.#definitionLookup;
    return new IndexQueryEngine(
      this.#dbAdapter,
      {
        lookupDefinition: (codeRef, lookupOpts) =>
          definitionLookup.lookupDefinition(codeRef, {
            ...lookupOpts,
            readScope,
          }),
      },
      this.#virtualNetwork,
    );
  }

  async #query(expression: Expression) {
    if (this.#dbAdapter.kind === 'pg' && !isCardMetaRoutingDisabled()) {
      let sql = await expressionToSql(this.#dbAdapter.kind, expression);
      let rewritten = tryRewriteSqlToCardMetaWithValues(sql.text, sql.values);
      let effectiveSql = rewritten ? rewritten.text : sql.text;
      let effectiveValues = rewritten
        ? (rewritten.values as PgPrimitive[])
        : sql.values;
      let t0 = performance.now();
      let rows = await this.#dbAdapter.execute(effectiveSql, {
        coerceTypes,
        bind: effectiveValues,
      });
      recordQueryPlanObservation({
        kind: /^\s*SELECT\s+COUNT\s*\(/i.test(effectiveSql)
          ? 'count'
          : 'search',
        sql: effectiveSql,
        durationMs: performance.now() - t0,
        rowCount: rows.length,
      });
      return rows;
    }
    return await query(this.#dbAdapter, expression, coerceTypes);
  }

  // Split the two phases so the search-timing line can attribute the SQL
  // stage. `makeExpression` resolves the filter tree to SQL — that resolution
  // runs a `getDefinition` card-definition lookup per type/field (a cache
  // read, or a module prerender on a miss), so it can dominate a search whose
  // actual row fetch is tiny. `#query` is the DB round-trip itself. The data
  // and count queries run concurrently, so these accumulate into the
  // parallel-sum `busy` bucket rather than the wall-clock stages.
  async #queryCards(query: CardExpression, timings?: RequestTimings) {
    let expression = timings
      ? await timings.busyTime('compile', () => this.makeExpression(query))
      : await this.makeExpression(query);
    return timings
      ? await timings.busyTime('sqlExec', () => this.#query(expression))
      : this.#query(expression);
  }

  // A card's row, read as its data: the instance its index visit read, or the
  // error that visit recorded. Only the index channel decides between the two.
  // A render failure leaves the data intact, so it comes back as the instance
  // with `renderError` set rather than as an `instance-error`.
  async getInstance(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<InstanceOrError | undefined> {
    let result = (await this.#query([
      `SELECT i.*, ${PRERENDERED_HTML_SELECTS}, ${RENDER_ERROR_SELECT}`,
      `FROM ${tableFromOpts(opts)} as i ${prerenderedJoin(opts)}
       WHERE`,
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param('instance')],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      ]),
    ] as Expression)) as unknown as IndexRowWithHtml[];
    return this.#rowToInstanceOrError(result[0], url, opts);
  }

  // Batch read of the link targets `loadLinks` side-loads, selecting what link
  // expansion actually consumes and nothing else.
  //
  // The wide `getInstance` shape is the wrong one here, and not merely
  // wasteful. Whichever entry point reaches link expansion — a search's
  // projected roots or a single card+json document's own — expansion puts
  // only the resource into `included[]`. Rendered output for any of these
  // URLs is served by the render-set projection, which joins
  // `prerendered_html` itself and never reaches this code. So no caller of
  // this read can have asked for prerendered HTML.
  //
  // A `SELECT i.*` costs more than those formats, though: it also drags
  // `deps` and `last_known_good_deps`, each holding a few hundred dependency
  // URLs, which together dwarf everything else on the row. Both stay far
  // larger than the document even if a scoped-CSS dep stops carrying its
  // stylesheet inline, since the row's cost there is the number of deps
  // rather than the width of any one.
  //
  // So the select names its columns rather than starring: what a star
  // quietly includes is the whole of the expense, and two of the columns it
  // includes are ones nothing on this path reads.
  //
  // Returns a map keyed by the LOOKUP URL (matching either `i.url` or
  // `i.file_alias`), matching rows on the same type/tombstone predicate
  // `getInstance` uses. A row that is absent, deleted, or whose index visit
  // failed is simply not in the map — which is what link expansion does with
  // one anyway: it leaves the relationship naming a target the document does
  // not carry. A target whose render failed is included: side-loading puts
  // only its data into `included[]`, and that data is intact.
  async getLinkTargetInstances(
    urls: URL[],
    opts?: GetEntryOptions,
  ): Promise<Map<string, LinkTargetInstance>> {
    let resultMap = new Map<string, LinkTargetInstance>();
    if (urls.length === 0) {
      return resultMap;
    }
    let lookupHrefs = [...new Set(urls.map((u) => u.href))];
    // Each chunk emits 2*N + 1 placeholders (url IN list + file_alias IN list
    // + i.type param). Cap at half the existing url-batch sizes used in
    // index-writer.ts (sqlite=900, pg=5000) so we stay well under both
    // adapter parameter limits.
    let chunkSize = this.#dbAdapter.kind === 'sqlite' ? 450 : 2500;
    for (let start = 0; start < lookupHrefs.length; start += chunkSize) {
      let chunk = lookupHrefs.slice(start, start + chunkSize);
      let chunkSet = new Set(chunk);
      let chunkParams = chunk.map((href) => [param(href)]);
      let rows = (await this.#query([
        // `ph.captures` is the join's only consumer: it is joined into the
        // side-loaded resource's `meta`.
        `SELECT i.url, i.file_alias, i.pristine_doc,
                ph.captures AS captures`,
        `FROM ${tableFromOpts(opts)} as i ${prerenderedJoin(opts)}
         WHERE`,
        ...every([
          any([
            ['i.url IN', ...addExplicitParens(separatedByCommas(chunkParams))],
            [
              'i.file_alias IN',
              ...addExplicitParens(separatedByCommas(chunkParams)),
            ],
          ]),
          ['i.type =', param('instance')],
          any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
          // An index error is excluded here rather than after the fact, as
          // the file leg of this same batch does: it keeps an errored
          // target's document off the wire too, which is this read's own
          // argument.
          [`NOT ${INDEX_HAS_ERROR}`],
        ]),
      ] as Expression)) as unknown as {
        url: string | null;
        file_alias: string | null;
        pristine_doc: CardResource | null;
        captures: CaptureManifest | null;
      }[];
      for (let row of rows) {
        if (!row.url) {
          continue;
        }
        // Every row here is live and unerrored, and such a row is required to
        // carry a document. One that does not is unrepresentable rather than
        // merely unavailable, so it is reported instead of dropped — a
        // dropped one is indistinguishable from a link whose target is
        // legitimately gone, and would silently cost the document a
        // relationship. This rejects the whole read, as the singular one does.
        if (!row.pristine_doc) {
          throw new Error(
            `bug: live index entry for ${row.url} with opts: ${stringify(
              opts,
            )} has no pristine_doc`,
          );
        }
        let target: LinkTargetInstance = {
          canonicalURL: row.url,
          resource: row.pristine_doc,
          captures: row.captures ?? null,
        };
        // A row may be addressable by its url or its file_alias.
        // Index the result under whichever lookup keys the caller asked about.
        if (chunkSet.has(row.url)) {
          resultMap.set(row.url, target);
        }
        if (row.file_alias && chunkSet.has(row.file_alias)) {
          resultMap.set(row.file_alias, target);
        }
      }
    }
    return resultMap;
  }

  // The live-instance row predicate, defined once: `getInstance`'s
  // url/file_alias match, instance type, and tombstone exclusion, plus the
  // effective error across both channels. The gates below serve prerendered
  // output, so a card whose render failed is not live to them even though
  // `getInstance` reads its data as an instance. Every liveness gate —
  // `hasLiveInstance`, `liveInstanceGeneration`, `liveInstanceCaptures` —
  // spreads this one fragment, so the DSL and `?name=` capture routes'
  // liveness semantics cannot silently split. (`findLiveInstanceGeneration` in media-cache.ts
  // is the realm-scoped raw-SQL twin, built from the same exported join
  // fragments.)
  #liveInstanceConditions(url: URL): Expression {
    return this.#liveRowConditions(url, 'instance');
  }

  // The same predicate over the URL's 'file' row — the file-flavored liveness
  // gate the `?name=` capture route falls back to when no instance
  // matches (a FileDef family's declared captures live on the file row).
  #liveRowConditions(url: URL, type: 'instance' | 'file'): Expression {
    return every([
      any([
        [`i.url =`, param(url.href)],
        [`i.file_alias =`, param(url.href)],
      ]),
      ['i.type =', param(type)],
      any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      [`NOT ${effectiveHasError()}`],
    ]) as Expression;
  }

  // Existence probe with the live-instance predicate, without hydrating the
  // row. `getInstance` selects every wide column in the index (prerendered
  // HTML, pristine/search docs), so callers that gate on liveness alone —
  // the capture route runs this on every request, 304 revalidations
  // included — must not pay for a hydration they discard.
  async hasLiveInstance(url: URL, opts?: GetEntryOptions): Promise<boolean> {
    let rows = (await this.#query([
      'SELECT 1',
      `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(opts)}`,
      'WHERE',
      ...this.#liveInstanceConditions(url),
      'LIMIT 1',
    ] as Expression)) as unknown as { 1: number }[];
    return rows.length > 0;
  }

  // The index generation of a live instance, or undefined when none matches —
  // the generation companion to `hasLiveInstance`, selecting the one column
  // the capture cache key needs, still without hydrating the row. Used
  // where the caller needs both the liveness gate and the generation, so the
  // two collapse into a single narrow read.
  async liveInstanceGeneration(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<number | undefined> {
    let rows = (await this.#query([
      'SELECT i.generation',
      `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(opts)}`,
      'WHERE',
      ...this.#liveInstanceConditions(url),
      'LIMIT 1',
    ] as Expression)) as unknown as { generation: number }[];
    return rows.length > 0 ? Number(rows[0].generation) : undefined;
  }

  // The dependencies the instance's HTML renders read
  // (`prerendered_html.deps`). They can name modules its index visit never
  // loaded, such as a rendered link the search doc doesn't follow, which
  // `getInstance`'s `deps` (the index visit's) leave out. Empty when the
  // instance has no HTML row yet.
  async getInstanceRenderDeps(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<string[]> {
    let rows = (await this.#query([
      'SELECT ph.deps AS deps',
      `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(opts)}`,
      'WHERE',
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param('instance')],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      ]),
      'LIMIT 1',
    ] as Expression)) as unknown as { deps: string[] | null }[];
    return rows[0]?.deps ?? [];
  }

  // An instance's row from `boxel_index` alone, with no `prerendered_html`
  // join: what its index visit read and recorded, and whether that visit
  // failed. A render error is not reflected, so a card whose rendering failed
  // still reads as the instance its source says it is. For a reader that
  // needs the card's data and adoption chain, and none of its rendering.
  async getInstanceSource(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<IndexedInstanceSource | undefined> {
    let rows = (await this.#query([
      `SELECT ${INSTANCE_SOURCE_COLUMNS}`,
      `FROM ${tableFromOpts(opts)} AS i`,
      'WHERE',
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param('instance')],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      ]),
      'LIMIT 1',
    ] as Expression)) as unknown as InstanceSourceRow[];
    let row = rows[0];
    return row ? instanceSourceFromRow(row) : undefined;
  }

  // Every live instance row in the realm whose adoption chain carries
  // `typeKey`, read as `getInstanceSource` reads one, in URL order. The key is
  // matched as given, the way a reader that checks the chain for one key (the
  // automation declaration reader, say) matches it, so a row listed here is
  // one that reader accepts by type. A row whose visit failed keeps the chain
  // its last good visit recorded.
  async getInstanceSourcesOfType(
    realmURL: URL,
    typeKey: string,
    opts?: GetEntryOptions,
  ): Promise<IndexedInstanceSource[]> {
    let rows = (await this.#query([
      `SELECT ${INSTANCE_SOURCE_COLUMNS}`,
      `FROM ${tableFromOpts(opts)} AS i`,
      'WHERE',
      ...every([
        ['i.realm_url =', param(realmURL.href)],
        ['i.type =', param('instance')],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
        [typesContains(typeKey)],
      ]),
      'ORDER BY i.url',
    ] as Expression)) as unknown as InstanceSourceRow[];
    return rows.map(instanceSourceFromRow);
  }

  // The declared-capture manifest of a live instance — the `?name=`
  // serving route's addressing read: the shared live-instance predicate (so
  // a name resolves exactly when a DSL capture of the same instance would).
  // `undefined` means no live instance matches; a live row comes back with
  // its canonical `url` (the lookup also matches `file_alias`, and the
  // MediaCache ledger is keyed off the row's own spelling, never the
  // request's) and a `manifest` that is null when nothing has been captured.
  async liveInstanceCaptures(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<{ url: string; manifest: CaptureManifest | null } | undefined> {
    return await this.#liveRowCaptures(url, 'instance', opts);
  }

  // The file-row twin of `liveInstanceCaptures`: the declared-capture
  // manifest of a live 'file' row. The `?name=` serving route falls back to
  // this when the addressed path resolves to no live instance — a FileDef
  // family's declared captures are persisted on the file rendering's row.
  async liveFileCaptures(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<{ url: string; manifest: CaptureManifest | null } | undefined> {
    return await this.#liveRowCaptures(url, 'file', opts);
  }

  async #liveRowCaptures(
    url: URL,
    type: 'instance' | 'file',
    opts?: GetEntryOptions,
  ): Promise<{ url: string; manifest: CaptureManifest | null } | undefined> {
    let rows = (await this.#query([
      'SELECT i.url AS url, ph.captures AS captures',
      `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(opts)}`,
      'WHERE',
      ...this.#liveRowConditions(url, type),
      'LIMIT 1',
    ] as Expression)) as unknown as {
      url: string;
      captures: CaptureManifest | null;
    }[];
    if (rows.length === 0) {
      return undefined;
    }
    return { url: rows[0].url, manifest: rows[0].captures ?? null };
  }

  // Shared row → InstanceOrError mapping for getInstance.
  // `lookupURL` is used only for error context and is optional in the batch path.
  #rowToInstanceOrError(
    maybeResult: IndexRowWithHtml | undefined,
    lookupURL: URL | undefined,
    opts?: GetEntryOptions,
  ): InstanceOrError | undefined {
    if (!maybeResult) {
      return undefined;
    }
    if (maybeResult.is_deleted) {
      return undefined;
    }
    let {
      url: canonicalURL,
      pristine_doc: instance,
      isolated_html: isolatedHtml,
      head_html: headHtml,
      atom_html: atomHtml,
      embedded_html: embeddedHtml,
      fitted_html: fittedHtml,
      markdown,
      search_doc: searchDoc,
      captures,
      generation,
      realm_url: realmURL,
      indexed_at: indexedAt,
      last_modified: lastModified,
      resource_created_at: resourceCreatedAt,
      types,
      deps,
      source_content_hash: sourceContentHash,
    } = maybeResult;
    let baseResult = {
      canonicalURL,
      realmURL,
      instance,
      sourceContentHash: sourceContentHash ?? null,
      isolatedHtml,
      headHtml,
      embeddedHtml,
      fittedHtml,
      atomHtml,
      markdown,
      searchDoc,
      captures: (captures as CaptureManifest | null) ?? null,
      types,
      indexedAt: indexedAt != null ? parseInt(indexedAt) : null,
      deps,
      lastModified: lastModified != null ? parseInt(lastModified) : null,
      resourceCreatedAt:
        resourceCreatedAt != null ? parseInt(resourceCreatedAt) : null,
      generation,
    };

    if (maybeResult.has_error) {
      return {
        ...baseResult,
        type: 'instance-error',
        error: maybeResult.error_doc!,
      };
    }
    let instanceEntry = assertIndexEntry(maybeResult);
    if (!instance) {
      throw new Error(
        `bug: index entry for ${
          lookupURL?.href ?? canonicalURL
        } with opts: ${stringify(
          opts,
        )} has neither an error_doc nor a pristine_doc`,
      );
    }
    return {
      ...baseResult,
      type: 'instance',
      instance,
      renderError: maybeResult.render_error_doc
        ? renderErrorSummary(maybeResult.render_error_doc)
        : null,
      lastModified:
        instanceEntry.last_modified != null
          ? parseInt(instanceEntry.last_modified)
          : null,
      resourceCreatedAt: parseInt(instanceEntry.resource_created_at),
    };
  }

  async getFile(
    url: URL,
    opts?: GetEntryOptions,
  ): Promise<IndexedFile | undefined> {
    let result = (await this.#query([
      `SELECT i.*, ${PRERENDERED_HTML_SELECTS}, ${EFFECTIVE_ERROR_SELECTS}`,
      `FROM ${tableFromOpts(opts)} as i ${prerenderedJoin(opts)}
       WHERE`,
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param('file')],
        [`NOT ${effectiveHasError()}`],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      ]),
    ] as Expression)) as unknown as IndexRowWithHtml[];
    return this.#rowToIndexedFile(result[0]);
  }

  // Batch read of the file-meta link targets `loadLinks` side-loads — the
  // file leg of the same batch `getLinkTargetInstances` serves, narrow for the
  // same reason. A side-loaded file's resource is assembled from its stored
  // document, its search doc and its timestamps; the formats, the icon, the
  // display names and the dependency graph are all fetched and discarded by a
  // star select, and `deps` is the widest column on the row.
  //
  // Keys are the LOOKUP URLs the caller passed in (matching either `i.url` or
  // `i.file_alias`). As on the instance leg, only an index error keeps a file
  // out: a file whose render failed still has the data side-loading reads.
  async getLinkTargetFiles(
    urls: URL[],
    opts?: GetEntryOptions,
  ): Promise<Map<string, LinkTargetFile>> {
    let resultMap = new Map<string, LinkTargetFile>();
    if (urls.length === 0) {
      return resultMap;
    }
    let lookupHrefs = [...new Set(urls.map((u) => u.href))];
    // Same chunking discipline as getLinkTargetInstances — keeps placeholder count
    // safely below the sqlite/pg parameter limits.
    let chunkSize = this.#dbAdapter.kind === 'sqlite' ? 450 : 2500;
    for (let start = 0; start < lookupHrefs.length; start += chunkSize) {
      let chunk = lookupHrefs.slice(start, start + chunkSize);
      let chunkSet = new Set(chunk);
      let chunkParams = chunk.map((href) => [param(href)]);
      let rows = (await this.#query([
        // `ph.captures` is the join's only consumer: it is joined into the
        // side-loaded resource's `meta`.
        `SELECT i.url, i.file_alias, i.pristine_doc, i.search_doc, i.types,
                i.last_modified, i.resource_created_at, i.realm_url,
                ph.captures AS captures`,
        `FROM ${tableFromOpts(opts)} as i ${prerenderedJoin(opts)}
         WHERE`,
        ...every([
          any([
            ['i.url IN', ...addExplicitParens(separatedByCommas(chunkParams))],
            [
              'i.file_alias IN',
              ...addExplicitParens(separatedByCommas(chunkParams)),
            ],
          ]),
          ['i.type =', param('file')],
          [`NOT ${INDEX_HAS_ERROR}`],
          any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
        ]),
      ] as Expression)) as unknown as {
        url: string | null;
        file_alias: string | null;
        pristine_doc: FileMetaResource | null;
        search_doc: Record<string, any> | null;
        types: string[] | null;
        last_modified: string | number | null;
        resource_created_at: string | number | null;
        realm_url: string | null;
        captures: CaptureManifest | null;
      }[];
      for (let row of rows) {
        if (!row.url) {
          continue;
        }
        // Postgres hands back a bigint column as a string; SQLite as a number.
        let toEpoch = (v: string | number | null) =>
          typeof v === 'string' ? parseInt(v) : (v ?? null);
        let mapped: LinkTargetFile = {
          canonicalURL: row.url,
          resource: row.pristine_doc ?? null,
          searchDoc: row.search_doc ?? null,
          types: row.types ?? null,
          lastModified: toEpoch(row.last_modified),
          resourceCreatedAt: toEpoch(row.resource_created_at),
          realmURL: row.realm_url ?? '',
          captures: row.captures ?? null,
        };
        if (chunkSet.has(row.url)) {
          resultMap.set(row.url, mapped);
        }
        if (row.file_alias && chunkSet.has(row.file_alias)) {
          resultMap.set(row.file_alias, mapped);
        }
      }
    }
    return resultMap;
  }

  #rowToIndexedFile(
    maybeResult: IndexRowWithHtml | undefined,
  ): IndexedFile | undefined {
    if (!maybeResult) {
      return undefined;
    }
    if (maybeResult.is_deleted) {
      return undefined;
    }
    let {
      url: canonicalURL,
      pristine_doc: resource,
      search_doc: searchDoc,
      isolated_html: isolatedHtml,
      head_html: headHtml,
      embedded_html: embeddedHtml,
      fitted_html: fittedHtml,
      atom_html: atomHtml,
      icon_html: iconHtml,
      markdown,
      captures,
      generation,
      realm_url: realmURL,
      indexed_at: indexedAt,
      last_modified: lastModified,
      resource_created_at: resourceCreatedAt,
      deps,
      types,
      display_names: displayNames,
    } = maybeResult;
    generation =
      typeof generation === 'string' ? parseInt(generation) : (generation ?? 0);
    return {
      type: 'file',
      canonicalURL,
      searchDoc,
      resource: (resource as FileMetaResource | null) ?? null,
      types,
      displayNames,
      deps,
      isolatedHtml,
      headHtml,
      embeddedHtml,
      fittedHtml,
      atomHtml,
      iconHtml: iconHtml ?? null,
      markdown,
      captures: (captures as CaptureManifest | null) ?? null,
      lastModified: lastModified != null ? parseInt(lastModified) : null,
      resourceCreatedAt:
        resourceCreatedAt != null ? parseInt(resourceCreatedAt) : null,
      generation,
      realmURL,
      indexedAt: indexedAt != null ? parseInt(indexedAt) : null,
    };
  }

  async hasFileType(
    realmURL: URL,
    ref: CodeRef,
    opts?: GetEntryOptions,
  ): Promise<boolean> {
    if (!isResolvedCodeRef(ref)) {
      return false;
    }
    let typeKeys = await this.typeKeysFor(ref);
    let rows = (await this.#query([
      'SELECT 1',
      `FROM ${tableFromOpts(opts)} AS i`,
      'WHERE',
      ...every([
        ['i.realm_url =', param(realmURL.href)],
        ['i.type =', param('file')],
        any(typeKeys.map((typeKey) => [typesContains(typeKey)])),
      ]),
      'LIMIT 1',
    ] as Expression)) as unknown as { 1: number }[];
    return rows.length > 0;
  }

  async hasInstanceType(
    realmURL: URL,
    ref: CodeRef,
    opts?: GetEntryOptions,
  ): Promise<boolean> {
    if (!isResolvedCodeRef(ref)) {
      return false;
    }
    let typeKeys = await this.typeKeysFor(ref);
    let rows = (await this.#query([
      'SELECT 1',
      `FROM ${tableFromOpts(opts)} AS i`,
      'WHERE',
      ...every([
        ['i.realm_url =', param(realmURL.href)],
        ['i.type =', param('instance')],
        any(typeKeys.map((typeKey) => [typesContains(typeKey)])),
      ]),
      'LIMIT 1',
    ] as Expression)) as unknown as { 1: number }[];
    return rows.length > 0;
  }

  // The types a realm holds cards of that descend from `ref`: the first entry
  // of the adoption chain of every live instance row whose chain carries one
  // of the ref's keys, once each. A row of the ref's own type contributes its
  // own key. Rows whose visit failed count too, since a search that includes
  // errors can return them.
  async instanceTypesUnder(
    realmURL: URL,
    ref: ResolvedCodeRef,
  ): Promise<string[]> {
    let typeKeys = await this.typeKeysFor(ref);
    let rows = (await this.#query([
      'SELECT DISTINCT',
      dbExpression({
        pg: `i.types->>0`,
        sqlite: `json_extract(i.types, '$[0]')`,
      }),
      'AS type_key',
      'FROM boxel_index AS i',
      'WHERE',
      ...every([
        ['i.realm_url =', param(realmURL.href)],
        ['i.type =', param('instance')],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
        any(typeKeys.map((typeKey) => [typesContains(typeKey)])),
      ]),
    ] as Expression)) as unknown as { type_key: string | null }[];
    return rows
      .map(({ type_key }) => type_key)
      .filter((key): key is string => typeof key === 'string')
      .sort();
  }

  private async getDefinition(codeRef: CodeRef): Promise<Definition> {
    if (!isResolvedCodeRef(codeRef)) {
      throw new Error(
        `Your filter refers to a nonexistent type: ${stringify(codeRef)}`,
      );
    }
    return await this.#definitionLookup.lookupDefinition(codeRef);
  }

  // we pass the loader in so there is no ambiguity which loader to use as this
  // client may be serving a live index or a WIP index that is being built up
  // which could have conflicting loaders. It is up to the caller to provide the
  // loader that we should be using.
  private async _search(
    realmURL: URL,
    rawQuery: Query,
    opts: QueryOptions,
    selectClauseExpression: CardExpression,
    entryType: 'instance' | 'file' | 'all' = 'instance',
    // Which error state keeps an instance row out. A search that reads only
    // the card's data asks the index channel alone (`'index'`), since a render
    // failure leaves the data intact. A search that reads the prerendered
    // output asks the effective state.
    instanceErrorState: 'index' | 'effective' = 'effective',
    // When set, the grouped projection is wrapped in an outer select so a
    // conditional live `pristine_doc` can reference the computed `html` column
    // once (see `search()`'s render branch). The inner projection must alias
    // its raw live serialization as `pristine_doc_fallback` and its HTML as
    // `html`.
    conditionalLiveDoc = false,
    skipCount = false,
  ): Promise<{
    meta: QueryResultsMeta;
    results: Partial<IndexRowWithHtml>[];
  }> {
    try {
      // Collect field paths referenced strictly as `near` vector inputs per
      // `let` binding (`near: "$x.embedding"` or `near: { vector: "$x.a.b" }`)
      // so single-row Postgres `one: true` bindings can pass an unforgeable
      // in-SQL `LetVectorRef` without bouncing floats through Node.
      let nearLetFieldPathsByBinding = new Map<string, Set<string>>();
      let nonNearLetFieldPathsByBinding = new Map<string, Set<string>>();
      if (rawQuery.let) {
        let scanLetRefs = (node: unknown, inNear = false): void => {
          if (typeof node === 'string' && node.startsWith('$')) {
            let dot = node.indexOf('.');
            if (dot > 1) {
              let head = node.slice(0, dot);
              let fp = node.slice(dot + 1);
              let targetMap = inNear
                ? nearLetFieldPathsByBinding
                : nonNearLetFieldPathsByBinding;
              let set = targetMap.get(head);
              if (!set) {
                set = new Set<string>();
                targetMap.set(head, set);
              }
              set.add(fp);
            }
            return;
          }
          if (Array.isArray(node)) {
            for (let item of node) scanLetRefs(item, inNear);
            return;
          }
          if (node && typeof node === 'object') {
            for (let [k, v] of Object.entries(
              node as Record<string, unknown>,
            )) {
              scanLetRefs(v, inNear || k === 'near');
            }
          }
        };
        scanLetRefs(rawQuery.filter);
        scanLetRefs(rawQuery.sort);
      }

      let setNestedIfNull = (
        doc: Record<string, unknown>,
        dottedPath: string,
        val: unknown,
      ): void => {
        let segs = dottedPath.split('.').filter(Boolean);
        if (
          segs.length === 0 ||
          segs.some(
            (s) =>
              s === '__proto__' || s === 'constructor' || s === 'prototype',
          )
        ) {
          return;
        }
        let cur: Record<string, unknown> = doc;
        for (let i = 0; i < segs.length - 1; i++) {
          let seg = segs[i];
          let next = cur[seg];
          if (next == null) {
            let fresh: Record<string, unknown> = {};
            cur[seg] = fresh;
            cur = fresh;
          } else if (typeof next === 'object' && !Array.isArray(next)) {
            let copy = { ...(next as Record<string, unknown>) };
            cur[seg] = copy;
            cur = copy;
          } else {
            return;
          }
        }
        let leaf = segs[segs.length - 1];
        if (cur[leaf] == null) {
          cur[leaf] = val;
        }
      };

      let resolvedQuery = rawQuery.let
        ? await resolveLetBindings(
            rawQuery,
            async (bindingQuery, bindingName) => {
              let bq = bindingQuery as Query & {
                log?: string;
                logs?: string[] | { under: string };
              };
              if (bq.log !== undefined || bq.logs !== undefined) {
                if (this.#dbAdapter.kind !== 'pg') {
                  return await executeLogLetBindingSqlite(
                    this.#dbAdapter,
                    realmURL,
                    bq,
                  );
                }
                return await executeLogLetBindingPostgres(
                  this.#dbAdapter,
                  realmURL,
                  bq,
                );
              }
              let sub = await this._search(
                realmURL,
                bindingQuery,
                opts,
                ['SELECT i.url AS url, ANY_VALUE(i.search_doc) AS search_doc'],
                entryType,
                'index',
                false,
                true,
              );
              let rows = sub.results as Array<{
                url: string;
                search_doc?: Record<string, unknown>;
              }>;
              let isOneBinding = Boolean(
                bindingName && rawQuery.let?.[bindingName]?.one === true,
              );
              if (rows.length === 1 && isOneBinding) {
                let first = rows[0];
                let nearPaths = bindingName
                  ? nearLetFieldPathsByBinding.get(bindingName)
                  : undefined;
                let nonNearPaths = bindingName
                  ? nonNearLetFieldPathsByBinding.get(bindingName)
                  : undefined;
                let inlineOnlyPaths = nearPaths
                  ? [...nearPaths].filter((fp) => !nonNearPaths?.has(fp))
                  : [];
                if (inlineOnlyPaths.length > 0 && !nonNearPaths?.size) {
                  let mergedDoc: Record<string, unknown> = {
                    ...(first.search_doc ?? {}),
                  };
                  for (let fp of inlineOnlyPaths) {
                    // Stripped vector fields appear as `null` (or absent) in
                    // `search_doc` while their actual vector lives in
                    // `card_embeddings`; bind an unforgeable `LetVectorRef`.
                    setNestedIfNull(
                      mergedDoc,
                      fp,
                      createLetVectorRef({
                        realmUrl: realmURL.href,
                        url: first.url,
                        fieldPath: fp,
                      }),
                    );
                  }
                  first.search_doc = mergedDoc;
                } else {
                  let embRows = (await this.#dbAdapter.execute(
                    `SELECT field_path, vec FROM card_embeddings WHERE realm_url = $1 AND url = $2 AND type = 'instance'`,
                    { bind: [realmURL.href, first.url] },
                  )) as Array<{ field_path: string; vec: number[] }>;
                  if (embRows.length > 0) {
                    let mergedDoc: Record<string, unknown> = {
                      ...(first.search_doc ?? {}),
                    };
                    for (let er of embRows) {
                      if (er.field_path && !er.field_path.includes('[')) {
                        setNestedIfNull(mergedDoc, er.field_path, er.vec);
                      }
                    }
                    first.search_doc = mergedDoc;
                  }
                }
              }
              return rows;
            },
          )
        : rawQuery;
      let { filter, sort, page, facets } = resolvedQuery;
      let conditions: CardExpression[] = [
        ['i.realm_url = ', param(realmURL.href)],
        this.#dbAdapter.kind === 'pg'
          ? ['i.is_deleted IS NOT TRUE']
          : ['i.is_deleted = FALSE OR i.is_deleted IS NULL'],
      ];

      // "not errored" spans both error channels (index + current render error),
      // matching the single-kind branches below — so a file row with a current
      // render error is excluded from the mixed scope too. An instance row in
      // a data-only search checks the index channel alone.
      //
      // On Postgres, express the render-error exclusion directly as a
      // `NOT EXISTS` anti-join against `prerendered_html_errored_idx` (instead
      // of referencing an outer `LEFT JOIN prerendered_html AS ph`). This keeps
      // `WHERE` self-contained so `count`, `facets`, `card_meta`, and late-
      // materialized plans never drag an outer `prerendered_html` join.
      let notErrored: CardExpression =
        this.#dbAdapter.kind === 'pg' && opts.pendingStagingId === undefined
          ? [
              `(NOT ${INDEX_HAS_ERROR} AND NOT EXISTS (SELECT 1 FROM ${prerenderedTableFromOpts(opts)} AS ph_err WHERE ph_err.realm_url = i.realm_url AND ph_err.url = i.url AND ph_err.type = i.type AND ph_err.error_doc IS NOT NULL AND ph_err.generation >= i.generation AND NOT ${ungatedRenderErrorSQL('ph_err')}))`,
            ]
          : [`NOT ${effectiveHasError()}`];
      let instanceNotErrored: CardExpression =
        instanceErrorState === 'index'
          ? [`NOT ${INDEX_HAS_ERROR}`]
          : notErrored;
      if (entryType === 'all') {
        // Mixed scope. Instance rows follow `includeErrors` (their error
        // markup is rendered through the html branch); file rows are only
        // ever surfaced in a healthy state, so they always require
        // `has_error` false regardless of `includeErrors`.
        let instanceBranch: CardExpression = opts.includeErrors
          ? ['i.type =', param('instance')]
          : every([['i.type =', param('instance')], instanceNotErrored]);
        let fileBranch = every([['i.type =', param('file')], notErrored]);
        conditions.push(any([instanceBranch, fileBranch]));
      } else if (opts.includeErrors) {
        conditions.push(['i.type =', param(entryType)]);
      } else {
        conditions.push(
          every([
            ['i.type =', param(entryType)],
            entryType === 'instance' ? instanceNotErrored : notErrored,
          ]),
        );
      }

      // A card-instance `.json` is dual-indexed: an `instance` row and a
      // `file` row sharing the same `i.url`, distinguished only by `i.type`.
      // `GROUP BY i.url, i.type` (below) keeps them as two distinct rows so a
      // mixed query surfaces both; a consumer that wants to dedup the `file`
      // row filters on the `_isCardInstanceFile` search-doc key (stamped only on
      // that row) — e.g. `eq: { _isCardInstanceFile: false }` keeps cards + plain
      // files and drops the card `.json`.

      if (opts.cardUrls && opts.cardUrls.length > 0) {
        // Restrict to this URL subset. Instance rows key on their `.json` file
        // URL; file rows on their canonical file URL — the same `i.url` column,
        // so the filter applies to both projections (the single-instance
        // card+html / file-meta+html GET sources one entry this way).
        conditions.push([
          'i.url IN',
          ...addExplicitParens(
            separatedByCommas(opts.cardUrls.map((url) => [param(url)])),
          ),
        ]);
      }

      // A search that keeps a card whose render alone failed, for its data,
      // must not match that card's markdown: the failed render left the last
      // good one on its row, which no longer describes the card. A data-only
      // search that includes errors (the archived-realm probe standing in for
      // a search of renderings) matches as a search of renderings does.
      let skipRenderErrorsInMatches =
        instanceErrorState === 'index' && !opts.includeErrors;
      if (filter) {
        conditions.push(
          this.filterCondition(
            filter,
            baseCardRef,
            'positive',
            realmURL,
            skipRenderErrorsInMatches,
            Boolean(opts.pendingStagingId),
          ),
        );
      }

      let everyCondition = every(conditions);
      let limitClause = page ? [pageLimitClause(page)] : [];

      // Full-text relevance is opt-in: computed only when the caller sorts by
      // `_matchRelevance`, so every existing `matches` caller pays nothing. When
      // present it rides the projection as an aggregated, aliased column that the
      // ORDER BY (below) references — see `matchRelevanceExpression`.
      let sortsByMatchRelevance = (sort ?? []).some(
        (s) => 'by' in s && isMatchRelevanceSort(s),
      );
      let relevanceColumn: CardExpression = [];
      if (sortsByMatchRelevance) {
        // `assertQuery` already rejects this on the wire surfaces (as an
        // HTTP 400); this re-check is the backstop for callers that reach the
        // engine directly.
        let matches = collectPositiveMatchTerms(filter);
        if (matches.length === 0) {
          throw new InvalidQueryError(
            `sort by "${MATCH_RELEVANCE_SORT_KEY}" requires at least one positive \`matches\` filter`,
          );
        }
        relevanceColumn = [
          ',',
          ...this.matchRelevanceExpression(matches, skipRenderErrorsInMatches),
        ];
      }

      let isCappedRequest = page?.total === 'capped';
      let runFacets = async (): Promise<FacetResult[] | undefined> => {
        if (!facets?.length) {
          return undefined;
        }
        let fromWhereExpr = await this.makeExpression([
          `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(
            opts,
          )} ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
        ]);
        if (this.#dbAdapter.kind === 'sqlite') {
          let sql = await expressionToSql('sqlite', fromWhereExpr);
          return await executeFacetsSqlite(
            this.#dbAdapter,
            facets,
            sql.text,
            sql.values,
          );
        }
        let sql = await expressionToSql('pg', fromWhereExpr);
        return await executeFacetsPostgres(
          this.#dbAdapter,
          facets,
          sql.text,
          sql.values,
          realmURL.href,
          resolvedQuery.filter,
          Boolean(opts.includeErrors),
          instanceErrorState,
          Boolean(opts.cardUrls?.length),
          entryType,
        );
      };

      if (
        this.#dbAdapter.kind === 'pg' &&
        isAlgebraicPlanQuery(resolvedQuery)
      ) {
        let whereCheck = await expressionToSql(
          'pg',
          await this.makeExpression(['WHERE', ...everyCondition]),
        );
        let needsPhInWhere = /\bph\./.test(whereCheck.text);
        let fromWhereExpr = await this.makeExpression([
          `FROM ${tableFromOpts(opts)} AS i ${needsPhInWhere ? prerenderedJoin(opts) : ''} ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
        ]);
        let sql = await expressionToSql('pg', fromWhereExpr);
        let [planRes, facetResults] = await Promise.all([
          executeAlgebraicPlanPostgres(
            this.#dbAdapter,
            `m.url, m.type, m.has_error, m.pristine_doc, m.error_doc, m.generation, m.search_doc, m.types, m.last_modified, m.resource_created_at, ${PRERENDERED_HTML_SELECTS}`,
            sql.text,
            sql.values,
            resolvedQuery,
            prerenderedTableFromOpts(opts),
            realmURL.href,
            Boolean(opts.includeErrors),
            tableFromOpts(opts),
            instanceErrorState,
            Boolean(opts.cardUrls?.length),
            entryType,
          ),
          runFacets(),
        ]);
        let isCapped = isCappedRequest && planRes.total > CAPPED_TOTAL_LIMIT;
        let total = isCapped ? CAPPED_TOTAL_LIMIT : planRes.total;
        return {
          results: planRes.rows,
          meta: {
            page: { total, ...(isCapped ? { isCapped: true } : {}) },
            ...(facetResults ? { facets: facetResults } : {}),
          },
        };
      }

      // Narrow Top-N late materialization (`card_meta` + `boxel_index_values`).
      // For standard paginated Postgres searches whose filter rewrites to `card_meta`
      // or lowers into a `boxel_index_values` Index-Only CTE, and whose sort is
      // default, native `card_meta`, or a single `boxel_index_values` scalar field,
      // pick the winning page + exact `COUNT(*) OVER ()` from the narrow indexes
      // and PK-join `boxel_index` / `prerendered_html` only for winning rows.
      let cachedFacetsPromise: Promise<FacetResult[] | undefined> | undefined;
      let runFacetsOnce = () => (cachedFacetsPromise ??= runFacets());
      if (
        this.#dbAdapter.kind === 'pg' &&
        !skipCount &&
        opts.pendingStagingId === undefined &&
        relevanceColumn.length === 0 &&
        page?.size !== undefined &&
        selectClauseExpression.length === 1 &&
        typeof selectClauseExpression[0] === 'string'
      ) {
        let fromWhereExpr = await this.makeExpression([
          `FROM ${tableFromOpts(opts)} AS i ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
        ]);
        let fromWhereSql = await expressionToSql('pg', fromWhereExpr);
        let [narrowRes, narrowFacets] = await Promise.all([
          tryExecuteNarrowSearchPostgres({
            dbAdapter: this.#dbAdapter,
            coerceTypes,
            selectSql: selectClauseExpression[0],
            fromAndWhereSql: fromWhereSql.text,
            baseValues: fromWhereSql.values,
            sort,
            filter: entryType !== 'file' ? filter : undefined,
            entryType,
            includeErrors: Boolean(opts.includeErrors),
            instanceErrorState,
            hasCardUrls: Boolean(opts.cardUrls?.length),
            conditionalLiveDoc,
            pageSize: page.size,
            pageNumber: page.number ?? 0,
            realmUrl: realmURL.href,
            sourceTable: tableFromOpts(opts),
            prerenderedTable: prerenderedTableFromOpts(opts),
            isCappedRequest,
            cappedTotalLimit: CAPPED_TOTAL_LIMIT,
          }),
          runFacetsOnce(),
        ]);
        if (narrowRes) {
          let isCapped =
            isCappedRequest && narrowRes.total > CAPPED_TOTAL_LIMIT;
          let total = isCapped ? CAPPED_TOTAL_LIMIT : narrowRes.total;
          return {
            results: narrowRes.rows,
            meta: {
              page: { total, ...(isCapped ? { isCapped: true } : {}) },
              ...(narrowFacets ? { facets: narrowFacets } : {}),
            },
          };
        }
      }

      // On Postgres, fuse `total` into the main search query via
      // `COUNT(*) OVER ()` so we never scan `boxel_index` twice for the same
      // WHERE clause. Skip fusion for capped requests (which short-circuit
      // counting at `CAPPED_TOTAL_LIMIT + 1`), `skipCount`, `totalFromShortPage`,
      // or zero-size pages (`page.size === 0`).
      let fuseCountInPg =
        this.#dbAdapter.kind === 'pg' &&
        !skipCount &&
        !opts.totalFromShortPage &&
        !isCappedRequest &&
        (page?.size === undefined || page.size > 0);
      let fusedCountCol: CardExpression = fuseCountInPg
        ? [', COUNT(*) OVER ()::int AS _boxel_total']
        : [];

      let query: CardExpression;
      if (conditionalLiveDoc) {
        // Outer-wrap the grouped projection so the conditional `pristine_doc`
        // references the already-computed `html` column rather than recomputing
        // the HTML expression. Sort keys are exposed by the inner query and the
        // outer ORDER BY applies them (plus the `url` tiebreaker), so ordering
        // and paging match the unwrapped path.
        let { innerSortColumns, outerOrderBy } =
          this.#wrappedOrderExpression(sort);
        query = [
          'SELECT sub.*,',
          'CASE WHEN sub.html IS NULL THEN sub.pristine_doc_fallback END as pristine_doc',
          ...fusedCountCol,
          'FROM (',
          ...selectClauseExpression,
          ...relevanceColumn,
          ...innerSortColumns,
          `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(
            opts,
          )} ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
          'GROUP BY i.url, i.type',
          ') AS sub',
          ...outerOrderBy,
          ...limitClause,
        ];
      } else {
        query = [
          ...selectClauseExpression,
          ...relevanceColumn,
          ...fusedCountCol,
          `FROM ${tableFromOpts(opts)} AS i ${prerenderedJoin(
            opts,
          )} ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
          'GROUP BY i.url, i.type',
          ...this.orderExpression(sort),
          ...limitClause,
        ];
      }

      let buildQueryCount = async (): Promise<CardExpression> => {
        // Count over the same tables as the data query (via `opts`) so `total`
        // stays consistent with the result set — including in WIP mode and for a
        // `matches` predicate, which is shared with the data query through
        // `everyCondition` and references `ph.markdown`. Count distinct
        // `(url, type)` pairs to match the `GROUP BY i.url, i.type` grouping — a
        // dual-indexed card `.json` contributes both its `instance` and `file`
        // row. Expressed as a `COUNT(*)` over a `DISTINCT` subquery because
        // SQLite's `COUNT(DISTINCT …)` takes only a single expression.
        let countNeedsPh =
          this.#dbAdapter.kind === 'pg' &&
          /\bph\./.test(
            (
              await expressionToSql(
                'pg',
                await this.makeExpression(['WHERE', ...everyCondition]),
              )
            ).text,
          );
        return [
          'SELECT COUNT(*) AS total FROM (',
          'SELECT DISTINCT i.url, i.type',
          `FROM ${tableFromOpts(opts)} AS i ${countNeedsPh || this.#dbAdapter.kind !== 'pg' ? prerenderedJoin(opts) : ''} ${tableValuedFunctionsPlaceholder}`,
          'WHERE',
          ...everyCondition,
          ...(isCappedRequest ? [`LIMIT ${CAPPED_TOTAL_LIMIT + 1}`] : []),
          ') AS distinct_entries',
        ];
      };

      if (skipCount) {
        let results = await this.#queryCards(query, opts.timings);
        return {
          results,
          meta: {
            page: { total: results.length },
          },
        };
      }

      if (fuseCountInPg) {
        let [results, facetResults] = await Promise.all([
          this.#queryCards(query, opts.timings),
          runFacetsOnce(),
        ]);
        let rawTotal: number;
        if (results.length > 0) {
          rawTotal = Number(
            (results[0] as Record<string, unknown>)._boxel_total ?? 0,
          );
          for (let r of results) {
            delete (r as Record<string, unknown>)._boxel_total;
          }
        } else if ((page?.number ?? 0) > 0) {
          rawTotal = Number(
            (await this.#queryCards(await buildQueryCount(), opts.timings))[0]
              .total,
          );
        } else {
          rawTotal = 0;
        }
        return {
          results,
          meta: {
            page: { total: rawTotal },
            ...(facetResults ? { facets: facetResults } : {}),
          },
        };
      }

      if (opts.totalFromShortPage) {
        let [results, facetResults] = await Promise.all([
          this.#queryCards(query, opts.timings),
          runFacetsOnce(),
        ]);
        let rawTotal =
          (page ? totalOfShortPage(page, results.length) : results.length) ??
          Number(
            (await this.#queryCards(await buildQueryCount(), opts.timings))[0]
              .total,
          );
        let isCapped = isCappedRequest && rawTotal > CAPPED_TOTAL_LIMIT;
        let total = isCapped ? CAPPED_TOTAL_LIMIT : rawTotal;
        return {
          results,
          meta: {
            page: { total, ...(isCapped ? { isCapped: true } : {}) },
            ...(facetResults ? { facets: facetResults } : {}),
          },
        };
      }

      let queryCount = await buildQueryCount();
      let [results, totalResults, facetResults] = await Promise.all([
        this.#queryCards(query, opts.timings),
        this.#queryCards(queryCount, opts.timings),
        runFacetsOnce(),
      ]);

      let rawTotal = Number(totalResults[0].total);
      let isCapped = isCappedRequest && rawTotal > CAPPED_TOTAL_LIMIT;
      let total = isCapped ? CAPPED_TOTAL_LIMIT : rawTotal;
      return {
        results,
        meta: {
          page: { total, ...(isCapped ? { isCapped: true } : {}) },
          ...(facetResults ? { facets: facetResults } : {}),
        },
      };
    } catch (error) {
      // A lookup that failed for a reason saying nothing about the type (its
      // module's prerender timed out, its server was unavailable) is not "no
      // cards": answering `ok, 0` there is a confident empty page for a type
      // that may have thousands. It is refused as retryable instead.
      if (isTransientDefinitionLookupError(error)) {
        throw new DefinitionNotReadyError(error.codeRef, { cause: error });
      }
      if (isFilterRefersToNonexistentTypeError(error)) {
        return {
          results: [],
          meta: {
            page: { total: 0 },
          },
        };
      }
      throw error;
    }
  }

  // Projection-parametrized instance search. `_search` builds the shared query
  // core (WHERE / GROUP BY url / ORDER / LIMIT); this method varies the SELECT
  // list and the error state by projection. `searchCards` is a thin wrapper
  // fixing the data-only projection; `searchEntries` picks one per fieldset.
  async search(
    realmURL: URL,
    query: Query,
    opts: QueryOptions,
    projection: SearchProjection,
    // 'all' searches both `instance` and `file` rows in one query (kind is
    // discriminated by the caller's filter, with the card-instance `.json`
    // exclusion applied); 'file' pins file rows only; the file columns needed
    // to synthesize a file row's resource + renderings ride the projection when
    // file rows are in scope. Defaults to instance-only so `searchCards` and
    // other single-kind callers are unchanged.
    entryType: 'instance' | 'file' | 'all' = 'instance',
  ): Promise<{
    meta: QueryResultsMeta;
    results: (Partial<IndexRowWithHtml> & {
      html?: string | null;
      used_render_type?: string | null;
      // The rendering generation (`prerendered_html.generation`; NULL when no
      // prerendered row exists) — distinct from `generation`, the entry's
      // index-data generation.
      html_generation?: number | null;
    })[];
  }> {
    // File-only columns the assembly loop reads to build a `file` row's
    // resource + native renderings. Each is gated on `i.type = 'file'` so a
    // mixed query never drags a card row's (potentially multi-megabyte)
    // `search_doc` — the only large column in this fragment: within a
    // `(url, type)` group the type is constant, so the CASE yields the value
    // for a file group and NULL for an instance group (which the assembly loop
    // ignores — it only calls `fileEntryFromResult` on `file` rows). Appended
    // to either projection only when file rows are in scope.
    let fileOnly = (col: string) =>
      `ANY_VALUE(CASE WHEN i.type = 'file' THEN ${col} END)`;
    // Only the columns the file-row assembly actually reads
    // (`fileResourceFromIndex` + `fileEntryFromResult`): the row's search_doc,
    // timestamps, realm, and index generation. `markdown` is deliberately NOT
    // here — nothing in the file-meta resource or its renderings reads it, and
    // it can be multi-megabyte. `isolated_html` is a rendering column served to
    // file renderings too (`enumerateFileRenderings`), so it rides the shared
    // `renderSet` projection alongside the other per-format HTML columns rather
    // than this file-only fragment. The standalone `searchFiles` projection
    // (below) still carries both for its own consumers.
    let fileColumns = `, ${fileOnly('i.search_doc')} as search_doc, ${fileOnly(
      'i.last_modified',
    )} as last_modified, ${fileOnly(
      'i.resource_created_at',
    )} as resource_created_at, ${fileOnly('i.realm_url')} as realm_url, ${fileOnly(
      'i.indexed_at',
    )} as indexed_at`;
    let selectClauseExpression: CardExpression;
    if (projection.kind === 'dataOnly') {
      // The live serialization only — no rendered HTML entries (dataOnly).
      // When file rows are in scope, also carry the columns the file-row
      // assembly reads to synthesize each file's `file-meta` resource + type
      // descriptor. The error columns report the index channel alone, so an
      // instance row whose render alone failed reads as healthy here; a file
      // row passed the effective check, so both channels are clear for it.
      // `deps` is file-gated like the file-only columns: it is a toasted jsonb
      // of a few hundred dependency URLs per row, and nothing in the item-only
      // assembly of an instance row reads it.
      let dataOnly = `SELECT i.url AS url, ANY_VALUE(i.type) as type, ANY_VALUE(${INDEX_HAS_ERROR}) as has_error, ANY_VALUE(i.pristine_doc) as pristine_doc, ANY_VALUE(i.error_doc) as error_doc, ANY_VALUE(i.generation) as generation`;
      selectClauseExpression =
        entryType !== 'instance'
          ? [
              `${dataOnly}, ANY_VALUE(i.types) as types, ANY_VALUE(i.display_names) as display_names, ${fileOnly('ph.deps')} as deps, ANY_VALUE(i.icon_html) as icon_html${fileColumns}`,
            ]
          : [dataOnly];
    } else {
      // The full rendering set: every per-format HTML column whole (the
      // fitted/embedded JSONB maps keyed by render type, the scalar
      // atom/head/isolated columns), plus the live serialization on every row.
      // The caller enumerates candidate renderings and selects from the set.
      // HTML, the deps that carry its scoped-CSS URLs, and the rendering
      // generation all come from the prerendered_html channel (`ph`); a row
      // with no prerendered row reads them as NULL and falls back to its
      // `item` serialization.
      let renderSet = `SELECT i.url AS url, ANY_VALUE(i.type) as type, ANY_VALUE(${effectiveHasError()}) as has_error, ANY_VALUE(i.file_alias) as file_alias, ANY_VALUE(ph.fitted_html) as fitted_html, ANY_VALUE(ph.embedded_html) as embedded_html, ANY_VALUE(ph.atom_html) as atom_html, ANY_VALUE(ph.head_html) as head_html, ANY_VALUE(ph.isolated_html) as isolated_html, ANY_VALUE(i.types) as types, ANY_VALUE(ph.deps) as deps, ANY_VALUE(i.display_names) as display_names, ANY_VALUE(i.icon_html) as icon_html, ANY_VALUE(${effectiveErrorDoc()}) as error_doc, ANY_VALUE(i.pristine_doc) as pristine_doc, ANY_VALUE(i.generation) as generation, ANY_VALUE(ph.generation) as html_generation`;
      selectClauseExpression =
        entryType !== 'instance' ? [`${renderSet}${fileColumns}`] : [renderSet];
    }

    return (await this.#inReadScope(opts)._search(
      realmURL,
      query,
      opts,
      selectClauseExpression,
      entryType,
      projection.kind === 'dataOnly' ? 'index' : 'effective',
    )) as {
      meta: QueryResultsMeta & { facets?: FacetResult[] };
      results: (Partial<IndexRowWithHtml> & {
        html?: string | null;
        used_render_type?: string | null;
      })[];
    };
  }

  async searchLogEntries(
    realmURL: URL,
    payload: LogQueryPayload,
  ): Promise<LogQueryResult> {
    return await executeLogQueryPostgres(this.#dbAdapter, realmURL, payload);
  }

  async searchCards(
    realmURL: URL,
    { filter, sort, page }: Query,
    opts: QueryOptions = {},
    // TODO this should be returning a CardCollectionDocument--handle that in
    // subsequent PR where we start storing card documents in "pristine_doc"
  ): Promise<{ cards: CardResource[]; meta: QueryResultsMeta }> {
    let { results, meta } = await this.search(
      realmURL,
      { filter, sort, page },
      opts,
      { kind: 'dataOnly' },
    );

    let cards = results
      .map((r) => r.pristine_doc)
      .filter(Boolean) as CardResource[];

    return { cards, meta };
  }

  async searchFiles(
    realmURL: URL,
    { filter, sort, page }: Query,
    opts: QueryOptions = {},
  ): Promise<{ files: IndexedFile[]; meta: QueryResultsMeta }> {
    let { results, meta } = await this.#inReadScope(opts)._search(
      realmURL,
      { filter, sort, page },
      opts,
      [
        `SELECT i.url AS url, ANY_VALUE(i.pristine_doc) AS pristine_doc, ANY_VALUE(i.search_doc) AS search_doc, ANY_VALUE(i.types) AS types, ANY_VALUE(i.display_names) AS display_names, ANY_VALUE(ph.deps) AS deps, ANY_VALUE(i.last_modified) AS last_modified, ANY_VALUE(i.resource_created_at) AS resource_created_at, ANY_VALUE(ph.isolated_html) AS isolated_html, ANY_VALUE(ph.head_html) AS head_html, ANY_VALUE(ph.embedded_html) AS embedded_html, ANY_VALUE(ph.fitted_html) AS fitted_html, ANY_VALUE(ph.atom_html) AS atom_html, ANY_VALUE(i.icon_html) AS icon_html, ANY_VALUE(ph.markdown) AS markdown, ANY_VALUE(i.generation) AS generation, ANY_VALUE(ph.generation) AS html_generation, ANY_VALUE(i.realm_url) AS realm_url, ANY_VALUE(i.indexed_at) AS indexed_at`,
      ],
      'file',
    );

    let files = results.map((result) => fileEntryFromResult(result));
    return { files, meta };
  }

  private generalFieldSortColumn(field: string) {
    let mappedField = generalSortFields[field];
    if (mappedField) {
      return mappedField;
    } else {
      throw new Error(`Unknown sort field: ${field}`);
    }
  }

  private orderExpression(sort: Sort | undefined): CardExpression {
    if (!sort) {
      // `i.type` follows `url` so a dual-indexed card `.json`'s two rows
      // (same url, `instance` vs `file`) order deterministically.
      return ['ORDER BY i.url COLLATE "POSIX", i.type'];
    }
    let exprParts = sort
      .filter(
        (
          s,
        ): s is Extract<
          Sort[number],
          { by: string } | { expression: string }
        > => 'by' in s || 'expression' in s,
      )
      .map((s): CardExpression => {
        if ('expression' in s) {
          let vals: unknown[] = [];
          let rawSql = compileScoreExpressionSql(
            s.expression,
            'i',
            vals,
            undefined,
            this.#dbAdapter.kind === 'sqlite' ? 'sqlite' : 'pg',
          );
          let exprPartsSql: CardExpression = [];
          for (let chunk of rawSql.split(/(\$\d+)/g)) {
            let m = chunk.match(/^\$(\d+)$/);
            if (m) {
              exprPartsSql.push(param(vals[Number(m[1]) - 1] as any));
            } else if (chunk) {
              exprPartsSql.push(chunk);
            }
          }
          return [
            dbExpression({ pg: 'ANY_VALUE(', sqlite: '(' }),
            ...exprPartsSql,
            ')',
            sortDirection(s.direction ?? 'desc'),
            'NULLS LAST',
          ];
        }
        return isMatchRelevanceSort(s)
          ? [
              `"${MATCH_RELEVANCE_SORT_KEY}"`,
              sortDirection(s.direction ?? 'desc'),
              'NULLS LAST',
            ]
          : [
              // intentionally not using field arity here--not sure what it
              // means to sort via a plural field
              'ANY_VALUE(',
              'on' in s
                ? fieldQuery(s.by, s.on, false, 'sort')
                : this.generalFieldSortColumn(s.by),
              ')',
              sortDirection(s.direction),
              (s as { missing?: 'first' | 'last' }).missing === 'first'
                ? 'NULLS FIRST'
                : 'NULLS LAST',
            ];
      });
    return [
      'ORDER BY',
      ...separatedByCommas([
        ...exprParts,
        // `url` then `type` are the final sort keys for deterministic results
        // (the two rows of a dual-indexed card `.json` share a url).
        ['i.url COLLATE "POSIX"'],
        ['i.type'],
      ]),
    ];
  }

  // The order expression split for the outer-wrapped projection: the inner
  // grouped query exposes each sort value as an aliased column, and the outer
  // query applies the ORDER BY against those aliases (plus the `url`
  // tiebreaker). This yields the same ordering as `orderExpression` while the
  // sort values are computed once in the inner aggregation.
  #wrappedOrderExpression(sort: Sort | undefined): {
    innerSortColumns: CardExpression;
    outerOrderBy: CardExpression;
  } {
    if (!sort) {
      // `type` follows `url` to match `orderExpression`'s tiebreaker — the two
      // rows of a dual-indexed card `.json` share a url. The inner projection
      // aliases `ANY_VALUE(i.type) as type`, so the outer references it bare.
      return {
        innerSortColumns: [],
        outerOrderBy: ['ORDER BY url COLLATE "POSIX", type'],
      };
    }
    let innerSortColumns: CardExpression = [];
    let outerKeys: CardExpression[] = [];
    sort.forEach((s, i) => {
      if ('expression' in s) {
        let alias = `_sort_${i}`;
        let vals: unknown[] = [];
        let rawSql = compileScoreExpressionSql(
          s.expression,
          'i',
          vals,
          undefined,
          this.#dbAdapter.kind === 'sqlite' ? 'sqlite' : 'pg',
        );
        let exprPartsSql: CardExpression = [];
        for (let chunk of rawSql.split(/(\$\d+)/g)) {
          let m = chunk.match(/^\$(\d+)$/);
          if (m) {
            exprPartsSql.push(param(vals[Number(m[1]) - 1] as any));
          } else if (chunk) {
            exprPartsSql.push(chunk);
          }
        }
        innerSortColumns.push(
          ',',
          dbExpression({ pg: 'ANY_VALUE(', sqlite: '(' }),
          ...exprPartsSql,
          `) AS ${alias}`,
        );
        outerKeys.push([
          alias,
          sortDirection(s.direction ?? 'desc'),
          'NULLS LAST',
        ]);
        return;
      }
      if (!('by' in s)) {
        return;
      }
      // `_matchRelevance` is already projected by the inner SELECT (see
      // `_search`), so it rides through `sub.*` — reference it in the outer
      // ORDER BY directly, with no inner `_sort_i` alias, defaulting to `desc`.
      if (isMatchRelevanceSort(s)) {
        outerKeys.push([
          `"${MATCH_RELEVANCE_SORT_KEY}"`,
          sortDirection(s.direction ?? 'desc'),
          'NULLS LAST',
        ]);
        return;
      }
      let alias = `_sort_${i}`;
      innerSortColumns.push(
        ', ANY_VALUE(',
        'on' in s
          ? fieldQuery(s.by, s.on, false, 'sort')
          : this.generalFieldSortColumn(s.by),
        `) AS ${alias}`,
      );
      outerKeys.push([
        alias,
        sortDirection(s.direction),
        (s as { missing?: 'first' | 'last' }).missing === 'first'
          ? 'NULLS FIRST'
          : 'NULLS LAST',
      ]);
    });
    // `url` then `type` are the final tiebreakers, matching `orderExpression`
    // for deterministic results (a dual-indexed card `.json`'s two rows share
    // a url; the inner projection aliases `ANY_VALUE(i.type) as type`).
    outerKeys.push(['url COLLATE "POSIX"']);
    outerKeys.push(['type']);
    return {
      innerSortColumns,
      outerOrderBy: ['ORDER BY', ...separatedByCommas(outerKeys)],
    };
  }

  async fetchCardTypeSummary(realmURL: URL): Promise<RealmMetaValue> {
    // JOIN against realm_generations.current_generation so we always pick the
    // realm_meta row that matches the realm's authoritative current
    // generation. Naive `SELECT … WHERE realm_url=…` returns an arbitrary
    // row when stale rows linger (e.g., a from-scratch reindex resets
    // the generation to a low number, leaving older high-generation rows that
    // the legacy prune predicate `generation < <new>` never reaches).
    // Ordering by `generation DESC` would actually pick the *wrong*
    // row after a from-scratch — the highest generation is the oldest.
    // realm_generations is the system source of truth for "which generation
    // is current," so anchoring the read there is the robust fix.
    let results = (await this.#query([
      `SELECT rm.value
       FROM realm_meta rm
       JOIN realm_generations rg
         ON rg.realm_url = rm.realm_url
        AND rg.current_generation = rm.generation
       WHERE`,
      ...every([['rm.realm_url =', param(realmURL.href)]]),
      `LIMIT 1`,
    ] as Expression)) as { value: unknown }[];

    return normalizeRealmMetaValue(results[0]?.value);
  }

  // The validated host routes the realm's current index stored, or undefined
  // for an index written before the index stored them.
  async fetchHostRoutes(realmURL: URL): Promise<StoredHostRoutes | undefined> {
    let results = (await this.#query([
      `SELECT rm.value
       FROM realm_meta rm
       JOIN realm_generations rg
         ON rg.realm_url = rm.realm_url
        AND rg.current_generation = rm.generation
       WHERE`,
      ...every([['rm.realm_url =', param(realmURL.href)]]),
      `LIMIT 1`,
    ] as Expression)) as { value: unknown }[];
    return storedHostRoutes(results[0]?.value);
  }

  // `realmURL` is the realm the search reads, which a path filter's prefixes
  // are relative to. `skipRenderErrorsInMatches` keeps a full-text `matches`
  // off a card with a current render error (see `matchesCondition`).
  private filterCondition(
    filter: Filter,
    onRef: CodeRef,
    polarity: FilterPolarity,
    realmURL: URL,
    skipRenderErrorsInMatches: boolean,
    isStagedRead = false,
    activeTypeKeys: ReadonlySet<string> = new Set(),
    inDisjunction = false,
  ): CardExpression {
    let typeRef = (filter as { type?: CodeRef }).type;
    let onProp = 'on' in filter ? filter.on : undefined;
    let on = onProp ?? typeRef ?? onRef;
    let rawTypeConditionRef = onProp ?? typeRef;
    let rawTypeKey = rawTypeConditionRef
      ? internalKeyFor(rawTypeConditionRef, undefined, this.#virtualNetwork)
      : undefined;
    // Duplicate `types @> [X]` predicates inside an AND cause Postgres to
    // multiply the type selectivity by itself and severely underestimate the
    // type-index row count, abandoning selective `search_doc` GIN indexes.
    // Skip re-emitting a type condition already enforced by an enclosing AND.
    let alreadyEnforced =
      rawTypeKey !== undefined && activeTypeKeys.has(rawTypeKey);
    let typeConditionRef = alreadyEnforced ? undefined : rawTypeConditionRef;

    if (typeRef && Object.keys(filter).length === 1) {
      if (alreadyEnforced) {
        return inDisjunction ? ['true'] : [];
      }
      return this.typeCondition(typeRef);
    }

    // The validator rejects a multi-operator node on the wire, but a
    // query-backed field is indexed through here with no `assertQuery` in the
    // path. Each branch below picks a single operator, so without this backstop
    // such a node would compile on whichever one comes first and silently drop
    // the rest — diverging from the host, which rejects the same query. Reject
    // here too so every path agrees. `type`/`on` are not operators.
    let operators = filterOperators(filter);
    if (operators.length > 1) {
      throw new InvalidQueryError(
        `a filter may use only one operator, but found ${operators
          .map((key) => `"${key}"`)
          .join(
            ', ',
          )}; combine operators by nesting them under "every" or "any"`,
      );
    }

    if ('eq' in filter) {
      return this.eqCondition(filter, on, typeConditionRef, polarity);
    } else if ('in' in filter) {
      return this.inCondition(filter, on, typeConditionRef, polarity);
    } else if ('contains' in filter) {
      return this.containsCondition(filter, on, typeConditionRef);
    } else if ('not' in filter) {
      return this.notCondition(
        filter,
        on,
        typeConditionRef,
        polarity,
        realmURL,
        skipRenderErrorsInMatches,
        isStagedRead,
      );
    } else if ('range' in filter) {
      return this.rangeCondition(filter, on, typeConditionRef);
    } else if ('matches' in filter) {
      return this.matchesCondition(
        filter,
        on,
        typeConditionRef,
        skipRenderErrorsInMatches,
        realmURL,
        isStagedRead,
      );
    } else if ('paths' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        pathsCondition(filter.paths, realmURL),
      ]);
    } else if ('hasField' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileHasFieldCondition(filter as HasFieldFilter, {
          virtualNetwork: this.#virtualNetwork,
        }),
      ]);
    } else if ('links' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileLinksCondition(filter as LinksFilter, {
          virtualNetwork: this.#virtualNetwork,
          realmURL,
        }),
      ]);
    } else if ('text' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileTextCondition(filter as TextFilter),
      ]);
    } else if ('pattern' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compilePatternCondition(filter as PatternFilter),
      ]);
    } else if ('within' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileWithinCondition(filter as WithinFilter),
      ]);
    } else if ('near' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileNearCondition(filter as NearFilter),
      ]);
    } else if ('logLines' in filter) {
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileLogLinesCondition(filter as LogLinesFilter),
      ]);
    } else if ('expression' in filter || '$bxl' in filter) {
      let exprFilter = filter as ExpressionFilter;
      let exprSource =
        '$bxl' in exprFilter && exprFilter.$bxl !== undefined
          ? { $bxl: exprFilter.$bxl }
          : exprFilter.expression!;
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        compileBxlObjectFilter(exprSource, {
          types: exprFilter.types,
          includePrerelease: exprFilter.includePrerelease,
          virtualNetwork: this.#virtualNetwork,
          attributeStorage:
            this.#dbAdapter.kind === 'pg' &&
            !isStagedRead &&
            process.env.BOXEL_DISABLE_VALUE_STORE !== '1'
              ? 'value_store'
              : 'search_doc',
        }),
      ]);
    } else if ('every' in filter) {
      let seenInEvery = new Set(activeTypeKeys);
      if (rawTypeKey !== undefined) {
        seenInEvery.add(rawTypeKey);
      }
      let childExpressions: CardExpression[] = [];
      for (let child of filter.every) {
        let compiled = this.filterCondition(
          child,
          on,
          polarity,
          realmURL,
          skipRenderErrorsInMatches,
          isStagedRead,
          seenInEvery,
        );
        if (compiled.length > 0) {
          childExpressions.push(compiled);
        }
        let childTypeRef =
          ('on' in child ? child.on : undefined) ??
          (child as { type?: CodeRef }).type;
        if (childTypeRef) {
          seenInEvery.add(
            internalKeyFor(childTypeRef, undefined, this.#virtualNetwork),
          );
        }
      }
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        ...childExpressions,
      ]);
    } else if ('any' in filter) {
      let branchActiveTypeKeys =
        rawTypeKey !== undefined
          ? new Set([...activeTypeKeys, rawTypeKey])
          : activeTypeKeys;
      return every([
        ...(typeConditionRef ? [this.typeCondition(typeConditionRef)] : []),
        any([
          ...filter.any.map((i) =>
            this.filterCondition(
              i,
              on,
              polarity,
              realmURL,
              skipRenderErrorsInMatches,
              isStagedRead,
              branchActiveTypeKeys,
              true,
            ),
          ),
        ]),
      ]);
    } else {
      if (isCardTypeFilter(filter)) {
        if (alreadyEnforced) {
          return inDisjunction ? ['true'] : [];
        }
        return this.typeCondition(filter.type);
      }
      assertNever(filter);
    }
    throw new Error(`Unknown filter: ${stringify(filter)}`);
  }

  // the type condition only consumes absolute URL card refs.
  private typeCondition(ref: CodeRef): CardExpression {
    // Deferred to pass 1 (`handleTypeCondition`): the membership keys need the
    // ref's definition, which resolves asynchronously.
    return [typeConditionNode(ref)];
  }

  private async handleTypeCondition(
    condition: TypeCondition,
  ): Promise<Expression> {
    // Each key is a self-contained `types-contains` membership predicate rather
    // than a comparison against a shared `jsonb_array_elements_text(types)`
    // cross-join alias. The cross join gave every type condition in a query
    // exists-one-element semantics (all type conditions dedupe onto one alias),
    // which miscompose: `not: { type: X }` failed to exclude X, and
    // `every: [{ type: A }, { type: B }]` was unsatisfiable. Per-row membership
    // makes negation a true exclusion and conjunction a true intersection.
    let keys = await this.typeKeysFor(condition.ref);
    return any(keys.map((typeKey) => [typesContains(typeKey)])) as Expression;
  }

  // Every `types` membership key a ref can legitimately match:
  //
  // - the ref's own key. `internalKeyFor` resolves any spelling to a real URL
  //   and unresolves it to the registered prefix, so a filter naming a module
  //   by prefix, real URL or virtual alias yields one key — the same form the
  //   indexer writes.
  // - the key of the ref's canonical (defining-module) codeRef. Rows stamp
  //   `types` via `identifyCard`, which names the module a class is defined
  //   in — so a ref that names the type through a re-exporting module (e.g.
  //   file-api's FileDef, re-exported from card-api) only matches through its
  //   definition's canonical ref. The host's search resource applies the same
  //   canonicalization (via the loader) before its client-side matching,
  //   keeping the two evaluations in agreement.
  //
  // A ref whose definition doesn't resolve keeps only its own key and matches
  // nothing (unless rows were stamped under that spelling).
  //
  // Public because the live-search cache key is scoped by the same keys: it
  // reads a per-type watermark for each of a query's type anchors, and those
  // keys have to be the ones this engine matches rows on or the key would
  // address a row nothing writes. Calling the engine rather than reproducing
  // it is what keeps the two from drifting.
  async typeKeysFor(ref: CodeRef): Promise<string[]> {
    let keys = [internalKeyFor(ref, undefined, this.#virtualNetwork)];
    if (isResolvedCodeRef(ref)) {
      try {
        let definition = await this.#definitionLookup.lookupDefinition(ref);
        if (isResolvedCodeRef(definition.codeRef)) {
          let key = internalKeyFor(
            definition.codeRef,
            undefined,
            this.#virtualNetwork,
          );
          if (!keys.includes(key)) {
            keys.push(key);
          }
        }
      } catch (error) {
        // A ref that names no resolvable type falls through to the
        // spelling-based keys (matching nothing unless rows were stamped under
        // that spelling) — the same way the engine's top-level catch treats a
        // nonexistent type as an empty result rather than an error. Any other
        // failure is unexpected and propagates rather than silently
        // narrowing the match.
        if (
          !isFilterRefersToNonexistentTypeError(error) ||
          isTransientDefinitionLookupError(error)
        ) {
          throw error;
        }
      }
    }
    return keys;
  }

  // The card's primary `id` and a FileDef's `url` index in URL form, but a
  // query may now arrive with a canonical-RRI (prefix) value. For filter paths
  // whose leaf is `id`/`url`, a prefix-form value additionally matches its
  // equivalent spellings — real-URL, RRI-prefix, and any virtual-alias — via
  // the realm's VirtualNetwork, so a reference filter matches the URL-indexed
  // value without a reindex or DB migration. Unlike `types`, which is written
  // and read in one canonical form, `id`/`url` are still indexed in URL form,
  // so the expansion here is load-bearing.
  //
  // Only a *prefix-form* value (one that starts with a registered realm prefix)
  // is expanded. These leaf names also occur on ordinary user-data fields (a
  // contained `url` StringField, a FieldDef `id`) whose values are plain
  // strings or URLs and whose `in` filter is an exact string comparison —
  // those are matched exactly as given, gaining no extra normalized spellings,
  // so exact semantics are preserved for non-reference fields.
  private expandReferenceFilterValues(
    key: string,
    values: JSONTypes.Value[],
  ): JSONTypes.Value[] {
    if (!isReferenceFilterField(key)) {
      return values;
    }
    let expanded: JSONTypes.Value[] = [];
    let seen = new Set<string>();
    for (let value of values) {
      if (typeof value !== 'string') {
        expanded.push(value);
        continue;
      }
      // Match the value as given by default — this preserves exact `in`
      // semantics for URL-form refs and for ordinary (non-reference) `id`/`url`
      // user-data fields.
      let forms: string[] = [value];
      if (this.#virtualNetwork.isRegisteredPrefix(value)) {
        try {
          // A prefix-form RRI: resolve to its real URL (the server's VN owns
          // the realm mappings), then enumerate equivalent spellings so it
          // matches the URL-form indexed reference.
          forms.push(
            ...this.#virtualNetwork.equivalentURLForms(
              this.#virtualNetwork.toURL(value).href,
            ),
          );
        } catch {
          // Unresolvable prefix — match the value as given.
        }
      }
      for (let form of forms) {
        if (!seen.has(form)) {
          seen.add(form);
          expanded.push(form);
        }
      }
    }
    return expanded;
  }

  private eqCondition(
    filter: EqFilter,
    on: CodeRef,
    typeConditionRef?: CodeRef,
    polarity: FilterPolarity = 'positive',
  ): CardExpression {
    let typeRef = typeConditionRef;
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      ...Object.entries(filter.eq).map(([key, value]) => {
        return this.fieldEqFilter(key, value, on, polarity);
      }),
    ]);
  }

  private inCondition(
    filter: InFilter,
    on: CodeRef,
    typeConditionRef?: CodeRef,
    polarity: FilterPolarity = 'positive',
  ): CardExpression {
    let typeRef = typeConditionRef;
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      ...Object.entries(filter.in).map(([key, values]) => {
        return this.fieldInFilter(
          key,
          values as JSONTypes.Value[],
          on,
          polarity,
        );
      }),
    ]);
  }

  private containsCondition(
    filter: ContainsFilter,
    on: CodeRef,
    typeConditionRef?: CodeRef,
  ): CardExpression {
    let typeRef = typeConditionRef;
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      ...Object.entries(filter.contains).map(([key, value]) => {
        return this.fieldLikeFilter(key, value, on);
      }),
    ]);
  }

  private notCondition(
    filter: NotFilter,
    on: CodeRef,
    typeConditionRef: CodeRef | undefined,
    polarity: FilterPolarity,
    realmURL: URL,
    skipRenderErrorsInMatches: boolean,
    isStagedRead = false,
  ): CardExpression {
    let typeRef = typeConditionRef;
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      [
        'NOT',
        ...addExplicitParens(
          this.filterCondition(
            filter.not,
            on,
            flipPolarity(polarity),
            realmURL,
            skipRenderErrorsInMatches,
            isStagedRead,
          ),
        ),
      ],
    ]);
  }

  private rangeCondition(
    filter: RangeFilter,
    on: CodeRef,
    typeConditionRef?: CodeRef,
  ): CardExpression {
    let typeRef = typeConditionRef;
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      ...Object.entries(filter.range).map(([key, filterValue]) => {
        return this.fieldRangeFilter(key, filterValue as RangeFilterValue, on);
      }),
    ]);
  }

  // The relevance value for a `matches` query, aggregated per (url, type) group.
  //
  // Postgres scores the row's markdown tsvector against the OR-union of the
  // positive match terms with `ts_rank_cd` — cover-density (proximity/position
  // aware), normalized to a bounded 0–1 range via flag 32 so it reads as a clean
  // gauge. The tsvector is recomputed here (the markdown GIN index is a lossy
  // expression index and can't hand a rankable vector back), through the SAME
  // `markdown_search_text` wrapper as the match predicate and its index, so the
  // ranked text is exactly the filtered text.
  //
  // SQLite has no full-text ranking, so it falls back to boolean 1/0 (did the
  // LIKE predicate match at all) — enough for a deterministic sort in host
  // in-browser tests; meaningful ranking is Postgres-only.
  //
  // `MAX(...)` lets the value survive `GROUP BY i.url, i.type` (and any
  // table-valued fan-out, where every fanned row shares the same markdown).
  private matchRelevanceExpression(
    matches: string[],
    skipRenderErrors: boolean,
  ): CardExpression {
    let pgTsQuery: Expression = [];
    matches.forEach((m, i) => {
      if (i > 0) {
        pgTsQuery.push('||');
      }
      pgTsQuery.push(`websearch_to_tsquery('english',`, param(m), `)`);
    });
    let sqliteLike: Expression = [];
    matches.forEach((m, i) => {
      if (i > 0) {
        sqliteLike.push('OR');
      }
      sqliteLike.push(
        `LOWER(coalesce(ph.markdown, '')) LIKE LOWER(`,
        param(`%${escapeSqliteLikePattern(m)}%`),
        `) ESCAPE '\\'`,
      );
    });
    let pgRank: Expression = [
      `ts_rank_cd(COALESCE(ph.markdown_tsv, to_tsvector('english', markdown_search_text(ph.markdown))), `,
      ...pgTsQuery,
      `, 32)`,
    ];
    let sqliteRank: Expression = [
      `CASE WHEN (`,
      ...sqliteLike,
      `) THEN 1 ELSE 0 END`,
    ];
    if (skipRenderErrors) {
      // A card `matchesCondition` skips for its render error scores 0.
      let unlessRenderError = (rank: Expression): Expression => [
        `CASE WHEN ${RENDER_ERROR_IS_CURRENT} THEN 0 ELSE`,
        ...rank,
        `END`,
      ];
      pgRank = unlessRenderError(pgRank);
      sqliteRank = unlessRenderError(sqliteRank);
    }
    return [
      'MAX(',
      dbExpression({ pg: pgRank, sqlite: sqliteRank }),
      `) AS "${MATCH_RELEVANCE_SORT_KEY}"`,
    ];
  }

  // Full-text matches predicate. Postgres uses tsvector/tsquery on the
  // indexed markdown column; SQLite falls back to a case-insensitive
  // substring LIKE with `%`/`_`/`\` escaped in JS before binding. An
  // empty/whitespace-only query short-circuits to FALSE so SQLite doesn't
  // match every non-null row (PG's websearch_to_tsquery already yields an
  // empty tsquery that matches nothing — we match that behavior here).
  //
  // Markdown is a render output and lives on `prerendered_html.markdown`, so
  // full-text membership is eventually consistent: a row whose prerender-html
  // job hasn't landed yet has no markdown and is not full-text findable until
  // it does. The predicate is an expression match against the GIN-indexed
  // `to_tsvector('english', markdown_search_text(markdown))` —
  // `markdown_search_text` strips oversized base64 runs and caps length so
  // the tsvector stays under Postgres's byte limit, and the predicate must
  // call the same function as the migration's index expression or the
  // planner won't use the index.
  private matchesCondition(
    filter: MatchesFilter,
    _on: CodeRef,
    typeConditionRef: CodeRef | undefined,
    skipRenderErrors: boolean,
    realmURL: URL,
    isStagedRead = false,
  ): CardExpression {
    let typeRef = typeConditionRef;
    let prerenderedTable = isStagedRead
      ? 'prerendered_html_pending'
      : 'prerendered_html';
    let predicate: CardExpression =
      filter.matches.trim() === ''
        ? ['FALSE']
        : [
            dbExpression({
              pg: [
                // Uncorrelated semi-join against `prerendered_html_markdown_tsv_idx`:
                // Postgres evaluates the GIN index once into a hashed SubPlan,
                // avoiding both full outer `LEFT JOIN` scans under `any`/`not`
                // and unnecessary `prerendered_html` joins in `WHERE`.
                `(i.url, i.realm_url, i.type) IN (SELECT ph_m.url, ph_m.realm_url, ph_m.type FROM ${prerenderedTable} AS ph_m WHERE ph_m.realm_url =`,
                param(realmURL.href),
                `AND ph_m.markdown_tsv IS NOT NULL AND ph_m.markdown_tsv @@ websearch_to_tsquery('english',`,
                param(filter.matches),
                `))`,
              ],
              sqlite: [
                `LOWER(coalesce(ph.markdown, '')) LIKE LOWER(`,
                param(`%${escapeSqliteLikePattern(filter.matches)}%`),
                `) ESCAPE '\\'`,
              ],
            }),
          ];
    return every([
      ...(typeRef ? [this.typeCondition(typeRef)] : []),
      predicate,
      // A failed render leaves the last good markdown on its row, which no
      // longer describes the card. A search that keeps such a card for its
      // data finds nothing in that markdown, which counts as none: `not`
      // over this keeps the card. A search of renderings lists the card as an
      // error.
      ...(skipRenderErrors
        ? [[`NOT ${RENDER_ERROR_IS_CURRENT}`] as CardExpression]
        : []),
    ]);
  }

  private fieldEqFilter(
    key: string,
    value: JSONTypes.Value,
    onRef: CodeRef,
    polarity: FilterPolarity = 'positive',
  ): CardExpression {
    if (
      currentField(key) === CARD_INSTANCE_FILE_KEY &&
      typeof value === 'boolean'
    ) {
      // Synthetic boolean search-doc key, stamped `true` only on the file row of
      // a dual-indexed card `.json` and omitted (never stamped `false`)
      // everywhere else. Because the key is present exactly when it is true,
      // membership is an existence test: `eq: false` ("not a card-instance
      // file", which must also match rows lacking the key) is `->> IS NULL`, and
      // `eq: true` is `->> IS NOT NULL`. This deliberately avoids comparing the
      // extracted value against a boolean literal: `->>` of a JSON boolean
      // renders as 'true'/'false' on Postgres but 1/0 on SQLite, so a
      // `= 'true'` comparison would silently diverge between adapters. `IS
      // [NOT] NULL` is adapter-agnostic and inverts cleanly when `notCondition`
      // wraps this in `NOT (...)`, so polarity needs no special handling here.
      let extracted = fieldQuery(key, onRef, false, 'filter');
      return [
        fieldArity({
          type: onRef,
          path: key,
          value: [extracted, value ? 'IS NOT NULL' : 'IS NULL'],
          errorHint: 'filter',
        }),
      ];
    }
    if (value === null) {
      let query = fieldQuery(key, onRef, true, 'filter');
      return [
        fieldArity({
          type: onRef,
          path: key,
          value: [query, 'IS NULL'],
          pluralValue: [query, "= 'null'::jsonb"],
          usePluralContainer: true,
          errorHint: 'filter',
        }),
      ];
    }
    // Note: the canonical-RRI tolerance (see `expandReferenceFilterValues`) is
    // applied to `in` filters only. `eq` on a reference field keeps exact-match
    // semantics so a singular `.id` eq is still served by the `@>` GIN
    // containment path below; canonical-RRI reference matching uses `in`.
    let query = fieldQuery(key, onRef, false, 'filter');
    let v = fieldValue(key, [param(value)], onRef, 'filter');
    // At positive polarity a singular-path string `eq` can be served by the GIN
    // `search_doc` index via a `@>` containment predicate. fieldArity routes on
    // cardinality only: the singular branch resolves the containment-capable
    // node (which itself falls back to `->>` extraction for numeric/non-string
    // leaves), while a plural path anywhere uses the json_tree machinery. At
    // negated polarity we keep plain extraction, whose NULL-on-absent-path
    // semantics `@>` cannot reproduce under `NOT`.
    if (polarity === 'positive') {
      return [
        fieldArity({
          type: onRef,
          path: key,
          value: [jsonContainsQuery(key, onRef, [param(value)])],
          pluralValue: [query, '=', v],
          errorHint: 'filter',
        }),
      ];
    }
    return [
      fieldArity({
        type: onRef,
        path: key,
        value: [query, '=', v],
        errorHint: 'filter',
      }),
    ];
  }

  private fieldInFilter(
    key: string,
    values: JSONTypes.Value[],
    onRef: CodeRef,
    polarity: FilterPolarity = 'positive',
  ): CardExpression {
    if (values.length === 0) {
      // Empty set matches nothing
      return ['false'];
    }
    let rawNonNullValues = this.expandReferenceFilterValues(
      key,
      values.filter((v) => v !== null),
    );
    // Deduplicate `in` values so repeated entries don't emit duplicate GIN
    // `search_doc @>` OR-branches or push a small distinct set past the
    // `<= 16` GIN threshold.
    let seenValues = new Set<string>();
    let nonNullValues: JSONTypes.Value[] = [];
    for (let v of rawNonNullValues) {
      let k = typeof v === 'string' ? `s:${v}` : `j:${JSON.stringify(v)}`;
      if (!seenValues.has(k)) {
        seenValues.add(k);
        nonNullValues.push(v);
      }
    }
    let hasNull = values.some((v) => v === null);

    let conditions: CardExpression[] = [];

    if (nonNullValues.length > 0) {
      let query = fieldQuery(key, onRef, false, 'filter');
      let inList: CardExpression = [];
      nonNullValues.forEach((v, i) => {
        if (i > 0) {
          inList.push(',');
        }
        inList.push(fieldValue(key, [param(v)], onRef, 'filter'));
      });
      if (polarity === 'positive' && nonNullValues.length <= 16) {
        let ginOr =
          nonNullValues.length === 1
            ? [jsonContainsQuery(key, onRef, [param(nonNullValues[0])])]
            : any(
                nonNullValues.map((v) => [
                  jsonContainsQuery(key, onRef, [param(v)]),
                ]),
              );
        conditions.push([
          fieldArity({
            type: onRef,
            path: key,
            value: ginOr,
            pluralValue: [query, 'IN', '(', ...inList, ')'],
            errorHint: 'filter',
          }),
        ]);
      } else {
        conditions.push([
          fieldArity({
            type: onRef,
            path: key,
            value: [query, 'IN', '(', ...inList, ')'],
            errorHint: 'filter',
          }),
        ]);
      }
    }

    if (hasNull) {
      let query = fieldQuery(key, onRef, true, 'filter');
      conditions.push([
        fieldArity({
          type: onRef,
          path: key,
          value: [query, 'IS NULL'],
          pluralValue: [query, "= 'null'::jsonb"],
          usePluralContainer: true,
          errorHint: 'filter',
        }),
      ]);
    }

    if (conditions.length === 1) {
      return conditions[0];
    }
    return any(conditions);
  }

  private fieldLikeFilter(
    key: string,
    value: JSONTypes.Value,
    onRef: CodeRef,
  ): CardExpression {
    if (value === null) {
      let query = fieldQuery(key, onRef, true, 'filter');
      return [
        fieldArity({
          type: onRef,
          path: key,
          value: [query, 'IS NULL'],
          pluralValue: [query, "= 'null'::jsonb"],
          usePluralContainer: true,
          errorHint: 'filter',
        }),
      ];
    }
    let query = fieldQuery(key, onRef, false, 'filter');
    let v = fieldValue(key, [param(`%${value}%`)], onRef, 'filter');
    return [
      fieldArity({
        type: onRef,
        path: key,
        value: [query, 'ILIKE', v],
        errorHint: 'filter',
      }),
    ];
  }

  private fieldRangeFilter(
    key: string,
    filterValue: RangeFilterValue,
    onRef: CodeRef,
  ): CardExpression {
    let query = fieldQuery(key, onRef, false, 'filter');
    let cardExpressions: CardExpression[] = [];
    Object.entries(filterValue).forEach(([operator, value]) => {
      if (value == null) {
        throw new InvalidQueryError(
          `'null' is not a permitted value in a 'range' filter`,
        );
      }
      let v = fieldValue(key, [param(value)], onRef, 'filter');
      cardExpressions.push([
        fieldArity({
          type: onRef,
          path: key,
          value: [query, RANGE_OPERATORS[operator as RangeOperator], v],
          errorHint: 'filter',
        }),
      ]);
    });

    return every(cardExpressions);
  }

  private async makeExpression(query: CardExpression): Promise<Expression> {
    return flatten(
      await Promise.all(
        query.map((element) => {
          if (
            isParam(element) ||
            isDbExpression(element) ||
            typeof element === 'string' ||
            element.kind === 'table-valued-tree' ||
            element.kind === 'json-contains' ||
            element.kind === 'types-contains' ||
            element.kind === 'sort-direction'
          ) {
            return Promise.resolve([element]);
          } else if (element.kind === 'field-query') {
            return this.handleFieldQuery(element);
          } else if (element.kind === 'field-value') {
            return this.handleFieldValue(element);
          } else if (element.kind === 'field-arity') {
            return this.handleFieldArity(element);
          } else if (element.kind === 'json-contains-query') {
            return this.handleJsonContainsQuery(element);
          } else if (element.kind === 'type-condition') {
            return this.handleTypeCondition(element);
          } else {
            throw assertNever(element);
          }
        }),
      ),
    );
  }

  // The goal of this handler is to ensure that the use of table valued
  // json_tree() function that we use for querying thru fields that are plural
  // is confined to the specific JSON path that our query should run. This means
  // that we need to determine the root path for the json_tree() function, as
  // well as the "query path" for the json_tree() function. The query path
  // predicate is AND'ed to the expression contained in the FieldArity
  // expression. Queries that do not go thru a plural field can use the normal
  // '->' and '->>' JSON operators.
  // The result is a query that looks like this:
  //
  //   SELECT url, pristine_doc
  //   FROM
  //     boxel_index,
  //     -- This json_tree was derived by this handler:
  //   CROSS JOIN LATERAL jsonb_tree(search_doc, '$.friends') as friends1_tree
  //   WHERE
  //     ( ( is_deleted = FALSE OR is_deleted IS NULL ) )
  //     AND (
  //       ( COALESCE(types, '[]'::jsonb) @> $1::jsonb )
  //       AND (
  //         ( friends1_tree.text_value = $2 )
  //         AND
  //         -- This predicate was derived by this handler; $3 is bound to
  //         -- '$.friends[%].bestFriend.name':
  //         ( friends1_tree.fullkey LIKE $3 ESCAPE '\' )
  //       )
  //     )
  //   GROUP BY url
  //   ORDER BY url

  private async handleFieldArity(fieldArity: FieldArity): Promise<Expression> {
    let { path, value, type, pluralValue, usePluralContainer } = fieldArity;
    let definition = await this.getDefinition(type);
    let exp: CardExpression = await this.walkFilterFieldPath(
      definition,
      path,
      value,
      // Leaf field handler
      async (_definition, expression, pathTraveled) => {
        if (traveledThruPlural(pathTraveled)) {
          return [
            ...every([
              pluralValue ?? expression,
              [
                tableValuedTree(
                  'search_doc',
                  trimPathAtFirstPluralField(pathTraveled),
                  path,
                  'fullkey',
                ),
                // The path is made of declared field names, so it is bound
                // rather than spliced, and a `%` or `_` in a name is escaped so
                // that only the `[%]` standing for an array index is a
                // wildcard.
                'LIKE',
                param(
                  `$.${convertBracketsToWildCards(
                    escapeSqliteLikePattern(
                      usePluralContainer
                        ? trimTrailingBrackets(pathTraveled)
                        : pathTraveled,
                    ),
                  )}`,
                ),
                `ESCAPE '\\'`,
              ],
            ]),
          ];
        }
        return expression;
      },
      undefined,
      // This is a filter path: walk it with the card's `searchable` routes so
      // a hop into a non-searchable relationship is rejected as we cross it.
      seedSearchableRoutesFromDefinition(definition),
    );
    return await this.makeExpression(exp);
  }

  private async handleFieldQuery(fieldQuery: FieldQuery): Promise<Expression> {
    let { path, type, useJsonBValue, errorHint } = fieldQuery;
    let definition = await this.getDefinition(type);
    // The rootPluralPath should line up with the tableValuedTree that was
    // used in the handleFieldArity (the multiple tableValuedTree expressions will
    // collapse into a single function)
    let rootPluralPath: string | undefined;
    let isNumericField = false;

    let exp = await this.walkFilterFieldPath(
      definition,
      path,
      [],
      // Leaf field handler
      async (definition, expression, pathTraveled) => {
        let field = await getField(
          definition,
          pathTraveled,
          this.#definitionLookup,
        );
        if (isFieldPlural(field)) {
          rootPluralPath = trimPathAtFirstPluralField(pathTraveled);
          return [
            tableValuedTree(
              'search_doc',
              rootPluralPath,
              path,
              useJsonBValue ? 'jsonb_value' : 'text_value',
            ),
          ];
        } else if (!rootPluralPath) {
          let fieldName = currentField(pathTraveled);
          isNumericField =
            field.serializerName === 'number' ||
            field.serializerName === 'big-integer';
          return [...expression, '->>', param(fieldName)];
        }
        return expression;
      },
      // interior field handler
      {
        enter: async (definition, expression, pathTraveled) => {
          // we work forwards determining if any interior fields are plural
          // since that requires a different style predicate
          let field = await getField(
            definition,
            pathTraveled,
            this.#definitionLookup,
          );
          if (isFieldPlural(field)) {
            rootPluralPath = trimPathAtFirstPluralField(pathTraveled);
            return [
              tableValuedTree('search_doc', rootPluralPath, path, 'text_value'),
            ];
          }
          return expression;
        },
        exit: async (definition, expression, pathTraveled) => {
          // we populate the singular fields backwards as we can only do that
          // after we are assured that we are not leveraging the plural style
          // predicate
          let field = await getField(
            definition,
            pathTraveled,
            this.#definitionLookup,
          );
          if (!isFieldPlural(field) && !rootPluralPath) {
            let fieldName = currentField(pathTraveled);
            return ['->', param(fieldName), ...expression];
          }
          return expression;
        },
      },
      // `fieldQuery` serves both filters and sorts; only gate filter paths on
      // searchability (a sort key that isn't in the doc is out of scope here).
      errorHint === 'filter'
        ? seedSearchableRoutesFromDefinition(definition)
        : undefined,
    );
    if (!rootPluralPath) {
      // Numeric fields (NumberField, BigIntegerField) are stored as JSON
      // numbers/strings but PostgreSQL's ->> extracts them as text. Cast to
      // numeric so that ORDER BY and range comparisons use numeric ordering
      // instead of lexicographic ordering (e.g. 100 > 20 > 3, not
      // "100" < "20" < "3"). SQLite's ->> preserves the original JSON type so
      // no cast is needed there.
      if (isNumericField) {
        exp = [
          dbExpression({ pg: '(', sqlite: '' }),
          'search_doc',
          ...exp,
          dbExpression({ pg: ')::numeric', sqlite: '' }),
        ];
      } else {
        exp = ['search_doc', ...exp];
      }
    }
    return exp;
  }

  private async handleFieldValue(fieldValue: FieldValue): Promise<Expression> {
    let { path, value, type } = fieldValue;
    let definition = await this.getDefinition(type);
    let exp = await this.makeExpression(value);

    return await this.walkFilterFieldPath(
      definition,
      path,
      exp,
      // Leaf field handler
      async (definition, expression, pathTraveled) => {
        let queryValue: any;
        let [value] = expression;
        let field = await getField(
          definition,
          pathTraveled,
          this.#definitionLookup,
        );
        let serializer = field.serializerName
          ? getSerializer(field.serializerName)
          : undefined;
        if (isParam(value)) {
          queryValue = serializer?.formatQuery?.(value.param) ?? value.param;
        } else if (typeof value === 'string') {
          queryValue = serializer?.formatQuery?.(value) ?? value;
        } else {
          throw new Error(
            `Do not know how to handle field value: ${stringify(value)}`,
          );
        }
        return [param(queryValue)];
      },
      undefined,
      // This is a filter path: validate searchability as the walk crosses it.
      seedSearchableRoutesFromDefinition(definition),
    );
  }

  // Resolves a non-null `eq` predicate that fieldArity routed to a singular
  // path (no plural segment was crossed). When the leaf is a string-valued,
  // non-numeric field the predicate becomes a GIN-servable `JsonContains`
  // node; otherwise it degrades to the same `->>` extraction equality the
  // engine has always emitted — numeric leaves keep their `::numeric` cast
  // semantics, non-string values keep text equality.
  private async handleJsonContainsQuery(
    node: JsonContainsQuery,
  ): Promise<Expression> {
    let { path, type, value } = node;
    let resolvedValue = await this.makeExpression([
      fieldValue(path, value, type, 'filter'),
    ]);
    let [leaf] = resolvedValue;
    let definition = await this.getDefinition(type);
    let leafField = await getField(definition, path, this.#definitionLookup);
    let isNumericLeaf =
      leafField.serializerName === 'number' ||
      leafField.serializerName === 'big-integer';
    if (isParam(leaf) && typeof leaf.param === 'string' && !isNumericLeaf) {
      return [
        {
          kind: 'json-contains',
          column: 'search_doc',
          segments: path.split('.'),
          value: leaf,
        },
      ];
    }
    return await this.makeExpression([
      fieldQuery(path, type, false, 'filter'),
      '=',
      ...resolvedValue,
    ]);
  }

  private async walkFilterFieldPath(
    definition: Definition,
    path: string,
    expression: Expression,
    handleLeafField: FilterFieldHandler<Expression>,
    handleInteriorField?: FilterFieldHandlerWithEntryAndExit<Expression>,
    searchableRoutes?: string[],
    pathTraveled?: string[],
  ): Promise<Expression>;
  private async walkFilterFieldPath(
    definition: Definition,
    path: string,
    expression: CardExpression,
    handleLeafField: FilterFieldHandler<CardExpression>,
    handleInteriorField?: FilterFieldHandlerWithEntryAndExit<CardExpression>,
    searchableRoutes?: string[],
    pathTraveled?: string[],
  ): Promise<CardExpression>;
  private async walkFilterFieldPath(
    definition: Definition,
    path: string,
    expression: Expression,
    handleLeafField: FilterFieldHandler<any[]>,
    handleInteriorField?: FilterFieldHandlerWithEntryAndExit<any[]>,
    // `searchable` routes for this card, supplied (and narrowed to the target's
    // tails on each hop) only when walking a FILTER path — sort paths pass none,
    // which disables the searchability check. Seeded by the caller from the
    // queried card's annotations so the check uses the SAME route model the
    // search-doc generator uses.
    searchableRoutes?: string[],
    pathTraveled: string[] = [],
  ): Promise<any> {
    let pathSegments = path.split('.');
    let isLeaf = pathSegments.length === 1;
    let currentSegment = pathSegments.shift()!;
    let currentPath = removeBrackets(
      [...pathTraveled, currentSegment].join('.'),
    );
    let field = await getField(definition, currentPath, this.#definitionLookup);

    // Validate searchability as we cross each relationship hop. A filter that
    // continues past a `linksTo`/`linksToMany` whose target the search doc does
    // not carry would match nothing silently, so raise a distinct, actionable
    // error instead. `getField` above has already resolved this segment, so a
    // genuinely nonexistent field surfaces as the "nonexistent field" error
    // before we get here.
    let interiorRoutes: string[] | undefined;
    if (searchableRoutes !== undefined) {
      let { matched, tails } = matchSearchableRoutes(
        searchableRoutes,
        currentSegment,
      );
      interiorRoutes = tails;
      if (
        !isLeaf &&
        (field.type === 'linksTo' || field.type === 'linksToMany')
      ) {
        // A path stopping at the link's `id` reads only the always-present
        // `{ id }` sentinel, so it needs no expansion.
        let crossingToIdOnly =
          pathSegments.length === 1 && pathSegments[0] === 'id';
        if (field.query) {
          // Query-backed relationships are never in the search doc at all (not
          // even `{ id }`) — they can't be invalidated when matching cards
          // change — so nothing can be filtered through them.
          throw new FilterRefersToNonsearchableFieldError({
            type: definition.codeRef,
            path: [currentPath, ...pathSegments].join('.'),
            relationshipPath: currentPath,
            reason: 'query-backed',
          });
        }
        if (!matched && !crossingToIdOnly) {
          throw new FilterRefersToNonsearchableFieldError({
            type: definition.codeRef,
            path: [currentPath, ...pathSegments].join('.'),
            relationshipPath: currentPath,
            reason: 'not-searchable',
          });
        }
      }
    }

    // we use '[]' to denote plural fields as that has important ramifications
    // to how we compose our queries in the various handlers and ultimately in
    // SQL construction
    let traveled = [
      ...(pathTraveled ?? []),
      `${currentSegment}${isFieldPlural(field) ? '[]' : ''}`,
    ].join('.');
    if (isLeaf) {
      expression = await handleLeafField(definition, expression, traveled);
    } else {
      let passThru: FilterFieldHandler<any[]> = async (
        _definition,
        e: Expression,
      ) => e;
      // when dealing with an interior field that is not a leaf path segment,
      // the entrance and exit hooks allow you to decorate the expression for
      // the interior field before the interior's antecedant segment's
      // expression is processed and after the interior field's antecedant
      // segment's expression has been processed (i.e. recursing into the
      // antecedant field and recursing out of the antecedant field).
      let entranceHandler = handleInteriorField
        ? handleInteriorField.enter || passThru
        : passThru;
      let exitHandler = handleInteriorField
        ? handleInteriorField.exit || passThru
        : passThru;

      let interiorExpression = await this.walkFilterFieldPath(
        definition,
        pathSegments.join('.'),
        await entranceHandler(definition, expression, traveled),
        handleLeafField,
        handleInteriorField,
        interiorRoutes,
        traveled.split('.'),
      );
      expression = await exitHandler(definition, interiorExpression, traveled);
    }
    return expression;
  }
}

function traveledThruPlural(pathTraveled: string) {
  return pathTraveled.includes('[');
}

function trimTrailingBrackets(pathTraveled: string) {
  return pathTraveled.replace(/\[\]$/g, '');
}

function trimPathAtFirstPluralField(pathTraveled: string) {
  return pathTraveled.substring(0, pathTraveled.indexOf('['));
}

function convertBracketsToWildCards(pathTraveled: string) {
  return pathTraveled.replace(/\[\]/g, '[%]');
}

function removeBrackets(pathTraveled: string) {
  return pathTraveled.replace(/\[\]/g, '');
}

function isFieldPlural(field: FieldDefinition): boolean {
  return field.type === 'containsMany' || field.type === 'linksToMany';
}

// Seed the `searchable` route set from the queried card's own fields — the
// loaderless mirror of `base/searchable.ts`'s `seedSearchableRoutes`, reading
// `FieldDefinition.searchable` from the cached definition instead of the live
// field descriptor.
function seedSearchableRoutesFromDefinition(
  definition: Pick<Definition, 'fields' | 'fieldDefs'>,
): string[] {
  let routes: string[] = [];
  for (let [fieldName, defId] of Object.entries(definition.fields)) {
    routes.push(
      ...routesForField(fieldName, definition.fieldDefs[defId]?.searchable),
    );
  }
  return routes;
}

async function getField(
  definition: Definition,
  pathTraveled: string,
  definitionLookup: EngineDefinitionLookup,
): Promise<FieldDefinition> {
  let cleansedPath = removeBrackets(pathTraveled);
  let field = await getFieldDef(definition, cleansedPath, async (codeRef) => {
    if (!isResolvedCodeRef(codeRef)) {
      return undefined;
    }
    return await definitionLookup.lookupDefinition(codeRef);
  });
  if (!field) {
    if (isSyntheticSearchDocKey(currentField(pathTraveled))) {
      // this is a little awkward--we have the need to treat the synthetic
      // search-doc keys (see search-doc-keys.ts) as fields that we can query
      // against from the index (e.g. the cards grid sorts by the card's display
      // name via `_cardType`; a mixed cards+files search sorts/filters both row
      // types on `_title`, and dedups a card's dual-indexed `.json` file row
      // with `eq: { _isCardInstanceFile: false }`). the index-runner / prerender
      // meta route inject these into the searchDoc during index time. The string
      // field shape here is enough for the non-null string keys and the `IS
      // NULL` legacy spelling; `_isCardInstanceFile`'s boolean `eq: true/false`
      // is special-cased in `fieldEqFilter` so it never depends on the
      // adapter-specific `->>` rendering of a JSON boolean. Kept in sync with
      // the matcher shim (instance-filter-matcher.ts) and searchable-parity.ts.
      return {
        type: 'contains',
        isPrimitive: true,
        isComputed: false,
        fieldOrCard: {
          module: `${baseRealmRRI}card-api`,
          name: 'StringField',
        },
      } as FieldDefinition;
    }
    throw new Error(
      `Your filter refers to a nonexistent field "${cleansedPath}" on type ${stringify(
        definition.codeRef,
      )}`,
    );
  }
  return field;
}

function currentField(pathTraveled: string) {
  let cleansedPath = removeBrackets(pathTraveled);
  return cleansedPath.split('.').pop()!;
}

function assertIndexEntry<T>(obj: T): Omit<
  T,
  'source' | 'last_modified' | 'resource_created_at'
> & {
  last_modified: string | null;
  resource_created_at: string;
} {
  if (!obj || typeof obj !== 'object') {
    throw new Error(`expected index entry is null or not an object`);
  }
  if (!('last_modified' in obj)) {
    throw new Error(`expected index entry to have "last_modified" property`);
  }
  if (
    !('resource_created_at' in obj) ||
    typeof obj.resource_created_at !== 'string'
  ) {
    throw new Error(
      `expected index entry to have "resource_created_at" property`,
    );
  }
  return obj as Omit<T, 'source' | 'last_modified' | 'resource_created_at'> & {
    last_modified: string;
    resource_created_at: string;
  };
}

function tableFromOpts(opts: WIPOptions | undefined) {
  return opts?.pendingStagingId === undefined
    ? 'boxel_index'
    : stagedRows('boxel_index_pending', opts.pendingStagingId);
}

// The prerendered_html rows paired with the boxel_index rows `tableFromOpts`
// selects: the same pass's staged HTML rows for a staged read, the production
// table otherwise.
function prerenderedTableFromOpts(opts: WIPOptions | undefined) {
  return opts?.pendingStagingId === undefined
    ? 'prerendered_html'
    : stagedRows('prerendered_html_pending', opts.pendingStagingId);
}

// A pass's rows of a pending table, as a derived table the callers alias like
// the table it stands in for. The staging id is spliced into the statement
// text because the table expression is interpolated into it rather than built
// from parameters, so only the two shapes a batch mints are accepted.
const STAGING_ID_PATTERN = /^(job:\d+\.-?\d+|adhoc:[0-9a-f-]+)$/;
function stagedRows(
  table: 'boxel_index_pending' | 'prerendered_html_pending',
  stagingId: string,
) {
  if (!STAGING_ID_PATTERN.test(stagingId)) {
    throw new Error(`not a staging id: ${JSON.stringify(stagingId)}`);
  }
  return `(SELECT * FROM ${table} WHERE staging_id = '${stagingId}')`;
}

// HTML-channel LEFT JOIN: attaches the prerendered_html row (aliased `ph`) for
// each boxel_index row (aliased `i`) on their shared (url, realm_url, type)
// primary key. prerendered_html is the sole home of rendered output (the HTML
// formats, markdown, the deps carrying scoped-CSS URLs, the rendering
// generation, render errors); a boxel_index row without a matching
// prerendered_html row reads those as NULL (`ph.url IS NULL`) — no rendering
// exists yet. Being keyed on the primary key the join is 1:1, so it never
// fans out a `GROUP BY url` grouping. `icon_html` is not joined in: the icon
// renders in the index visit and lives on boxel_index. Exported (with
// `effectiveHasError`) so `findLiveInstanceGeneration` in media-cache.ts can
// build its realm-scoped raw-SQL twin of `liveInstanceGeneration` from the
// same fragments instead of re-deriving the liveness predicate.
export function prerenderedJoin(opts?: WIPOptions) {
  return `LEFT JOIN ${prerenderedTableFromOpts(
    opts,
  )} AS ph ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type`;
}

// Effective error state spans both channels: the index pass records
// dependency/compute failures on `boxel_index.error_doc`, while a format
// render failure lands on `prerendered_html.error_doc` (beside the
// last-known-good HTML it preserves). A row reads as errored when either
// channel holds an error. The index error wins the error_doc pick — it
// carries the dependency chain that error repair fans out over. A render
// error counts only while its row is at-or-newer than the index row's
// generation: a lower-generation render error predates the row's latest
// index pass (e.g. the content was since fixed) and must not gate the row —
// the fresh render lands on its own channel and re-runs live searches via
// the prerender_html event.
//
// The effective state is for readers of the prerendered output: searches
// that read renderings, the liveness gates of the capture routes, publishing.
// A reader of the card's data, a data-only search among them, asks the index
// channel alone (`INDEX_HAS_ERROR`), because a render failure leaves the data
// the index visit read intact. A data-only search's full-text `matches` skips
// a card with a current render error, whose markdown is left from its last
// good render, unless the search includes errors (the archived-realm probe
// standing in for a search of renderings).
// A transient render failure (a render timeout, a prerender request that
// failed transiently, a gateway failure: `isTransientRenderError`) says the
// render did not finish, not that the card is broken. The writer keeps the
// last good render over one instead of storing it as an error, and one stored
// on a row with no good render to keep (`noGoodRowToKeep`) counts. A transient
// error stored without that mark is legacy data, which this ignores
// (`ungatedRenderErrorSQL`, apart from a visit-request failure) and the
// reconcile sweep re-renders.
const RENDER_ERROR_IS_CURRENT = `(ph.url IS NOT NULL AND ph.error_doc IS NOT NULL AND ph.generation >= i.generation AND NOT ${ungatedRenderErrorSQL('ph')})`;

const INDEX_HAS_ERROR = `COALESCE(i.has_error, FALSE)`;

export function effectiveHasError(): string {
  return `(${INDEX_HAS_ERROR} OR ${RENDER_ERROR_IS_CURRENT})`;
}

// The current render error, as a column beside a data read's `SELECT i.*`.
// NULL when the render channel holds no current error.
const RENDER_ERROR_SELECT = `CASE WHEN ${RENDER_ERROR_IS_CURRENT} THEN ph.error_doc END AS render_error_doc`;

function effectiveErrorDoc(): string {
  return `CASE WHEN COALESCE(i.has_error, FALSE) THEN i.error_doc WHEN ${RENDER_ERROR_IS_CURRENT} THEN ph.error_doc ELSE i.error_doc END`;
}

// Appended after a `SELECT i.*` alongside PRERENDERED_HTML_SELECTS so the
// effective error state wins over the raw boxel_index columns
// (duplicate result columns resolve to the last one in both adapters).
const EFFECTIVE_ERROR_SELECTS = [
  `${effectiveHasError()} AS has_error`,
  `${effectiveErrorDoc()} AS error_doc`,
].join(', ');

// Maps a raw `file`-row search result to the `IndexedFile` view-model. Shared
// by `searchFiles` and the mixed `searchEntries` assembly loop (which builds
// a file's resource + native renderings from the same shape).
export function fileEntryFromResult(
  result: Partial<IndexRowWithHtml>,
): IndexedFile {
  let canonicalURL = result.url;
  if (!canonicalURL) {
    throw new Error('expected file search result to include url');
  }
  let lastModified =
    typeof result.last_modified === 'string'
      ? parseInt(result.last_modified)
      : (result.last_modified ?? null);
  let resourceCreatedAt =
    typeof result.resource_created_at === 'string'
      ? parseInt(result.resource_created_at)
      : (result.resource_created_at ?? null);
  let indexedAt =
    typeof result.indexed_at === 'string'
      ? parseInt(result.indexed_at)
      : (result.indexed_at ?? null);
  return {
    type: 'file',
    canonicalURL,
    searchDoc: (result.search_doc as Record<string, any> | null) ?? null,
    resource: (result.pristine_doc as FileMetaResource | null) ?? null,
    types: (result.types as string[] | null) ?? null,
    displayNames: (result.display_names as string[] | null) ?? null,
    deps: (result.deps as string[] | null) ?? null,
    isolatedHtml: result.isolated_html ?? null,
    headHtml: result.head_html ?? null,
    embeddedHtml:
      (result.embedded_html as { [refURL: string]: string } | null) ?? null,
    fittedHtml:
      (result.fitted_html as { [refURL: string]: string } | null) ?? null,
    atomHtml: result.atom_html ?? null,
    iconHtml: result.icon_html ?? null,
    markdown: result.markdown ?? null,
    // The search projections don't select the manifest — like an instance
    // search entry, whose `meta.captures` joins only on the single-card
    // GET — so this is null on the search path and populated on the
    // `getFile`/`getFiles` paths, whose SELECT carries `ph.captures`.
    captures: (result.captures as CaptureManifest | null) ?? null,
    lastModified,
    resourceCreatedAt,
    generation: result.generation ?? 0,
    htmlGeneration:
      (result as { html_generation?: number | null }).html_generation ??
      result.generation ??
      0,
    realmURL: result.realm_url ?? '',
    indexedAt,
  };
}

// The prerendered_html row's rendered output, appended after a `SELECT i.*`
// on the single-entry read paths. `icon_html` is excluded — the icon renders
// in the index visit and lives on boxel_index. `deps` is excluded too:
// `getInstance`/`getFile` expose `deps` for the dependency graph
// (`getCardDependencies`), which is boxel_index's; the scoped-CSS URLs needed
// to serve HTML come from `ph.deps` where HTML is served — the search
// selects, searchFiles, and retrieve-scoped-css.
const PRERENDERED_HTML_SELECTS = [
  'isolated_html',
  'head_html',
  'atom_html',
  'embedded_html',
  'fitted_html',
  'markdown',
  'captures',
]
  .map((col) => `ph.${col} AS ${col}`)
  .join(', ');

// The match count a page of `rows` rows gives when it came back short of its
// size, so it holds the last match: its offset plus its rows. `undefined` when
// the page is full, or empty past the first page, where the rows don't say how
// many matches there are.
function totalOfShortPage(
  page: NonNullable<Query['page']>,
  rows: number,
): number | undefined {
  let size = Number(page.size);
  let offset = Number(page.number ?? 0) * size;
  if (rows >= size || (rows === 0 && offset > 0)) {
    return undefined;
  }
  return offset + rows;
}

// A page's `LIMIT` and `OFFSET`, which are spliced into the statement rather
// than bound. The callers that reach the engine check that a page is numeric
// first, but none of those checks is the engine's own, and a query-backed
// field's page is written in a card definition, so the engine renders only a
// finite number and refuses anything else.
function pageLimitClause(page: NonNullable<Query['page']>): string {
  let size = Number(page.size);
  let offset = Number(page.number ?? 0) * size;
  if (!Number.isFinite(size) || !Number.isFinite(offset)) {
    throw new InvalidQueryError(
      `page size and number must be numbers, but found ${stringify({
        size: page.size,
        number: page.number,
      })}`,
    );
  }
  return `LIMIT ${size} OFFSET ${offset}`;
}

// SQLite LIKE treats `%` and `_` as wildcards. With `ESCAPE '\'` we can
// neutralize user-supplied wildcards by prefixing them (and the escape
// char itself) with a backslash before binding.
function escapeSqliteLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// The rows stored under any of a path filter's prefixes in the realm at
// `realmURL`. A row's `url` is its file's URL, so each prefix is turned into
// the URL the realm stores a file at that path under, and compared with it: a
// directory as a prefix of the URL, and a file as the whole URL. The
// comparison is exact and case-sensitive, as a path specifier's matching is.
// Postgres tests a prefix with `LIKE`, whose `%`, `_` and `\` are escaped, so
// an index on `url` serves it. SQLite's `LIKE` ignores case, so it tests where
// the prefix first appears instead. A filter with no prefixes, or with the
// realm's root among them, has no path limit.
function pathsCondition(paths: string[], realmURL: URL): CardExpression {
  let parsed = parsePathSpecifier(paths);
  if (!parsed.ok) {
    throw new InvalidQueryError(parsed.errors[0].message);
  }
  let limit = pathLimitOf(parsed.specifier);
  if (!limit) {
    return ['true'];
  }
  let { prefixes } = limit;
  let realm = new RealmPaths(realmURL);
  return any(
    prefixes.map((prefix): CardExpression => {
      let href = realm.fileURL(prefix.path).href;
      if (!prefix.directory) {
        return ['i.url =', param(href)];
      }
      return [
        dbExpression({
          pg: [
            'i.url LIKE',
            param(`${escapeSqliteLikePattern(href)}%`),
            `ESCAPE '\\'`,
          ],
          sqlite: ['instr(i.url,', param(href), ') = 1'],
        }),
      ];
    }),
  );
}

function assertNever(value: never) {
  return new Error(`should never happen ${value}`);
}

type FilterFieldHandler<T> = (
  definition: Definition,
  expression: T,
  pathTraveled: string,
) => Promise<T>;

interface FilterFieldHandlerWithEntryAndExit<T> {
  enter?: FilterFieldHandler<T>;
  exit?: FilterFieldHandler<T>;
}

// The `boxel_index` columns an `IndexedInstanceSource` is read from.
const INSTANCE_SOURCE_COLUMNS =
  'i.url, i.realm_url, i.generation, i.source_content_hash, i.types, i.pristine_doc, i.has_error, i.error_doc, i.diagnostics';

interface InstanceSourceRow {
  url: string;
  realm_url: string;
  generation: number;
  source_content_hash: string | null;
  types: string[] | null;
  pristine_doc: CardResource | null;
  has_error: boolean | null;
  error_doc: SerializedError | null;
  diagnostics: Diagnostics | null;
}

function instanceSourceFromRow(row: InstanceSourceRow): IndexedInstanceSource {
  return {
    url: row.url,
    realmURL: row.realm_url,
    generation: Number(row.generation),
    sourceContentHash: row.source_content_hash ?? null,
    types: row.types,
    instance: row.has_error ? null : row.pristine_doc,
    error: row.has_error ? row.error_doc : null,
    failureWithheld:
      !row.has_error &&
      verdictCoversRow(row.diagnostics ?? undefined, 'instance'),
  };
}
