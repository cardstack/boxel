import type { CardResource } from './resource-types.ts';
import type { SerializedError } from './error.ts';
import type { PgPrimitive } from './expression.ts';
import type { HostRouteTypeInfo, HostRoutesValidation } from './host-routes.ts';

export interface BoxelIndexTable {
  url: string;
  file_alias: string;
  generation: number;
  // Which host bundle rendered this row, as the ordering position the realm
  // server assigned that shell on first observing it. Distinct from
  // `generation` above, which counts this realm's own writes: that one says
  // when the row was written, this one says what rendered it, and a repair of
  // deploy-skewed rows needs the second question.
  //
  // `null` means no number reached the render — a realm server that could not
  // reach its database reports the shell token alone, and a prerender server
  // deployed ahead of one that reports the number sends none. Unknown rather
  // than old: the repair predicate is `< current`, which excludes null.
  //
  // A write stamp. Nothing that decides row liveness may read it.
  host_shell_generation: number | null;
  // Which version of the Node indexer computed this row's content, so what an
  // older version computed can be found after a deploy. It doesn't cover the
  // code that turns that content into a row (see `indexer-version.ts`). `null`
  // means the browser rendered the row, or it holds an error recorded without a
  // visit of its file. A deleted row keeps the version it had, so a search for
  // old rows leaves out `is_deleted`. A row has at most one of this and
  // `host_shell_generation`: no host renders what Node computes.
  //
  // A write stamp. Nothing that decides row liveness may read it.
  indexer_version: string | null;
  realm_url: string;
  type: 'instance' | 'file';
  has_error: boolean | null;
  // TODO in followup PR update this to be a document not a resource
  pristine_doc: CardResource | null;
  error_doc: SerializedError | null;
  search_doc: Record<string, PgPrimitive> | null;
  // `deps` is a list of URLs that the card depends on, either card URL's or
  // module URL's
  deps: string[] | null;
  // `last_known_good_deps` preserves deps from the most recent successful indexing
  // and is not overwritten during error cycles
  last_known_good_deps: string[] | null;
  // `types` is the adoption chain for card where each code ref is serialized
  // using `internalKeyFor()`
  types: string[] | null;
  display_names: string[] | null;
  // The icon renders in the index visit, so it lives here rather than on
  // `prerendered_html` with the other rendered output.
  icon_html: string | null;
  // The content hash of the source bytes this row's document was built from,
  // served as `meta.version` on the single-card card+json GET. A client sends
  // it back as the base its next write is computed against, and the realm
  // answers `baseMatched` by comparing that base against the bytes it executed
  // from — so the value has to identify the bytes behind `pristine_doc` and
  // nothing else. A version naming newer bytes than the document beside it
  // would turn a client's honest "I cannot confirm this" into a false
  // confirmation.
  //
  // Stamped from the render's own read of the source, which is the read whose
  // result is serialized into `pristine_doc`. The worker's separate read of the
  // same file (`reader.readFile` in the visit) is a different read that can see
  // different bytes, so it is not the one this comes from.
  //
  // Instance rows only. A file row's hash already rides inside its
  // `pristine_doc` as the file-meta resource's `contentHash`.
  //
  // Null means no pass has stamped the row, or the pass produced no document.
  // The GET then reports no version, which is what it did before this column
  // existed. Nothing that decides row liveness may read it.
  source_content_hash: string | null;
  // Every card the row's saved relationships link (`relationships.*.links.self`),
  // in dependency form. This is a different kind of dependency from `deps`:
  //
  //  - `deps` holds what the index visit read: modules, and linked cards whose
  //    data it loaded, through a `searchable` link or a `computeVia` that reads
  //    one. That data is copied into the search doc and computed values, so a
  //    change to it re-indexes the row.
  //  - `relationship_deps` holds every link, read or not. A card+json GET
  //    assembles `included` from these links when it serves the card, so a
  //    change to one must move the row's validator, but nothing in the row
  //    itself changes. The fan-out treats it as a render edge: the row is
  //    stamped with a new `indexed_at` and generation and its HTML is
  //    re-rendered, but it is not re-indexed (see `itemsThatReference`).
  //
  // A link read by a `computeVia` is in both, and the index edge wins. A plain
  // `linksTo(Pet)` with no `searchable` option is only here.
  //
  // Written on the split path only, for instance rows; null otherwise and on
  // rows written before the column existed.
  relationship_deps: string[] | null;
  indexed_at: string | null; // pg represents big integers as strings in javascript
  last_modified: string | null; // pg represents big integers as strings in javascript
  resource_created_at: string | null; // pg represents big integers as strings in javascript
  is_deleted: boolean | null;
  // Per-row render diagnostics. Carries the render timing breakdown
  // (launch/waits, render elapsed, host-side renderStage, top-N module
  // evaluations, etc.) plus non-timing render findings — notably
  // `brokenLinks`, the broken `linksTo` / `linksToMany` targets the
  // render surfaced. Populated on every updateEntry — success or error —
  // so operators can post-hoc investigate slow (but not failing) renders
  // and enumerate cards with broken links. See `Diagnostics` in `index.ts`.
  diagnostics: Record<string, unknown> | null;
  // Originating worker job id. Only present on the staging table
  // `boxel_index_pending` — the production `boxel_index` does not carry this
  // column, hence the field is optional.
  job_id?: number | null;
  // Which pass's staging a `boxel_index_pending` row belongs to: `job:<id>`,
  // shared by every attempt of that job so a retry can find (and skip) URLs
  // an earlier attempt already processed, or `adhoc:<pass id>` for a batch
  // that runs outside a job. Only present on the pending table.
  staging_id?: string;
}

// Prerendered HTML lives on its own channel, separate from the search-doc
// index in `boxel_index`. One row per (url, realm_url, type), one column per
// HTML format. `icon_html` deliberately is NOT here — the icon renders in the
// index visit and stays on `boxel_index`. `generation` correlates a rendering
// with the index data it belongs to (fresh when it equals the matching
// `boxel_index` row's generation). A render error rides on `error_doc` here;
// an index error rides on `boxel_index.error_doc`; an instance's effective
// error is the union of the two.
export interface PrerenderedHtmlTable {
  url: string;
  file_alias: string;
  realm_url: string;
  type: 'instance' | 'file';
  fitted_html: Record<string, string> | null;
  embedded_html: Record<string, string> | null;
  atom_html: string | null;
  head_html: string | null;
  isolated_html: string | null;
  // The full-text `matches` predicate and its GIN index read this column.
  markdown: string | null;
  // Scoped-CSS URLs / deps needed to serve the HTML. `last_known_good_deps`
  // is the fallback preserved through error cycles.
  deps: string[] | null;
  last_known_good_deps: string[] | null;
  generation: number;
  is_deleted: boolean | null;
  error_doc: SerializedError | null;
  rendered_at: string | null; // pg represents big integers as strings in javascript
  // The prerender-html visit's render diagnostics (launch/wait timings,
  // render elapsed, per-format render timings, the visit's HTTP correlation
  // id under `prerenderHtmlRequestId`). The index visit's breakdown rides on
  // `boxel_index.diagnostics`, so a row's indexing cost and its prerendering
  // cost are independently queryable. For render-error rows the same payload
  // is mirrored onto `error_doc.diagnostics`, matching the `boxel_index`
  // pattern. See `Diagnostics` in `index.ts`.
  diagnostics: Record<string, unknown> | null;
  // The declared-capture manifest: {name → {specHash, objectKey,
  // contentType, dims, …}} for every `static captures` slot the
  // prerender-html visit captured (or carried forward) for this row. Swaps
  // with the row on its existing generation counter like every other
  // artifact here. Null when captures weren't requested (no MediaCache
  // configured) or the card declares none; a slot whose capture failed is
  // simply absent (see `diagnostics.captureErrors`).
  captures: Record<string, unknown> | null;
  // The URL the stored HTML was rendered against (ADR 033 §1.8): the realm's
  // URL, or its canonical host URL. A row that keeps the HTML of an earlier
  // render after a failed one keeps that render's URL too. Null means the
  // realm's URL, as for every row written before the column existed.
  rendered_against_url: string | null;
  // The card rendered as a visitor who isn't signed in, for a realm with a host
  // URL (see `publicly-readable-prerender.ts`): its formats, what that render
  // read, how it ended, and the realm's publicly readable prerender epoch it
  // was rendered under. A copy is served only while that epoch is current. Null
  // on a file row, and on a row of a realm with no host URL.
  publicly_readable_prerender_isolated_html?: string | null;
  publicly_readable_prerender_head_html?: string | null;
  publicly_readable_prerender_atom_html?: string | null;
  publicly_readable_prerender_embedded_html?: Record<string, string> | null;
  publicly_readable_prerender_fitted_html?: Record<string, string> | null;
  publicly_readable_prerender_deps?: string[] | null;
  publicly_readable_prerender_status?: string | null;
  publicly_readable_prerender_epoch?: number | string | null;
  publicly_readable_prerender_diagnostics?: Record<string, unknown> | null;
  // Originating worker job id. Only present on the staging table
  // `prerendered_html_pending` — the production `prerendered_html` does not
  // carry this column, hence the field is optional.
  job_id?: number | null;
  // See `BoxelIndexTable.staging_id`. Only present on
  // `prerendered_html_pending`.
  staging_id?: string;
}

export interface RealmGenerationsTable {
  realm_url: string;
  current_generation: number;
  // Opaque token identifying the realm's loader epoch: re-minted by any
  // index pass whose invalidation set includes executable modules. The
  // /render route resets its loader when a render's threaded epoch differs
  // from the one the tab last cleared for. '0' is the no-epoch-yet
  // sentinel (a realm no pass with executables has committed against).
  loader_epoch: string;
  // Whether a from-scratch pass has ever committed for the realm. Set by
  // that commit and never cleared; an incremental pass leaves it alone.
  full_index_built: boolean;
}

// One row per committed index pass: the ledger of which pass took each
// generation of a realm. `realm_generations` holds only the newest generation;
// this says what every recent one was — which URLs its commit promoted, and
// what committed state the pass had started from. A row whose
// `base_generation` is below `generation - 1` belongs to a pass that ran while
// a peer committed.
export interface RealmIndexCommitsTable {
  realm_url: string;
  generation: number;
  // The `current_generation` the pass was set up against.
  base_generation: number;
  // Minted per batch, so the attempts of a retried job tell apart.
  pass_id: string;
  job_id: number | null;
  // The URLs the commit promoted, sorted. NULL for a full-realm pass, and for
  // a pass that moved too many rows to list; either way, read NULL as every
  // URL in the realm.
  urls: string[] | null;
  // The render-only dependents the commit restamped without promoting, sorted.
  // NULL exactly when `urls` is.
  render_only_urls: string[] | null;
  full_realm: boolean;
  // Epoch milliseconds.
  committed_at: number;
}

// The catch-all `realm_type_generations.type_key`. A lookup always folds this
// row in alongside the keys it asked for, so a pass that cannot name the types
// it touched — and a from-scratch rebuild, where a type whose last row
// vanished is named by nothing else — can move every type-scoped key at once
// by moving this one row.
export const ALL_TYPES_KEY = '*';

// A realm's per-card-type freshness watermarks: the newest generation seen on
// each channel among the rows carrying `type_key` in their adoption chain.
// `realm_generations` says when anything in the realm last moved; this says
// when a particular type last moved, which is what lets a cached search
// anchored on unrelated types stay reachable across a write.
//
// `type_key` is the `internalKeyFor` spelling `boxel_index.types` stores, so a
// query's type anchors address these rows directly. A realm with no row for a
// key reads as generation 0 on both channels: a type nothing has written yet
// cannot have moved, and the first write that touches it creates the row.
export interface RealmTypeGenerationsTable {
  realm_url: string;
  type_key: string;
  // The newest `realm_generations.current_generation` an index pass that
  // touched this type committed.
  index_generation: number;
  // The newest generation a prerendered-HTML swap covering a row of this type
  // published. Advances on its own once prerendering is split off the indexing
  // pass, which is why it is a separate column rather than a second reading of
  // the index leg.
  html_generation: number;
}

// Each type's rendered icon, stored once for its definition (ADR 079). A
// reader shows it ahead of the `icon_html` of the type's rows, and reads it
// through `definition-icons.ts`, which leaves out the icons a reader may not
// be able to read.
export interface DefinitionIconsTable {
  // The `internalKeyFor` spelling `boxel_index.types` stores.
  type_key: string;
  // The realm that holds the definition's module.
  realm_url: string;
  // The module's file URL, extension included, as `boxel_index.url` has it.
  module_url: string;
  icon_html: string;
  // The hash of the module source the icon was rendered from.
  source_hash: string;
  // Epoch milliseconds. Every write sets it to the current time: the
  // fingerprint in the search caches' keys is made from it.
  rendered_at: number;
}

export interface CardTypeSummary {
  code_ref: string;
  display_name: string;
  total: number;
  icon_html: string;
}

// Top-level shape of `realm_meta.value`. `instances` summarizes CardDef rows
// (boxel_index.type='instance') and `files` summarizes FileDef rows
// (boxel_index.type='file'). Both arrays use the same per-type-summary shape.
// CardsGrid's sidebar partitions these into the "All Cards" and "All Files"
// top-level groups.
//
// Legacy realms written before this column was partitioned stored `value` as a
// bare `CardTypeSummary[]` (instances only). Readers should call
// `normalizeRealmMetaValue` (defined below) to tolerate that shape during the
// transition until every realm has been reindexed.
export interface RealmMetaValue {
  instances: CardTypeSummary[];
  files: CardTypeSummary[];
  // The realm's host routes as the pass validated them, with the type
  // definitions it read (`IndexWriter`'s `done`). Absent from a value written
  // before the index stored them.
  hostRoutes?: StoredHostRoutes;
}

// The host routes a realm's index stored.
export interface StoredHostRoutes extends HostRoutesValidation {
  // The type definitions the routes were validated with, by
  // `typeLookupKey`; `null` for a type the index didn't find. A later read
  // of a type that fails for a reason that may pass validates with these.
  types?: Record<string, HostRouteTypeInfo | null>;
  // Set when a type read failed for a reason that may pass and no earlier
  // definition stood in for it, so its route was dropped. A read of the
  // routes then starts an index of realm.json, which reads the type again.
  retryTypeReads?: true;
}

export interface RealmMetaTable {
  generation: number;
  realm_url: string;
  value: RealmMetaValue;
  indexed_at: string | null;
}

// Tolerate the legacy `value` shape (a bare CardTypeSummary[]) stored before
// realm_meta was partitioned into instances/files. Once every realm has been
// reindexed, the array branch becomes dead code and can be removed.
export function normalizeRealmMetaValue(raw: unknown): RealmMetaValue {
  if (!raw) {
    return { instances: [], files: [] };
  }
  if (Array.isArray(raw)) {
    return { instances: raw as CardTypeSummary[], files: [] };
  }
  let value = raw as Partial<RealmMetaValue>;
  return {
    instances: value.instances ?? [],
    files: value.files ?? [],
  };
}

// Whether `raw` already carries both arms, so `normalizeRealmMetaValue` would
// hand it back as-is rather than synthesizing an arm it never had.
//
// The legacy shape is a bare `CardTypeSummary[]` of instances, and normalizing
// it fabricates `files: []`. That empty array is indistinguishable from a realm
// that genuinely has no file rows, so a caller that carries a prior value
// forward instead of recomputing it has to ask this first — otherwise it
// publishes the fabricated arm as though a pass had established it, and the
// realm's file types vanish from the sidebar. Recomputing is what re-establishes
// the arm, so a realm still on the legacy shape has to keep recomputing until
// one pass has written the partitioned one.
export function isPartitionedRealmMetaValue(
  raw: unknown,
): raw is RealmMetaValue {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  let value = raw as Partial<RealmMetaValue>;
  return Array.isArray(value.instances) && Array.isArray(value.files);
}

// The host routes a `realm_meta.value` holds, or undefined when it holds none.
export function storedHostRoutes(raw: unknown): StoredHostRoutes | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  let hostRoutes = (raw as Partial<RealmMetaValue>).hostRoutes;
  if (
    !hostRoutes ||
    !Array.isArray(hostRoutes.routes) ||
    !Array.isArray(hostRoutes.warnings)
  ) {
    return undefined;
  }
  let { types, retryTypeReads, statusCards } = hostRoutes;
  return {
    routes: hostRoutes.routes,
    warnings: hostRoutes.warnings,
    ...(statusCards &&
    typeof statusCards === 'object' &&
    !Array.isArray(statusCards)
      ? { statusCards }
      : {}),
    ...(types && typeof types === 'object' && !Array.isArray(types)
      ? { types }
      : {}),
    ...(retryTypeReads === true ? { retryTypeReads } : {}),
  };
}

export const coerceTypes = Object.freeze({
  deps: 'JSON',
  last_known_good_deps: 'JSON',
  relationship_deps: 'JSON',
  types: 'JSON',
  pristine_doc: 'JSON',
  error_doc: 'JSON',
  render_error_doc: 'JSON',
  search_doc: 'JSON',
  embedded_html: 'JSON',
  fitted_html: 'JSON',
  display_names: 'JSON',
  is_deleted: 'BOOLEAN',
  has_error: 'BOOLEAN',
  last_modified: 'VARCHAR',
  resource_created_at: 'VARCHAR',
  indexed_at: 'VARCHAR',
  rendered_at: 'VARCHAR',
  value: 'JSON',
  diagnostics: 'JSON',
  captures: 'JSON',
  publicly_readable_prerender_embedded_html: 'JSON',
  publicly_readable_prerender_fitted_html: 'JSON',
  publicly_readable_prerender_deps: 'JSON',
  publicly_readable_prerender_diagnostics: 'JSON',
});
