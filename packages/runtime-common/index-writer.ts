import { flatten, isEqual } from 'lodash-es';
import {
  type CardResource,
  type JobInfo,
  jobIdentity,
  trimExecutableExtension,
  hasExecutableExtension,
  passInvalidatesExecutables,
  RealmPaths,
  unixTime,
  logger,
} from './index.ts';
import { rri } from './realm-identifiers.ts';
import { executableExtensions } from './constants.ts';
import { isUrlLike, type VirtualNetwork } from './virtual-network.ts';
import { normalizeDependencyForLookup } from './index-runner/dependency-normalization.ts';
import {
  getCreatedTime,
  ensureFileCreatedAt,
  getContentMeta,
  getFileMetaForPaths,
} from './file-meta.ts';
import {
  type Expression,
  type Querier,
  param,
  separatedByCommas,
  addExplicitParens,
  asExpressions,
  every,
  any,
  query,
  upsert,
  dbExpression,
  upsertMultipleRows,
} from './expression.ts';
import {
  clampSerializedError,
  continuesTransientRenderRun,
  isTransientRenderError,
  renderErrorSummary,
  TRANSIENT_RENDER_FAILURE_RETRY_CAP,
  sanitizeForJsonb,
  type SerializedError,
} from './error.ts';
import { unwrittenTransientAttempts } from './prerender-html-reconcile.ts';
import type { DBAdapter } from './db.ts';
import type { CaptureManifest } from './capture-spec.ts';
import type { RealmMetaTable } from './index-structure.ts';
import {
  hostRouteTypeRefs,
  hostRoutesReadURL,
  readRawHostRoutingRules,
  realmConfigCardURL,
  typeLookupKey,
  validateHostRoutes,
  type HostRouteTypeInfo,
  type HostRouteTypeReads,
} from './host-routes.ts';
import type { FileMetaResource } from './resource-types.ts';
import type { DeclaredCaptureError, Diagnostics } from './index.ts';
import {
  ALL_TYPES_KEY,
  coerceTypes,
  isPartitionedRealmMetaValue,
  storedHostRoutes,
  type BoxelIndexTable,
  type CardTypeSummary,
  type StoredHostRoutes,
  type PrerenderedHtmlTable,
  type RealmGenerationsTable,
  type RealmIndexCommitsTable,
  type RealmMetaValue,
} from './index-structure.ts';
import { v4 as uuidv4 } from '@lukeed/uuid';
import { md5 } from 'super-fast-md5';
import {
  isScopedCSSRequest,
  isHashedScopedCSSRequest,
  parseScopedCSSRequest,
  encodeHashedScopedCSSRequest,
} from './scoped-css.ts';
import {
  INCREMENTAL_INDEX_JOB_TIMEOUT_SEC,
  indexingConcurrencyGroup,
  systemInitiatedIndexPriority,
} from './jobs/indexing.ts';
import { queueClaimOf, withoutQueueClaim } from './jobs/queue-claim.ts';
import {
  overlayStagedRows,
  realmFillsValues,
  removeTombstonedOwners,
} from './invalidation/watches.ts';
import { sourceWithFilledValues } from './invalidation/render-source.ts';
import { pause, pausing, validationRounds } from './invalidation/jitter.ts';
import { readAsRecorded, rowPatchPassId } from './invalidation/revisit.ts';
import { computeContentHash } from './content-hash.ts';
import type { Lane } from './jobs/lane-family.ts';

// One element of a Postgres array literal (`{"a","b"}`), quoted so a comma,
// brace, space or quote in a URL stays inside its element.
function textArrayElement(value: string): string {
  return `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

// Whether a search doc already holds the value a patch would merge in. A link
// is patched as its id alone, and a row built by a pass may hold the linked
// card's fields beside the id, so a link is compared by id.
function holdsStoredValue(held: unknown, value: unknown): boolean {
  if (
    value !== null &&
    typeof value === 'object' &&
    isEqual(Object.keys(value), ['id'])
  ) {
    return (
      held !== null &&
      typeof held === 'object' &&
      (held as { id?: unknown }).id === (value as { id: unknown }).id
    );
  }
  return isEqual(held ?? null, value ?? null);
}

export class IndexWriter {
  #dbAdapter: DBAdapter;
  constructor(dbAdapter: DBAdapter) {
    this.#dbAdapter = dbAdapter;
  }

  async createBatch(
    realmURL: URL,
    virtualNetwork: VirtualNetwork,
    jobInfo?: JobInfo,
    opts?: {
      splitPrerenderHtml?: boolean;
      prerenderHtmlOnly?: boolean;
    },
  ) {
    let batch = new Batch(
      this.#dbAdapter,
      realmURL,
      virtualNetwork,
      jobInfo,
      opts,
    );
    await batch.ready;
    return batch;
  }

  #query(expression: Expression) {
    return query(this.#dbAdapter, expression, coerceTypes);
  }

  // Merges a few stored fields into live index rows, as one small commit with
  // no staging and no render (see `Batch.patchRows`).
  async patchRows(
    realmURL: URL,
    virtualNetwork: VirtualNetwork,
    patches: RowPatch[],
    opts?: PatchRowsOptions,
  ): Promise<PatchRowsResult> {
    let batch = await this.createBatch(realmURL, virtualNetwork);
    return await batch.patchRows(patches, opts);
  }

  async isNewIndex(realm: URL): Promise<boolean> {
    let [row] = (await this.#query([
      'SELECT current_generation FROM realm_generations WHERE realm_url =',
      param(realm.href),
    ])) as Pick<RealmGenerationsTable, 'current_generation'>[];
    return !row;
  }
}

// Fields to merge into one live instance row, in the forms the row holds them.
export interface RowPatch {
  // The row's URL: the card's file URL.
  url: string;
  // Merged into `search_doc`, key by key.
  searchDoc?: Record<string, unknown>;
  // Removed from `search_doc`: the keys a pass leaves out for the value the
  // document now holds, an empty number for one.
  searchDocRemove?: string[];
  // Merged into the `attributes` and `relationships` of `pristine_doc`.
  attributes?: Record<string, unknown>;
  relationships?: Record<string, unknown>;
  lastModified?: number;
  // The file this patch was built from. Given, the row's content is left
  // alone unless `realm_file_meta` still names these bytes for the path:
  // another hash there means a later write is durable, and its own patch or
  // its pass carries what the row should hold.
  source?: { path: string; contentHash: string };
  // Search-doc keys whose values from before the patch the caller wants back.
  readBack?: string[];
  // False leaves this URL out of the URLs the commit's ledger row names, so
  // no pass in flight visits the card again because of this patch. For a
  // value a pass could not have produced by visiting: one a rule filled,
  // which a pass carries forward from where it is kept instead. The commit
  // is recorded either way.
  visited?: false;
  // What to build the card's row from when it has no live one: a card just
  // created, whose first index pass has not landed. The row gets only what
  // is given here, and the pass that follows replaces it in full. Needs
  // `source`: the row is built only while `realm_file_meta` still names
  // these bytes for the path.
  create?: {
    // The card's type and every type above it, as a row's `types` lists them.
    types: string[];
    // The card's document, which becomes `pristine_doc`.
    resource: Record<string, unknown>;
    // The whole `search_doc`.
    searchDoc: Record<string, unknown>;
  };
  // True for a card whose file was removed: its live row is marked deleted,
  // as a pass's tombstone marks it, so no search returns it. Needs
  // `source.path`: the row is left alone if `realm_file_meta` names a file
  // there again.
  remove?: true;
}

export interface PatchRowsOptions {
  // Runs first in the commit's transaction, with the commit lock held, and
  // returns more patches for the same commit. For a caller that must write
  // rows of its own in the commit that patches the index. It runs again if
  // the transaction is rolled back and retried, so everything it does must
  // go through `run`.
  prepare?: (
    run: (expression: Expression) => Promise<Record<string, unknown>[]>,
  ) => Promise<RowPatch[]>;
}

export interface PatchedRow {
  url: string;
  // patched: the fields were merged in. unchanged: the row held them already,
  // or the patch carried none. superseded: a later write is durable. errored:
  // the row records a failed pass and was left alone. missing: the URL has no
  // live instance row and the patch gave nothing to build one from. created:
  // it had none and one was built. removed: its row was marked deleted.
  outcome:
    | 'patched'
    | 'unchanged'
    | 'superseded'
    | 'errored'
    | 'missing'
    | 'created'
    | 'removed';
  types: string[];
  // The `readBack` keys as the row held them before this commit.
  old: Record<string, unknown>;
}

export interface PatchRowsResult {
  // The generation the patch committed under, or the realm's current
  // generation when no row changed and nothing was committed.
  generation: number;
  committed: boolean;
  rows: PatchedRow[];
  commitLockWaitMs: number;
}

export type IndexEntry = InstanceEntry | IndexErrorEntry | FileEntry;
export type LastModifiedTimes = Map<
  string,
  { type: string; lastModified: number | null; hasError: boolean }
>;

export interface InstanceEntry {
  type: 'instance';
  lastModified: number;
  resourceCreatedAt: number;
  resource: CardResource;
  searchData: Record<string, any>;
  // The visit's HTML half. A fused batch's `updateEntry` lands these on the
  // prerendered_html channel; a split-mode index visit produces none (its
  // spawned `prerender_html` job renders them on its own channel instead).
  // `iconHTML` is the exception — the icon renders in the index visit and is
  // written to `boxel_index.icon_html` in both modes.
  isolatedHtml?: string;
  headHtml?: string;
  embeddedHtml?: Record<string, string>;
  fittedHtml?: Record<string, string>;
  atomHtml?: string;
  iconHTML?: string;
  markdown?: string;
  types: string[];
  displayNames: string[];
  deps: Set<string>;
  // The content hash of the stored source the render read to produce
  // `resource`, persisted to `boxel_index.source_content_hash` and served as
  // `meta.version` on the card+json GET.
  //
  // Reported by the render rather than computed here, because a client sends it
  // back as the base its next write is computed against and the realm answers
  // `baseMatched` from it. The worker's own read of the same file is a separate
  // `card+source` GET that can be answered by a different replica, so a hash
  // taken from there can describe bytes the document was not built from.
  //
  // Undefined when the render produced no fingerprint — an older prerenderer,
  // or a render that built no card document. The column is then null and the
  // GET reports no version, which is what it did before the column existed.
  sourceContentHash?: string;
  // The dependency forms of the cards `resource`'s relationships name,
  // persisted to `boxel_index.relationship_deps`. On the split path the index
  // visit renders no format, so a link the card only renders is in neither
  // `deps` nor, until its `prerender_html` job runs, `prerendered_html.deps`.
  // This keeps the card reachable from those links in the meantime.
  relationshipDeps?: Set<string>;
  // Per-row render timing diagnostics (launch/waits/render timings
  // plus host-side breadcrumbs). Populated from the Prerenderer's
  // `response.meta` and persisted onto `boxel_index.diagnostics`.
  // Not tied to `has_error` — we persist this for successful rows too
  // so operators can retrospectively answer "why did this instance
  // take N seconds on the last reindex?".
  diagnostics?: Diagnostics;
}

export interface IndexErrorEntry {
  type: 'instance-error' | 'file-error';
  error: SerializedError;
  types?: string[];
  searchData?: Record<string, any>;
  cardType?: string;
  // See InstanceEntry.diagnostics. On the error path, the
  // same payload is also copied into `error_doc.diagnostics` at
  // write time so the UI read path keeps working unchanged.
  diagnostics?: Diagnostics;
}

export type InstanceErrorIndexEntry = IndexErrorEntry & {
  type: 'instance-error';
};
export type FileErrorIndexEntry = IndexErrorEntry & { type: 'file-error' };
export type SearchIndexErrorEntry =
  | InstanceErrorIndexEntry
  | FileErrorIndexEntry;
export type SearchIndexEntry =
  | InstanceEntry
  | SearchIndexErrorEntry
  | FileEntry;

export interface DependencyIndexRow {
  url: string;
  type: BoxelIndexTable['type'];
  deps: string[] | null;
  hasError: boolean;
  isDeleted: boolean;
  errorDoc: SerializedError | null;
}

function isErrorEntry(entry: { type: string }): entry is IndexErrorEntry {
  return entry.type === 'instance-error' || entry.type === 'file-error';
}

export interface FileEntry {
  type: 'file';
  lastModified: number;
  resourceCreatedAt: number;
  deps: Set<string>;
  searchData?: Record<string, any>;
  resource?: FileMetaResource | null;
  types?: string[];
  displayNames?: string[];
  // See InstanceEntry: the visit's HTML half, landed on the prerendered_html
  // channel by a fused batch; `iconHTML` goes to `boxel_index.icon_html`.
  isolatedHtml?: string;
  headHtml?: string;
  embeddedHtml?: Record<string, string>;
  fittedHtml?: Record<string, string>;
  atomHtml?: string;
  iconHTML?: string;
  markdown?: string;
  // See InstanceEntry.diagnostics.
  diagnostics?: Diagnostics;
}

// One prerendered_html row's declared-capture state, as
// `priorCaptureStates` reads it back for the next pass over the same URL.
export interface PriorCaptureState {
  manifest: CaptureManifest | null;
  captureErrors: DeclaredCaptureError[] | null;
  captureFailureRenders: number | null;
}

// The per-URL write payloads of a `prerenderHtmlOnly` batch — the HTML half
// of an index entry. `PrerenderedHtmlEntry` lands a fresh rendering;
// `PrerenderedHtmlErrorEntry` records a render failure while preserving the
// last-known-good HTML already in production `prerendered_html`.
export interface PrerenderedHtmlEntry {
  type: 'instance' | 'file';
  isolatedHtml?: string | null;
  headHtml?: string | null;
  embeddedHtml?: Record<string, string> | null;
  fittedHtml?: Record<string, string> | null;
  atomHtml?: string | null;
  markdown?: string | null;
  deps: string[];
  // The prerender-html visit's render diagnostics (launch/wait timings,
  // render elapsed, per-format render timings, `prerenderHtmlRequestId`).
  // Persisted onto `prerendered_html.diagnostics` — the render-channel
  // analog of `InstanceEntry.diagnostics`, populated for successful rows
  // too so operators can retrospectively answer "why did this rendering
  // take N seconds?".
  diagnostics?: Diagnostics;
  // The declared-capture manifest for this row — every slot the visit
  // captured or carried forward. Absent/null clears the column: the
  // manifest always reflects what THIS pass captured, never a stale one.
  captures?: CaptureManifest | null;
}

export interface PrerenderedHtmlErrorEntry {
  type: 'instance-error' | 'file-error';
  error: SerializedError;
  // See PrerenderedHtmlEntry.diagnostics: the failing render's own
  // breakdown. Also mirrored onto `error_doc.diagnostics` at write time,
  // matching the `boxel_index` error-row pattern.
  diagnostics?: Diagnostics;
}

// The invalidation set an index pass threads to its `prerender_html` job:
// each URL tagged with whether it is a genuine deletion (stays tombstoned)
// or a re-render. Structurally identical to `IncrementalChange`
// (tasks/indexer.ts) — declared here so the writer layer doesn't import
// from the task layer.
export interface PrerenderedHtmlChange {
  url: string;
  operation: 'update' | 'delete';
}

// The copy of a row's diagnostics its `error_doc` carries. That copy is served
// to whoever reads the broken card — the card error response's
// `meta.diagnostics`, which the error panel renders and "send error to AI
// assistant" pastes verbatim — so it leaves out `queueClaim`: a writer lane's
// group names the user whose pass wrote the row, which the `diagnostics`
// column keeps for operators and a reader of the card has no need for.
function errorDocDiagnostics(diagnostics: Diagnostics): Diagnostics {
  return withoutQueueClaim(diagnostics);
}

function withoutScopedCSS(deps: string[]): string[] {
  return deps.filter((dep) => !isScopedCSSRequest(dep));
}

// The HTML half of a fused-visit index entry, in the shape the
// prerendered_html writer consumes. A fused visit produces one combined
// index+render diagnostics blob; the whole blob rides on both channels'
// rows.
function prerenderedHtmlEntryFrom(
  entry: SearchIndexEntry,
  diagnostics: Diagnostics,
): PrerenderedHtmlEntry | PrerenderedHtmlErrorEntry {
  if (isErrorEntry(entry)) {
    return { type: entry.type, error: entry.error, diagnostics };
  }
  return {
    type: entry.type,
    isolatedHtml: entry.isolatedHtml ?? null,
    headHtml: entry.headHtml ?? null,
    embeddedHtml: entry.embeddedHtml ?? null,
    fittedHtml: entry.fittedHtml ?? null,
    atomHtml: entry.atomHtml ?? null,
    markdown: entry.markdown ?? null,
    deps: [...entry.deps],
    diagnostics,
  };
}

// Whether a single verdict array names the row type about to be written.
// Presence *and* membership: the mark names which of a visit's rows it applies
// to, so a card render that failed for the environment's reasons cannot
// withhold a file row that failed for its own.
//
// Absence means no verdict, never "attributable" — a response from anything
// that does not stamp this (a server predating the field, which a worker sees
// throughout a rolling deploy) must not read as licence to withhold a row.
function verdictArrayCoversRow(
  verdict: ('instance' | 'file')[] | undefined,
  type: 'instance' | 'file',
): boolean {
  return Array.isArray(verdict) && verdict.includes(type);
}

// Whether *any* of the prerender server's unattributability verdicts covers
// this row. The verdicts differ only in why the failure was the environment's
// — a stale host shell mid-deploy, or a gateway/network failure on a fetch the
// render made — and the write site treats them the same: keep the prior good
// render rather than publish the failure as the card's content. Kept as
// distinct fields so the recorded reason survives for an operator to read and
// so each cause can have its own reconcile cadence, but unified here because
// the withholding decision is identical.
export function verdictCoversRow(
  diagnostics: Diagnostics | undefined,
  type: 'instance' | 'file',
): boolean {
  return (
    verdictArrayCoversRow(diagnostics?.staleShellFailure, type) ||
    verdictArrayCoversRow(diagnostics?.gatewayFailure, type) ||
    verdictArrayCoversRow(diagnostics?.transientRenderFailure, type)
  );
}

// The transient-failure verdict for a row about to be written: the row type,
// what failed, and the run of failed renders it belongs to. The run is what the
// reconcile sweep's bounded, backed-off retries key on, and what
// `_indexing-errors` reports once it passes `TRANSIENT_RENDER_FAILURE_RETRY_CAP`.
// This render extends the prior row's run when it is that run's due retry
// (`continuesTransientRenderRun`), and otherwise starts a run of its own. The
// prior run counts the retries that died without writing the row
// (`Batch.#priorTransientRun`), so the run written is the sweep's count of
// failed attempts. A successful render replaces the row's diagnostics and so
// ends the run. The job that wrote the attempt is recorded so the sweep can
// tell a later retry job that died before writing
// (`transientRenderFailureJobId`).
function stampTransientRenderFailure(
  diagnostics: Diagnostics,
  type: 'instance' | 'file',
  error: SerializedError,
  prior: TransientRun | undefined,
  jobInfo: JobInfo | undefined,
): Diagnostics {
  return {
    ...diagnostics,
    transientRenderFailure: [type],
    transientRenderFailureRenders:
      prior && continuesTransientRenderRun(prior, Date.now())
        ? prior.failedRenders + 1
        : 1,
    transientRenderError: renderErrorSummary(error),
    ...(jobInfo && jobInfo.jobId >= 0
      ? { transientRenderFailureJobId: jobInfo.jobId }
      : {}),
  };
}

// A row's run of transient failures as the reconcile sweep counts it: the
// failed attempts its writers recorded plus the retries that died before
// writing it, and when the last of them was made (epoch ms).
interface TransientRun {
  failedRenders: number;
  attemptedAt: number;
}

// A row's production version, as far as its run of transient failures goes:
// when it was written (`indexed_at` or `rendered_at`) and its diagnostics.
interface PriorTransientAttempt {
  url: string;
  type: string;
  diagnostics: Diagnostics | null;
  attemptedAt: unknown;
}

// Rows held in the write-behind buffer before a flush is forced (see
// `Batch.bufferEntry`). Dependency reads flush earlier; this only bounds
// memory across long runs of dependency-free files. Renders dwarf the writes,
// so even a forced flush lands in a render's shadow.
const WRITE_BUFFER_FLUSH_THRESHOLD = 100;

// Approximate bytes of row content held in the write-behind buffer before a
// flush is forced, whatever the row count. A row's size is the size of what
// it carries, and a file row carries its extracted attributes twice (in
// `pristine_doc` and `search_doc`): a few kilobytes for most files, but the
// whole text for a large text file. A flush holds the buffered rows several
// times over at its peak (the entries, their serialized JSON, the driver's
// copy of the statement), so the buffer has to be bounded by what it holds
// rather than by how many rows it holds. The same budget bounds each upsert a
// flush sends, measured on the prepared rows, because an error row takes on
// its last-known-good production row when prepared and so outgrows its size
// in the buffer. At this budget a buffer of typical-sized rows (tens of
// kilobytes) still reaches the row-count threshold first, and a flush peaks
// at tens of megabytes however large the realm's files are.
const WRITE_BUFFER_FLUSH_BYTES = 8 * 1024 * 1024;

// Type-watermark rows written per statement. The set is bounded by the
// realm's type vocabulary rather than its row count, so this only has to keep
// a realm with an unusually large one inside the driver's bound-parameter
// ceiling.
const TYPE_STAMP_CHUNK = 200;

// Touched types past which a pass rebuilds its whole type summary instead of
// recomputing the touched entries and carrying the rest forward. A pass that
// moved this many types is recomputing most of the realm's vocabulary anyway,
// so the scoped form stops being a saving while still binding one parameter
// per key — the same bound-parameter ceiling `TYPE_STAMP_CHUNK` keeps clear of.
const SCOPED_TYPE_SUMMARY_MAX_TYPES = 200;

// How `realm_meta.value` is ordered, shared by both rollup paths so they cannot
// order the same set differently.
//
// `code_ref` is the tiebreak, and it is what makes this a total order: display
// names are not unique — several types can share one, and `MAX(display_names->>0)`
// is NULL for any type none of whose rows carry a label, so those all tie with
// each other. Without a tiebreak the database is free to return tied entries in
// any order, and the scoped path breaks such ties by which arm of its union a
// row came from — so an edit to one type would reshuffle unrelated ones in the
// sidebar. `code_ref` is the group key, so it is unique within each arm.
const TYPE_SUMMARY_ORDER_BY = `ORDER BY display_name ASC NULLS LAST, code_ref ASC`;

// Prefixed onto the realm URL to form the index swap's commit-lock key, so the
// key cannot coincide with any other advisory lock taken on a realm.
const INDEX_COMMIT_LOCK_NAMESPACE = 'index-commit:';

// Where index passes stage their rows until their commit promotes them.
const PENDING_TABLES = ['boxel_index_pending', 'prerendered_html_pending'];

// The columns a staged tombstone sets, besides its key. A tombstone is staged
// with only these, and the swap applies them to the production row in place,
// so everything else on that row stays as production holds it.
const INDEX_TOMBSTONE_COLUMNS = [
  'file_alias',
  'generation',
  'is_deleted',
  'has_error',
  'error_doc',
  'diagnostics',
];
const HTML_TOMBSTONE_COLUMNS = [
  'file_alias',
  'generation',
  'is_deleted',
  'error_doc',
  'diagnostics',
  'rendered_at',
];

// How long an ad-hoc staging (a batch outside a job) goes without a write
// before a commit's janitor clears it. Nothing records whether the batch that
// staged it is still running, so this has to outlast the longest ad-hoc batch
// — an in-browser from-scratch index of a large realm, which runs minutes.
const ADHOC_STAGING_ABANDONED_MS = 24 * 60 * 60 * 1000;

// The `staging_id` of a job's attempt: the job and the reservation the attempt
// runs under, so each attempt stages apart from every other.
export function jobStagingId(jobId: number, reservationId: number): string {
  return `job:${jobId}.${reservationId}`;
}

// How long a realm's `realm_index_commits` rows are kept. Each commit prunes
// its own realm's older rows, so the ledger stays bounded by commit rate.
const INDEX_COMMIT_LEDGER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Rows a commit's ledger entry lists before it stops listing them and reads as
// "every URL in the realm" instead. The widest incremental fan-outs seen in
// practice are a few hundred rows — a card that hundreds of others render —
// so ordinary passes are listed exactly. A pass past this is a realm-wide
// event such as an edit to a widely adopted module, and listing it would put a
// realm-sized array on the ledger for every such commit.
const INDEX_COMMIT_LEDGER_MAX_URLS = 2000;

// How many times a commit rolls back to re-visit what peer commits made stale
// (see `CommitValidation`) before it commits anyway and leaves the rest to a
// follow-up job. A round re-visits only what the peers that committed during
// the previous one touched, so it is normally far smaller than the pass. The
// cap is for a realm whose peers keep committing over the same cards, which
// would otherwise hold the pass open for as long as they do.
export const COMMIT_VALIDATION_MAX_ROUNDS = 3;

// One `boxel_index` row as `existingIndexTypes` reads it back.
interface ExistingIndexRowType {
  type: BoxelIndexTable['type'];
  isDeleted: boolean;
  cardTypes: string[] | null;
}

// One consumer `itemsThatReference` found for a path. `renderEdge` is true
// when the consumer references the path only from its `prerendered_html.deps`
// — its HTML used the path, its index visit did not.
interface ReferencingItem {
  url: string;
  alias: string | null;
  type: BoxelIndexTable['type'];
  renderEdge: boolean;
}

// The state of one transitive walk of the reference graph in `invalidate()`.
interface FanOutWalk {
  // Reference scans keyed by path, shared between walks so a path the index
  // walk already scanned costs the full walk nothing.
  references: Map<string, Promise<ReferencingItem[]>>;
  followRenderEdges: boolean;
  visited: Set<string>;
  // Whether the walk stops at what the pass already visits. A fan-out that
  // grows the pass does, since everything past such a node is already in the
  // pass; `reach` does not, since it asks what a change reaches on its own.
  stopsAtPass: boolean;
}

// The node a dependent row `row` is recursed through, as SQL over that row's
// `url`, `file_alias` and `type`: what `invalidationTraversalAlias` answers.
// Spelled from `executableExtensions`, with its `.d.ts` exception, so it
// agrees with the `hasExecutableExtension` the node-by-node walk uses.
function nextNodeSQL(row: string): string {
  let executable = executableExtensions
    .map((extension) => extension.slice(1))
    .join('|');
  return `CASE WHEN ${row}.type = 'instance' THEN ${row}.url
      WHEN ${row}.file_alias IS NOT NULL AND ${row}.url ~ '\\.(${executable})$' AND ${row}.url !~ '\\.d\\.ts$' THEN ${row}.file_alias
      ELSE ${row}.url END`;
}

export interface BatchDoneResult extends PendingCleanupResult {
  totalIndexEntries: number;
  // How many times the swap's transaction ran: 1 unless a deadlock or
  // serialization failure rolled it back and it ran again.
  swapAttempts: number;
  // Wall-clock spent on attempts that rolled back, so it can be subtracted
  // from the swap's total to get the time of the attempt that committed.
  swapRetryMs: number;
  // How long the committing attempt waited for the realm's commit lock, i.e.
  // for another pass of the same realm to finish committing. Absent for a
  // `prerenderHtmlOnly` batch, which takes no commit lock.
  commitLockWaitMs?: number;
  // Present when the commit checked peer passes that committed while this one
  // ran (see `CommitValidation`). `validationMs` is the wall of every check
  // and every re-visit round, `validationRounds` how many times the commit
  // rolled back to re-visit, `revisitCount` the URLs those rounds re-visited,
  // and `extendCount` the peer-committed URLs the pass extended to, both
  // summed across rounds.
  validationMs?: number;
  validationRounds?: number;
  revisitCount?: number;
  extendCount?: number;
  // The `incremental-index` job the commit enqueued, in its own transaction,
  // when the rounds ran out with rows still stale.
  followUpJobId?: number;
  // The `incremental-index` job the commit enqueued, in its own transaction,
  // to re-index the dependents this pass left (see `LeavesDependents`), and
  // how many it left.
  dependentsJobId?: number;
  leftDependents?: number;
}

// How a pass leaves its change's dependents to another pass when there are
// more of them than it should index itself. `Batch.invalidate` then stages
// only the URLs it was given (and the rows that share their files), and the
// commit enqueues one `incremental-index` job in `lane` over the dependents,
// in the commit's own transaction: the job exists exactly when the rows it
// renders against do, and starts only after they are committed.
export interface LeavesDependents {
  // Leave the dependents only when there are more than this many.
  over: number;
  lane: Lane;
  // The args of the job that re-indexes `urls`.
  jobArgs(urls: string[]): Record<string, unknown>;
}

// What a commit does about peer passes of its realm that committed while it
// ran. Handed to `Batch.done` only by a pass that can re-visit a URL: the
// index runner's from-scratch and incremental passes. A batch that cannot —
// the setup-error recording, the worker's failed-entry marking — commits
// without it, and so without checking its peers.
export interface CommitValidation {
  // Re-visits `round.urls` into this batch the way the pass's visit loop did,
  // against the files and the index as they stand now. Called between commit
  // attempts, with the commit lock released.
  revisit(round: CommitValidationRound): Promise<void>;
  // The args of the `incremental-index` job that re-indexes `urls` when the
  // rounds run out and peers still leave some of this pass's rows stale.
  // Absent when the pass has no way to build them; the commit then goes
  // ahead without one and says so in the log.
  followUpJobArgs?(urls: string[]): Record<string, unknown>;
}

export interface CommitValidationRound {
  // 1 for the first re-visit.
  round: number;
  // Every URL to re-visit, sorted: the pass's own URLs a peer's commit made
  // stale, and the fan-out of the peer-committed URLs the pass extends to.
  urls: string[];
  // What the extension added to the pass: index-visited URLs new to its
  // invalidation set, and new render-only dependents. Nothing the pass has
  // announced to its HTML job names these.
  addedURLs: string[];
  addedRenderOnlyURLs: string[];
  // Whether the loader epoch the pass renders under moved since its visits
  // ran. A peer's commit or a module write minted one, so a warm tab can hold
  // modules older than the ones on disk.
  loaderEpochChanged: boolean;
}

// What a validation check found against the peer commits since the pass last
// validated (see `Batch.#findPeerConflicts`).
interface PeerConflicts {
  // The committed generation the check read under the commit lock. Every
  // peer commit up to it is accounted for.
  generation: number;
  // The realm's loader epoch, read under the same lock.
  loaderEpoch: string;
  // How many generations the check covered.
  peerCommits: number;
  // This pass's URLs to re-visit.
  revisit: string[];
  // Peer-committed URLs outside this pass that the pass extends to.
  extend: string[];
  // Peer-committed URLs outside this pass that only link one of its URLs,
  // which the pass adds as render-only dependents.
  renderOnly: string[];
  // Of this pass's URLs, the ones a peer committed itself (not only a
  // dependency of), so the live row was written after this pass read the
  // card. Empty when a peer lists no URLs.
  peerCommitted: string[];
}

// What a commit's validation did, reported on `BatchDoneResult` once a check
// has run. A check runs only when a peer committed since the pass last
// validated.
interface ValidationReport {
  checked: boolean;
  validationMs: number;
  validationRounds: number;
  revisitCount: number;
  extendCount: number;
  followUpJobId?: number;
}

// Thrown inside a commit's transaction to roll it back when a validation
// check finds work to re-visit and rounds remain.
class PeerCommitConflict extends Error {
  readonly conflicts: PeerConflicts;
  constructor(conflicts: PeerConflicts) {
    super(
      `peer commits up to generation ${conflicts.generation} left rows this pass staged stale`,
    );
    this.conflicts = conflicts;
  }
}

// What clearing the pending tables after a commit did (see
// `Batch.clearPendingRows`).
export interface PendingCleanupResult {
  // Wall of the whole cleanup: this batch's own rows, then the janitor.
  pendingCleanupMs: number;
  // Rows of this realm the janitor removed because no pass can commit them
  // any more (see `Batch.clearOrphanedPendingRows`), across both pending
  // tables, and how many stagings they belonged to. Absent when the cleanup
  // failed.
  janitorRowsCleared?: number;
  janitorStagingsCleared?: number;
}

export class Batch {
  readonly ready: Promise<void>;
  #invalidations = new Set<string>();
  // The fan-out's render-only dependents: URLs reachable from the changed
  // files only through a `prerendered_html.deps` edge somewhere on the path.
  // Their index rows cannot have moved — anything a card's index visit reads
  // lands in its `boxel_index.deps` — so a split-mode pass leaves them out of
  // `#invalidations` (and so out of the visit loop, the tombstones, and the
  // swap) and hands them to its `prerender_html` job alongside the URLs it
  // does visit. Always empty on the fused path, whose visits render HTML
  // inline and therefore must visit every renderer.
  #renderOnlyInvalidations = new Set<string>();
  // The dependents of this pass's change that it left to another pass, and
  // how it left them (see `LeavesDependents`). Outside `#invalidations`, so
  // the pass neither visits nor tombstones them, and its commit enqueues the
  // pass that re-indexes them.
  #leftDependents = new Set<string>();
  #leavesDependents: LeavesDependents | undefined;
  // The job the commit enqueued over `#leftDependents`.
  #dependentsJobId: number | undefined;
  // The URLs this pass's commit added to `#renderOnlyInvalidations` because
  // it changed the realm's host routes (see `#renderRouteReadersAgain`). The
  // pass had already announced its invalidation set when the commit found
  // the change, so the pass announces these to its `prerender_html` job once
  // the commit is done.
  #renderAgainAtCommit: string[] = [];
  // CSS content hashes this batch has already interned into the `scoped_css`
  // table, so a stylesheet shared by many rows in one pass is written once.
  #internedScopedCSSHashes = new Set<string>();
  // Each inline scoped-CSS dep this batch has rewritten, keyed to its hashed
  // form. Rows of one card type share most of their stylesheets, and decoding
  // and hashing one is synchronous work, so each URL is hashed once a batch.
  #hashedScopedCSSDeps = new Map<string, string>();
  // Pending-table column lists, read once per batch (see `#pendingColumns`).
  #pendingColumnNames = new Map<string, Promise<string[]>>();
  #nodeResolvedInvalidations: string[] | undefined;
  // URLs an earlier attempt of *this same job* already staged, copied into
  // this attempt's own staging (see `copyEarlierAttemptsRows`), with the
  // last_modified value the previous attempt observed. Populated during
  // `ready`. The visit loop in
  // IndexRunner consults this map to skip work the previous attempt
  // already finished; the from-scratch path additionally compares the
  // stored last_modified against the current EFS mtime so a file that
  // changed mid-attempt is re-visited rather than silently resumed
  // with stale content.
  #resumedRows = new Map<string, number | null>();
  // The card types whose membership in a query this pass could have moved:
  // the adoption chains the invalidated rows held before the pass (so a
  // deletion, or a card that changed what it adopts from, still names the
  // type it is leaving) unioned with the chains of every row the pass wrote.
  // A row with no chain — a plain file, a module — contributes nothing, and
  // it cannot satisfy a type-anchored filter in either state, so it needs no
  // representation here. Keys are `internalKeyFor` spellings, the same form
  // `boxel_index.types` stores and a type filter compiles to.
  #touchedTypes = new Set<string>();
  // URLs whose production adoption chain this batch read before writing —
  // the pre-pass half of `#touchedTypes`, recorded by `tombstoneEntries` for
  // every URL in the set it is handed. A row written without that read can be
  // *leaving* a type nothing else in the pass names, so `#touchedTypes` only
  // accounts for everything that moved when this set covers every URL the
  // swap promotes (see `typeSetIsComplete`).
  #preReadURLs = new Set<string>();
  // Whether `applyBatchUpdates` published this pass's `prerendered_html` rows,
  // which decides whether the pass stamps the HTML leg of its type
  // watermarks. Set there rather than recomputed at stamp time so the two
  // cannot drift.
  #publishedPrerenderedHtml = false;
  // Set only while `done()`'s transaction runs. `#query` sends every statement
  // through it then, so the swap's statements share one connection and commit
  // or roll back together.
  #txQuerier: Querier | undefined;
  #tombstonedLiveTypes = new Map<string, BoxelIndexTable['type'][]>();
  #prerenderedHtmlTombstonedLiveTypes = new Map<
    string,
    PrerenderedHtmlTable['type'][]
  >();
  // Correlation ID minted once per Batch and stamped into every row's
  // `diagnostics` via `updateEntry`, so operators can
  // `SELECT ... WHERE diagnostics->>'invalidationId' = '...'`
  // and see every row that was part of the same indexing fan-out in
  // one query. Minted in the constructor (not `invalidate()`) so
  // fromScratch — which doesn't call `invalidate()` — still gets a
  // correlation ID covering the whole rebuild. Refreshed at the top
  // of each incremental `invalidate()` call so the ID identifies a
  // single triggering change, not the whole batch lifetime.
  #currentInvalidationId: string;
  // Write-behind buffer for the index visit loop (see `bufferEntry`). Rows
  // accumulate here so the prerender tab renders the next file while these
  // drain; `#writeBufferUrls` mirrors their URLs for the dependency-read
  // flush check in `getDependencyRows`. Each item carries the `seq` it was
  // stamped with on the way in, so buffering — which reorders nothing but
  // does collapse many rows into one timestamp — cannot blur the write order
  // the row records.
  #writeBuffer: { url: URL; entry: SearchIndexEntry; seq: number }[] = [];
  #writeBufferUrls = new Set<string>();
  // The buffered rows' approximate size (see `approximateSize`), checked
  // against `WRITE_BUFFER_FLUSH_BYTES`.
  #writeBufferBytes = 0;
  // Monotonic counter behind `diagnostics.writeSeq`, reset alongside
  // `#currentInvalidationId` so the two stamps always describe the same
  // fan-out. Advanced where a row enters the write path (`bufferEntry` /
  // `updateEntry`) rather than where it is prepared, so the sequence records
  // the order the pass produced its rows — which for an index pass is its
  // visit order — independent of how the buffer batches the physical
  // upserts. Tombstones do not advance it: `invalidate()` writes one for
  // every URL in the fan-out before any visit, and a visited URL's row
  // overwrites its tombstone, so counting them would leave a gap for every
  // URL rather than describe an order.
  //
  // `#writePositions` holds the position each row has already taken, so a
  // row written more than once in a pass keeps its first — the position
  // records where in the pass the work on that row began, and a rewrite is
  // that same work continuing. Keyed by row rather than by URL (a card's
  // `file` and `instance` halves are separate rows), and held for the whole
  // fan-out rather than for one buffer drain, because a rewrite can land on
  // either side of a flush. A rewrite consumes no position, so a fan-out's
  // sequences are gapless.
  //
  // A retried job is the one case where a promoted generation holds rows
  // from two batches: `loadResumedRows` keeps the previous attempt's rows as
  // they are, so they retain that attempt's `invalidationId` and its
  // sequences, and only the URLs this attempt visits carry the current pair.
  // Ordering within one `invalidationId` stays sound; a query that wants the
  // whole generation has to union the attempts' ids rather than assume one.
  #writeSeq = 0;
  #writePositions = new Map<string, number>();
  // Aggregate wall of every physical `boxel_index_pending` write in this
  // batch, surfaced on the job result's `phaseTimings.writeMs`.
  #writeMs = 0;
  #dbAdapter: DBAdapter;
  #perfLog = logger('index-perf');
  #log = logger('index-writer');
  // When true (the server/Postgres path), HTML prerendering runs as a separate
  // `prerender_html` job, so this index batch writes only `boxel_index` and
  // leaves the `prerendered_html` channel to that job. When false (the fused
  // path — the SQLite in-browser/test realm, which has no separate worker), the
  // batch writes each entry's HTML half into `prerendered_html_pending` inline
  // (in `updateEntry`, with tombstones mirrored in `tombstoneEntries`).
  // Defaults to `dbAdapter.kind === 'pg'`.
  #splitPrerenderHtml: boolean;
  // When true, this batch is the `prerender_html` job's batch: it writes only
  // the `prerendered_html` channel (not `boxel_index`), stamps each row with
  // the generation of the live index row it renders (see
  // `adoptIndexGenerations`) without advancing `realm_generations`, and its
  // swap carries a monotonic guard. The tombstone / last-known-good / resume / write logic is
  // otherwise identical to an index batch — the fan-out is not recomputed here
  // (it ran once in the index pass and is seeded via
  // `seedPrerenderedHtmlInvalidations`).
  #prerenderHtmlOnly: boolean;
  // Whether the realm has a host URL, read once when the batch is set up. A
  // realm with one renders its default index card in full, because a page on
  // a host URL is served from that stored HTML (ADR 033 §1.7). Always false
  // on SQLite, which has no host URLs.
  #realmHasHostURL = false;
  // A `prerenderHtmlOnly` batch's per-row stamps: each URL's live
  // `boxel_index` generation by row type, read once the job's spawning passes
  // have committed. Undefined until `adoptIndexGenerations` runs.
  #indexGenerations: Map<string, number> | undefined;
  // The URLs of those that the index holds only as tombstones, read with the
  // generations.
  #tombstonedIndexURLs: Set<string> | undefined;
  #priorLoaderEpoch = '0';
  #mintedLoaderEpoch: string | undefined;
  #hasExecutableInvalidation = false;
  #scannedInvalidationCount = 0;
  // Created-at + content hash/size for files this batch will visit, loaded in
  // one query by `prefetchFileMeta` so the per-visit `ensureFileCreatedAt` /
  // `getContentMeta` lookups the index loop makes are served from memory rather
  // than a DB round-trip each. Only files with a persisted `realm_file_meta`
  // row are present; a miss falls back to the per-path read, so both lookups
  // behave identically whether or not the batch prefetched.
  #fileMetaCache = new Map<
    string,
    {
      createdAt: number;
      contentHash: string | undefined;
      contentSize: number | undefined;
    }
  >();
  // `current_generation + 1` as read when the batch was set up, and stamped on
  // the rows the pass stages in the pending tables. It is only a guess at the
  // number the pass will commit under — a peer that commits first takes it —
  // so it is never compared against committed state and never used to tell
  // this pass's rows from a peer's (`#stagingId` does that); the swap
  // restamps every row it promotes with the generation allocated at commit.
  //
  // A prerenderHtmlOnly batch allocates nothing: this holds the realm's
  // committed generation as `adoptIndexGenerations` read it, and its rows are
  // stamped per URL from the live index rather than with this value.
  #provisionalGeneration = 0;
  // The `current_generation` the pass was set up against: the committed state
  // its fan-out was computed from.
  #baseGeneration = 0;
  // The committed generation this pass's rows have been checked against. The
  // base generation until a validation round re-visits for its peers, then
  // the generation that round's check read: every peer commit up to it has
  // been accounted for, so the next check reads only the ones after it.
  #validatedGeneration = 0;
  // 0 until the commit rolls back to re-visit for its peers, then the number
  // of the round in progress. Stamped as `diagnostics.validationRound` on
  // every row the round writes.
  #validationRound = 0;
  // URLs a commit that ran out of validation rounds leaves at their live row
  // instead of promoting what this pass staged (see `commitAttempt`).
  #keptLive = new Set<string>();
  // The definitions of the types the realm's field-match routes name, as
  // this pass read them, by `typeLookupKey`. Set by `done`. `undefined` for a
  // commit that didn't read them, which keeps the routes the last pass
  // stored.
  #hostRouteTypes: HostRouteTypeReads | undefined;
  // Allocated inside the swap's transaction, while the commit lock is held, so
  // generations follow commit order. Set on every attempt of the transaction;
  // `#committedGeneration` is set only once one of them has committed.
  #commitGenerationInTransaction: number | undefined;
  #committedGeneration: number | undefined;
  // Identifies this pass on its `realm_index_commits` ledger row, and on the
  // `diagnostics` of every row it writes.
  #passId = uuidv4();
  // The `staging_id` this batch's rows carry in the pending tables. Every
  // staging read and write is scoped to it, so the batch sees committed rows
  // plus its own staged ones, never a peer pass's. A job's attempt stages
  // under `jobStagingId(job, reservation)`: two attempts that overlap (a lease
  // that lapsed while its worker was stalled) never read or clear each
  // other's rows, and a retry resumes by copying an earlier attempt's rows in
  // (`loadResumedRows`). A batch outside a job stages under
  // `adhoc:<pass id>`, which nothing else shares.
  #stagingId: string;
  // Whether this pass rebuilt the whole realm (a from-scratch index), as
  // opposed to an incremental fan-out; recorded on the ledger row.
  #fullRealm = false;
  private realmURL: URL; // this assumes that we only index cards in our own realm...
  private virtualNetwork: VirtualNetwork;
  private jobInfo?: JobInfo;

  constructor(
    dbAdapter: DBAdapter,
    realmURL: URL,
    virtualNetwork: VirtualNetwork,
    jobInfo?: JobInfo,
    opts?: {
      splitPrerenderHtml?: boolean;
      prerenderHtmlOnly?: boolean;
    },
  ) {
    this.realmURL = realmURL;
    this.virtualNetwork = virtualNetwork;
    this.jobInfo = jobInfo;
    this.#dbAdapter = dbAdapter;
    this.#splitPrerenderHtml =
      opts?.splitPrerenderHtml ?? dbAdapter.kind === 'pg';
    this.#prerenderHtmlOnly = opts?.prerenderHtmlOnly ?? false;
    this.#stagingId =
      jobInfo && jobInfo.jobId > 0
        ? jobStagingId(jobInfo.jobId, jobInfo.reservationId)
        : `adhoc:${this.#passId}`;
    this.#currentInvalidationId = uuidv4();
    this.ready = this.setupBatch();
  }

  // Whether this batch defers HTML to the `prerender_html` job (server) rather
  // than projecting it inline (fused / SQLite). Read by the index-runner visit
  // loop (to skip the inline prerender-html visit) and the enqueue callback.
  get splitPrerenderHtml(): boolean {
    return this.#splitPrerenderHtml;
  }

  // True when this batch's renders store the realm's default index card
  // (CardsGrid or Workspace) in full rather than as a placeholder: the realm
  // has a host URL. The visits pass it to the render route as
  // `RenderRouteOptions.prerenderDefaultIndex`.
  get prerenderDefaultIndex(): boolean {
    return this.#realmHasHostURL;
  }

  // The URL this batch's renders are made against, which each rendering it
  // writes records in `prerendered_html.rendered_against_url` (ADR 033 §1.8).
  // Every render is made against the realm's URL.
  get renderedAgainstURL(): string {
    return this.realmURL.href;
  }

  // The generation this batch stages its rows under (see
  // `#provisionalGeneration`). For work that runs before the pass commits.
  // Committed state is compared against `committedGeneration` instead.
  get provisionalGeneration(): number {
    return this.#provisionalGeneration;
  }

  // The generation this batch's swap committed under: the value its commit
  // wrote to `realm_generations.current_generation`. Read by the job result
  // and the index event, after `done()`.
  get committedGeneration(): number {
    if (this.#committedGeneration === undefined) {
      throw new Error(
        `the index batch for ${this.realmURL.href} has not committed, so it has no committed generation`,
      );
    }
    return this.#committedGeneration;
  }

  // The committed `current_generation` this batch was set up against.
  get baseGeneration(): number {
    return this.#baseGeneration;
  }

  // Identifies this batch on its `realm_index_commits` row. Minted per batch,
  // so it tells apart two commits under one job id, which a rerun of the same
  // job produces.
  get passId(): string {
    return this.#passId;
  }

  // The `staging_id` this batch's pending rows carry (see `#stagingId`).
  get stagingId(): string {
    return this.#stagingId;
  }

  private get commitGeneration(): number {
    if (this.#commitGenerationInTransaction === undefined) {
      throw new Error(
        `the index batch for ${this.realmURL.href} stamped a commit-time generation outside its commit`,
      );
    }
    return this.#commitGenerationInTransaction;
  }

  // The loader epoch this batch's renders thread into the /render route:
  // a freshly minted token when the invalidation set includes executable
  // modules (their bytes changed, so warm prerender-tab loaders are stale),
  // otherwise the epoch already committed for the realm. The route resets
  // its loader when a render's epoch differs from the one the tab last
  // cleared for, so module edits cost one loader reset per tab while
  // instance-only passes keep every loader warm. The invalidation set only
  // grows, so the executable scan memoizes: once an executable is seen the
  // answer is final, and unchanged set sizes skip re-scanning.
  get loaderEpoch(): string {
    if (
      !this.#hasExecutableInvalidation &&
      this.#invalidations.size !== this.#scannedInvalidationCount
    ) {
      this.#hasExecutableInvalidation = passInvalidatesExecutables(
        this.#invalidations,
      );
      this.#scannedInvalidationCount = this.#invalidations.size;
    }
    if (this.#hasExecutableInvalidation) {
      return (this.#mintedLoaderEpoch ??= uuidv4());
    }
    return this.#priorLoaderEpoch;
  }

  // Feed URLs into the loader-epoch executable scan without adding them to
  // the batch's invalidation set. The from-scratch pass determines its URL
  // list outside `invalidate()` (rows join `#invalidations` one visit at a
  // time via `updateEntry`), so without this the epoch read at announce
  // time — and by the pass's early visits — would predate the module scan
  // and disagree with the epoch the pass ultimately commits.
  noteInvalidatedURLs(urls: string[]): void {
    if (!this.#hasExecutableInvalidation) {
      this.#hasExecutableInvalidation = passInvalidatesExecutables(urls);
    }
  }

  private isRegisteredPrefix(reference: string): boolean {
    return this.virtualNetwork.isRegisteredPrefix(reference);
  }

  private unresolveURL(url: string): string {
    return this.virtualNetwork.unresolveURL(url);
  }

  private async setupBatch(): Promise<void> {
    this.#realmHasHostURL = await this.readRealmHasHostURL();
    if (this.#prerenderHtmlOnly) {
      // The `prerender_html` job never advances `realm_generations`. Its
      // stamps are read from the live index once its spawning passes have
      // committed (`adoptIndexGenerations`), and the monotonic swap guard in
      // `done()` keeps an out-of-order job from overwriting newer rows.
      await this.loadResumedPrerenderedHtmlRows();
      return;
    }
    await this.setNextGeneration();
    await this.loadResumedRows();
  }

  private async readRealmHasHostURL(): Promise<boolean> {
    if (this.#dbAdapter.kind !== 'pg') {
      return false;
    }
    let rows = await this.#query([
      `SELECT 1 FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id WHERE r.url =`,
      param(this.realmURL.href),
      `LIMIT 1`,
    ]);
    return rows.length > 0;
  }

  private async loadResumedRows(): Promise<void> {
    if (!this.jobInfo || this.jobInfo.jobId <= 0) {
      return;
    }
    await this.copyEarlierAttemptsRows();
    // Exclude `has_error = true` rows. A retry exists precisely so a
    // transient failure (renderer hang, network blip, OOM) gets a
    // second chance — preserving the prior error row would freeze
    // the URL in the failed state until some unrelated change kicks
    // a different job. A transient render failure the writer withheld
    // reads as healthy (`has_error` false, the last good content kept),
    // so it is excluded by its verdict for the same reason. Tombstones
    // (`is_deleted = true`) are similarly excluded so the deletion
    // intent flows through to `applyBatchUpdates` instead of being
    // skipped as resumed work.
    let rows = (await this.#query([
      `SELECT url, last_modified, types FROM boxel_index_pending WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['staging_id =', param(this.#stagingId)],
        any([['is_deleted = false'], ['is_deleted IS NULL']]),
        any([['has_error = false'], ['has_error IS NULL']]),
        [`diagnostics -> 'transientRenderFailure' IS NULL`],
      ]),
    ] as Expression)) as Pick<
      BoxelIndexTable,
      'url' | 'last_modified' | 'types'
    >[];
    for (let { url, last_modified, types } of rows) {
      // The chain the previous attempt wrote is this row's post-pass state:
      // the visit loop skips a resumed URL, so it never reaches the write
      // path that would otherwise record it. Without this a card the crashed
      // attempt created — which has no production row for the pre-pass read
      // to find either — would be absent from the pass's reported types
      // entirely, and a query anchored on its type would sit out the very
      // pass that published it.
      this.#recordTouchedTypes(types);
      this.#resumedRows.set(
        url,
        last_modified == null ? null : parseInt(last_modified),
      );
      // Pre-seed the in-memory invalidation set so `applyBatchUpdates`
      // promotes the resumed rows even though no `updateEntry` /
      // `invalidate` call in this attempt added them. Without this, the
      // commit would delete resumed work from the pending table without
      // ever promoting it, because the SELECT ... INTO boxel_index keys on
      // `#invalidations`.
      this.#invalidations.add(url);
    }
    this.#perfLog.debug(
      `${jobIdentity(this.jobInfo)} resuming ${this.#resumedRows.size} URLs from prior attempt for ${this.realmURL.href}`,
    );
  }

  // The `prerendered_html` analog of `loadResumedRows`, for a
  // `prerenderHtmlOnly` batch: resume from `prerendered_html_pending` rows a
  // prior attempt of this same job already rendered. Tombstones are excluded
  // so the deletion intent flows through to the swap, and error rows are
  // excluded so a transient render failure gets a second chance (the table
  // has no `has_error` column; an error row is `error_doc IS NOT NULL`), as
  // is a transient render failure the writer withheld, which keeps the prior
  // render and no error and is told apart by its verdict.
  // There is no mtime to record — `args.changes` is the job's deterministic
  // seed, so a resumed row is always authoritative for this job.
  private async loadResumedPrerenderedHtmlRows(): Promise<void> {
    if (!this.jobInfo || this.jobInfo.jobId <= 0) {
      return;
    }
    await this.copyEarlierAttemptsPrerenderedHtmlRows();
    let rows = (await this.#query([
      `SELECT url FROM prerendered_html_pending WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['staging_id =', param(this.#stagingId)],
        any([['is_deleted = false'], ['is_deleted IS NULL']]),
        ['error_doc IS NULL'],
        [`diagnostics -> 'transientRenderFailure' IS NULL`],
      ]),
    ] as Expression)) as Pick<PrerenderedHtmlTable, 'url'>[];
    for (let { url } of rows) {
      this.#resumedRows.set(url, null);
      // Pre-seed the invalidation set so the swap in `done()` promotes the
      // resumed rows even though this attempt never re-writes them.
      this.#invalidations.add(url);
    }
    this.#perfLog.debug(
      `${jobIdentity(this.jobInfo)} resuming ${this.#resumedRows.size} prerendered-html URLs from prior attempt for ${this.realmURL.href}`,
    );
  }

  // Copies into this attempt's staging the rows earlier attempts of its job
  // staged that it can resume: the newest live, unerrored row per URL and
  // type across those attempts. Each attempt stages under its own id, so this
  // is the only way one attempt's work reaches another — and a copy, so an
  // earlier attempt that is still running (its lease lapsed while it stalled)
  // keeps its own rows and cannot clear this attempt's. On the fused path a
  // copied index row brings its HTML row from the same attempt, since the
  // visit that wrote one wrote the other. A row this staging already holds is
  // left as it is.
  private async copyEarlierAttemptsRows(): Promise<void> {
    let jobId = this.jobInfo!.jobId;
    let columns = await this.#pendingColumns('boxel_index_pending');
    let chosen = [
      'SELECT * FROM (',
      'SELECT p.*, ROW_NUMBER() OVER (PARTITION BY p.url, p.type ORDER BY p.indexed_at DESC) AS resume_rank',
      'FROM boxel_index_pending AS p WHERE',
      ...every([
        ['p.realm_url =', param(this.realmURL.href)],
        ['p.job_id =', param(jobId)],
        ['p.staging_id <>', param(this.#stagingId)],
        any([['p.is_deleted = false'], ['p.is_deleted IS NULL']]),
        any([['p.has_error = false'], ['p.has_error IS NULL']]),
      ]),
      ') AS ranked WHERE ranked.resume_rank = 1',
    ] as Expression;
    await this.#query([
      'INSERT INTO boxel_index_pending',
      ...addExplicitParens(
        separatedByCommas([...columns.map((c) => [c]), ['staging_id']]),
      ),
      'SELECT',
      ...separatedByCommas([
        ...columns.map((c) => [`earlier.${c}`]),
        ['CAST(', param(this.#stagingId), 'AS VARCHAR)'],
      ]),
      'FROM (',
      ...chosen,
      ') AS earlier WHERE earlier.url IS NOT NULL',
      'ON CONFLICT ON CONSTRAINT boxel_index_pending_pkey DO NOTHING',
    ] as Expression);
    if (this.#splitPrerenderHtml) {
      return;
    }
    let htmlColumns = await this.#pendingColumns('prerendered_html_pending');
    await this.#query([
      'INSERT INTO prerendered_html_pending',
      ...addExplicitParens(
        separatedByCommas([...htmlColumns.map((c) => [c]), ['staging_id']]),
      ),
      'SELECT',
      ...separatedByCommas([
        ...htmlColumns.map((c) => [`h.${c}`]),
        ['CAST(', param(this.#stagingId), 'AS VARCHAR)'],
      ]),
      'FROM prerendered_html_pending AS h JOIN (',
      ...chosen,
      ') AS earlier',
      'ON earlier.url = h.url AND earlier.type = h.type AND earlier.staging_id = h.staging_id',
      'WHERE',
      ...every([['h.realm_url =', param(this.realmURL.href)]]),
      'ON CONFLICT ON CONSTRAINT prerendered_html_pending_pkey DO NOTHING',
    ] as Expression);
  }

  // The `prerendered_html_pending` analog of `copyEarlierAttemptsRows`, for a
  // `prerenderHtmlOnly` batch: the newest live, unerrored rendering per URL
  // and type that earlier attempts of its job staged.
  private async copyEarlierAttemptsPrerenderedHtmlRows(): Promise<void> {
    let columns = await this.#pendingColumns('prerendered_html_pending');
    await this.#query([
      'INSERT INTO prerendered_html_pending',
      ...addExplicitParens(
        separatedByCommas([...columns.map((c) => [c]), ['staging_id']]),
      ),
      'SELECT',
      ...separatedByCommas([
        ...columns.map((c) => [`earlier.${c}`]),
        ['CAST(', param(this.#stagingId), 'AS VARCHAR)'],
      ]),
      'FROM (',
      'SELECT h.*, ROW_NUMBER() OVER (PARTITION BY h.url, h.type ORDER BY h.rendered_at DESC) AS resume_rank',
      'FROM prerendered_html_pending AS h WHERE',
      ...every([
        ['h.realm_url =', param(this.realmURL.href)],
        ['h.job_id =', param(this.jobInfo!.jobId)],
        ['h.staging_id <>', param(this.#stagingId)],
        any([['h.is_deleted = false'], ['h.is_deleted IS NULL']]),
        ['h.error_doc IS NULL'],
      ]),
      ') AS earlier WHERE earlier.resume_rank = 1',
      'ON CONFLICT ON CONSTRAINT prerendered_html_pending_pkey DO NOTHING',
    ] as Expression);
  }

  // A pending table's columns other than `staging_id`, which a copy sets
  // itself. Read once per batch.
  #pendingColumns(
    table: 'boxel_index_pending' | 'prerendered_html_pending',
  ): Promise<string[]> {
    let columns = this.#pendingColumnNames.get(table);
    if (!columns) {
      columns = this.#dbAdapter
        .getColumnNames(table)
        .then((names) => names.filter((name) => name !== 'staging_id'));
      this.#pendingColumnNames.set(table, columns);
    }
    return columns;
  }

  /**
   * URLs already processed by an earlier attempt of this job. The map
   * value is the `last_modified` the previous attempt observed (null
   * for tombstones / file rows without an mtime). The from-scratch
   * caller compares this against the current EFS mtime to decide
   * whether the resumed row is still authoritative.
   */
  get resumedRows(): ReadonlyMap<string, number | null> {
    return this.#resumedRows;
  }

  /**
   * Row types `tombstoneEntries` overwrote with tombstones this pass,
   * restricted to rows that were live (not already deleted) in the
   * production index. IndexRunner's per-file failure isolation consults
   * this to decide whether a failed URL had a card instance to protect —
   * the index is a more reliable oracle than re-reading the file, since
   * the read path may be exactly what failed.
   */
  tombstonedLiveTypes(url: string): BoxelIndexTable['type'][] | undefined {
    return this.#tombstonedLiveTypes.get(url);
  }

  // Populate `#tombstonedLiveTypes` for `urls` straight from the production
  // index, WITHOUT tombstoning or computing a fan-out — the same live-type
  // memory `invalidate()` records, but for a batch that never invalidated.
  // The setup-phase failure recovery uses a fresh batch (it must not reuse the
  // in-flight batch, whose invalidation set covers fan-out tombstones a
  // `done()` would promote); that fresh batch has no tombstone memory, so
  // without this it would fall back to re-reading each file to decide "was
  // this a card?". The two batches run for the same attempt of the same job
  // and so share one staging id: any URL the fresh batch then failed to
  // re-classify (a read blip, non-card on-disk content) would leave the
  // in-flight batch's `instance` tombstone in the attempt's pending rows to be
  // promoted — silently deleting a previously-good card. Seeding from the
  // index (the reliable oracle) closes that.
  async seedLiveTypesFromProduction(urls: URL[]): Promise<void> {
    await this.ready;
    if (urls.length === 0) {
      return;
    }
    let existingTypes = await this.existingIndexTypes(urls.map((u) => u.href));
    for (let [url, entries] of existingTypes) {
      let liveTypes = entries
        .filter((entry) => !entry.isDeleted)
        .map((entry) => entry.type);
      if (liveTypes.length > 0) {
        this.#tombstonedLiveTypes.set(url, liveTypes);
      }
    }
  }

  /**
   * The prerendered_html analog of `tombstonedLiveTypes`: row types
   * `tombstonePrerenderedHtmlEntries` overwrote with tombstones this pass,
   * restricted to rows that were live in production `prerendered_html`.
   * The prerender-html visit loop's per-URL failure isolation consults
   * this to decide whether a failed URL had a card instance to protect —
   * the rendered table is a more reliable oracle than re-reading the
   * file, since the read path may be exactly what failed.
   */
  prerenderedHtmlTombstonedLiveTypes(
    url: string,
  ): PrerenderedHtmlTable['type'][] | undefined {
    return this.#prerenderedHtmlTombstonedLiveTypes.get(url);
  }

  /**
   * Drop URLs from the resumed-row map. Call this when the caller has
   * concluded the previous attempt's content for those URLs is no
   * longer authoritative — typically because the file has been
   * deleted from disk between attempts. After calling this,
   * `tombstoneEntries` will tombstone the URLs normally and
   * `applyBatchUpdates` will promote the tombstones to
   * `boxel_index`, so the deletion lands.
   */
  forgetResumedRows(urls: string[]): void {
    for (let url of urls) {
      this.#resumedRows.delete(url);
    }
  }

  get invalidations() {
    return [...this.#invalidations];
  }

  // See `#renderOnlyInvalidations`: the URLs whose HTML this pass's fan-out
  // reached but whose index rows it leaves alone.
  get renderOnlyInvalidations() {
    return [...this.#renderOnlyInvalidations];
  }

  // See `#renderAgainAtCommit`. Empty until the pass has committed.
  get renderAgainAtCommit(): string[] {
    return [...this.#renderAgainAtCommit];
  }

  /**
   * The deduped adoption-chain keys this pass touched — see `#touchedTypes`.
   * Bounded by the realm's type count rather than its row count, which is
   * what makes it safe to put on a broadcast event whose `invalidations`
   * list can run to thousands of URLs.
   */
  get touchedTypes(): string[] {
    return [...this.#touchedTypes];
  }

  #recordTouchedTypes(types: string[] | null | undefined): void {
    for (let type of types ?? []) {
      this.#touchedTypes.add(type);
    }
  }

  get currentInvalidationId(): string {
    return this.#currentInvalidationId;
  }

  // Look up created_at for a given file path from realm_file_meta
  async getCreatedTime(localPath: string): Promise<number | undefined> {
    // delegate to shared helper
    return getCreatedTime(this.#dbAdapter, this.realmURL.href, localPath);
  }

  // Load created_at + content hash/size for a set of files in one query so the
  // per-visit `ensureFileCreatedAt` / `getContentMeta` lookups are served from
  // memory. The visit loop knows its whole URL set up front, so one batched
  // read replaces two DB round-trips per visit — the same shape as
  // `getModifiedTimes` fetching mtimes up front. The cached hash/size is a
  // snapshot as of this call: a file rewritten between the prefetch and its
  // visit (`persistFileMeta` overwrites the columns) is served the pre-rewrite
  // values, and the concurrent write's own incremental pass re-indexes it with
  // the current metadata — the same eventual-consistency the per-visit read had
  // over the narrower read-file-to-lookup window. Calling this again merges
  // fresh rows in, so overlapping sets are safe.
  async prefetchFileMeta(localPaths: string[]): Promise<void> {
    let fetched = await getFileMetaForPaths(
      this.#dbAdapter,
      this.realmURL.href,
      localPaths,
    );
    for (let [path, meta] of fetched) {
      this.#fileMetaCache.set(path, meta);
    }
  }

  // When the realm's record of the file at this path says it created the
  // file, in epoch seconds, or undefined when the realm records no file there:
  // the realm writes a file's `realm_file_meta` row when it creates the file
  // and removes it when it removes the file. Read fresh rather than from the
  // prefetch, which predates anything the realm did since the pass began.
  async recordedCreatedAt(localPath: string): Promise<number | undefined> {
    let fetched = await getFileMetaForPaths(
      this.#dbAdapter,
      this.realmURL.href,
      [localPath],
    );
    return fetched.get(localPath)?.createdAt;
  }

  // Ensure a created_at row exists for this file in realm_file_meta and return
  // it. A prefetched hit means the row already exists, so its created_at is
  // returned without a round-trip; a miss falls through to the per-path
  // ensure-and-read, which also creates the row when the file has none.
  async ensureFileCreatedAt(localPath: string): Promise<number> {
    let cached = this.#fileMetaCache.get(localPath);
    if (cached) {
      return cached.createdAt;
    }
    return ensureFileCreatedAt(this.#dbAdapter, this.realmURL.href, localPath);
  }

  // The card document a render of `url` is handed. In a realm with derived fields on
  // that is the stored one with the values its rules filled put in, since the
  // file does not hold them. In any other realm it is the stored one. Whether
  // the realm has derived fields on is asked once for the batch.
  #fillsValues: Promise<boolean> | undefined;
  async sourceForRender(url: string, source: string): Promise<string> {
    if (this.#dbAdapter.kind !== 'pg') {
      return source;
    }
    let run = async (expression: Expression) =>
      (await this.#query(expression)) as Record<string, unknown>[];
    this.#fillsValues ??= realmFillsValues(
      run,
      this.realmURL.href,
      this.#stagingId,
    );
    if (!(await this.#fillsValues)) {
      return source;
    }
    // What this pass read, so a row patch of the card that commits under the
    // pass does not have it visited again for the same bytes (see
    // invalidation/revisit.ts).
    let paths = new RealmPaths(this.realmURL, this.virtualNetwork);
    if (paths.inRealm(new URL(url))) {
      this.#readSources.set(url, {
        path: paths.local(new URL(url)),
        contentHash: computeContentHash(source),
      });
    }
    return await sourceWithFilledValues(run, this.realmURL.href, url, source);
  }
  // By card URL, the file each render was handed in a realm with derived fields on,
  // as its realm-relative path and the hash of the bytes read. The latest
  // read wins.
  #readSources = new Map<string, { path: string; contentHash: string }>();

  // Look up the content hash and size persisted at write time for a given file
  // path. Served from the prefetch cache when available; otherwise a single row
  // lookup. Either value is undefined when the realm has no recorded value
  // (e.g. files written before file-meta hashing existed, or a no-op rewrite
  // that left the columns untouched).
  async getContentMeta(localPath: string): Promise<{
    contentHash: string | undefined;
    contentSize: number | undefined;
  }> {
    let cached = this.#fileMetaCache.get(localPath);
    if (cached) {
      return {
        contentHash: cached.contentHash,
        contentSize: cached.contentSize,
      };
    }
    return getContentMeta(this.#dbAdapter, this.realmURL.href, localPath);
  }

  // The content size recorded at write time for a file this batch prefetched,
  // in bytes; undefined when the batch holds no recorded size for it. Answers
  // from memory only, for callers that need an estimate before reading.
  prefetchedContentSize(localPath: string): number | undefined {
    return this.#fileMetaCache.get(localPath)?.contentSize;
  }

  private get nodeResolvedInvalidations() {
    return (this.#nodeResolvedInvalidations ??= [...this.invalidations].map(
      (href) => trimExecutableExtension(rri(href)),
    ));
  }

  async getModifiedTimes(): Promise<LastModifiedTimes> {
    let results = (await this.#query([
      `SELECT i.url, i.type, i.last_modified, i.has_error
       FROM boxel_index as i
          WHERE`,
      ...every([[`i.realm_url =`, param(this.realmURL.href)]]),
    ] as Expression)) as Pick<
      BoxelIndexTable,
      'url' | 'type' | 'last_modified' | 'has_error'
    >[];
    let result: LastModifiedTimes = new Map();
    for (let { url, type, last_modified: lastModified, has_error } of results) {
      result.set(url, {
        type,
        // lastModified is unix time, so it should be safe to cast to number
        lastModified: lastModified == null ? null : parseInt(lastModified),
        hasError: Boolean(has_error),
      });
    }
    return result;
  }

  // Enqueue a row write behind the write buffer instead of upserting it
  // inline. The index visit loop routes its writes here so the prerender tab
  // can start the next file's render while these rows drain. The URL joins
  // `#invalidations` synchronously — the swap in `done()`, the resume marker,
  // and the dependency-error skip all key off it, so buffering must not defer
  // that — while the physical upsert is held until `flushWriteBuffer`. The one
  // mid-pass reader of buffered rows, dependency-error bookkeeping via
  // `getDependencyRows`, flushes the buffer first when it queries a
  // still-buffered URL, so a dependent never reads a stale row for a
  // dependency written earlier in the same pass.
  async bufferEntry(url: URL, entry: SearchIndexEntry): Promise<void> {
    if (this.#prerenderHtmlOnly) {
      throw new Error(
        `a prerenderHtmlOnly batch writes only the prerendered_html channel — use updatePrerenderedHtmlEntry`,
      );
    }
    if (!new RealmPaths(this.realmURL, this.virtualNetwork).inRealm(url)) {
      // TODO this is a workaround for CS-6886. after we have solved that issue we can
      // drop this band-aid
      return;
    }
    this.#assertErrorEntryHasMessage(url, entry);
    this.#invalidations.add(url.href);
    this.#writeBuffer.push({
      url,
      entry,
      seq: this.#positionOf(url, rowType(entry)),
    });
    this.#writeBufferUrls.add(url.href);
    this.#writeBufferBytes += approximateSize(entry);
    // Bound memory for long runs of dependency-free files, by row count and
    // by size; dependency reads flush earlier. Renders dwarf the writes, so a
    // forced flush here still rides in the shadow of the render that started
    // before it.
    if (
      this.#writeBuffer.length >= WRITE_BUFFER_FLUSH_THRESHOLD ||
      this.#writeBufferBytes >= WRITE_BUFFER_FLUSH_BYTES
    ) {
      await this.flushWriteBuffer();
    }
  }

  // Drain the write buffer. In split mode (server / pg) the batch writes only
  // `boxel_index`, so the held rows coalesce into multi-row upserts grouped by
  // column signature — instance/file success rows share one signature, error
  // rows fold in the last-known-good production columns and group separately —
  // turning one round-trip per row into a handful per drain. In fused mode
  // (SQLite) each row also lands its HTML half on the `prerendered_html`
  // channel, so the proven per-row path runs instead.
  async flushWriteBuffer(): Promise<void> {
    if (this.#writeBuffer.length === 0) {
      return;
    }
    let buffered = this.#writeBuffer;
    let start = Date.now();
    try {
      if (this.#splitPrerenderHtml) {
        // Last write wins when the same row was buffered twice: a single
        // multi-row upsert can't touch one conflict target twice. Only the
        // contents are the later write's — both items carry the position the
        // row took when the pass first wrote it (see `#positionOf`).
        let deduped = new Map<
          string,
          { url: URL; entry: SearchIndexEntry; seq: number }
        >();
        for (let item of buffered) {
          deduped.set(`${item.url.href}|${rowType(item.entry)}`, item);
        }
        // Prepared one at a time and upserted in slices bounded by their
        // prepared size. An error row is small in the buffer but takes on its
        // last-known-good production row when prepared, so a buffer of error
        // rows over large files can prepare to many times its buffered size.
        // An upsert that lands before a later one throws is written again by
        // the retrying flush, which is harmless: the rows are the same.
        let slice: PreparedIndexRow[] = [];
        let sliceBytes = 0;
        for (let { url, entry, seq } of deduped.values()) {
          let row = await this.#prepareIndexRow(url, entry, seq);
          slice.push(row);
          sliceBytes += approximateSize(row.preparedEntry);
          if (sliceBytes >= WRITE_BUFFER_FLUSH_BYTES) {
            await this.#upsertIndexRows(slice);
            slice = [];
            sliceBytes = 0;
          }
        }
        await this.#upsertIndexRows(slice);
      } else {
        for (let { url, entry, seq } of buffered) {
          await this.#writeEntryNow(url, entry, seq);
        }
      }
      // Clear only after the rows have durably landed. If a write throws, the
      // buffer is retained so the healthy rows in it aren't lost: a later
      // flush (the next dependency read, the size cap, or `done()`) retries
      // them. `done()` flushes before it promotes, so a persistent failure
      // surfaces there and aborts the batch before any swap — rather than
      // dropping the buffered rows while their URLs stay in the invalidation
      // set, which would let the swap promote tombstones or stale rows.
      this.#writeBuffer = [];
      this.#writeBufferUrls.clear();
      this.#writeBufferBytes = 0;
    } finally {
      this.#writeMs += Date.now() - start;
    }
  }

  // Aggregate wall of every physical `boxel_index_pending` write in this
  // batch — the single-row `updateEntry` path plus every `flushWriteBuffer`
  // drain — surfaced on the job result's `phaseTimings.writeMs`.
  get writeMs(): number {
    return this.#writeMs;
  }

  // Immediate single-row write, for callers outside the buffered index loop
  // (tests). Runs the same guards + invalidation
  // bookkeeping the buffered path does, then writes without waiting for a
  // flush.
  async updateEntry(url: URL, entry: SearchIndexEntry): Promise<void> {
    if (this.#prerenderHtmlOnly) {
      throw new Error(
        `a prerenderHtmlOnly batch writes only the prerendered_html channel — use updatePrerenderedHtmlEntry`,
      );
    }
    if (!new RealmPaths(this.realmURL, this.virtualNetwork).inRealm(url)) {
      // TODO this is a workaround for CS-6886. after we have solved that issue we can
      // drop this band-aid
      return;
    }
    this.#assertErrorEntryHasMessage(url, entry);
    this.#invalidations.add(url.href);
    let start = Date.now();
    try {
      await this.#writeEntryNow(
        url,
        entry,
        this.#positionOf(url, rowType(entry)),
      );
    } finally {
      this.#writeMs += Date.now() - start;
    }
  }

  // An instance-error / file-error entry whose `.error.message` is empty would
  // persist as a row with `has_error = true` and an error_doc that is null or
  // missing the human-readable text. Such a row is invisible to UI and DB-only
  // triage, and historically produced indexing jobs that re-reserved
  // indefinitely without ever rejecting. Throw at the boundary so the caller's
  // stderr log carries the underlying render error and the worker can finalize
  // the reservation against the per-job cap instead of silently writing a
  // black-hole row.
  #assertErrorEntryHasMessage(url: URL, entry: SearchIndexEntry): void {
    if (
      isErrorEntry(entry) &&
      (!entry.error ||
        typeof entry.error.message !== 'string' ||
        entry.error.message.length === 0)
    ) {
      throw new Error(
        `indexer refused ${entry.type} entry for ${url.href}: ` +
          `error.message is empty. An upstream entry-construction site dropped ` +
          `the underlying render error. Check worker stderr for the actual ` +
          `failure text.`,
      );
    }
  }

  // Physically write one prepared row. On the fused path the entry's HTML half
  // lands first: the boxel_index_pending row is the resume marker
  // (`loadResumedRows` skips URLs it finds), so writing it last means a crash
  // between the two writes re-visits the URL rather than resuming a row whose
  // rendering never landed. (A split-mode batch writes no HTML — its spawned
  // `prerender_html` job owns that channel.)
  async #writeEntryNow(
    url: URL,
    entry: SearchIndexEntry,
    seq: number,
  ): Promise<void> {
    let { preparedEntry, htmlEntry } = await this.#prepareIndexRow(
      url,
      entry,
      seq,
    );
    if (!this.#splitPrerenderHtml) {
      await this.writePrerenderedHtmlRow(url, htmlEntry, seq);
    }
    let { nameExpressions, valueExpressions } = asExpressions(preparedEntry, {
      jsonFields: this.#jsonColumnNames(),
    });
    await this.#query([
      ...upsert(
        'boxel_index_pending',
        'boxel_index_pending_pkey',
        nameExpressions,
        valueExpressions,
      ),
    ]);
  }

  // Coalesce prepared rows into multi-row upserts. `asExpressions` derives the
  // column list from an object's keys, and one multi-row `VALUES` clause
  // requires every row to present the same columns in the same order — so
  // group by column signature and emit one upsert per group (success
  // instance/file rows fall in one group; error rows, which fold in the
  // last-known-good production columns, may each form their own).
  async #upsertIndexRows(rows: PreparedIndexRow[]): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    let jsonFields = this.#jsonColumnNames();
    let groups = new Map<string, PreparedIndexRow[]>();
    for (let row of rows) {
      let signature = Object.keys(row.preparedEntry).sort().join(',');
      let group = groups.get(signature);
      if (group) {
        group.push(row);
      } else {
        groups.set(signature, [row]);
      }
    }
    for (let group of groups.values()) {
      if (group.length === 1) {
        let { nameExpressions, valueExpressions } = asExpressions(
          group[0].preparedEntry,
          { jsonFields },
        );
        await this.#query([
          ...upsert(
            'boxel_index_pending',
            'boxel_index_pending_pkey',
            nameExpressions,
            valueExpressions,
          ),
        ]);
        continue;
      }
      // One stable column order shared by every row in the group, so each
      // row's values align with the single `nameExpressions` list.
      let columns = Object.keys(group[0].preparedEntry).sort();
      let nameExpressions = columns.map((column) => [column]);
      // Keep each INSERT within the adapter's bind-parameter ceiling: one
      // multi-row upsert binds `rows * columns` params, and SQLite caps that
      // (~999) — reachable when a batch flushes in split mode under SQLite
      // (forced in tests) — while Postgres tolerates far more. Chunk the group
      // so the statement stays under the limit, mirroring the per-adapter
      // chunking in `getDependencyRows`.
      let bindBudget = this.#dbAdapter.kind === 'sqlite' ? 900 : 60000;
      let rowsPerUpsert = Math.max(1, Math.floor(bindBudget / columns.length));
      for (let i = 0; i < group.length; i += rowsPerUpsert) {
        let slice = group.slice(i, i + rowsPerUpsert);
        let valueExpressions = slice.map(
          (row) =>
            asExpressions(orderKeys(row.preparedEntry, columns), { jsonFields })
              .valueExpressions,
        );
        await this.#query([
          ...upsertMultipleRows(
            'boxel_index_pending',
            'boxel_index_pending_pkey',
            nameExpressions,
            valueExpressions,
          ),
        ]);
      }
    }
  }

  #jsonColumnNames(): string[] {
    return [...Object.entries(coerceTypes)]
      .filter(([, type]) => type === 'JSON')
      .map(([column]) => column);
  }

  // The position `url`'s `type` row takes in this fan-out's write order:
  // the next number the first time the pass writes that row, and the same
  // number every time after. See `#writePositions`.
  #positionOf(url: URL, type: BoxelIndexTable['type']): number {
    let key = `${url.href}|${type}`;
    let taken = this.#writePositions.get(key);
    if (taken !== undefined) {
      return taken;
    }
    let position = this.#writeSeq++;
    this.#writePositions.set(key, position);
    return position;
  }

  // The write-side stamps every row this batch writes carries, on both
  // channels: which pass wrote it, when, where it sits in that pass's write
  // order, and how its job was claimed. `seq` comes from the caller rather
  // than from `#writeSeq` here, so the two rows a fused visit produces — its
  // `boxel_index` half and its `prerendered_html` half — share one position
  // instead of consuming two.
  #writeSideStamps(seq: number): Diagnostics {
    return {
      invalidationId: this.#currentInvalidationId,
      passId: this.#passId,
      indexedAt: Date.now(),
      writeSeq: seq,
      ...this.#validationRoundStamp(),
      ...this.#queueClaimStamp(),
    };
  }

  // `queueClaim`, on a row a queue-claimed job writes.
  #queueClaimStamp(): Pick<Diagnostics, 'queueClaim'> {
    let queueClaim = queueClaimOf(this.jobInfo);
    return queueClaim ? { queueClaim } : {};
  }

  // `validationRound`, on a row a validation round writes.
  #validationRoundStamp(): Pick<Diagnostics, 'validationRound'> {
    return this.#validationRound > 0
      ? { validationRound: this.#validationRound }
      : {};
  }

  // Build the sanitized `boxel_index_pending` row payload — and the paired
  // `prerendered_html` entry the fused path writes — for an entry, without
  // performing the upsert.
  //
  // The per-row diagnostics blob is assembled here: render-side fields come
  // from the Prerenderer's `response.meta` (already flattened in
  // `visit-file.ts`); the write-side `invalidationId` (minted once per Batch,
  // so every row from the same pass shares a queryable correlation key) and
  // `indexedAt` are stamped now, alongside the `writeSeq` its caller assigned
  // when the row entered the write path. The canonical storage is the
  // `diagnostics` column; for error rows the blob is ALSO mirrored onto
  // `error_doc.diagnostics` so the UI read path keeps working unchanged.
  // jsonb-illegal bytes are stripped once, over the whole row, by the
  // `sanitizeForJsonb` at the end.
  async #prepareIndexRow(
    url: URL,
    entry: SearchIndexEntry,
    writeSeq: number,
  ): Promise<PreparedIndexRow> {
    let href = url.href;
    let diagnostics: Diagnostics = {
      ...(entry.diagnostics ?? {}),
      ...this.#writeSideStamps(writeSeq),
    };
    let errorEntry = isErrorEntry(entry)
      ? {
          ...entry,
          error: this.normalizeErrorDoc(
            {
              ...entry.error,
              // The SerializedError shape's `diagnostics` is
              // `Record<string, unknown>` by design (it tolerates
              // extra fields for derived / legacy payloads);
              // `Diagnostics` is structurally-compatible
              // but needs an explicit cast across the boundary.
              diagnostics: errorDocDiagnostics(diagnostics) as Record<
                string,
                unknown
              >,
            },
            url,
          ),
        }
      : undefined;
    let entryPayload;
    switch (entry.type) {
      case 'instance':
        entryPayload = {
          // TODO in followup PR we need to alter the SearchEntry type to use
          // a document instead of a resource
          type: 'instance',
          pristine_doc: entry.resource,
          source_content_hash: entry.sourceContentHash ?? null,
          // Only the split path reads it (see `itemsThatReference`).
          relationship_deps:
            this.#splitPrerenderHtml && entry.relationshipDeps
              ? [...entry.relationshipDeps]
              : null,
          search_doc: entry.searchData,
          icon_html: entry.iconHTML,
          deps: [...entry.deps],
          last_known_good_deps: [...entry.deps],
          types: entry.types,
          display_names: entry.displayNames,
          last_modified: entry.lastModified,
          resource_created_at: entry.resourceCreatedAt,
          error_doc: null,
          has_error: false,
          diagnostics: diagnostics,
        };
        break;
      case 'file':
        entryPayload = {
          type: 'file',
          deps: [...entry.deps],
          last_known_good_deps: [...entry.deps],
          pristine_doc: entry.resource ?? null,
          search_doc: entry.searchData ?? null,
          types: entry.types ?? null,
          display_names: entry.displayNames ?? null,
          icon_html: entry.iconHTML ?? null,
          last_modified: entry.lastModified,
          resource_created_at: entry.resourceCreatedAt,
          error_doc: null,
          has_error: false,
          diagnostics: diagnostics,
        };
        break;
      case 'instance-error':
      case 'file-error': {
        let production: Record<string, any> =
          (await this.getProductionVersion(url, baseTypeFromError(entry))) ??
          {};
        // A failure the prerender server marked unattributable to the card is
        // not published as the card's content, provided there is content to
        // keep: the carried-forward `pristine_doc` and friends stay as the last
        // good pass left them and `has_error` stays false, so readers keep
        // seeing the card until a render that *can* be attributed replaces it.
        //
        // Presence of the mark is the whole test. The conclusion belongs to the
        // prerender server, which is the only place holding the tokens it rests
        // on, so this site does not re-derive it — one implementation of the
        // rule rather than two that can drift. Absence means no verdict, never
        // "attributable", so nothing is withheld by default.
        //
        // Gated on a prior published row. A brand-new card has no good content
        // to protect, and withholding its error would leave nothing at all —
        // the failure has to surface somewhere, and an error row is the right
        // output there even when the environment caused it.
        //
        // A transient failure (`isTransientRenderError`: the visit's render
        // timed out, or its prerender request aborted) is the same kind of
        // failure stated by the error itself, so it is stamped here as its own
        // verdict and withheld the same way, its retries scheduled by the
        // reconcile sweep. Past the retry cap the last good row still stays;
        // `_indexing-errors` lists it. With no good row to keep it is stored
        // as the row's error at once, marked `noGoodRowToKeep`.
        let transient = isTransientRenderError(entry.error);
        if (transient) {
          diagnostics = stampTransientRenderFailure(
            diagnostics,
            baseTypeFromError(entry),
            entry.error,
            await this.#priorTransientRun(
              'boxel_index',
              await this.#priorTransientAttempt(url, baseTypeFromError(entry)),
            ),
            this.jobInfo,
          );
          this.#noteTransientRetriesExhausted(url, diagnostics);
        }
        let withholdFailure =
          verdictCoversRow(diagnostics, baseTypeFromError(entry)) &&
          Boolean(production.pristine_doc);
        if (transient && !withholdFailure && errorEntry) {
          errorEntry.error.noGoodRowToKeep = true;
        }
        entryPayload = {
          types: entry.types,
          // favor the last known good types over the types derived from the error state
          ...production,
          // Assign search_doc AFTER the production spread so the freshly-stamped
          // synthetic keys (`_title`, `_isCardInstanceFile`, `_cardType`) survive
          // rather than being clobbered by the last-known-good doc. Overlaying
          // the current searchData onto that doc keeps an instance's rich fields
          // when it degrades to a sparse error searchData, while a file /
          // dependency-error row (full searchData) wins outright.
          //
          // A withheld failure keeps the published doc untouched instead: the
          // error's sparse searchData describes a render whose result is not
          // being published, so overlaying it would degrade a row that is
          // otherwise staying exactly as the last good pass left it.
          search_doc: withholdFailure
            ? (production.search_doc ?? null)
            : entry.searchData
              ? { ...(production.search_doc ?? {}), ...entry.searchData }
              : (production.search_doc ?? null),
          // preserve last_known_good_deps through error cycles (may have been cleared
          // by getProductionVersion if it returned undefined, so we explicitly preserve it)
          last_known_good_deps: await this.getLastKnownGoodDeps(
            url,
            baseTypeFromError(entry),
          ),
          type: baseTypeFromError(entry),
          // A failure the prerender server marked unattributable to the card
          // is not published as the card's content, provided there is content
          // to keep. The row's carried-forward `pristine_doc` and friends stay
          // exactly as the last good pass left them, and `has_error` is left
          // false, so readers keep seeing the card until a render that can be
          // attributed replaces it.
          //
          // Presence of the mark is the whole test — the conclusion is the
          // prerender server's, which is the only place holding the tokens it
          // rests on. Absence means no verdict, never "attributable", so
          // nothing is withheld by default.
          //
          // Gated on there being a prior published row. A brand-new card has no
          // good content to protect, and withholding its error would leave
          // nothing at all: the failure has to surface somewhere, and an error
          // row is the right output there even if the environment caused it.
          error_doc: withholdFailure
            ? null
            : (errorEntry?.error ?? entry.error),
          has_error: !withholdFailure,
          // Restated after `...production`, which carries the previous row's
          // whole shape — its generation included — and would otherwise win
          // over the one assigned below, since `entryPayload` is spread last.
          //
          // Which of the two is right depends on whose content this row ends
          // up serving, and the two error paths differ. A withheld failure
          // republishes the last good render untouched, so the row still shows
          // that bundle's work and keeps its generation: restamping it with
          // this render's would claim the withheld attempt produced content it
          // did not. A published error is this render's own output, so it
          // takes this render's generation — and that is the case a repair
          // most needs to find, which carrying the previous number forward
          // would hide.
          host_shell_generation: withholdFailure
            ? (production.host_shell_generation ?? null)
            : (diagnostics.warmedHostShellGeneration ?? null),
          diagnostics: diagnostics,
        };
        break;
      }
      default:
        throw new Error(
          `Unsupported index entry type: ${(entry as { type: string }).type}`,
        );
    }
    let preparedEntry = {
      url: href,
      file_alias: trimExecutableExtension(rri(url.href)).replace(/\.json$/, ''),
      generation: this.#provisionalGeneration,
      // The host bundle that rendered this row, as an ordering rather than the
      // hash beside it in `diagnostics`. Promoted out of the jsonb into its own
      // indexed column because the query it exists for — every row below the
      // shell now being served — is a range scan over the largest table here,
      // and a jsonb extract has no index to walk.
      //
      // `null` when the render reported no number, which is unknown rather than
      // old. `< current` excludes null, so such a row stays out of a repair
      // instead of being swept into the first one that runs.
      host_shell_generation: diagnostics.warmedHostShellGeneration ?? null,
      realm_url: this.realmURL.href,
      is_deleted: false,
      indexed_at: Date.now(),
      job_id: this.jobInfo?.jobId ?? null,
      ...entryPayload,
      // Last, so nothing the payload carries can move the row to another
      // pass's staging.
      staging_id: this.#stagingId,
    } as Omit<BoxelIndexTable, 'last_modified' | 'indexed_at'> & {
      // we do this because pg automatically casts big ints into strings, so
      // we unwind that to accurately type the structure that we want to pass
      // _in_ to the DB
      last_modified: number;
      indexed_at: number;
    };
    // The post-pass half of `#touchedTypes`. Taken from the prepared row
    // rather than from `entry`, so an error row that fell back to its last
    // known good chain is recorded under the chain it actually persists.
    this.#recordTouchedTypes(preparedEntry.types);

    if (isErrorEntry(entry)) {
      // merge the last known good deps with the error deps so we can invalidate
      // when upstream issue is repaired
      preparedEntry.deps = [
        ...new Set([
          ...(preparedEntry.deps ?? []),
          ...(errorEntry?.error.deps ?? []),
        ]),
      ];
    }

    // Canonicalize dependency URLs to their portable RRI prefix form (e.g.
    // `@cardstack/base/foo`) before persisting. Deps the loader tracks during a
    // render arrive as the URLs modules were served from, and an entry carried
    // over from an earlier write may hold any spelling. Normalizing here keeps
    // one canonical form on disk; dependency invalidation already searches both
    // the real and prefix forms.
    //
    // `boxel_index` keeps no scoped-CSS deps. The meta route leaves them out
    // of an index visit's deps, but they still arrive here: an unsplit pass
    // unions the HTML visit's deps into the entry, a render error carries the
    // render's own, and a row written before the rule carries them in its
    // last known good deps. The row has no use for them: invalidation matches
    // deps against the URL of a changed file, which is never a stylesheet's,
    // and HTML serving reads stylesheets from `prerendered_html`. The HTML
    // half below is built from `entry`, so `prerendered_html.deps` keeps them.
    if (preparedEntry.deps) {
      preparedEntry.deps = withoutScopedCSS(
        this.virtualNetwork.unresolveURLs(preparedEntry.deps),
      );
    }
    if (preparedEntry.last_known_good_deps) {
      preparedEntry.last_known_good_deps = withoutScopedCSS(
        this.virtualNetwork.unresolveURLs(preparedEntry.last_known_good_deps),
      );
    }
    if (preparedEntry.relationship_deps) {
      preparedEntry.relationship_deps = this.virtualNetwork.unresolveURLs(
        preparedEntry.relationship_deps,
      );
    }
    if (preparedEntry.error_doc?.deps) {
      preparedEntry.error_doc = {
        ...preparedEntry.error_doc,
        deps: withoutScopedCSS(preparedEntry.error_doc.deps),
      };
    }

    // Strip jsonb-illegal code points from the entire row before persisting.
    // Postgres rejects the NUL character and unpaired UTF-16 surrogate halves
    // inside a jsonb value's text (22P05); a single such code point anywhere in
    // the row aborts the whole upsert batch and, during a from-scratch index,
    // strands every other card in the realm behind it. Sanitizing the prepared
    // row here — rather than per-field — covers every content column
    // (pristine_doc, search_doc, markdown, the *_html columns, deps,
    // display_names, diagnostics, error_doc) in one place, including rendered
    // card content that can carry a split emoji surrogate or a stray NUL folded
    // in from an upstream resolver.
    return {
      preparedEntry: sanitizeForJsonb(preparedEntry) as Record<string, unknown>,
      htmlEntry: prerenderedHtmlEntryFrom(entry, diagnostics),
    };
  }

  // Fix a prerenderHtmlOnly batch's stamps: every row it writes for a URL
  // takes the generation the live `boxel_index` row of the same URL and type
  // holds right now. The job calls this once its spawning passes have
  // committed, so those rows are what the passes published — and a stamp read
  // from the row it renders is exactly the generation the read path and the
  // reconcile sweep compare it against, even when a peer pass of the realm
  // committed in between. A URL with no index row of that type (a render that
  // outran its index row, or a file the index never saw) takes the realm's
  // committed generation instead.
  //
  // The index rows are read before `current_generation`: a swap publishes
  // both in one transaction, so reading in that order keeps the realm
  // generation at or above every row read. That realm generation is the
  // batch's own — the value it reports, and the one its type watermarks
  // carry. Returns it.
  async adoptIndexGenerations(urls: string[]): Promise<number> {
    if (!this.#prerenderHtmlOnly) {
      throw new Error(
        `adoptIndexGenerations is only valid on a prerenderHtmlOnly batch`,
      );
    }
    await this.ready;
    let indexGenerations = new Map<string, number>();
    let indexedURLs = new Set<string>();
    let liveIndexURLs = new Set<string>();
    let uniqueURLs = [...new Set(urls)];
    for (let offset = 0; offset < uniqueURLs.length; offset += 10000) {
      let chunk = uniqueURLs.slice(offset, offset + 10000);
      let rows = (await this.#query([
        'SELECT url, type, generation, is_deleted FROM boxel_index WHERE',
        ...every([
          ['realm_url =', param(this.realmURL.href)],
          [
            'url IN',
            ...addExplicitParens(
              separatedByCommas(chunk.map((url) => [param(url)])),
            ),
          ],
        ]),
      ] as Expression)) as (Pick<
        BoxelIndexTable,
        'url' | 'type' | 'generation'
      > & { is_deleted: boolean | null })[];
      for (let { url, type, generation, is_deleted } of rows) {
        indexGenerations.set(indexGenerationKey(url, type), Number(generation));
        indexedURLs.add(url);
        if (!is_deleted) {
          liveIndexURLs.add(url);
        }
      }
    }
    let [row] = (await this.#query([
      'SELECT current_generation FROM realm_generations WHERE realm_url =',
      param(this.realmURL.href),
    ])) as Pick<RealmGenerationsTable, 'current_generation'>[];
    this.#provisionalGeneration = row ? Number(row.current_generation) : 0;
    this.#indexGenerations = indexGenerations;
    this.#tombstonedIndexURLs = new Set(
      [...indexedURLs].filter((url) => !liveIndexURLs.has(url)),
    );
    return this.#provisionalGeneration;
  }

  // Whether the committed index holds `url` only as a tombstone, among the
  // URLs `adoptIndexGenerations` read: the index pass that committed it took
  // the file as removed.
  indexHoldsTombstone(url: string): boolean {
    if (!this.#tombstonedIndexURLs) {
      throw new Error(
        `the prerender-html batch for ${this.realmURL.href} asked about ${url} before adopting the index generations`,
      );
    }
    return this.#tombstonedIndexURLs.has(url);
  }

  // The generation this batch stamps on the `prerendered_html` row of `url`
  // and `type` — and on anything else keyed to that rendering, such as its
  // capture ledger rows. On a prerenderHtmlOnly batch that is the live
  // index row's generation (see `adoptIndexGenerations`); on any other batch,
  // the generation it stages its rows under.
  htmlRowGeneration(url: string, type: BoxelIndexTable['type']): number {
    if (!this.#prerenderHtmlOnly) {
      return this.#provisionalGeneration;
    }
    return (
      this.#adoptedIndexGenerations().get(indexGenerationKey(url, type)) ??
      this.#provisionalGeneration
    );
  }

  #adoptedIndexGenerations(): Map<string, number> {
    if (!this.#indexGenerations) {
      throw new Error(
        `the prerender-html batch for ${this.realmURL.href} wrote a row before adopting the index generations it stamps`,
      );
    }
    return this.#indexGenerations;
  }

  // Seed a prerenderHtmlOnly batch's invalidation set from the changes the
  // spawning index pass computed — the dependency fan-out already ran there
  // and is not recomputed here — and tombstone the whole set up front in
  // `prerendered_html_pending` (the `prerendered_html` analog of
  // `tombstoneEntries`). The visit loop then overwrites survivors, exactly
  // as the index visit loop does on its channel: an `'update'` URL whose
  // render succeeds lands a fresh HTML row, a render failure lands an error
  // row, and a URL that is never overwritten — a `'delete'` operation, or an
  // `'update'` whose file turns out to be unreadable — stays tombstoned
  // through the swap.
  async seedPrerenderedHtmlInvalidations(
    changes: PrerenderedHtmlChange[],
  ): Promise<void> {
    if (!this.#prerenderHtmlOnly) {
      throw new Error(
        `seedPrerenderedHtmlInvalidations is only valid on a prerenderHtmlOnly batch`,
      );
    }
    await this.ready;
    let urls = [...new Set(changes.map((change) => change.url))];
    for (let url of urls) {
      this.#invalidations.add(url);
    }
    // Mirror `tombstoneEntries`: don't tombstone over rows a previous
    // attempt of this same job already rendered — that would erase the
    // resumed progress.
    let toTombstone = urls.filter((url) => !this.#resumedRows.has(url));
    if (toTombstone.length === 0) {
      return;
    }
    await this.tombstonePrerenderedHtmlEntries(toTombstone);
  }

  // Upsert one rendered (or render-error) row into
  // `prerendered_html_pending`. The prerenderHtmlOnly counterpart of
  // `updateEntry`: same in-realm guard, same refusal of message-less error
  // entries, same jsonb sanitization — but the payload is only the HTML
  // half, stamped with the batch's carried generation. An error entry
  // preserves the last-known-good HTML from production `prerendered_html`
  // (an error row's HTML columns already carry the last-known-good rendering
  // from prior cycles, so any production row's HTML qualifies).
  async updatePrerenderedHtmlEntry(
    url: URL,
    entry: PrerenderedHtmlEntry | PrerenderedHtmlErrorEntry,
  ): Promise<void> {
    if (!this.#prerenderHtmlOnly) {
      throw new Error(
        `updatePrerenderedHtmlEntry is only valid on a prerenderHtmlOnly batch`,
      );
    }
    // A prerenderHtmlOnly batch has no index half, so each rendering takes
    // its own position in this job's write order.
    await this.writePrerenderedHtmlRow(
      url,
      entry,
      this.#positionOf(url, prerenderedRowType(entry)),
    );
  }

  // The prerendered_html row write shared by the two producers of renderings:
  // a `prerenderHtmlOnly` batch (via `updatePrerenderedHtmlEntry`) and a fused
  // batch (via `updateEntry`, which lands each visit's HTML half here inline).
  //
  // `seq` is this row's position in the batch's write order; the write-side
  // stamps built from it are merged over the render's own diagnostics, so a
  // rendering is groupable and orderable by the same two keys as an index
  // row (`invalidationId` + `writeSeq`). A `prerenderHtmlOnly` batch mints
  // its `invalidationId` in the constructor and never calls `invalidate()`,
  // so the id groups that whole job — it is the render channel's own
  // grouping key and does not equal the spawning index pass's id. Join the
  // two channels on `url` (plus `generation`), not on `invalidationId`.
  private async writePrerenderedHtmlRow(
    url: URL,
    entry: PrerenderedHtmlEntry | PrerenderedHtmlErrorEntry,
    seq: number,
  ): Promise<void> {
    if (!new RealmPaths(this.realmURL, this.virtualNetwork).inRealm(url)) {
      return;
    }
    if (
      isErrorEntry(entry) &&
      (!entry.error ||
        typeof entry.error.message !== 'string' ||
        entry.error.message.length === 0)
    ) {
      throw new Error(
        `prerender-html writer refused ${entry.type} entry for ${url.href}: ` +
          `error.message is empty. An upstream entry-construction site dropped ` +
          `the underlying render error. Check worker stderr for the actual ` +
          `failure text.`,
      );
    }
    this.#invalidations.add(url.href);
    // Every rendering carries the stamps, whether or not the render itself
    // reported any diagnostics — an unstamped row could not be attributed to
    // a pass at all, which is what the render channel lacked.
    let rowType = prerenderedRowType(entry);
    let stampedFromIndexGeneration = this.#prerenderHtmlOnly
      ? this.#adoptedIndexGenerations().get(
          indexGenerationKey(url.href, rowType),
        )
      : undefined;
    let diagnostics: Diagnostics = {
      ...(entry.diagnostics ?? {}),
      ...this.#writeSideStamps(seq),
      // The live index row generation this row's stamp was read from. Absent
      // when the URL had no index row of this type to read, and the row took
      // the realm's committed generation instead.
      ...(stampedFromIndexGeneration !== undefined
        ? { stampedFromIndexGeneration }
        : {}),
    };
    let payload: Record<string, unknown>;
    switch (entry.type) {
      case 'instance':
      case 'file': {
        let deps = this.virtualNetwork.unresolveURLs([...new Set(entry.deps)]);
        payload = {
          type: entry.type,
          fitted_html: entry.fittedHtml ?? null,
          embedded_html: entry.embeddedHtml ?? null,
          atom_html: entry.atomHtml ?? null,
          head_html: entry.headHtml ?? null,
          isolated_html: entry.isolatedHtml ?? null,
          markdown: entry.markdown ?? null,
          deps,
          last_known_good_deps: deps,
          error_doc: null,
          diagnostics,
          captures: entry.captures ?? null,
          rendered_against_url: this.renderedAgainstURL,
        };
        break;
      }
      case 'instance-error':
      case 'file-error': {
        let type = baseTypeFromError(entry);
        let production = await this.getPrerenderedHtmlProductionVersion(
          url,
          type,
        );
        // The column is the canonical home for the failing render's
        // diagnostics. The copy on `error_doc.diagnostics` is the read path
        // operator mode surfaces ("send error to AI assistant" renders the
        // blob verbatim), so it mirrors the entry's own diagnostics and adds
        // nothing: this pass's stamps are bookkeeping for the operator
        // queries rather than for that dialog. What the entry arrives with
        // differs by pipeline, and the mirror follows it — a split
        // pipeline's render entry carries render-produced fields only, while
        // a fused visit's entry is built from its index half's blob
        // (`prerenderedHtmlEntryFrom`) and so already has that row's stamps
        // merged in. Unlike the HTML columns below, neither copy is taken
        // from the last-known-good production row: both describe this
        // failing render.
        let errorDoc = this.normalizeErrorDoc(
          {
            ...entry.error,
            ...(entry.diagnostics
              ? {
                  diagnostics: errorDocDiagnostics(entry.diagnostics) as Record<
                    string,
                    unknown
                  >,
                }
              : {}),
          },
          url,
        );
        // Any preserved render is content worth keeping; `isolated_html` alone
        // is not the test, since a FileDef family may carry only markdown.
        let hasPriorRender = Boolean(
          production?.isolated_html ??
          production?.embedded_html ??
          production?.fitted_html ??
          production?.atom_html ??
          production?.head_html ??
          production?.markdown,
        );
        // A render that did not finish — it timed out, its prerender request
        // aborted or lost its client, a fetch met a gateway failure — is the
        // environment's failure, not the card's (`isTransientRenderError`).
        // The verdict is stamped here, at the one sink every producer of
        // renderings writes through (the HTML pass, a fused pass, a visit
        // that failed outright), so it is withheld like the prerender
        // server's verdicts below and its retries are scheduled by the
        // reconcile sweep. Past the retry cap the last good render still
        // stays; `_indexing-errors` lists the row. With no render to keep, the
        // failure is stored as the row's error at once (`noGoodRowToKeep`),
        // and counts like any other, so the card shows as errored.
        //
        // When the prerender server's own verdict (a stale shell, a gateway
        // failure) already withholds the render, that verdict's reconcile
        // lane owns the retries, so the transient one is not stamped beside
        // it: one lane, one schedule and one cap per row.
        let transient = isTransientRenderError(entry.error);
        let withheldByServerVerdict =
          verdictCoversRow(diagnostics, type) && hasPriorRender;
        if (transient && !withheldByServerVerdict) {
          diagnostics = stampTransientRenderFailure(
            diagnostics,
            type,
            entry.error,
            await this.#priorTransientRun(
              'prerendered_html',
              production
                ? {
                    url: production.url,
                    type,
                    diagnostics: production.diagnostics as Diagnostics | null,
                    attemptedAt: production.rendered_at,
                  }
                : undefined,
            ),
            this.jobInfo,
          );
          this.#noteTransientRetriesExhausted(url, diagnostics);
        }
        let withholdHtmlFailure =
          verdictCoversRow(diagnostics, type) && hasPriorRender;
        if (transient && !withholdHtmlFailure) {
          errorDoc.noGoodRowToKeep = true;
        }
        if (withholdHtmlFailure) {
          // Withholding keeps the prior render published and clears the error
          // that would otherwise have flagged the row — so nothing is left
          // asking for the re-render once the environment recovers. The
          // reconcile sweep picks these up instead, and this run length bounds
          // how long it keeps trying. Extend the prior row's run for whichever
          // verdict actually covers this row, so a cause that keeps recurring
          // converges on its own cap; a successful render replaces the row
          // outright and ends the run.
          let priorDiagnostics = production?.diagnostics as Diagnostics | null;
          if (verdictArrayCoversRow(diagnostics?.staleShellFailure, type)) {
            diagnostics = {
              ...diagnostics,
              staleShellFailureRenders:
                (priorDiagnostics?.staleShellFailureRenders ?? 0) + 1,
            };
          }
          if (verdictArrayCoversRow(diagnostics?.gatewayFailure, type)) {
            diagnostics = {
              ...diagnostics,
              gatewayFailureRenders:
                (priorDiagnostics?.gatewayFailureRenders ?? 0) + 1,
            };
          }
        }
        if (errorDoc.visitRequestFailure) {
          // Consecutive-failure bookkeeping for the reconcile sweep's
          // bounded retry lane: extend the prior row's run when it was also
          // a visit-request failure, otherwise this write starts a run of
          // one. A successful render ends the run by replacing the row
          // outright, so no explicit clear is needed.
          let priorRun = production?.error_doc?.visitRequestFailure
            ? (production.error_doc.consecutiveVisitFailures ?? 1)
            : 0;
          errorDoc.consecutiveVisitFailures = priorRun + 1;
        }
        payload = {
          type,
          fitted_html: production?.fitted_html ?? null,
          embedded_html: production?.embedded_html ?? null,
          atom_html: production?.atom_html ?? null,
          head_html: production?.head_html ?? null,
          isolated_html: production?.isolated_html ?? null,
          markdown: production?.markdown ?? null,
          // The failing render's own dependencies join the row's deps —
          // `itemsThatReference` scans this column, so fixing one of them
          // must fan out to this row and clear the error. Mirrors the
          // error-deps merge on the index channel's error path.
          deps: [
            ...new Set([...(production?.deps ?? []), ...(errorDoc.deps ?? [])]),
          ],
          last_known_good_deps: production?.last_known_good_deps ?? null,
          // The same withholding as the index channel, and it has to be here
          // too: `effectiveHasError()` is
          // `COALESCE(i.has_error, FALSE) OR (ph.error_doc IS NOT NULL AND
          // ph.generation >= i.generation)`, so a current error on this channel
          // makes the row read as errored whatever `boxel_index` says — and
          // `effectiveErrorDoc()` then serves this column. Suppressing only the
          // index channel would leave the transient failure published on the
          // split path, which is the default on Postgres.
          //
          // Gated on prior HTML for the same reason the other channel gates on
          // `pristine_doc`: with nothing to fall back to, the failure has to
          // surface rather than leave the row blank.
          error_doc: withholdHtmlFailure ? null : errorDoc,
          diagnostics,
          // Like the HTML columns above: the manifest is a last-known-good
          // artifact — its objects still exist in the MediaCache and the
          // preserved HTML may reference them by name.
          captures: production?.captures ?? null,
          // The kept HTML names the URL its own render was made against, so
          // the row keeps that URL with it.
          rendered_against_url: production?.rendered_against_url ?? null,
        };
        break;
      }
      default:
        throw new Error(
          `Unsupported prerendered-html entry type: ${(entry as { type: string }).type}`,
        );
    }
    for (let key of ['deps', 'last_known_good_deps'] as const) {
      if (Array.isArray(payload[key])) {
        payload[key] = await this.internScopedCSSDeps(payload[key] as string[]);
      }
    }
    let payloadErrorDoc = payload.error_doc as SerializedError | null;
    if (payloadErrorDoc?.deps) {
      payloadErrorDoc.deps = await this.internScopedCSSDeps(
        payloadErrorDoc.deps,
      );
    }
    let preparedEntry = {
      url: url.href,
      file_alias: trimExecutableExtension(rri(url.href)).replace(/\.json$/, ''),
      realm_url: this.realmURL.href,
      generation: this.htmlRowGeneration(url.href, rowType),
      is_deleted: false,
      rendered_at: Date.now(),
      job_id: this.jobInfo?.jobId ?? null,
      ...payload,
      staging_id: this.#stagingId,
    };
    // Same write-boundary sanitization as `updateEntry`: a single
    // jsonb-illegal code point anywhere in the row would abort the upsert.
    let { nameExpressions, valueExpressions } = asExpressions(
      sanitizeForJsonb(preparedEntry),
      {
        jsonFields: [...Object.entries(coerceTypes)]
          .filter(([_, type]) => type === 'JSON')
          .map(([column]) => column),
      },
    );
    await this.#query([
      ...upsert(
        'prerendered_html_pending',
        'prerendered_html_pending_pkey',
        nameExpressions,
        valueExpressions,
      ),
    ]);
  }

  // The declared-capture state the previous pass published for this URL's
  // rows, read from production `prerendered_html` in one query and keyed by
  // row type: the manifest is the carry-forward input for
  // `keyBy: 'file-content'` slots (skip re-rendering when the source bytes
  // are unchanged), and the recorded capture failures seed this pass's
  // consecutive-failure bookkeeping — per-slot runs (a slot that fails again
  // extends its run) plus the row-level failing-render counter the reconcile
  // sweep's bounded retry lane caps on. A row that doesn't exist has no key;
  // fields it carried nothing for are null.
  async priorCaptureStates(
    url: URL,
  ): Promise<Partial<Record<'instance' | 'file', PriorCaptureState>>> {
    // This runs once per visit, so it selects only what the two rows'
    // capture bookkeeping needs — the HTML columns are large and irrelevant
    // here.
    let rows = (await this.#query([
      `SELECT type, captures, diagnostics FROM prerendered_html WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        any([
          [`url =`, param(url.href)],
          [`file_alias =`, param(url.href)],
        ]),
        any([
          ['type =', param('instance')],
          ['type =', param('file')],
        ]),
      ]),
    ] as Expression)) as unknown as Pick<
      PrerenderedHtmlTable,
      'type' | 'captures' | 'diagnostics'
    >[];
    let states: Partial<Record<'instance' | 'file', PriorCaptureState>> = {};
    for (let row of rows) {
      if (row.type !== 'instance' && row.type !== 'file') {
        continue;
      }
      let priorDiagnostics = row.diagnostics as Diagnostics | null;
      let priorErrors = priorDiagnostics?.captureErrors;
      let priorFailureRenders = priorDiagnostics?.captureFailureRenders;
      states[row.type] = {
        manifest: (row.captures as CaptureManifest | null) ?? null,
        captureErrors:
          Array.isArray(priorErrors) && priorErrors.length > 0
            ? priorErrors
            : null,
        captureFailureRenders:
          typeof priorFailureRenders === 'number' ? priorFailureRenders : null,
      };
    }
    return states;
  }

  private async getPrerenderedHtmlProductionVersion(
    url: URL,
    expectedType: PrerenderedHtmlTable['type'],
  ): Promise<PrerenderedHtmlTable | undefined> {
    let [entry] = (await this.#query([
      `SELECT * FROM prerendered_html WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        any([
          [`url =`, param(url.href)],
          [`file_alias =`, param(url.href)],
        ]),
        ['type =', param(expectedType)],
      ]),
    ] as Expression)) as unknown as PrerenderedHtmlTable[];
    return entry;
  }

  private async existingPrerenderedHtmlTypes(
    invalidations: string[],
  ): Promise<
    Map<string, { type: PrerenderedHtmlTable['type']; isDeleted: boolean }[]>
  > {
    if (invalidations.length === 0) {
      return new Map();
    }
    let uniqueInvalidations = [...new Set(invalidations)];
    // One row per (url, type) — the table's primary key is
    // (url, realm_url, type) and the realm is pinned below. Each URL binds a
    // parameter, so a realm-sized list is read in chunks: one statement over
    // every URL of a large realm passes the driver's bind ceiling.
    let rows: Pick<PrerenderedHtmlTable, 'url' | 'type' | 'is_deleted'>[] = [];
    for (let offset = 0; offset < uniqueInvalidations.length; offset += 10000) {
      let chunk = uniqueInvalidations.slice(offset, offset + 10000);
      rows.push(
        ...((await this.#query([
          'SELECT url, type, is_deleted FROM prerendered_html WHERE',
          ...every([
            ['realm_url =', param(this.realmURL.href)],
            [
              'url IN',
              ...addExplicitParens(
                separatedByCommas(chunk.map((id) => [param(id)])),
              ),
            ],
          ]),
        ] as Expression)) as Pick<
          PrerenderedHtmlTable,
          'url' | 'type' | 'is_deleted'
        >[]),
      );
    }
    let typesByUrl = new Map<
      string,
      { type: PrerenderedHtmlTable['type']; isDeleted: boolean }[]
    >();
    for (let row of rows) {
      let entry = { type: row.type, isDeleted: Boolean(row.is_deleted) };
      let existing = typesByUrl.get(row.url);
      if (existing) {
        existing.push(entry);
      } else {
        typesByUrl.set(row.url, [entry]);
      }
    }
    return typesByUrl;
  }

  async done(opts?: {
    // This batch rebuilt the whole realm rather than an incremental fan-out.
    // Recorded on the commit's ledger row.
    fullRealm?: true;
    // Checks the pass against the peer passes that committed while it ran,
    // and re-visits what they made stale before committing. Without it the
    // commit accounts for its peers only through the adoption chains
    // `recordPeerCommittedTypes` reads.
    validation?: CommitValidation;
    // Reads the definitions of the types the realm's field-match routes
    // name (`readHostRouteTypes`). Called before the first commit attempt,
    // and again after each re-visit round, which may have re-visited a
    // route type's module or realm.json. The commit validates the routes
    // the realm.json it publishes holds with them, and stores the tree with
    // `realm_meta`. When it resolves to undefined, or is absent, the commit
    // keeps the stored tree.
    readHostRouteTypes?: () => Promise<HostRouteTypeReads | undefined>;
  }): Promise<BatchDoneResult> {
    this.#hostRouteTypes = undefined;
    // Drain any rows the visit loop left buffered before the swap reads the
    // pending table. A no-op for a prerenderHtmlOnly batch (which never
    // buffers) and for a pass whose last write already forced a flush.
    await this.flushWriteBuffer();
    // Read outside the transaction: `getColumnNames` runs on the adapter, not
    // on the transaction's connection, so calling it inside would check out a
    // second pool connection while the first sits waiting.
    let columns = {
      boxelIndex: await this.#dbAdapter.getColumnNames('boxel_index'),
      prerenderedHtml: await this.#dbAdapter.getColumnNames('prerendered_html'),
    };
    if (this.#prerenderHtmlOnly) {
      // A prerenderHtmlOnly batch touches nothing but the prerendered_html
      // channel: no realm_meta, no realm_generations bump, no boxel_index
      // swap. The guarded swap makes an out-of-order (lower-generation)
      // zombie job a per-row no-op.
      // Its rows carry the stamps `adoptIndexGenerations` read, and it
      // commits under the realm generation read alongside them; it allocates
      // none of its own.
      this.#adoptedIndexGenerations();
      let commit = await this.#commit(async () => {
        this.#commitGenerationInTransaction = this.#provisionalGeneration;
        await this.promotePrerenderedHtmlPending(columns.prerenderedHtml, {
          monotonicGuard: true,
        });
        await this.stampTypeGenerations({
          // `prerendered_html` carries no adoption chain of its own, so the
          // types this swap published are read from the `boxel_index` rows
          // the same URLs hold. That read is the reason these watermarks live
          // in a table the write side maintains rather than being aggregated
          // per request: it is one query per batch, not one per search.
          types: await this.publishedHtmlTypes(),
          channels: { html: true },
          monotonicGuard: true,
        });
      });
      this.#committedGeneration = this.#provisionalGeneration;
      return {
        totalIndexEntries: this.#invalidations.size,
        ...commit,
        ...(await this.clearPendingRows()),
      };
    }
    if (opts?.fullRealm) {
      this.#fullRealm = true;
    }
    let validation = opts?.validation;
    let report: ValidationReport = {
      checked: false,
      validationMs: 0,
      validationRounds: 0,
      revisitCount: 0,
      extendCount: 0,
    };
    // Set by the attempt that commits; an attempt that rolls back and runs
    // again overwrites it.
    let commitLockWaitMs = 0;
    let commit: { swapAttempts: number; swapRetryMs: number } | undefined;
    let hostRouteTypesRead = false;
    while (!commit) {
      try {
        // A test can hold a pass here, or the process can be made to wait a
        // random moment, so that peer commits land between its tries. Off,
        // this costs nothing.
        if (validation && pausing()) {
          await pause('index.commit', {
            urls: [...this.#invalidations],
            round: this.#validationRound,
          });
        }
        if (!hostRouteTypesRead) {
          // Outside the transaction: a read may render a module.
          this.#hostRouteTypes = await opts?.readHostRouteTypes?.();
          hostRouteTypesRead = true;
        }
        let stagedDeps = validation
          ? await this.#stagedDepsWhenPeersCommitted()
          : undefined;
        commit = await this.commitAttempt(
          columns,
          validation && { validation, stagedDeps },
          report,
          (ms) => {
            commitLockWaitMs = ms;
          },
        );
      } catch (e) {
        if (!(e instanceof PeerCommitConflict) || !validation) {
          throw e;
        }
        let roundStart = Date.now();
        let round = await this.#prepareRevisit(e.conflicts);
        this.#log.info(
          `${jobIdentity(this.jobInfo)} commit of ${this.realmURL.href} rolled back for ${e.conflicts.peerCommits} peer commit(s) through generation ${e.conflicts.generation}: ` +
            `re-visiting ${round.urls.length} URL(s) (${e.conflicts.revisit.length} of its own, extended to ${e.conflicts.extend.length} peer-committed) in round ${round.round} of ${COMMIT_VALIDATION_MAX_ROUNDS}`,
        );
        await validation.revisit(round);
        await this.flushWriteBuffer();
        hostRouteTypesRead = false;
        report.validationMs += Date.now() - roundStart;
        report.validationRounds = round.round;
        report.revisitCount += round.urls.length;
        report.extendCount += e.conflicts.extend.length;
      }
    }
    this.#committedGeneration = this.commitGeneration;
    let cleanup = await this.clearPendingRows();

    let totalIndexEntries = await this.numberOfIndexEntries();
    let { checked, followUpJobId, ...validated } = report;
    return {
      totalIndexEntries,
      ...commit,
      commitLockWaitMs,
      ...(this.#dependentsJobId !== undefined
        ? {
            dependentsJobId: this.#dependentsJobId,
            leftDependents: this.#leftDependents.size,
          }
        : {}),
      ...(checked
        ? {
            ...validated,
            ...(followUpJobId !== undefined ? { followUpJobId } : {}),
          }
        : {}),
      ...cleanup,
    };
  }

  // One run of the commit's transaction. With `validation`, the first thing
  // it does under the commit lock is check the peer commits since the pass
  // last validated. Stale rows with rounds to spare throw `PeerCommitConflict`,
  // which rolls the transaction back having written nothing; with the rounds
  // spent the commit goes ahead and enqueues a follow-up for what is left.
  private async commitAttempt(
    columns: { boxelIndex: string[]; prerenderedHtml: string[] },
    check:
      | {
          validation: CommitValidation;
          // Read ahead of the lock (see `#stagedDepsWhenPeersCommitted`).
          stagedDeps: Map<string, string[]> | undefined;
        }
      | undefined,
    report: ValidationReport,
    onLockHeld: (commitLockWaitMs: number) => void,
  ): Promise<{ swapAttempts: number; swapRetryMs: number }> {
    let validation = check?.validation;
    return await this.#commit(async () => {
      // First, so every statement below stamps the generation this commit
      // takes, and so the rest of the swap runs with the realm's commits
      // serialized behind it.
      onLockHeld(await this.allocateCommitGeneration());
      let observedGeneration = this.commitGeneration - 1;
      let leftStale: string[] | undefined;
      this.#keptLive = new Set();
      if (validation && observedGeneration > this.#validatedGeneration) {
        let checkStart = Date.now();
        let conflicts = await this.#findPeerConflicts(
          observedGeneration,
          check?.stagedDeps,
        );
        report.checked = true;
        report.validationMs += Date.now() - checkStart;
        if (
          conflicts.revisit.length > 0 ||
          conflicts.extend.length > 0 ||
          conflicts.renderOnly.length > 0
        ) {
          // A hunt for stale commits can ask for fewer rounds (see
          // `validationRounds` in invalidation/jitter.ts).
          if (
            this.#validationRound <
            (validationRounds ?? COMMIT_VALIDATION_MAX_ROUNDS)
          ) {
            throw new PeerCommitConflict(conflicts);
          }
          // Out of rounds, a render-only dependent is still stamped by this
          // commit, so its validator moves; its HTML is left to the
          // follow-up job with the rest.
          for (let url of conflicts.renderOnly) {
            this.#renderOnlyInvalidations.add(url);
          }
          leftStale = [
            ...new Set([
              ...conflicts.revisit,
              ...conflicts.extend,
              ...conflicts.renderOnly,
            ]),
          ].sort();
          // In a realm with derived fields, a card a peer committed since
          // this pass read it keeps its live row: that row was written
          // later, often by a write's row patch that the refresher has already
          // refreshed the fields that read it from, and promoting the older
          // one would put back what the patch replaced. The follow-up job
          // indexes it again either way.
          if (
            conflicts.peerCommitted.length > 0 &&
            this.#dbAdapter.kind === 'pg' &&
            (await realmFillsValues(
              async (expression) =>
                (await this.#query(expression)) as Record<string, unknown>[],
              this.realmURL.href,
              this.#stagingId,
            ))
          ) {
            this.#keptLive = new Set(conflicts.peerCommitted);
          }
        }
      }
      if (observedGeneration > this.#baseGeneration) {
        await this.recordPeerCommittedTypes();
      }
      await this.applyBatchUpdates(columns);
      // After the swap, so the summary is computed from the rows this commit
      // published and the realm's other committed rows — never from another
      // pass's rows still staged in the pending table.
      await this.updateRealmMeta();
      await this.pruneObsoleteEntries();
      await this.stampTypeGenerations({
        types: this.touchedTypes,
        channels: { index: true, html: this.#publishedPrerenderedHtml },
        bumpAllTypes: !this.typeSetIsComplete,
      });
      if (validation && leftStale) {
        // Set on every run of the transaction, so a run that a deadlock
        // rolled back cannot leave the id of a job that no longer exists.
        report.followUpJobId = await this.#enqueueFollowUp(
          validation,
          leftStale,
        );
      }
      // Set on every run of the transaction, as the follow-up's id is.
      this.#dependentsJobId = this.#leavesDependents
        ? await this.#enqueueLeftDependents(this.#leavesDependents)
        : undefined;
      await this.recordCommit();
      await this.publishGeneration();
    });
  }

  // Backward validation of this pass against every peer commit since
  // `#validatedGeneration`, read under the commit lock so no further peer can
  // commit before this pass does. The `realm_index_commits` ledger names the
  // URLs each peer promoted. A peer row that lists none (a full-realm pass, or
  // one too wide to list), and a generation with no ledger row at all, read as
  // every URL in the realm.
  //
  // A peer's commit leaves this pass stale in two ways:
  //  - revisit: the peer committed a URL this pass also visited, or one that a
  //    row this pass staged depends on. This pass read those against what the
  //    peer has since replaced.
  //  - extend: the peer committed a row, outside this pass, that depends on a
  //    URL of this pass. The peer rendered it against that URL as it stood
  //    before this pass commits, so it needs visiting again once this pass
  //    has, and its dependents with it. A row that already depended on this
  //    pass's URLs when the pass began is in the pass's invalidation set, so
  //    what this finds is a dependency the peer's commit introduced.
  //  - render-only: on the split path, the peer committed a row, outside this
  //    pass, that only links a URL of this pass (`relationship_deps`). Its
  //    index row read nothing from that URL, so it is not re-visited: like
  //    the render-only dependents the fan-out finds, it is stamped by this
  //    commit and re-rendered by the pass's HTML job.
  //
  // All three read dependency columns, so none sees a query-backed field
  // whose results a peer's commit moved: a query's matches are not recorded
  // as dependencies.
  //
  // `stagedDeps` are this pass's own staged deps, read before the lock was
  // taken. They are read here instead when a peer committed after that read
  // and the pre-lock read found nothing to do.
  async #findPeerConflicts(
    generation: number,
    stagedDeps: Map<string, string[]> | undefined,
  ): Promise<PeerConflicts> {
    let [epochRow] = (await this.#query([
      'SELECT loader_epoch FROM realm_generations WHERE realm_url =',
      param(this.realmURL.href),
    ])) as Pick<RealmGenerationsTable, 'loader_epoch'>[];
    let peers = (await this.#query([
      'SELECT generation, urls, pass_id FROM realm_index_commits WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['generation >', param(this.#validatedGeneration)],
        ['generation <=', param(generation)],
      ]),
    ] as Expression)) as Pick<
      RealmIndexCommitsTable,
      'generation' | 'urls' | 'pass_id'
    >[];
    let peerCommits = generation - this.#validatedGeneration;
    let everyURL =
      peers.length < peerCommits || peers.some(({ urls }) => urls == null);
    let peerURLs = new Set(peers.flatMap(({ urls }) => urls ?? []));
    let ours = [...this.#invalidations];
    let oursSet = new Set(ours);

    let revisit: Set<string>;
    let readAsOnRecord = new Set<string>();
    if (everyURL) {
      revisit = new Set(ours);
    } else {
      revisit = new Set(ours.filter((url) => peerURLs.has(url)));
      // A card only row patches named, whose file this pass read as the
      // realm has it on record now, is not stale for them.
      if (revisit.size > 0 && this.#readSources.size > 0) {
        for (let url of await readAsRecorded(
          async (expression) =>
            (await this.#query(expression)) as Record<string, unknown>[],
          this.realmURL.href,
          peers,
          [...revisit],
          this.#readSources,
        )) {
          revisit.delete(url);
          readAsOnRecord.add(url);
        }
      }
      let peerForms = new Set(this.#dependencyForms(peerURLs));
      for (let [url, deps] of stagedDeps ?? (await this.#readStagedDeps())) {
        if (oursSet.has(url) && deps.some((dep) => peerForms.has(dep))) {
          revisit.add(url);
        }
      }
      for (let url of revisit) {
        readAsOnRecord.delete(url);
      }
    }

    let extend = new Set<string>();
    let renderOnly = new Set<string>();
    let candidates = everyURL
      ? undefined
      : [...peerURLs].filter((url) => !oursSet.has(url));
    if (candidates === undefined || candidates.length > 0) {
      let dependents = await this.#productionDependents(
        this.#dependencyForms(ours),
        candidates,
      );
      // A dependent this pass left to the job its commit enqueues is re-indexed
      // by that job, which starts after this commit, so the pass doesn't
      // extend to it.
      for (let url of dependents.index) {
        if (!oursSet.has(url) && !this.#leftDependents.has(url)) {
          extend.add(url);
        }
      }
      // A row that only links one of this pass's URLs is a render-only
      // dependent: it is stamped and re-rendered, not re-visited, the same
      // as one the fan-out found through `relationship_deps`.
      for (let url of dependents.linkOnly) {
        if (
          !oursSet.has(url) &&
          !this.#renderOnlyInvalidations.has(url) &&
          !this.#leftDependents.has(url)
        ) {
          renderOnly.add(url);
        }
      }
    }

    return {
      generation,
      loaderEpoch: epochRow?.loader_epoch ?? '0',
      peerCommits,
      revisit: [...revisit].sort(),
      extend: [...extend].sort(),
      renderOnly: [...renderOnly].sort(),
      peerCommitted: everyURL
        ? []
        : ours
            .filter((url) => peerURLs.has(url) && !readAsOnRecord.has(url))
            .sort(),
    };
  }

  // Every form a row's `deps` can name one of `urls` in: the URL, the
  // extension-less form a module dependency is stored in, and the
  // registered-prefix spelling of either — the same forms the invalidation
  // fan-out matches (see `itemsThatReference`).
  #dependencyForms(urls: Iterable<string>): string[] {
    let forms = new Set<string>();
    for (let url of urls) {
      for (let form of [url, trimExecutableExtension(rri(url))]) {
        forms.add(form);
        let unresolved = this.unresolveURL(form);
        if (unresolved !== form && this.isRegisteredPrefix(unresolved)) {
          forms.add(unresolved);
        }
      }
    }
    return [...forms];
  }

  // This pass's staged `deps` by URL, for a commit whose check will need
  // them: one run when a peer has committed since the pass last validated,
  // and nothing otherwise, so a pass no peer overlapped reads nothing more.
  // Read before the commit lock is taken. The pass writes nothing more before
  // it commits, so the rows cannot move under the check, and a read the size
  // of the pass stays out of the time the realm's commits wait on the lock.
  async #stagedDepsWhenPeersCommitted(): Promise<
    Map<string, string[]> | undefined
  > {
    let [row] = (await this.#query([
      'SELECT current_generation FROM realm_generations WHERE realm_url =',
      param(this.realmURL.href),
    ])) as Pick<RealmGenerationsTable, 'current_generation'>[];
    if (!row || Number(row.current_generation) <= this.#validatedGeneration) {
      return undefined;
    }
    return await this.#readStagedDeps();
  }

  // The `deps` of every live row this pass has staged, by URL, across the
  // channels it writes: the index channel, and on the fused path the HTML
  // channel too.
  async #readStagedDeps(): Promise<Map<string, string[]>> {
    let staged = new Map<string, string[]>();
    for (let table of this.#splitPrerenderHtml
      ? ['boxel_index_pending']
      : PENDING_TABLES) {
      let rows = (await this.#query([
        `SELECT url, deps FROM ${table} WHERE`,
        ...every([
          ['realm_url =', param(this.realmURL.href)],
          ['staging_id =', param(this.#stagingId)],
          any([['is_deleted = false'], ['is_deleted IS NULL']]),
          ['deps IS NOT NULL'],
        ]),
      ] as Expression)) as Pick<BoxelIndexTable, 'url' | 'deps'>[];
      for (let { url, deps } of rows) {
        staged.set(url, [...(staged.get(url) ?? []), ...(deps ?? [])]);
      }
    }
    return staged;
  }

  // The URLs of this realm's live production rows whose `deps` name any of
  // `depForms`, narrowed to `urls` when given. On Postgres the match is the
  // `?|` operator, which the GIN index on `boxel_index.deps` serves, so a
  // check that has to read the whole realm does not unnest every row's deps.
  // The production rows, among `urls` (every row when omitted), that depend on
  // one of `depForms`. `index` holds the rows whose `deps` name one; on the
  // split path `linkOnly` holds the rows whose `relationship_deps` name one
  // and whose `deps` name none, which are render edges (see
  // `itemsThatReference`).
  async #productionDependents(
    depForms: string[],
    urls?: string[],
  ): Promise<{ index: Set<string>; linkOnly: Set<string> }> {
    let index = new Set<string>();
    let linkOnly = new Set<string>();
    if (depForms.length === 0 || urls?.length === 0) {
      return { index, linkOnly };
    }
    let linkEdges = this.#splitPrerenderHtml && this.#dbAdapter.kind === 'pg';
    // Both lists bind one parameter per entry, so both are chunked to stay
    // within the budget `#upsertWithinBindBudget` keeps to.
    let bindBudget = this.#dbAdapter.kind === 'sqlite' ? 900 : 60000;
    let urlChunks: (string[] | undefined)[] = [undefined];
    if (urls) {
      urlChunks = [];
      let urlsPerQuery = Math.floor(bindBudget / 2);
      for (let i = 0; i < urls.length; i += urlsPerQuery) {
        urlChunks.push(urls.slice(i, i + urlsPerQuery));
      }
    }
    for (let urlChunk of urlChunks) {
      // With link edges, each form is bound three times: twice for `deps`
      // (the match and the `index_edge` column) and once for
      // `relationship_deps`.
      let formsPerQuery = Math.floor(
        (bindBudget - (urlChunk?.length ?? 0) - 1) / (linkEdges ? 3 : 1),
      );
      for (let i = 0; i < depForms.length; i += formsPerQuery) {
        let chunk = depForms.slice(i, i + formsPerQuery);
        let formParams = () =>
          separatedByCommas(chunk.map((form) => [param(form)])) as Expression;
        let depsMatch = (): Expression => [
          'i.deps ?| CAST(ARRAY[',
          ...formParams(),
          '] AS text[])',
        ];
        let rows = (await this.#query([
          ...(linkEdges
            ? ([
                'SELECT i.url, (',
                ...depsMatch(),
                ') AS index_edge FROM boxel_index AS i WHERE',
              ] as Expression)
            : [
                dbExpression({
                  pg: `SELECT i.url FROM boxel_index AS i WHERE`,
                  sqlite: `SELECT DISTINCT i.url FROM boxel_index AS i CROSS JOIN json_each(i.deps) AS dep_entry WHERE`,
                }),
              ]),
          ...every([
            ['i.realm_url =', param(this.realmURL.href)],
            any([['i.is_deleted = false'], ['i.is_deleted IS NULL']]),
            ...(urlChunk
              ? [
                  [
                    'i.url IN',
                    ...addExplicitParens(
                      separatedByCommas(urlChunk.map((url) => [param(url)])),
                    ),
                  ] as Expression,
                ]
              : []),
            linkEdges
              ? ([
                  '(',
                  ...depsMatch(),
                  'OR i.relationship_deps ?| CAST(ARRAY[',
                  ...formParams(),
                  '] AS text[]))',
                ] as Expression)
              : [
                  dbExpression({
                    pg: depsMatch(),
                    sqlite: [
                      'dep_entry.value IN',
                      ...addExplicitParens(formParams()),
                    ] as Expression,
                  }),
                ],
          ]),
        ] as Expression)) as (Pick<BoxelIndexTable, 'url'> & {
          index_edge?: boolean;
        })[];
        for (let { url, index_edge } of rows) {
          if (!linkEdges || index_edge) {
            index.add(url);
          } else {
            linkOnly.add(url);
          }
        }
      }
    }
    for (let url of index) {
      linkOnly.delete(url);
    }
    return { index, linkOnly };
  }

  // Readies the batch to re-visit what `conflicts` found. The pass extends to
  // the peer-committed URLs that depend on it, through the same fan-out
  // `invalidate()` runs. Every URL the round re-visits is put back in the
  // state `invalidate()` leaves a URL in, a tombstone over the row
  // production holds now, so a file a peer deleted stays deleted when the
  // re-visit finds nothing to read. And the batch takes up any loader epoch
  // minted since it read one.
  async #prepareRevisit(
    conflicts: PeerConflicts,
  ): Promise<CommitValidationRound> {
    this.#validationRound++;
    this.#validatedGeneration = conflicts.generation;
    let loaderEpochChanged = this.#adoptLoaderEpoch(conflicts.loaderEpoch);
    let staged = new Set(this.#invalidations);
    let renderOnly = new Set(this.#renderOnlyInvalidations);
    // Recomputed against the set as it stands, so the walk stops at URLs the
    // pass already holds instead of re-walking what its own fan-out reached.
    this.#nodeResolvedInvalidations = undefined;
    let extended =
      conflicts.extend.length > 0
        ? await this.#fanOut(conflicts.extend.map((url) => new URL(url)))
        : new Set<string>();
    if (conflicts.renderOnly.length > 0) {
      await this.#addRenderOnly(conflicts.renderOnly);
    }
    let urls = [...new Set([...conflicts.revisit, ...extended])].sort();
    await this.#restageForRevisit(urls.filter((url) => staged.has(url)));
    return {
      round: this.#validationRound,
      urls,
      addedURLs: [...this.#invalidations].filter((url) => !staged.has(url)),
      addedRenderOnlyURLs: [...this.#renderOnlyInvalidations].filter(
        (url) => !renderOnly.has(url),
      ),
      loaderEpochChanged,
    };
  }

  // Takes up a loader epoch minted since this batch last read one, by a peer
  // pass's commit or a module write, and says whether it moved. A batch that
  // minted its own takes a fresh one instead: its renders ran under a token
  // issued before the modules the newer epoch covers changed, so a tab that
  // cleared for it can still hold those modules.
  #adoptLoaderEpoch(observed: string): boolean {
    if (observed === this.#priorLoaderEpoch) {
      return false;
    }
    this.#priorLoaderEpoch = observed;
    if (this.#mintedLoaderEpoch !== undefined) {
      this.#mintedLoaderEpoch = uuidv4();
    }
    return true;
  }

  // Drops what this batch staged for `urls` and tombstones them against
  // production afresh. The rows being replaced were read against state a peer
  // has since changed, including an earlier attempt's resumed rows, which
  // are no longer authoritative either.
  async #restageForRevisit(urls: string[]): Promise<void> {
    if (urls.length === 0) {
      return;
    }
    this.forgetResumedRows(urls);
    for (let url of urls) {
      this.#tombstonedLiveTypes.delete(url);
      this.#prerenderedHtmlTombstonedLiveTypes.delete(url);
    }
    let tables = this.#splitPrerenderHtml
      ? ['boxel_index_pending']
      : PENDING_TABLES;
    let bindBudget = this.#dbAdapter.kind === 'sqlite' ? 900 : 60000;
    let urlsPerDelete = bindBudget - 2;
    for (let table of tables) {
      for (let i = 0; i < urls.length; i += urlsPerDelete) {
        await this.#query([
          `DELETE FROM ${table} WHERE`,
          ...every([
            ['realm_url =', param(this.realmURL.href)],
            ['staging_id =', param(this.#stagingId)],
            [
              'url IN',
              ...addExplicitParens(
                separatedByCommas(
                  urls.slice(i, i + urlsPerDelete).map((url) => [param(url)]),
                ),
              ),
            ],
          ]),
        ] as Expression);
      }
    }
    await this.tombstoneEntries(urls);
  }

  // Enqueues, inside the commit's transaction, the `incremental-index` job
  // that re-indexes what the validation rounds left stale. It takes the lane
  // (group and lane family), priority and initiators of this pass's own job
  // row, so it runs where the pass would have and waits on behalf of the same
  // writers. Because it is in the commit's transaction, the job exists exactly
  // when the commit does: a commit that rolls back enqueues nothing, and one
  // that lands cannot lose its follow-up to a crash in between. A batch outside a job, or whose job
  // row is gone, takes the realm's index lane at the system tier.
  //
  // There is no job queue under SQLite, so there the commit goes ahead with
  // nothing enqueued, as it does when the pass gave no way to build the args.
  async #enqueueFollowUp(
    validation: CommitValidation,
    urls: string[],
  ): Promise<number | undefined> {
    if (this.#dbAdapter.kind !== 'pg' || !validation.followUpJobArgs) {
      this.#log.warn(
        `${jobIdentity(this.jobInfo)} commit of ${this.realmURL.href} is going ahead after ${COMMIT_VALIDATION_MAX_ROUNDS} validation rounds with ${urls.length} URL(s) still stale and no follow-up job to re-index them: ${urls.slice(0, 5).join(', ')}${urls.length > 5 ? ', …' : ''}`,
      );
      return undefined;
    }
    let args = JSON.stringify(validation.followUpJobArgs(urls));
    let rows: { id: number | string }[] = [];
    if (this.jobInfo && this.jobInfo.jobId > 0) {
      rows = (await this.#query([
        'INSERT INTO jobs (args, job_type, concurrency_group, lane_family, priority, timeout, initiated_by)',
        'SELECT',
        ...separatedByCommas([
          ['CAST(', param(args), 'AS jsonb)'],
          ['CAST(', param('incremental-index'), 'AS varchar)'],
          ['j.concurrency_group'],
          ['j.lane_family'],
          ['j.priority'],
          ['CAST(', param(INCREMENTAL_INDEX_JOB_TIMEOUT_SEC), 'AS integer)'],
          ['j.initiated_by'],
        ]),
        'FROM jobs j WHERE j.id =',
        param(this.jobInfo.jobId),
        'RETURNING id',
      ] as Expression)) as { id: number | string }[];
    }
    if (rows.length === 0) {
      rows = (await this.#query([
        'INSERT INTO jobs (args, job_type, concurrency_group, priority, timeout) VALUES',
        ...addExplicitParens(
          separatedByCommas([
            ['CAST(', param(args), 'AS jsonb)'],
            [param('incremental-index')],
            [param(indexingConcurrencyGroup(this.realmURL.href))],
            [param(systemInitiatedIndexPriority(this.realmURL.href))],
            [param(INCREMENTAL_INDEX_JOB_TIMEOUT_SEC)],
          ]),
        ),
        'RETURNING id',
      ] as Expression)) as { id: number | string }[];
    }
    // Delivered when the transaction commits, so no worker looks for the job
    // before it exists.
    await this.#query(['NOTIFY jobs'] as Expression);
    let followUpJobId = Number(rows[0].id);
    this.#log.warn(
      `${jobIdentity(this.jobInfo)} commit of ${this.realmURL.href} is going ahead after ${COMMIT_VALIDATION_MAX_ROUNDS} validation rounds with ${urls.length} URL(s) still stale; enqueued follow-up job ${followUpJobId} to re-index them`,
    );
    return followUpJobId;
  }

  // Enqueues, in the commit's transaction, the pass over the dependents this
  // pass left (see `LeavesDependents`). It runs at this pass's priority, in
  // the lane the pass named, and records the writers this pass's job names in
  // `initiated_by`, so a wait on the job table scoped to one of them
  // (`awaitRealmIndexSettled`'s `initiatedBy`) covers it. No request awaits
  // it. Only a batch in a queue job leaves dependents, so the job row is there
  // to read.
  //
  // A pass the lane has not claimed yet takes the dependents instead of a new
  // job, so a writer saving the same card again and again while their fan-out
  // runs queues one pass behind it rather than one per save.
  async #enqueueLeftDependents(
    leavesDependents: LeavesDependents,
  ): Promise<number> {
    let urls = [...this.#leftDependents].sort();
    let joined = await this.#joinPendingDependentsPass(leavesDependents, urls);
    if (joined !== undefined) {
      this.#log.info(
        `${jobIdentity(this.jobInfo)} commit of ${this.realmURL.href} left ${urls.length} dependent(s) to pending job ${joined} in ${leavesDependents.lane.concurrencyGroup}`,
      );
      return joined;
    }
    let rows = (await this.#query([
      'INSERT INTO jobs (args, job_type, concurrency_group, lane_family, priority, timeout, initiated_by) VALUES',
      ...addExplicitParens(
        separatedByCommas([
          [
            'CAST(',
            param(JSON.stringify(leavesDependents.jobArgs(urls))),
            'AS jsonb)',
          ],
          [param('incremental-index')],
          [param(leavesDependents.lane.concurrencyGroup)],
          [param(leavesDependents.lane.laneFamily)],
          [param(this.jobInfo!.priority)],
          [param(INCREMENTAL_INDEX_JOB_TIMEOUT_SEC)],
          [
            '(SELECT initiated_by FROM jobs WHERE id =',
            param(this.jobInfo!.jobId),
            ')',
          ],
        ]),
      ),
      'RETURNING id',
    ] as Expression)) as { id: number | string }[];
    // Delivered when the transaction commits, so no worker looks for the job
    // before it exists.
    await this.#query(['NOTIFY jobs'] as Expression);
    let jobId = Number(rows[0].id);
    this.#log.info(
      `${jobIdentity(this.jobInfo)} commit of ${this.realmURL.href} left ${urls.length} dependent(s) to job ${jobId} in ${leavesDependents.lane.concurrencyGroup}`,
    );
    return jobId;
  }

  // Merges `urls` into the dependents of the newest pass waiting unclaimed in
  // `leavesDependents.lane`, and returns its id; undefined when the lane has
  // none. Only a pass with no changes of its own is joined: one with changes
  // has callers waiting on it (a module write's publish, for example), and
  // merging dependents into it would make them wait longer, so the left
  // dependents queue behind it in a pass of their own instead. A pass
  // indexing an automation run's commit indexes nothing else (see
  // `RunIndexing`), so it is never joined either. The row is locked before its
  // reservation is read, in a statement of its own: a worker claiming it
  // locks the row too, so either this sees the claim's reservation, or the
  // claim waits for this commit and runs the merged args.
  async #joinPendingDependentsPass(
    leavesDependents: LeavesDependents,
    urls: string[],
  ): Promise<number | undefined> {
    let [pending] = (await this.#query([
      `SELECT id, args, initiated_by, priority FROM jobs WHERE`,
      ...every([
        [`status = 'unfulfilled'`],
        [`job_type = 'incremental-index'`],
        ['concurrency_group =', param(leavesDependents.lane.concurrencyGroup)],
        [`(args->'runIndexing' IS NULL OR args->'runIndexing' = 'null')`],
        [`jsonb_array_length(COALESCE(args->'changes', '[]'::jsonb)) = 0`],
      ]),
      'ORDER BY id DESC LIMIT 1 FOR UPDATE',
    ] as Expression)) as {
      id: number | string;
      args: Record<string, unknown>;
      initiated_by: string[] | null;
      priority: number;
    }[];
    if (!pending) {
      return undefined;
    }
    let [reserved] = (await this.#query([
      `SELECT 1 FROM job_reservations WHERE`,
      ...every([
        ['job_id =', param(pending.id)],
        ['locked_until > NOW()'],
        ['completed_at IS NULL'],
      ]),
    ] as Expression)) as unknown[];
    if (reserved) {
      return undefined;
    }
    let ours = leavesDependents.jobArgs(urls);
    let theirDependents = Array.isArray(pending.args.dependents)
      ? pending.args.dependents.filter(
          (url): url is string => typeof url === 'string',
        )
      : [];
    let args = {
      ...pending.args,
      dependents: [...new Set([...theirDependents, ...urls])],
      // One write that announces is enough for the pass to announce.
      realmEvents:
        pending.args.realmEvents !== false || ours.realmEvents !== false,
    };
    let [ourJob] = (await this.#query([
      'SELECT initiated_by FROM jobs WHERE id =',
      param(this.jobInfo!.jobId),
    ])) as { initiated_by: string[] | null }[];
    let initiatedBy = [
      ...new Set([
        ...(pending.initiated_by ?? []),
        ...(ourJob?.initiated_by ?? []),
      ]),
    ];
    await this.#query([
      'UPDATE jobs SET',
      ...separatedByCommas([
        ['args = CAST(', param(JSON.stringify(args)), 'AS jsonb)'],
        ['priority = GREATEST(priority,', param(this.jobInfo!.priority), ')'],
        initiatedBy.length > 0
          ? [
              'initiated_by = CAST(',
              param(JSON.stringify(initiatedBy)),
              'AS jsonb)',
            ]
          : ['initiated_by = NULL'],
      ]),
      'WHERE id =',
      param(pending.id),
    ] as Expression);
    return Number(pending.id);
  }

  // Deletes the rows this batch staged, now that its commit has promoted
  // them, and then runs the janitor. Runs after the commit's transaction
  // rather than inside it, so the deletes add nothing to the time the realm's
  // commit lock is held — no other pass reads these rows, so there is nothing
  // for atomicity to protect. Best-effort for the same reason: the commit
  // already stands, and failing the job here would only rerun published
  // work. Rows a failure leaves behind are removed by the janitor of a later
  // commit to the realm, once this job is no longer running. Only this
  // attempt's staging is deleted: an earlier attempt's rows that it resumed
  // stay until the janitor clears them with the rest of its job's.
  private async clearPendingRows(): Promise<PendingCleanupResult> {
    let start = Date.now();
    try {
      for (let table of PENDING_TABLES) {
        await this.#query([
          `DELETE FROM ${table} WHERE`,
          ...every([
            ['realm_url =', param(this.realmURL.href)],
            ['staging_id =', param(this.#stagingId)],
          ]),
        ] as Expression);
      }
      let janitor = await this.clearOrphanedPendingRows();
      return { pendingCleanupMs: Date.now() - start, ...janitor };
    } catch (e) {
      this.#log.warn(
        `${jobIdentity(this.jobInfo)} could not clear pending rows staged under ${this.#stagingId} for ${this.realmURL.href} after its commit: ${(e as Error)?.message ?? String(e)}`,
      );
      return { pendingCleanupMs: Date.now() - start };
    }
  }

  // The janitor: removes this realm's pending rows that no pass can commit
  // any more, so no reader needs them.
  //  - A job's staging, once the job has resolved or rejected: the commit
  //    fence (`assertAttemptHoldsJob`) refuses any attempt of it that is still
  //    running. A job still `unfulfilled` keeps its attempts' rows, since its
  //    retry resumes from them. Rows whose job has no `jobs` row are left
  //    alone: nothing says that job has stopped. The queue is Postgres-only.
  //  - An ad-hoc staging (a batch outside a job) with no write for
  //    `ADHOC_STAGING_ABANDONED_MS`: a batch that died before its commit.
  //    Nothing records whether an ad-hoc batch is still running, so its last
  //    write is the only evidence, read from every column a write or
  //    tombstone stamps.
  private async clearOrphanedPendingRows(): Promise<{
    janitorRowsCleared: number;
    janitorStagingsCleared: number;
  }> {
    let abandoned = await this.abandonedAdhocStagings();
    let stagings = new Set<string>();
    let rows = 0;
    for (let table of PENDING_TABLES) {
      let orphaned: Expression[] = [];
      if (this.#dbAdapter.kind === 'pg') {
        orphaned.push([
          `EXISTS (SELECT 1 FROM jobs j WHERE j.id = ${table}.job_id AND j.status <> 'unfulfilled')`,
        ]);
      }
      if (abandoned.length > 0) {
        orphaned.push([
          'staging_id IN',
          ...addExplicitParens(
            separatedByCommas(abandoned.map((id) => [param(id)])),
          ),
        ] as Expression);
      }
      if (orphaned.length === 0) {
        continue;
      }
      let cleared = (await this.#query([
        // Unaliased: SQLite resolves no alias on the target of a DELETE.
        `DELETE FROM ${table} WHERE`,
        ...every([['realm_url =', param(this.realmURL.href)], any(orphaned)]),
        'RETURNING staging_id',
      ] as Expression)) as { staging_id: string }[];
      for (let { staging_id } of cleared) {
        stagings.add(staging_id);
        rows++;
      }
    }
    return { janitorRowsCleared: rows, janitorStagingsCleared: stagings.size };
  }

  // This realm's ad-hoc stagings whose last write, on either channel, is older
  // than `ADHOC_STAGING_ABANDONED_MS`.
  private async abandonedAdhocStagings(): Promise<string[]> {
    let threshold = Date.now() - ADHOC_STAGING_ABANDONED_MS;
    let lastWrite = (table: string, stamps: string[]) => [
      `SELECT staging_id, MAX(${dbGreatest(
        this.#dbAdapter.kind,
        stamps,
      )}) AS last_write FROM ${table} WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        [`staging_id LIKE 'adhoc:%'`],
      ]),
      'GROUP BY staging_id',
    ];
    let indexedAtStamp = dbJsonNumber(
      this.#dbAdapter.kind,
      'diagnostics',
      'indexedAt',
    );
    let rows = (await this.#query([
      'SELECT staging_id FROM (',
      ...lastWrite('boxel_index_pending', ['indexed_at', indexedAtStamp]),
      'UNION ALL',
      ...lastWrite('prerendered_html_pending', ['rendered_at', indexedAtStamp]),
      ') AS writes GROUP BY staging_id HAVING MAX(last_write) <',
      param(threshold),
    ] as Expression)) as { staging_id: string }[];
    return rows.map(({ staging_id }) => staging_id);
  }

  // Runs `body` as one transaction, with every `#query` it makes sent through
  // the transaction's pinned querier. Readers therefore see all of a pass's
  // swap or none of it, and a failure part-way through leaves the realm
  // exactly as the previous pass published it.
  //
  // On Postgres, a deadlock with a concurrent commit rolls the whole body back
  // and runs it again (see `DBAdapter.withTransaction`). Re-running is safe
  // because everything the body changes is either undone by the rollback or
  // comes out the same on the next attempt:
  //  - its database writes roll back with the transaction;
  //  - its in-memory changes are idempotent: the loader-epoch getter returns the token it
  //    already minted, and `#publishedPrerenderedHtml` is set to the same
  //    value;
  //  - the rows `#renderRouteReadersAgain` hands on are taken back before each
  //    attempt, because an attempt can find the realm's host routes changed
  //    and the next one find them equal.
  //
  // The attempt count and the time spent on attempts that rolled back say how
  // often a deadlock forced a re-run. They do not measure lock waits: a swap
  // that waits on a concurrent commit's row locks without deadlocking still
  // commits on its first attempt. The wait for the realm's commit lock is
  // reported separately, as `commitLockWaitMs`; any other row-lock wait shows
  // up only in `swapMs`.
  async #commit(body: () => Promise<void>): Promise<{
    swapAttempts: number;
    swapRetryMs: number;
  }> {
    let swapAttempts = 0;
    let swapRetryMs = 0;
    let attemptStart = 0;
    await this.#dbAdapter.withTransaction(
      async (txQuerier) => {
        let now = Date.now();
        if (swapAttempts > 0) {
          swapRetryMs += now - attemptStart;
        }
        swapAttempts++;
        attemptStart = now;
        this.#txQuerier = txQuerier;
        this.#takeBackRenderAgainAtCommit();
        try {
          await this.assertAttemptHoldsJob();
          await body();
        } finally {
          this.#txQuerier = undefined;
        }
      },
      { label: `the index swap of ${this.realmURL.href}` },
    );
    return { swapAttempts, swapRetryMs };
  }

  // Refuses the commit of an attempt that no longer holds its job. The queue
  // can let an attempt run on after it has lost the job — a deadline that
  // expires marks the job rejected without cancelling its handler, and a
  // lease that lapses lets another worker claim the job while the first
  // attempt is still running — and nothing may publish from such an attempt:
  // the janitor treats a finished job's staging as abandoned, and a
  // superseded attempt's retry has already resumed its work. The test is the
  // one `attemptJobFinalize` applies to a verdict: the job must still be
  // `unfulfilled`, this attempt's reservation open, and a lapsed lease not
  // already taken by a live one. Runs first in the swap's transaction, on
  // every attempt of it, and takes the job row `FOR SHARE`, so the queue
  // cannot finish the job or claim it again until the commit is over.
  //
  // Only a reservation that names its job is judged: without one (a batch
  // outside a job, or a caller passing an attempt the queue never made)
  // there is no attempt to have lost. SQLite has no job queue.
  private async assertAttemptHoldsJob(): Promise<void> {
    if (
      this.#dbAdapter.kind !== 'pg' ||
      !this.jobInfo ||
      this.jobInfo.jobId <= 0
    ) {
      return;
    }
    let { jobId, reservationId } = this.jobInfo;
    let [job] = (await this.#query([
      'SELECT status FROM jobs WHERE id =',
      param(jobId),
      'FOR SHARE',
    ] as Expression)) as { status: string }[];
    let [reservation] = (await this.#query([
      `SELECT completed_at IS NOT NULL AS closed, locked_until < NOW() AS expired,
              EXISTS (
                SELECT 1 FROM job_reservations other
                 WHERE other.job_id = r.job_id AND other.id <> r.id
                   AND other.completed_at IS NULL AND other.locked_until > NOW()
              ) AS reclaimed
         FROM job_reservations r WHERE`,
      ...every([
        ['r.id =', param(reservationId)],
        ['r.job_id =', param(jobId)],
      ]),
    ] as Expression)) as {
      closed: boolean;
      expired: boolean;
      reclaimed: boolean;
    }[];
    if (!job || !reservation) {
      return;
    }
    let lost =
      job.status !== 'unfulfilled'
        ? `the job is ${job.status}`
        : reservation.closed
          ? 'its reservation is closed'
          : reservation.expired && reservation.reclaimed
            ? 'its lease lapsed and another attempt holds the job'
            : undefined;
    if (lost) {
      throw new Error(
        `${jobIdentity(this.jobInfo)} no longer holds its job (${lost}), so its index pass of ${this.realmURL.href} does not commit`,
      );
    }
  }

  // The realm_meta value at the realm's current committed generation, or
  // undefined for a realm that has never completed a pass.
  //
  // Anchored on `realm_generations.current_generation` rather than on the
  // highest-numbered row, which a from-scratch reindex leaves behind — the
  // same JOIN the read side uses. Callers run inside done()'s transaction
  // before publishGeneration advances the generation, so this resolves the row
  // the pass is about to publish over.
  private async currentRealmMetaValue(): Promise<
    RealmMetaTable['value'] | undefined
  > {
    let [row] = (await this.#query([
      `SELECT rm.value
       FROM realm_meta rm
       JOIN realm_generations rg
         ON rg.realm_url = rm.realm_url
        AND rg.current_generation = rm.generation
       WHERE`,
      ...every([['rm.realm_url =', param(this.realmURL.href)]]),
      `LIMIT 1`,
    ] as Expression)) as unknown as { value: RealmMetaTable['value'] }[];
    return row?.value;
  }

  private async writeRealmMeta(value: RealmMetaTable['value']): Promise<void> {
    let { nameExpressions, valueExpressions } = asExpressions(
      {
        realm_url: this.realmURL.href,
        generation: this.commitGeneration,
        value,
        indexed_at: unixTime(new Date().getTime()),
      } as Omit<RealmMetaTable, 'indexed_at'> & {
        indexed_at: number;
      },
      {
        jsonFields: ['value'],
      },
    );
    await this.#query([
      ...upsert(
        'realm_meta',
        'realm_meta_pkey',
        nameExpressions,
        valueExpressions,
      ),
    ]);
  }

  #query(expression: Expression) {
    if (this.#txQuerier) {
      return this.#txQuerier(expression, coerceTypes);
    }
    return query(this.#dbAdapter, expression, coerceTypes);
  }

  // Whether the index holds a live row for `url` whose render failed.
  private async hasErrorRow(
    url: URL,
    expectedType: BoxelIndexTable['type'],
  ): Promise<boolean> {
    let rows = (await this.#query([
      `SELECT 1 FROM boxel_index as i WHERE`,
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param(expectedType)],
        ['i.has_error = TRUE'],
        any([['i.is_deleted = FALSE'], ['i.is_deleted IS NULL']]),
      ]),
      `LIMIT 1`,
    ] as Expression)) as unknown[];
    return rows.length > 0;
  }

  private async getProductionVersion(
    url: URL,
    expectedType: BoxelIndexTable['type'],
  ) {
    let [entry] = (await this.#query([
      `SELECT i.*`,
      `FROM boxel_index as i
       WHERE`,
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param(expectedType)],
        any([['i.has_error = FALSE'], ['i.has_error IS NULL']]),
      ]),
    ] as Expression)) as unknown as BoxelIndexTable[];
    if (!entry) {
      return undefined;
    }

    let {
      indexed_at: _remove1,
      last_modified: _remove2,
      resource_created_at: _remove3,
      generation: _remove4,
      job_id: _remove5,
      ...productionVersion
    } = entry;
    return {
      ...productionVersion,
      last_modified: entry.last_modified ? parseInt(entry.last_modified) : null,
      resource_created_at: entry.resource_created_at
        ? parseInt(entry.resource_created_at)
        : null,
    };
  }

  // The search document of the realm's RealmConfig card as the index holds it
  // now, or undefined when it holds none.
  async realmConfigSearchDoc(): Promise<Record<string, unknown> | undefined> {
    let row = await this.getProductionVersion(
      realmConfigCardURL(this.realmURL),
      'instance',
    );
    return row?.search_doc ?? undefined;
  }

  private async getLastKnownGoodDeps(
    url: URL,
    expectedType: BoxelIndexTable['type'],
  ): Promise<string[] | null> {
    let [entry] = (await this.#query([
      `SELECT i.last_known_good_deps FROM boxel_index as i WHERE`,
      ...every([
        any([
          [`i.url =`, param(url.href)],
          [`i.file_alias =`, param(url.href)],
        ]),
        ['i.type =', param(expectedType)],
        ['i.last_known_good_deps IS NOT NULL'],
      ]),
    ] as Expression)) as Pick<BoxelIndexTable, 'last_known_good_deps'>[];
    return entry?.last_known_good_deps ?? null;
  }

  private async numberOfIndexEntries() {
    let [{ total }] = (await this.#query([
      `SELECT count(i.url) as total
       FROM boxel_index as i
          WHERE`,
      ...every([
        ['i.realm_url =', param(this.realmURL.href)],
        any([['i.has_error = FALSE'], ['i.has_error IS NULL']]),
        ['i.is_deleted != true'],
      ]),
    ] as Expression)) as { total: string }[];
    return parseInt(total);
  }

  private async updateRealmMeta() {
    let value =
      (await this.scopedRealmMetaValue()) ?? (await this.fullRealmMetaValue());
    let stored = storedHostRoutes(await this.currentRealmMetaValue());
    let hostRoutes = await this.hostRoutesForCommit();
    await this.writeRealmMeta(hostRoutes ? { ...value, hostRoutes } : value);
    if (hostRoutesChanged(stored, hostRoutes)) {
      await this.#renderRouteReadersAgain();
    }
  }

  // Hands the rows whose stored HTML may hold an address the realm's new
  // routes no longer give to the pass's `prerender_html` job, as render-only
  // dependents. Called by the commit that changes the realm's host routes: a
  // link's address is worked out from the routes when its card renders, and
  // the stored HTML carries it. The index rows read nothing from the routes,
  // so none is visited again.
  //
  // A render that works out a link's address records its read of the routes
  // as a dependency of its row (`hostRoutesReadURL`), whether or not the
  // routes give the link an address, so the rows to render are the ones that
  // hold it. The default head template's `og:url` is such a link, so in a
  // realm on the default head that is about every card. A row whose stored HTML is behind its index row
  // is rendered too: an HTML job is still to render it, and may have read the
  // routes before this commit. Its dependencies are not stored yet, so
  // nothing says whether it has a link.
  //
  // Stored HTML that holds a link and no record is not found: HTML stored by
  // a render that recorded no read keeps its addresses until its card next
  // renders.
  //
  // Only the split path renders again. A fused pass renders in its visits,
  // which are over when the commit compares the routes.
  //
  // The rows the pass already hands to the job are left out: those it
  // visits, and its fan-out's render-only dependents, which the swap stamped
  // and the pass announced. The job renders them after the commit, so with
  // the routes it stored.
  async #renderRouteReadersAgain(): Promise<void> {
    if (!this.#splitPrerenderHtml) {
      return;
    }
    // Read before the dependencies: an HTML job that stores a row between
    // the two reads is then found by one of them.
    let rows = (await this.#query([
      `SELECT i.url, (ph.url IS NULL OR ph.generation < i.generation) AS html_behind`,
      'FROM boxel_index AS i LEFT JOIN prerendered_html AS ph',
      'ON ph.url = i.url AND ph.realm_url = i.realm_url AND ph.type = i.type',
      'WHERE',
      ...every([
        ['i.realm_url =', param(this.realmURL.href)],
        any([
          ['i.type =', param('instance')],
          ['i.type =', param('file')],
        ]),
        any([['i.is_deleted = false'], ['i.is_deleted IS NULL']]),
      ]),
    ] as Expression)) as (Pick<BoxelIndexTable, 'url'> & {
      html_behind: boolean | number | null;
    })[];
    let readers = new Set(
      (await this.itemsThatReference(hostRoutesReadURL(this.realmURL))).map(
        ({ url }) => url,
      ),
    );
    let urls = [
      ...new Set(
        rows
          .filter(
            ({ url, html_behind }) => Boolean(html_behind) || readers.has(url),
          )
          .map(({ url }) => url),
      ),
    ].filter(
      (url) =>
        !this.#invalidations.has(url) &&
        !this.#renderOnlyInvalidations.has(url),
    );
    for (let url of urls) {
      this.#renderOnlyInvalidations.add(url);
    }
    this.#renderAgainAtCommit = urls;
    // The swap stamped the render-only rows it knew of before this ran.
    await this.stampRenderOnlyEntries(urls);
    this.#log.info(
      `${jobIdentity(this.jobInfo)} the host routes of ${this.realmURL.href} changed: rendering the HTML of ${urls.length} more row(s) again`,
    );
  }

  // Takes back the rows `#renderRouteReadersAgain` handed on in a commit attempt
  // that rolled back. The attempt's stamps rolled back with it, and the next
  // attempt hands the rows on again only if it finds the routes changed too.
  #takeBackRenderAgainAtCommit(): void {
    for (let url of this.#renderAgainAtCommit) {
      this.#renderOnlyInvalidations.delete(url);
    }
    this.#renderAgainAtCommit = [];
  }

  // The host routes this commit stores: the rules of the realm.json it
  // publishes, validated with the type definitions the pass read. Readers
  // read only this tree, so none reads a type when a request comes. A
  // commit without type definitions keeps the stored tree, and so does one
  // whose rules name a type the pass didn't read: another pass published
  // those rules, and validated them with the types it read. A type whose
  // read failed for a reason that may pass is validated with the definition
  // the stored tree was validated with. Without one, its route is dropped,
  // and the tree asks for the type to be read again (`retryTypeReads`). A
  // type whose module has an error is validated with that definition too,
  // so a module saved with an error keeps its route, and the realm's stored
  // HTML isn't rendered again for a route that goes and comes back. Without
  // one, its route is dropped until an index of the corrected module reads
  // the type.
  private async hostRoutesForCommit(): Promise<StoredHostRoutes | undefined> {
    let reads = this.#hostRouteTypes;
    let prior = async () =>
      storedHostRoutes(await this.currentRealmMetaValue());
    if (!reads) {
      return await prior();
    }
    let realmConfigURL = realmConfigCardURL(this.realmURL);
    let realmConfig = await this.getProductionVersion(
      realmConfigURL,
      'instance',
    );
    if (!realmConfig && (await this.hasErrorRow(realmConfigURL, 'instance'))) {
      // The realm.json render failed. Its routes are kept as the last pass
      // that rendered it validated them, as an error row keeps a card's last
      // good data.
      return await prior();
    }
    let rules = readRawHostRoutingRules(realmConfig?.search_doc);
    let stored = await prior();
    if (
      stored &&
      hostRouteTypeRefs(rules, {
        realmURL: this.realmURL,
        virtualNetwork: this.virtualNetwork,
      }).some((ref) => !reads.has(typeLookupKey(ref)))
    ) {
      return stored;
    }
    let types: Record<string, HostRouteTypeInfo | null> = {};
    let retryTypeReads = false;
    for (let [key, read] of reads) {
      if (read === 'transient' || read === 'errored') {
        let earlier = stored?.types?.[key];
        if (earlier !== undefined) {
          types[key] = earlier;
        } else if (read === 'transient') {
          // An errored module is read again by the index of its correction.
          retryTypeReads = true;
        }
      } else if (read !== 'unavailable') {
        types[key] = read ?? null;
      }
    }
    let validation = validateHostRoutes(rules, {
      realmURL: this.realmURL,
      virtualNetwork: this.virtualNetwork,
      lookupType: (ref) => {
        let key = typeLookupKey(ref);
        return key in types ? (types[key] ?? undefined) : 'unavailable';
      },
    });
    // Logged when they change, not on every pass.
    if (
      JSON.stringify(stored?.warnings ?? []) !==
      JSON.stringify(validation.warnings)
    ) {
      for (let warning of validation.warnings) {
        this.#log.warn(
          `${this.realmURL.href}: ${warning.dropped ? 'dropping' : 'warning for'} host routing rule for path "${warning.path}": ${warning.message}`,
        );
      }
    }
    return {
      ...validation,
      types,
      ...(retryTypeReads ? { retryTypeReads: true as const } : {}),
    };
  }

  private async fullRealmMetaValue(): Promise<RealmMetaValue> {
    return {
      instances: await this.#fetchTypeSummary('instance'),
      files: await this.#fetchTypeSummary('file'),
    };
  }

  // The summary this pass publishes, built from the types it moved and the
  // previous generation's entries for everything else — or undefined when this
  // pass cannot be published that way and has to rebuild the whole summary.
  //
  // `typeSetIsComplete` is the condition that matters. It asks whether every
  // URL the swap promotes had its prior adoption chain read before the pass
  // wrote over it, which is exactly what makes `#touchedTypes` a complete
  // account of the groups whose counts could have moved. A row written without
  // that read can be leaving a type nothing else in the pass names, and this
  // path would carry that type's now-stale count forward as if it were still
  // current. Same polarity as the `bumpAllTypes` decision `done()` makes from
  // the same predicate: absence reads as "unknown", never as "unaffected".
  //
  // The prior value also has to be one a pass actually wrote, both arms and
  // all. A realm still holding the legacy shape has no `files` arm at all, and
  // reading it through `normalizeRealmMetaValue` would synthesize an empty one
  // that is indistinguishable from a realm with no file rows — carried forward,
  // that publishes the realm as having no file types. Rebuilding is what gives
  // such a realm its `files` arm, so it keeps rebuilding until it has one.
  //
  // The rest is cost, not correctness. A realm that has never completed a pass
  // has no prior entries to carry, and a pass that moved more types than the
  // scoped form is worth binding parameters for rebuilds instead.
  private async scopedRealmMetaValue(): Promise<RealmMetaValue | undefined> {
    if (!this.typeSetIsComplete) {
      return undefined;
    }
    let touchedTypes = this.touchedTypes;
    if (touchedTypes.length > SCOPED_TYPE_SUMMARY_MAX_TYPES) {
      return undefined;
    }
    let prior = await this.currentRealmMetaValue();
    if (!isPartitionedRealmMetaValue(prior)) {
      return undefined;
    }
    return {
      instances: await this.#fetchMergedTypeSummary(
        'instance',
        touchedTypes,
        prior.instances,
      ),
      files: await this.#fetchMergedTypeSummary(
        'file',
        touchedTypes,
        prior.files,
      ),
    };
  }

  // Aggregates per-type summaries (count, display name, code-ref key, icon)
  // for one kind of row in boxel_index — either CardDef instances or
  // FileDef files. The shape of the result rows matches `CardTypeSummary`
  // exactly, so callers can drop them straight into `realm_meta.value`.
  //
  // Grouping is by `code_ref` only (not also by display_name). Display name
  // is aggregated with `MAX(...)`, which skips NULLs — so if some rows for
  // a given code_ref carry a populated display_name (extracted by the
  // current FileDefAttributesExtractor) and others carry an empty
  // `display_names` array (extracted by older indexer code that hadn't
  // shipped Step 2 yet), the rollup still produces a single summary row
  // with the non-null label. Without this, CardsGrid's sidebar shows two
  // entries for the same type — one labeled "Markdown", one labeled
  // "MarkdownDef" (the CodeRef-name fallback) — that resolve to identical
  // searches and confuse users during the transition window.
  //
  // `count(i.url)` counts rows, not distinct URLs, because the two are the
  // same thing here: the table's primary key is `(url, realm_url, type)` and
  // this query fixes `realm_url` and `type`, so no URL can appear twice in a
  // group. Asking for the distinct count instead is not free — it makes the
  // aggregate order its whole input by `(types->>0, url)`, which under a
  // locale collation is the most expensive thing in the swap: both keys are
  // long URLs that share a per-realm prefix, so the comparison cannot use
  // abbreviated keys and runs at full length on every pair.
  async #fetchTypeSummary(
    indexType: BoxelIndexTable['type'],
  ): Promise<CardTypeSummary[]> {
    let results = await this.#query([
      ...this.#typeSummaryAggregate(indexType),
      TYPE_SUMMARY_ORDER_BY,
    ] as Expression);
    return results as unknown as CardTypeSummary[];
  }

  // The per-type aggregate itself, shared by both rollup paths and differing
  // only in which leaf types it covers — every type in the realm when
  // `leafTypes` is omitted, that set when it is given.
  //
  // One builder rather than two spellings of the same query: what a summary row
  // is — its columns, what counts as a live row — has to move on both paths at
  // once, or a realm's summary comes to depend on which path its last pass took,
  // with nothing raised and nothing red.
  #typeSummaryAggregate(
    indexType: BoxelIndexTable['type'],
    leafTypes?: string[],
  ): Expression {
    return [
      `SELECT CAST(count(i.url) AS INTEGER) as total, MAX(i.display_names->>0) as display_name, i.types->>0 as code_ref, MAX(i.icon_html) as icon_html
       FROM boxel_index as i
          WHERE`,
      ...every([
        ['i.realm_url =', param(this.realmURL.href)],
        ['i.type = ', param(indexType)],
        ['i.types IS NOT NULL'],
        leafTypes === undefined
          ? [
              dbExpression({
                pg: `(i.types->>0) IS NOT NULL`,
                sqlite: `json_extract(i.types, '$[0]') IS NOT NULL`,
              }),
            ]
          : [
              dbExpression({
                pg: `(i.types->>0)`,
                sqlite: `json_extract(i.types, '$[0]')`,
              }),
              `IN`,
              ...addExplicitParens(
                separatedByCommas(leafTypes.map((type) => [param(type)])),
              ),
            ],
        any([['i.is_deleted = false'], ['i.is_deleted IS NULL']]),
      ]),
      `GROUP BY i.types->>0`,
    ] as Expression;
  }

  // `#fetchTypeSummary` restricted to the types this pass moved, unioned with
  // the entries the previous generation already held for every other type.
  // Same result, without reading the whole realm's working set to produce it.
  //
  // The union and its ordering stay in SQL. `realm_meta.value` is ordered by
  // display name, and what that ordering means belongs to whichever adapter
  // holds the rows — a locale collation under Postgres, BINARY under SQLite.
  // Merging in JS would have to reproduce that to leave the order the sidebar
  // renders unchanged; letting the database order the merged set gives the same
  // array a full rebuild would, on each adapter, without naming a collation at
  // all. That holds entry for entry only because `TYPE_SUMMARY_ORDER_BY` is a
  // total order — ordering on display name alone would let this form and the
  // full rebuild disagree about tied entries, since this one would be breaking
  // those ties by which arm of the union a row came out of.
  //
  // The carried arm is filtered by the touched set rather than merged under
  // the recomputed one, so a type whose last row this pass removed — recomputed
  // to nothing, and therefore absent from both arms — drops out of the summary
  // instead of keeping its stale count.
  async #fetchMergedTypeSummary(
    indexType: BoxelIndexTable['type'],
    touchedTypes: string[],
    priorEntries: CardTypeSummary[],
  ): Promise<CardTypeSummary[]> {
    let touched = new Set(touchedTypes);
    let carried = priorEntries.filter((entry) => !touched.has(entry.code_ref));
    if (touched.size === 0) {
      // Nothing moved, so the previous generation's entries are already the
      // answer — and already in the order the database put them in.
      return carried;
    }
    let carriedJSON = JSON.stringify(carried);
    let results = await this.#query([
      `SELECT total, display_name, code_ref, icon_html FROM (`,
      ...this.#typeSummaryAggregate(indexType, [...touched]),
      `UNION ALL`,
      dbExpression({
        pg: [
          `SELECT p.total, p.display_name, p.code_ref, p.icon_html
           FROM jsonb_to_recordset(`,
          param(carriedJSON),
          `::jsonb) AS p(total integer, display_name text, code_ref text, icon_html text)`,
        ],
        sqlite: [
          `SELECT json_extract(p.value, '$.total') AS total,
                  json_extract(p.value, '$.display_name') AS display_name,
                  json_extract(p.value, '$.code_ref') AS code_ref,
                  json_extract(p.value, '$.icon_html') AS icon_html
           FROM json_each(`,
          param(carriedJSON),
          `) AS p`,
        ],
      }),
      `) AS summary`,
      TYPE_SUMMARY_ORDER_BY,
    ] as Expression);
    return results as unknown as CardTypeSummary[];
  }

  // The adoption chains production holds for this pass's URLs now, as a peer
  // pass that committed after this one was set up left them. The pre-pass
  // chains `#touchedTypes` already holds were read before that commit, so a
  // URL both passes wrote can be leaving a type the peer moved it into, which
  // nothing this pass read names. Read under the commit lock, before this
  // pass's rows replace the peer's, so the chains are the ones this commit is
  // about to write over. Only ever widens the set, so a re-run of the
  // transaction records the same types again.
  private async recordPeerCommittedTypes(): Promise<void> {
    let existingTypes = await this.existingIndexTypes([...this.#invalidations]);
    for (let entries of existingTypes.values()) {
      for (let { cardTypes } of entries) {
        this.#recordTouchedTypes(cardTypes);
      }
    }
  }

  // One `realm_index_commits` row per commit: which pass took the generation,
  // which URLs it published, and the committed generation it started from.
  // `urls` holds the rows the commit promoted and `render_only_urls` the
  // render-only dependents it restamped; between them they are every row the
  // commit moved to its generation. A full-realm pass, and a pass that moved
  // more rows than `INDEX_COMMIT_LEDGER_MAX_URLS`, lists neither — both read
  // as "every URL in the realm", which is the conservative answer for anyone
  // asking whether a commit could have touched a row. Rows past the retention
  // window are pruned from the realm's own ledger on the way.
  private async recordCommit(): Promise<void> {
    let now = Date.now();
    let listed =
      !this.#fullRealm &&
      this.#invalidations.size + this.#renderOnlyInvalidations.size <=
        INDEX_COMMIT_LEDGER_MAX_URLS;
    let { nameExpressions, valueExpressions } = asExpressions(
      {
        realm_url: this.realmURL.href,
        generation: this.commitGeneration,
        base_generation: this.#baseGeneration,
        pass_id: this.#passId,
        job_id:
          this.jobInfo && this.jobInfo.jobId > 0 ? this.jobInfo.jobId : null,
        urls: listed ? [...this.#invalidations].sort() : null,
        render_only_urls: listed
          ? [...this.#renderOnlyInvalidations].sort()
          : null,
        full_realm: this.#fullRealm,
        committed_at: now,
      } as RealmIndexCommitsTable,
      { jsonFields: ['urls', 'render_only_urls'] },
    );
    await this.#query([
      ...upsert(
        'realm_index_commits',
        'realm_index_commits_pkey',
        nameExpressions,
        valueExpressions,
      ),
    ]);
    await this.#query([
      'DELETE FROM realm_index_commits WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['committed_at <', param(now - INDEX_COMMIT_LEDGER_RETENTION_MS)],
      ]),
    ] as Expression);
  }

  // Advances the realm to this batch's generation, and records the loader
  // epoch if this batch minted one. It is the swap's last statement: every
  // write to this row waits for the transaction that updated it to end, and a
  // user's module save writes it too (the write path mints a loader epoch
  // here), so issuing it last keeps the row locked for the commit alone rather
  // than for the whole swap. The statements before it read
  // `current_generation` without locking the row: to allocate this commit's
  // generation, under the commit lock, and to find the previous pass's
  // `realm_meta`, which is the value they need.
  private async publishGeneration() {
    // Reading the getter is what mints, so read it before asking whether it
    // did. `loader_epoch` joins the upsert only when this batch minted one:
    // the getter otherwise returns the token read at batch start, and writing
    // that back would clobber any epoch minted after this batch began —
    // including the one a concurrent module write minted for the definition
    // it invalidated, whose whole purpose is to be current for the populate
    // that follows the write rather than for the index pass. Omitted from the
    // insert too; a realm's first row takes the column's own '0' default,
    // which is the no-epoch-yet sentinel a fresh tab mismatches anyway.
    let loaderEpoch = this.loaderEpoch;
    let { nameExpressions, valueExpressions } = asExpressions({
      realm_url: this.realmURL.href,
      current_generation: this.commitGeneration,
      ...(this.#mintedLoaderEpoch === undefined
        ? {}
        : { loader_epoch: loaderEpoch }),
    } as RealmGenerationsTable);
    await this.#query([
      ...upsert(
        'realm_generations',
        'realm_generations_pkey',
        nameExpressions,
        valueExpressions,
      ),
    ]);
  }

  // Merges stored fields into live instance rows: one commit, with no staging
  // and no render. It is how a value known without rendering reaches the index
  // ahead of the card's index pass.
  //
  // It is a commit like a pass's. It takes the realm's commit lock and the
  // next generation, stamps the rows and the watermarks of their types with
  // it, and records itself in the commit ledger with the URLs it patched, so
  // a pass in flight that visited one of those cards finds a peer commit and
  // visits the card again.
  //
  // What it leaves out is what makes a small commit grow with the realm: the
  // per-type summary and the count of index entries. The summary is carried
  // to the new generation as it stands and nothing is counted. A patch that
  // builds a new card's row or marks a removed card's row deleted leaves both
  // off by that card until the card's own index pass, which follows every
  // such write, counts again.
  //
  // Patches of one card can reach the commit lock in either order, so a patch
  // that names its source never writes over a later write (see
  // `RowPatch.source`). A row that already holds the patch's values is left
  // exactly as it is. Every row's old values are returned either way.
  //
  // Many rows are one commit. When no row changes, nothing is committed and
  // the generation stays where it was. Postgres only: on SQLite this does
  // nothing and reports the current generation.
  async patchRows(
    given: RowPatch[],
    opts?: PatchRowsOptions,
  ): Promise<PatchRowsResult> {
    let nothing = (): PatchRowsResult => ({
      generation: this.#baseGeneration,
      committed: false,
      rows: [],
      commitLockWaitMs: 0,
    });
    if (
      this.#dbAdapter.kind !== 'pg' ||
      (given.length === 0 && !opts?.prepare)
    ) {
      return nothing();
    }
    let result = nothing();
    // Marked as a patch on its ledger row, so a pass validating against this
    // commit can tell it from a peer pass (see invalidation/revisit.ts).
    this.#passId = rowPatchPassId(this.#passId);
    // Set on every run of the transaction; a run that a deadlock rolled back
    // is overwritten by the one that commits.
    await this.#commit(async () => {
      let commitLockWaitMs = await this.allocateCommitGeneration();
      let current = this.commitGeneration - 1;
      // The patch reads its rows under the lock, so it starts from the
      // generation committed just before it.
      this.#baseGeneration = current;
      let patches = [
        ...given,
        ...((await opts?.prepare?.(
          async (expression) =>
            (await this.#query(expression)) as Record<string, unknown>[],
        )) ?? []),
      ];
      // One patch a URL. A later one in the list wins.
      let byUrl = new Map(patches.map((patch) => [patch.url, patch]));
      if (byUrl.size === 0) {
        result = {
          generation: current,
          committed: false,
          rows: [],
          commitLockWaitMs,
        };
        return;
      }
      let held = (await this.#query([
        `SELECT i.url, i.types, i.has_error, m.content_hash AS file_hash,
                (SELECT jsonb_object_agg(k, i.search_doc -> k)
                   FROM jsonb_array_elements_text(p.keys) AS k) AS held,
                (SELECT jsonb_agg(k)
                   FROM jsonb_array_elements_text(p.keys) AS k
                  WHERE i.search_doc ? k) AS present
           FROM jsonb_to_recordset(`,
        param(
          JSON.stringify(
            [...byUrl.values()].map((patch) => ({
              url: patch.url,
              path: patch.source?.path ?? null,
              keys: [
                ...new Set([
                  ...(patch.readBack ?? []),
                  ...Object.keys(patch.searchDoc ?? {}),
                  ...(patch.searchDocRemove ?? []),
                ]),
              ],
            })),
          ),
        ),
        `::jsonb) AS p(url text, path text, keys jsonb)
           JOIN boxel_index i ON i.url = p.url
           LEFT JOIN realm_file_meta m
             ON m.realm_url = i.realm_url AND m.file_path = p.path
          WHERE i.realm_url =`,
        param(this.realmURL.href),
        `AND i.type = 'instance' AND i.is_deleted IS NOT TRUE
          ORDER BY i.url
            FOR UPDATE OF i`,
      ] as Expression)) as unknown as {
        url: string;
        types: string[] | null;
        has_error: boolean | null;
        file_hash: string | null;
        held: Record<string, unknown> | null;
        present: string[] | null;
      }[];

      let rows: PatchedRow[] = [];
      let toWrite: RowPatch[] = [];
      let toRemove: string[] = [];
      for (let row of held) {
        let patch = byUrl.get(row.url)!;
        let was = row.held ?? {};
        let merged = patch.searchDoc ?? {};
        let outcome: PatchedRow['outcome'];
        if (patch.remove) {
          // A file there again means a later write put the card back.
          outcome = row.file_hash === null ? 'removed' : 'superseded';
          if (outcome === 'removed') {
            toRemove.push(row.url);
          }
        } else if (row.has_error) {
          outcome = 'errored';
        } else if (patch.source && row.file_hash !== patch.source.contentHash) {
          outcome = 'superseded';
        } else if (
          Object.entries(merged).every(([key, value]) =>
            holdsStoredValue(was[key], value),
          ) &&
          !(patch.searchDocRemove ?? []).some((key) =>
            (row.present ?? []).includes(key),
          )
        ) {
          outcome = 'unchanged';
        } else {
          outcome = 'patched';
          toWrite.push(patch);
        }
        rows.push({
          url: row.url,
          outcome,
          types: row.types ?? [],
          old: Object.fromEntries(
            (patch.readBack ?? []).map((key) => [key, was[key] ?? null]),
          ),
        });
      }
      let found = new Set(held.map((row) => row.url));
      // The cards with no live row that a patch can build one for, while the
      // file the patch was built from is still the one on record.
      let buildable = [...byUrl.values()].filter(
        (patch) => !found.has(patch.url) && patch.create && patch.source,
      );
      let onRecord = new Map<string, string | null>();
      if (buildable.length > 0) {
        let files = (await this.#query([
          `SELECT m.file_path, m.content_hash FROM realm_file_meta m
            WHERE m.realm_url =`,
          param(this.realmURL.href),
          `AND m.file_path IN (SELECT jsonb_array_elements_text(`,
          param(JSON.stringify(buildable.map((patch) => patch.source!.path))),
          `::jsonb))`,
        ] as Expression)) as {
          file_path: string;
          content_hash: string | null;
        }[];
        for (let file of files) {
          onRecord.set(file.file_path, file.content_hash);
        }
      }
      let toCreate = buildable.filter(
        (patch) =>
          onRecord.get(patch.source!.path) === patch.source!.contentHash,
      );
      let creating = new Set(toCreate.map((patch) => patch.url));
      for (let patch of byUrl.values()) {
        if (found.has(patch.url)) {
          continue;
        }
        rows.push({
          url: patch.url,
          outcome: creating.has(patch.url)
            ? 'created'
            : patch.create && patch.source
              ? 'superseded'
              : 'missing',
          types: creating.has(patch.url) ? patch.create!.types : [],
          old: {},
        });
      }
      if (toWrite.length + toCreate.length + toRemove.length === 0) {
        result = {
          generation: current,
          committed: false,
          rows,
          commitLockWaitMs,
        };
        return;
      }

      await this.#query([
        `UPDATE boxel_index i
            SET search_doc = (COALESCE(i.search_doc, '{}'::jsonb) || p.search)
                  - ARRAY(SELECT jsonb_array_elements_text(p.remove)),
                pristine_doc = CASE
                  WHEN i.pristine_doc IS NULL THEN NULL
                  ELSE i.pristine_doc
                    || jsonb_build_object(
                         'attributes',
                         COALESCE(i.pristine_doc -> 'attributes', '{}'::jsonb)
                           || p.attributes)
                    || CASE
                         WHEN p.relationships = '{}'::jsonb THEN '{}'::jsonb
                         ELSE jsonb_build_object(
                           'relationships',
                           COALESCE(i.pristine_doc -> 'relationships', '{}'::jsonb)
                             || p.relationships)
                       END
                END,
                generation =`,
        param(this.commitGeneration),
        // In milliseconds, as a pass stamps it, and always past what the row
        // held: a card read's validator and the response cache are keyed on
        // this, so two patches of one row in the same millisecond must not
        // leave it where it was.
        `, indexed_at = GREATEST(`,
        param(Date.now()),
        `::bigint, COALESCE(i.indexed_at, 0) + 1)`,
        `, last_modified = COALESCE(p.last_modified, i.last_modified)
           FROM jsonb_to_recordset(`,
        param(
          JSON.stringify(
            toWrite.map((patch) => ({
              url: patch.url,
              search: patch.searchDoc ?? {},
              remove: patch.searchDocRemove ?? [],
              attributes: patch.attributes ?? {},
              relationships: patch.relationships ?? {},
              last_modified: patch.lastModified ?? null,
            })),
          ),
        ),
        `::jsonb) AS p(url text, search jsonb, remove jsonb, attributes jsonb,
                       relationships jsonb, last_modified bigint)
          WHERE i.url = p.url AND i.type = 'instance' AND i.realm_url =`,
        param(this.realmURL.href),
      ] as Expression);

      if (toCreate.length > 0) {
        // A row with the columns a row must have and what the stored
        // document says, and nothing a render would add. A card removed
        // earlier still has its row, marked deleted, which this brings back.
        await this.#query([
          `INSERT INTO boxel_index
             (url, file_alias, type, generation, realm_url, pristine_doc,
              search_doc, types, indexed_at, is_deleted, last_modified,
              resource_created_at, has_error, error_doc, deps)
           SELECT c.url, c.file_alias, 'instance',`,
          param(this.commitGeneration),
          `,`,
          param(this.realmURL.href),
          `, c.pristine, c.search, c.types,`,
          param(Date.now()),
          `::bigint, FALSE, c.last_modified, c.last_modified, FALSE, NULL,
                  '[]'::jsonb
             FROM jsonb_to_recordset(`,
          param(
            JSON.stringify(
              toCreate.map((patch) => ({
                url: patch.url,
                file_alias: trimExecutableExtension(rri(patch.url)).replace(
                  /\.json$/,
                  '',
                ),
                pristine: patch.create!.resource,
                search: patch.create!.searchDoc,
                types: patch.create!.types,
                last_modified: patch.lastModified ?? null,
              })),
            ),
          ),
          `::jsonb) AS c(url text, file_alias text, pristine jsonb,
                         search jsonb, types jsonb, last_modified bigint)
           ON CONFLICT ON CONSTRAINT boxel_index_pkey DO UPDATE
              SET file_alias = EXCLUDED.file_alias,
                  generation = EXCLUDED.generation,
                  pristine_doc = EXCLUDED.pristine_doc,
                  search_doc = EXCLUDED.search_doc,
                  types = EXCLUDED.types,
                  indexed_at = EXCLUDED.indexed_at,
                  is_deleted = FALSE,
                  last_modified = EXCLUDED.last_modified,
                  resource_created_at = EXCLUDED.resource_created_at,
                  has_error = FALSE,
                  error_doc = NULL,
                  deps = EXCLUDED.deps
            WHERE boxel_index.is_deleted = TRUE`,
        ] as Expression);
      }
      if (toRemove.length > 0) {
        await this.#query([
          `UPDATE boxel_index i
              SET is_deleted = TRUE, has_error = FALSE, error_doc = NULL,
                  generation =`,
          param(this.commitGeneration),
          `WHERE i.type = 'instance' AND i.realm_url =`,
          param(this.realmURL.href),
          `AND i.url IN (SELECT jsonb_array_elements_text(`,
          param(JSON.stringify(toRemove)),
          `::jsonb))`,
        ] as Expression);
      }

      let written = new Set([
        ...toWrite.map((patch) => patch.url),
        ...toCreate.map((patch) => patch.url),
        ...toRemove,
      ]);
      await this.stampTypeGenerations({
        types: [
          ...new Set(
            rows.filter((row) => written.has(row.url)).flatMap((r) => r.types),
          ),
        ],
        channels: { index: true },
      });
      // The realm's type summary is read at its current generation, so it
      // moves with the generation, unchanged.
      await this.#query([
        'UPDATE realm_meta SET generation =',
        param(this.commitGeneration),
        'WHERE',
        ...every([
          ['realm_url =', param(this.realmURL.href)],
          ['generation =', param(current)],
        ]),
      ] as Expression);
      this.#invalidations = new Set([
        ...toWrite
          .filter((patch) => patch.visited !== false)
          .map((patch) => patch.url),
        ...toCreate.map((patch) => patch.url),
        ...toRemove,
      ]);
      await this.recordCommit();
      await this.publishGeneration();
      result = {
        generation: this.commitGeneration,
        committed: true,
        rows,
        commitLockWaitMs,
      };
    });
    if (result.committed) {
      this.#committedGeneration = result.generation;
    }
    return result;
  }

  // `column` is one of `urls`. On Postgres that is one array parameter however
  // many URLs there are: the commit binds every URL of its pass, and a
  // realm-sized pass bound one parameter each passes Postgres's 65,535-
  // parameter limit, which refuses the whole swap. SQLite, the browser's
  // index, keeps the list; its realms stay far below its own limit.
  #urlIn(column: string, urls: string[]): Expression {
    if (this.#dbAdapter.kind === 'pg') {
      return [
        `${column} = ANY(`,
        param(`{${urls.map(textArrayElement).join(',')}}`),
        '::text[])',
      ];
    }
    let list = addExplicitParens(
      separatedByCommas(urls.map((url) => [param(url)])) as Expression,
    ) as Expression;
    return [`${column} IN`, ...list];
  }

  private async applyBatchUpdates(columns: {
    boxelIndex: string[];
    prerenderedHtml: string[];
  }) {
    if (this.#invalidations.size > 0) {
      // A realm with derived fields on keeps values its rules filled beside the
      // index. The rows staged here were built from files, which do not hold
      // them, so they are merged in before the rows are promoted.
      if (this.#dbAdapter.kind === 'pg') {
        let run = async (expression: Expression) =>
          (await this.#query(expression)) as Record<string, unknown>[];
        if (await realmFillsValues(run, this.realmURL.href, this.#stagingId)) {
          await overlayStagedRows(run, this.realmURL.href, this.#stagingId);
          // And a card this pass deletes owns nothing any more.
          await removeTombstonedOwners(
            run,
            this.realmURL.href,
            this.#stagingId,
          );
        }
      }
      let columnExpressions = columns.boxelIndex.map((c) => [c]);
      let names = columns.boxelIndex;
      await this.#query([
        'INSERT INTO boxel_index',
        ...addExplicitParens(separatedByCommas(columnExpressions)),
        'SELECT',
        ...separatedByCommas(this.#restampedColumns(columns.boxelIndex)),
        'FROM boxel_index_pending',
        'WHERE',
        ...every([
          ['realm_url =', param(this.realmURL.href)],
          ['staging_id =', param(this.#stagingId)],
          any([['is_deleted = false'], ['is_deleted IS NULL']]),
          this.#urlIn('url', this.#promotedURLs()),
        ]),
        'ON CONFLICT ON CONSTRAINT boxel_index_pkey DO UPDATE SET',
        ...separatedByCommas(names.map((name) => [`${name}=EXCLUDED.${name}`])),
      ] as Expression);
      await this.#applyStagedTombstones({
        table: 'boxel_index',
        tombstoneColumns: INDEX_TOMBSTONE_COLUMNS,
        restamp: true,
        urls: this.#promotedURLs(),
      });

      // Publish this pass's `prerendered_html_pending` rows, UNLESS this is a
      // split-mode index pass — in which case HTML flows only through the
      // `prerender_html` job, this pass wrote nothing to the channel, and the
      // job's own swap publishes it. The fused path (SQLite) lands each
      // visit's HTML half in `prerendered_html_pending` via `updateEntry`
      // (tombstones via `tombstoneEntries`).
      if (!this.#splitPrerenderHtml) {
        // Swap the pending HTML rows into production in the same
        // transaction, keyed by the same staging id, invalidation set and
        // generation.
        await this.promotePrerenderedHtmlPending(columns.prerenderedHtml);
        this.#publishedPrerenderedHtml = true;
      }
    }

    await this.stampRenderOnlyEntries();
  }

  // The URLs whose staged index rows this commit promotes: every URL of the
  // pass but the ones it leaves at their live row.
  #promotedURLs(): string[] {
    return [...this.#invalidations].filter((url) => !this.#keptLive.has(url));
  }

  // The swap's SELECT list: every column as staged, except `generation`,
  // which takes this commit's. The pending rows carry the provisional
  // generation the pass anticipated at setup, which a peer that committed
  // first may have taken.
  #restampedColumns(columns: string[]): Expression[] {
    return columns.map((column) =>
      column === 'generation'
        ? ([
            'CAST(',
            param(this.commitGeneration),
            'AS INTEGER) AS generation',
          ] as Expression)
        : [column],
    );
  }

  // Render-only dependents keep their index row — its search document
  // cannot have moved — but two things keyed on that row must still see the
  // change. The card+json validator and response cache key on `indexed_at`,
  // and a card's `included` resources are assembled from its links at read
  // time, so a renderer that links the changed card would otherwise keep
  // serving the old linked resource under an unchanged ETag. And the
  // prerender-html reconcile sweep finds HTML to repair by
  // `prerendered_html.generation < boxel_index.generation`, so stamping this
  // pass's generation keeps a lost `prerender_html` job repairable, exactly
  // as it is for the rows this pass visits. One UPDATE stands in for the
  // visit the row no longer gets.
  private async stampRenderOnlyEntries(
    urls: string[] = [...this.#renderOnlyInvalidations],
  ) {
    if (urls.length === 0) {
      return;
    }
    let indexedAt = Date.now();
    for (let offset = 0; offset < urls.length; offset += 5000) {
      await this.#query([
        'UPDATE boxel_index SET',
        ...separatedByCommas([
          ['indexed_at =', param(indexedAt)],
          ['generation =', param(this.commitGeneration)],
        ]),
        'WHERE',
        ...every([
          ['realm_url =', param(this.realmURL.href)],
          [
            'url IN',
            ...addExplicitParens(
              separatedByCommas(
                urls.slice(offset, offset + 5000).map((url) => [param(url)]),
              ),
            ),
          ],
          any([['is_deleted = false'], ['is_deleted IS NULL']]) as Expression,
        ]),
      ] as Expression);
    }
  }

  // Whether `#touchedTypes` is a complete account of what this pass moved.
  //
  // The swap promotes exactly `#invalidations`, and each of those rows
  // contributes two chains: the one it lands on, recorded by the write path,
  // and the one it held before, recorded only where `tombstoneEntries` read
  // production first. A row written without that read can be leaving a type
  // no other row in the pass names — a card that changes what it adopts from
  // is the plain case — so the departed type's watermark would stay put while
  // a search anchored on it still holds the card as a member.
  //
  // It is a property of the rows, not of which entry point ran: a pass can
  // call `invalidate()` for a deleted URL and then go on to write every file
  // in the realm, which is what a from-scratch rebuild does when nothing on
  // disk matches the index. A pass whose reads do not cover its writes moves
  // the catch-all key instead, so absence reads as "unknown".
  private get typeSetIsComplete(): boolean {
    for (let url of this.#invalidations) {
      if (!this.#preReadURLs.has(url)) {
        return false;
      }
    }
    return true;
  }

  // The card types this pass moved, stamped against the generation it
  // committed. A live search folds the watermarks of the types its filter is
  // anchored on into its cache key, so a write only unreaches the cached
  // searches it could have changed the membership of, rather than every
  // cached search in the realm.
  //
  // The two sides of this deliberately disagree, and that asymmetry is what
  // gives the key its selectivity. Here the *full adoption chain* of every
  // row the pass touched is stamped, so a `DailyReport` write moves
  // `DailyReport`, `CardDef`, and everything between. A reader resolves only
  // its own filter's spelling — never that spelling's ancestors — so a query
  // anchored on `Student` reads the `Student` watermark alone and survives
  // that write, while a write to a *subtype* of `Student` does move `Student`
  // and correctly invalidates it. Resolving ancestors on the read side
  // instead would put `CardDef` in every query's key, which every write
  // moves, and leave no selectivity at all.
  //
  // Only the channels the caller names are written; the other column keeps
  // whatever it holds. The index and HTML legs advance independently once
  // prerendering is split off the indexing pass, and a search reads both — it
  // can exclude rows with an effective error, and a render error lands on the
  // HTML channel.
  private async stampTypeGenerations(args: {
    types: string[];
    channels: { index?: boolean; html?: boolean };
    // Also move the catch-all key, which every lookup folds in. For a pass
    // whose type set cannot be taken as complete: absence has to read as
    // "unknown", never as "unaffected".
    bumpAllTypes?: boolean;
    // Make a stale (lower-generation) stamp a per-row no-op, matching the
    // guard the `prerendered_html` swap it accompanies applies. Lowering a
    // watermark is sound — it moves the key, so readers recompute — but an
    // expired-reservation zombie job would otherwise churn every reader's
    // key on its way out. The predicate is built from the channels this call
    // writes, so it can never compare a column the statement is not setting.
    monotonicGuard?: boolean;
  }): Promise<void> {
    let channels: string[] = [];
    if (args.channels.index) {
      channels.push('index_generation');
    }
    if (args.channels.html) {
      channels.push('html_generation');
    }
    if (channels.length === 0) {
      return;
    }
    let columns: string[][] = [
      ['realm_url'],
      ['type_key'],
      ...channels.map((channel) => [channel]),
    ];
    let keys = new Set(args.types);
    if (args.bumpAllTypes) {
      keys.add(ALL_TYPES_KEY);
    }
    if (keys.size === 0) {
      return;
    }
    // A row absent from this table reads as generation 0, which is why the
    // channels the caller omits can be left to the column default on insert:
    // a type no pass has stamped on that channel cannot have moved on it.
    // Every channel column carries this batch's generation.
    //
    // Sorted so every commit that stamps this table locks its rows in the
    // same order. An index swap and a prerender-html swap of one realm run in
    // separate queue lanes and can commit at the same time; upserting
    // overlapping keys in different orders inside their transactions would
    // deadlock them.
    let rows = [...keys]
      .sort()
      .map((typeKey) => [
        [param(this.realmURL.href)],
        [param(typeKey)],
        ...channels.map(() => [param(this.commitGeneration)]),
      ]) as Expression[][];
    // Chunked so a realm with a large type vocabulary stays inside the
    // driver's bound-parameter ceiling.
    for (let offset = 0; offset < rows.length; offset += TYPE_STAMP_CHUNK) {
      await this.#query([
        ...upsertMultipleRows(
          'realm_type_generations',
          'realm_type_generations_pkey',
          columns,
          rows.slice(offset, offset + TYPE_STAMP_CHUNK),
        ),
        ...(args.monotonicGuard
          ? [
              `WHERE ${channels
                .map(
                  (channel) =>
                    `realm_type_generations.${channel} <= EXCLUDED.${channel}`,
                )
                .join(' AND ')}`,
            ]
          : []),
      ] as Expression);
    }
  }

  // The adoption chains behind the rows a `prerenderHtmlOnly` swap published.
  // Read from `boxel_index` because the HTML channel stores no chain of its
  // own, and from production rather than the pending table because the index
  // half of these URLs landed in an earlier pass.
  //
  // The distinct keys are extracted in SQL rather than by reading each row's
  // `types` array back and deduping here: the swap that follows a from-scratch
  // index covers every card in the realm, and this runs on the commit path, so
  // the payload has to be bounded by the realm's type vocabulary — the same
  // bound `TYPE_STAMP_CHUNK` asserts — and not by its row count. A
  // `prerenderHtmlOnly` batch is Postgres-only (SQLite fuses the two
  // channels), so the `jsonb` spelling is safe here.
  private async publishedHtmlTypes(): Promise<string[]> {
    let urls = [...new Set(this.#invalidations)];
    if (urls.length === 0) {
      return [];
    }
    let rows = (await this.#query([
      'SELECT DISTINCT jsonb_array_elements_text(types) AS type_key',
      'FROM boxel_index WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        // Only rows whose chain is actually an array. `jsonb_array_elements_text`
        // raises on anything else, and this runs inside the swap transaction —
        // a row holding a JSON `null` or a scalar would take the whole
        // publish down with it, and the HTML it was publishing with it. The
        // SQL-NULL case falls out of the same test, since `jsonb_typeof`
        // returns NULL there.
        [`jsonb_typeof(types) = 'array'`],
        this.#urlIn('url', urls),
      ]),
    ] as Expression)) as { type_key: string }[];
    return rows.map(({ type_key }) => type_key);
  }

  // Swap this batch's `prerendered_html_pending` rows into production
  // `prerendered_html`, keyed by its staging id and invalidation set: its live
  // rows are upserted, then its tombstones applied in place
  // (`#applyStagedTombstones`). `prerendered_html` has neither `job_id` nor
  // `staging_id`, so its column names (`columns`, read before the swap's
  // transaction opens) are the production projection and the SELECT drops
  // both from the pending row.
  //
  // A prerenderHtmlOnly batch passes `monotonicGuard: true`: the trailing
  // `WHERE prerendered_html.generation <= EXCLUDED.generation` makes a stale
  // (lower-generation) write a per-row no-op — the backstop against an
  // expired-reservation zombie job overwriting a newer pass's rows — while
  // keeping an equal-generation retry idempotent. It publishes the rows at the
  // generation they were staged under, which is the one its job carried.
  // Index batches swap unguarded, restamping each row with the
  // generation their commit allocated: that generation is the realm's newest,
  // so the guard would always pass anyway.
  private async promotePrerenderedHtmlPending(
    columns: string[],
    opts?: {
      monotonicGuard?: boolean;
    },
  ): Promise<void> {
    if (this.#invalidations.size === 0) {
      return;
    }
    let prerenderedColumns = columns.map((c) => [c]);
    let prerenderedNames = columns;
    await this.#query([
      'INSERT INTO prerendered_html',
      ...addExplicitParens(separatedByCommas(prerenderedColumns)),
      'SELECT',
      ...separatedByCommas(
        opts?.monotonicGuard
          ? prerenderedColumns
          : this.#restampedColumns(prerenderedNames),
      ),
      'FROM prerendered_html_pending',
      'WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['staging_id =', param(this.#stagingId)],
        any([['is_deleted = false'], ['is_deleted IS NULL']]),
        this.#urlIn('url', [...this.#invalidations]),
      ]),
      'ON CONFLICT ON CONSTRAINT prerendered_html_pkey DO UPDATE SET',
      ...separatedByCommas(
        prerenderedNames.map((name) => [`${name}=EXCLUDED.${name}`]),
      ),
      ...(opts?.monotonicGuard
        ? ['WHERE prerendered_html.generation <= EXCLUDED.generation']
        : []),
    ] as Expression);
    await this.#applyStagedTombstones({
      table: 'prerendered_html',
      tombstoneColumns: HTML_TOMBSTONE_COLUMNS,
      restamp: !opts?.monotonicGuard,
      monotonicGuard: opts?.monotonicGuard,
    });
  }

  // The second half of a swap: this batch's staged tombstones, applied to the
  // production rows they delete. A staged tombstone carries only its
  // `tombstoneColumns`, so it is an in-place UPDATE of the row rather than a
  // copy — the row keeps the rest of its content, hidden by `is_deleted`. A
  // tombstone is only staged for a row production holds, so there is always
  // one to update; if another pass removed it first, there is nothing to
  // delete. `restamp` gives the rows this commit's generation, as the live
  // rows the swap promotes take it; otherwise each keeps the generation it was
  // staged under, and `monotonicGuard` skips a row production already holds
  // at a newer one, matching the guard on the swap's upsert.
  async #applyStagedTombstones(args: {
    table: 'boxel_index' | 'prerendered_html';
    tombstoneColumns: string[];
    restamp: boolean;
    monotonicGuard?: boolean;
    // The URLs whose staged tombstones apply. Every URL of the pass when not
    // given.
    urls?: string[];
  }): Promise<void> {
    let assignments = args.tombstoneColumns.map((column) =>
      column === 'generation' && args.restamp
        ? ([
            'generation = CAST(',
            param(this.commitGeneration),
            'AS INTEGER)',
          ] as Expression)
        : [`${column} = p.${column}`],
    );
    await this.#query([
      `UPDATE ${args.table} AS t SET`,
      ...separatedByCommas(assignments),
      `FROM ${args.table}_pending AS p`,
      'WHERE',
      ...every([
        ['p.realm_url =', param(this.realmURL.href)],
        ['p.staging_id =', param(this.#stagingId)],
        ['p.is_deleted = TRUE'],
        this.#urlIn('p.url', args.urls ?? [...this.#invalidations]),
        ['t.realm_url = p.realm_url'],
        ['t.url = p.url'],
        ['t.type = p.type'],
        ...(args.monotonicGuard ? [['t.generation <= p.generation']] : []),
      ] as Expression[]),
    ] as Expression);
  }

  private async pruneObsoleteEntries() {
    // Delete every realm_meta row for this realm except the one this commit
    // just wrote. Cleaning by `!=` rather than `<` also sweeps rows numbered
    // above the current generation, which a realm whose generation counter
    // was ever reset can hold, and which would otherwise poison `_types`
    // reads when the SELECT picked the wrong one. The unique key on
    // (realm_url, generation) guarantees we never accidentally keep two
    // current rows.
    await this.#query([
      `DELETE FROM realm_meta`,
      'WHERE',
      ...every([
        ['generation !=', param(this.commitGeneration)],
        ['realm_url =', param(this.realmURL.href)],
      ]),
    ] as Expression);
  }

  // Records the committed state this pass starts from, and the provisional
  // generation it stages its rows under. The number the pass commits under is
  // allocated later, by `allocateCommitGeneration`.
  private async setNextGeneration() {
    let [row] = (await this.#query([
      'SELECT current_generation, loader_epoch FROM realm_generations WHERE realm_url =',
      param(this.realmURL.href),
    ])) as Pick<RealmGenerationsTable, 'current_generation' | 'loader_epoch'>[];
    this.#priorLoaderEpoch = row?.loader_epoch ?? '0';
    if (!row) {
      // A peer pass can commit the realm's first generation between the read
      // above and this insert, so an existing row is left exactly as it is.
      await this.#query([
        'INSERT INTO realm_generations (realm_url, current_generation, loader_epoch) VALUES',
        ...(addExplicitParens(
          separatedByCommas([
            [param(this.realmURL.href)],
            [param(0)],
            [param('0')],
          ]),
        ) as Expression),
        'ON CONFLICT ON CONSTRAINT realm_generations_pkey DO NOTHING',
      ] as Expression);
    }
    this.#baseGeneration = row ? Number(row.current_generation) : 0;
    this.#validatedGeneration = this.#baseGeneration;
    this.#provisionalGeneration = this.#baseGeneration + 1;
  }

  // Allocates the generation this pass commits under: one past the realm's
  // committed `current_generation`, read while holding the realm's commit
  // lock. The lock serializes commits, not passes — two passes of one realm
  // can run side by side, and whichever commits second reads the first's
  // generation here and takes the next one — so `current_generation` only
  // ever advances, in commit order.
  //
  // The lock is a transaction-scoped advisory lock in a key space of its own
  // rather than a row lock on `realm_generations`: a user's module save writes
  // that row to mint a loader epoch, and a row lock taken here would hold that
  // save until the whole swap commits. The generation it guards has no other
  // writer — the loader-epoch mint leaves `current_generation` alone — so a
  // plain read under the lock is exact. SQLite runs every transaction on one
  // connection, so there is nothing to lock there.
  //
  // Returns the time spent waiting for the lock.
  private async allocateCommitGeneration(): Promise<number> {
    let lockStart = Date.now();
    if (this.#dbAdapter.kind === 'pg') {
      await this.#query([
        'SELECT pg_advisory_xact_lock(hashtextextended(',
        param(`${INDEX_COMMIT_LOCK_NAMESPACE}${this.realmURL.href}`),
        ', 0))',
      ] as Expression);
    }
    let commitLockWaitMs = Date.now() - lockStart;
    let [row] = (await this.#query([
      'SELECT current_generation FROM realm_generations WHERE realm_url =',
      param(this.realmURL.href),
    ])) as Pick<RealmGenerationsTable, 'current_generation'>[];
    this.#commitGenerationInTransaction =
      (row ? Number(row.current_generation) : 0) + 1;
    return commitLockWaitMs;
  }

  private async tombstoneEntries(invalidations: string[]) {
    // insert tombstone into next version of the realm index. Stamp
    // the current `invalidationId` + `indexedAt` on every tombstone
    // so fan-out queries (`WHERE diagnostics->>'invalidationId'
    // = <id>`) also surface the delete rows for this pass — otherwise
    // tombstones would inherit a stale ID from a prior write or stay
    // NULL entirely, misattributing deletes in the grouping view.
    // No `writeSeq`: these land before the pass has visited anything, so
    // ordering them against the visit rows that overwrite them would say
    // nothing, and a URL the pass never visits (a deletion) is genuinely
    // absent from the visit order.
    //
    // Filter out URLs the previous attempt of this job already wrote
    // a real (non-tombstone) row for. Tombstoning would upsert over
    // that real content and erase the previous attempt's progress,
    // defeating the resume.
    let toTombstone = invalidations.filter(
      (url) => !this.#resumedRows.has(url),
    );
    // Read over every invalidated URL, not just the ones being tombstoned:
    // the pre-pass adoption chain is what a live query anchored on the type a
    // row is leaving needs to hear about, and a resumed row is skipped below
    // while still being promoted by this attempt — so the attempt that
    // broadcasts is not always the one that tombstoned it.
    let existingTypes = await this.existingIndexTypes(invalidations);
    for (let entries of existingTypes.values()) {
      for (let { cardTypes } of entries) {
        this.#recordTouchedTypes(cardTypes);
      }
    }
    // Every URL read above now has its prior chain in `#touchedTypes`,
    // including the ones production holds no row for — those have no prior
    // chain to leave. This is the read `typeSetIsComplete` asks about.
    for (let url of invalidations) {
      this.#preReadURLs.add(url);
    }
    if (toTombstone.length === 0) {
      return;
    }
    for (let [url, entries] of existingTypes) {
      if (this.#resumedRows.has(url)) {
        continue;
      }
      let liveTypes = entries
        .filter((entry) => !entry.isDeleted)
        .map((entry) => entry.type);
      if (liveTypes.length > 0) {
        this.#tombstonedLiveTypes.set(url, liveTypes);
      }
    }
    // A staged tombstone carries only these columns. The swap applies it to
    // the production row in place (`applyBatchUpdates`), so the rest of the
    // row — its document, deps and types — stays as production holds it,
    // hidden by `is_deleted`, which is what the last-known-good carry-forwards
    // read if the file comes back. `has_error` and `error_doc` are listed
    // with explicit false / null so the deletion clears any error state, both
    // on the production row and on a row this staging already holds for the
    // URL, whose other columns an ON CONFLICT upsert would otherwise keep.
    let columns = [
      'url',
      ...INDEX_TOMBSTONE_COLUMNS,
      'type',
      'realm_url',
      'job_id',
      'staging_id',
    ].map((c) => [c]);
    let tombstoneDiagnostics: Diagnostics = {
      invalidationId: this.#currentInvalidationId,
      passId: this.#passId,
      indexedAt: Date.now(),
      ...this.#validationRoundStamp(),
      ...this.#queueClaimStamp(),
    };
    // `diagnostics` is a jsonb column. This helper uses
    // `upsertMultipleRows` which passes each value through `param()`
    // as a raw `PgPrimitive`, so we pre-serialize the JSON here (the
    // regular `updateEntry` path reaches jsonb via `asExpressions`
    // with a `jsonFields` list, which does the same thing).
    let tombstoneDiagnosticsJson = JSON.stringify(tombstoneDiagnostics);
    let jobIdValue = this.jobInfo?.jobId ?? null;
    let rows = toTombstone.flatMap((id) => {
      let types = existingTypes.get(id);
      if (!types || types.length === 0) {
        return [];
      }
      return types.map(({ type }) =>
        [
          id,
          // The same file_alias form `updateEntry` writes, so a tombstone
          // doesn't swap the row's alias to a `.json`-suffixed variant that
          // alias-keyed lookups (`urlsMatchingSeed*`) miss.
          trimExecutableExtension(rri(id)).replace(/\.json$/, ''),
          this.#provisionalGeneration,
          true, // is_deleted
          false, // has_error — explicit clear so stale error state from
          // a prior pass does not survive the deletion
          null, // error_doc — same rationale
          tombstoneDiagnosticsJson,
          type,
          this.realmURL.href,
          jobIdValue,
          this.#stagingId,
        ].map((v) => [param(v)]),
      );
    });

    if (rows.length === 0) {
      return;
    }

    await this.#upsertWithinBindBudget(
      'boxel_index_pending',
      'boxel_index_pending_pkey',
      columns,
      rows,
    );

    // On the fused path this batch owns the prerendered_html channel too, so
    // the deletion must tombstone both. (A split-mode batch leaves the
    // channel to its spawned `prerender_html` job, whose
    // `seedPrerenderedHtmlInvalidations` tombstones it.)
    if (!this.#splitPrerenderHtml) {
      await this.tombstonePrerenderedHtmlEntries(toTombstone);
    }
  }

  // Tombstone the prerendered_html channel for the given URLs — the
  // `prerendered_html_pending` analog of `tombstoneEntries`, written by a
  // prerenderHtmlOnly batch's seeding and by a fused batch alongside its
  // boxel_index tombstones. Only URLs with existing prerendered_html rows
  // get one (there is no rendering to hide otherwise), and the tombstone
  // clears any prior render error / diagnostics. The visit loop's writes
  // overwrite survivors, so only genuinely deleted URLs stay tombstoned
  // through the swap.
  // One multi-row upsert binds `rows * columns` parameters, and every driver
  // caps what a single statement may carry — SQLite at ~999, Postgres at
  // 65,535. A realm-sized batch passes either ceiling, and the driver rejects
  // the whole statement, so the caller loses its entire pass rather than part
  // of it. Chunk against the same budget `#upsertIndexRows` uses.
  async #upsertWithinBindBudget(
    table: string,
    constraint: string,
    nameExpressions: string[][],
    valueExpressions: Expression[][],
  ): Promise<void> {
    let bindBudget = this.#dbAdapter.kind === 'sqlite' ? 900 : 60000;
    let rowsPerUpsert = Math.max(
      1,
      Math.floor(bindBudget / nameExpressions.length),
    );
    for (let i = 0; i < valueExpressions.length; i += rowsPerUpsert) {
      await this.#query([
        ...upsertMultipleRows(
          table,
          constraint,
          nameExpressions,
          valueExpressions.slice(i, i + rowsPerUpsert),
        ),
      ]);
    }
  }

  private async tombstonePrerenderedHtmlEntries(urls: string[]): Promise<void> {
    let existingTypes = await this.existingPrerenderedHtmlTypes(urls);
    for (let [url, entries] of existingTypes) {
      let liveTypes = entries
        .filter((entry) => !entry.isDeleted)
        .map((entry) => entry.type);
      if (liveTypes.length > 0) {
        this.#prerenderedHtmlTombstonedLiveTypes.set(url, liveTypes);
      }
    }
    // The HTML columns and the `captures` manifest are deliberately NOT
    // in this list: the swap applies the tombstone to the production row in
    // place (`promotePrerenderedHtmlPending`), so it leaves those artifacts
    // there (is_deleted hides them), matching how the HTML columns have
    // always behaved through delete/restore cycles.
    let columns = [
      'url',
      ...HTML_TOMBSTONE_COLUMNS,
      'type',
      'realm_url',
      'job_id',
      'staging_id',
    ].map((c) => [c]);
    let now = Date.now();
    let jobIdValue = this.jobInfo?.jobId ?? null;
    let rows = urls.flatMap((id) => {
      let types = existingTypes.get(id);
      if (!types || types.length === 0) {
        return [];
      }
      return types.map(({ type }) =>
        [
          id,
          // The same file_alias form the live prerendered_html writes use, so
          // alias-keyed consumers (e.g. the itemsThatReference deps scan) see
          // one alias per URL whether the row is live or tombstoned.
          trimExecutableExtension(rri(id)).replace(/\.json$/, ''),
          this.htmlRowGeneration(id, type),
          true, // is_deleted
          null, // error_doc — a tombstone clears any prior render error
          null, // diagnostics — likewise cleared; they described the render this tombstone hides
          now, // rendered_at
          type,
          this.realmURL.href,
          jobIdValue,
          this.#stagingId,
        ].map((v) => [param(v)]),
      );
    });
    if (rows.length === 0) {
      return;
    }
    await this.#upsertWithinBindBudget(
      'prerendered_html_pending',
      'prerendered_html_pending_pkey',
      columns,
      rows,
    );
  }

  // Each invalidated URL's rows as the production index still holds them:
  // the row type (`instance` / `file`) and whether it is already a tombstone,
  // plus `cardTypes` — the row's adoption chain, which is the pre-pass half of
  // `#touchedTypes`.
  private async existingIndexTypes(
    invalidations: string[],
  ): Promise<Map<string, ExistingIndexRowType[]>> {
    if (invalidations.length === 0) {
      return new Map();
    }
    let uniqueInvalidations = [...new Set(invalidations)];
    // One row per (url, type) — the table's primary key is
    // (url, realm_url, type) and the realm is pinned below. Each URL binds a
    // parameter, so a realm-sized list is read in chunks: one statement over
    // every URL of a large realm passes the driver's bind ceiling.
    let rows: Pick<BoxelIndexTable, 'url' | 'type' | 'is_deleted' | 'types'>[] =
      [];
    for (let offset = 0; offset < uniqueInvalidations.length; offset += 10000) {
      let chunk = uniqueInvalidations.slice(offset, offset + 10000);
      rows.push(
        ...((await this.#query([
          'SELECT url, type, is_deleted, types FROM boxel_index WHERE',
          ...every([
            ['realm_url =', param(this.realmURL.href)],
            [
              'url IN',
              ...addExplicitParens(
                separatedByCommas(chunk.map((id) => [param(id)])),
              ),
            ],
          ]),
        ] as Expression)) as Pick<
          BoxelIndexTable,
          'url' | 'type' | 'is_deleted' | 'types'
        >[]),
      );
    }
    let typesByUrl = new Map<string, ExistingIndexRowType[]>();
    for (let row of rows) {
      let entry = {
        type: row.type,
        isDeleted: Boolean(row.is_deleted),
        cardTypes: row.types,
      };
      let existing = typesByUrl.get(row.url);
      if (existing) {
        existing.push(entry);
      } else {
        typesByUrl.set(row.url, [entry]);
      }
    }
    return typesByUrl;
  }

  private async urlsMatchingSeedFromCurrentBatch(
    seedURL: URL,
  ): Promise<string[]> {
    let rows = (await this.#query([
      `SELECT DISTINCT url FROM boxel_index_pending WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['staging_id =', param(this.#stagingId)],
        any([
          ['url =', param(seedURL.href)],
          ['file_alias =', param(seedURL.href)],
        ]),
      ]),
    ] as Expression)) as Pick<BoxelIndexTable, 'url'>[];

    return rows.map(({ url }) => url);
  }

  private async urlsMatchingSeedFromProduction(
    seedURL: URL,
  ): Promise<string[]> {
    let rows = (await this.#query([
      `SELECT DISTINCT url FROM boxel_index WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        any([
          ['url =', param(seedURL.href)],
          ['file_alias =', param(seedURL.href)],
        ]),
      ]),
    ] as Expression)) as Pick<BoxelIndexTable, 'url'>[];

    return rows.map(({ url }) => url);
  }

  private async urlsMatchingSeed(seedURL: URL): Promise<string[]> {
    let currentBatchMatches =
      await this.urlsMatchingSeedFromCurrentBatch(seedURL);
    if (currentBatchMatches.length > 0) {
      return currentBatchMatches;
    }

    return await this.urlsMatchingSeedFromProduction(seedURL);
  }

  private async invalidationSeeds(url: URL): Promise<string[]> {
    let matchedURLs = await this.urlsMatchingSeed(url);
    return [...new Set([url.href, ...matchedURLs])];
  }

  // `invalidationSeeds` for every URL of a fan-out at once. A from-scratch
  // pass over an existing index, and a commit's validation round, fan out
  // from every changed file in one call, so asking per URL costs two
  // statements a file before the walk starts. On Postgres this asks the staged
  // rows and the committed ones once each, and keeps the per-URL rule: a URL
  // this batch has staged rows for matches those, and only a URL it hasn't
  // falls back to the committed rows. SQLite asks per URL.
  async #invalidationSeedsFor(urls: URL[]): Promise<string[][]> {
    if (this.#dbAdapter.kind !== 'pg' || urls.length <= 1) {
      return await Promise.all(
        urls.map(async (url) => await this.invalidationSeeds(url)),
      );
    }
    let hrefs = [...new Set(urls.map((url) => url.href))];
    let matching = async (
      table: 'boxel_index_pending' | 'boxel_index',
    ): Promise<Map<string, string[]>> => {
      let seeds: Expression = [
        '(SELECT jsonb_array_elements_text(CAST(',
        param(JSON.stringify(hrefs)),
        'AS jsonb)))',
      ];
      let rows = (await this.#query([
        `SELECT DISTINCT url, file_alias FROM ${table} WHERE realm_url =`,
        param(this.realmURL.href),
        ...(table === 'boxel_index_pending'
          ? ['AND staging_id =', param(this.#stagingId)]
          : []),
        'AND (url IN',
        ...seeds,
        'OR file_alias IN',
        ...seeds,
        ')',
      ] as Expression)) as Pick<BoxelIndexTable, 'url' | 'file_alias'>[];
      let bySeed = new Map<string, string[]>();
      let wanted = new Set(hrefs);
      for (let { url, file_alias } of rows) {
        for (let seed of new Set([url, file_alias])) {
          if (seed && wanted.has(seed)) {
            let matched = bySeed.get(seed) ?? [];
            matched.push(url);
            bySeed.set(seed, matched);
          }
        }
      }
      return bySeed;
    };
    let staged = await matching('boxel_index_pending');
    let committed = await matching('boxel_index');
    return urls.map((url) => [
      ...new Set([
        url.href,
        ...(staged.get(url.href) ?? committed.get(url.href) ?? []),
      ]),
    ]);
  }

  // With `leavesDependents`, a change whose dependents number more than its
  // `over` leaves them to the job its commit enqueues (see
  // `LeavesDependents`). A batch outside a queue job keeps them, since there
  // is no lane to enqueue into.
  async invalidate(
    urls: URL[],
    opts?: { leavesDependents?: LeavesDependents },
  ): Promise<void> {
    if (this.#prerenderHtmlOnly) {
      // The dependency fan-out already ran once in the spawning index pass
      // and is threaded in as `changes` — seed it, don't recompute it.
      throw new Error(
        `a prerenderHtmlOnly batch does not compute invalidations — use seedPrerenderedHtmlInvalidations`,
      );
    }
    await this.ready;
    // Drain anything still buffered under the OUTGOING correlation ID before
    // rotating it. `#prepareIndexRow` reads the ID at flush time, so a row
    // buffered before this call and flushed after it would be filed under the
    // new fan-out while carrying the old one's write sequence — attributed to
    // a change it had nothing to do with. A no-op on the production path,
    // where `invalidate()` runs once per batch before any visit.
    await this.flushWriteBuffer();
    // Mint a fresh correlation ID for this invalidation fan-out; every
    // subsequent `updateEntry` on this batch stamps it into the row's
    // `diagnostics` so operators can group the rows touched by
    // the same triggering change. The write sequence restarts with it — and
    // the positions rows have already taken are dropped — so `writeSeq` is
    // 0-based within each `invalidationId` rather than within the batch's
    // lifetime.
    this.#currentInvalidationId = uuidv4();
    this.#writeSeq = 0;
    this.#writePositions.clear();
    let leavesDependents =
      this.#dbAdapter.kind === 'pg' && this.jobInfo && this.jobInfo.jobId > 0
        ? opts?.leavesDependents
        : undefined;
    await this.#fanOut(urls, leavesDependents);
  }

  // The URLs a pass invalidating `urls` would visit, read from the index as
  // this batch sees it: its own staged rows, and the committed rows for
  // everything it has not staged. The same walk `invalidate()` runs for the
  // pass's index visit, but it stages nothing and stops at nothing this pass
  // already visits, so it answers what another pass over `urls` would do
  // rather than what it would add to this one.
  async reach(urls: URL[]): Promise<Set<string>> {
    await this.ready;
    let walk: FanOutWalk = {
      references: new Map(),
      followRenderEdges: !this.#splitPrerenderHtml,
      visited: new Set(),
      stopsAtPass: false,
    };
    let reached = new Set<string>();
    let aliases: string[] = [];
    for (let seedsOfURL of await this.#invalidationSeedsFor(urls)) {
      for (let seed of seedsOfURL) {
        reached.add(seed);
        let alias = trimExecutableExtension(rri(seed));
        if (alias) {
          aliases.push(alias);
        }
      }
    }
    for (let dependent of await this.#dependentsOf(aliases, walk)) {
      reached.add(dependent);
    }
    return reached;
  }

  // Adds `urls` to the pass as render-only dependents, with every renderer
  // that reaches them through render or index edges, leaving out what the
  // pass already visits. Their rows are stamped at commit and their HTML is
  // re-rendered; nothing is re-visited.
  async #addRenderOnly(urls: string[]): Promise<void> {
    let walk: FanOutWalk = {
      references: new Map(),
      followRenderEdges: true,
      visited: new Set(),
      stopsAtPass: true,
    };
    for (let renderer of [...urls, ...(await this.#dependentsOf(urls, walk))]) {
      if (!this.#invalidations.has(renderer)) {
        this.#renderOnlyInvalidations.add(renderer);
      }
    }
  }

  // Adds `urls` and everything that depends on them to the pass, tombstoning
  // each, and returns every URL the walk put in the index visit, including
  // any the pass already held. `invalidate()` runs it for the pass's
  // triggering change. A validation round runs it for the peer-committed URLs
  // the pass extends to, under the existing correlation id, because that
  // round continues the same pass. With `leavesDependents`, dependents past
  // its `over` are left out of the pass (see `#leftDependents`).
  async #fanOut(
    urls: URL[],
    leavesDependents?: LeavesDependents,
  ): Promise<Set<string>> {
    let start = Date.now();
    this.#perfLog.debug(
      `${jobIdentity} starting invalidation of ${urls.map((u) => u.href).join()}`,
    );
    // The index pass visits what the change reaches through index edges
    // alone. On the split path the full closure — index and render edges
    // together — is walked as well, and whatever it adds is left to the
    // `prerender_html` job. The fused path renders inline, so its visits must
    // cover every renderer: there the index walk follows both edge kinds and
    // there is no second walk. Both walks share one reference scan per path.
    let fanOut: FanOutWalk = {
      references: new Map(),
      followRenderEdges: !this.#splitPrerenderHtml,
      visited: new Set(),
      stopsAtPass: true,
    };
    let renderFanOut: FanOutWalk | undefined = this.#splitPrerenderHtml
      ? {
          references: fanOut.references,
          followRenderEdges: true,
          visited: new Set(),
          stopsAtPass: true,
        }
      : undefined;
    let invalidations = new Set<string>();
    let renderInvalidations = new Set<string>();
    let aliases: string[] = [];
    for (let seedsOfURL of await this.#invalidationSeedsFor(urls)) {
      for (let seed of seedsOfURL) {
        let alias = trimExecutableExtension(rri(seed));
        if (!this.nodeResolvedInvalidations.includes(alias)) {
          invalidations.add(seed);
        }
        if (alias) {
          aliases.push(alias);
        }
      }
    }
    let [indexDependents, renderDependents = []] = await this.#dependentsOfEach(
      aliases,
      renderFanOut ? [fanOut, renderFanOut] : [fanOut],
    );
    let dependents = indexDependents.filter((url) => !invalidations.has(url));
    if (leavesDependents && dependents.length > leavesDependents.over) {
      this.#leavesDependents = leavesDependents;
      this.#leftDependents = new Set(dependents);
    } else {
      for (let dependent of dependents) {
        // A validation round's walk can reach dependents this pass already
        // left; the pass its commit enqueues indexes those.
        if (!this.#leftDependents.has(dependent)) {
          invalidations.add(dependent);
        }
      }
    }
    for (let dependent of renderDependents) {
      renderInvalidations.add(dependent);
    }
    for (let url of renderInvalidations) {
      if (
        !invalidations.has(url) &&
        !this.#invalidations.has(url) &&
        !this.#leftDependents.has(url)
      ) {
        this.#renderOnlyInvalidations.add(url);
      }
    }
    for (let url of invalidations) {
      this.#renderOnlyInvalidations.delete(url);
    }

    if (invalidations.size === 0) {
      return invalidations;
    }

    let insertStart = Date.now();
    await this.tombstoneEntries([...invalidations]);

    this.#perfLog.debug(
      `${jobIdentity(this.jobInfo)} inserted invalidated rows for  ${urls.map((u) => u.href).join()} in ${
        Date.now() - insertStart
      } ms`,
    );

    this.#perfLog.debug(
      `${jobIdentity(this.jobInfo)} completed invalidation of ${urls.map((u) => u.href).join()} in ${Date.now() - start} ms (${invalidations.size} to visit, ${this.#renderOnlyInvalidations.size} render-only)`,
    );

    this.#invalidations = new Set([...this.#invalidations, ...invalidations]);
    return invalidations;
  }

  // Returns the minimum projection (url, type, deps) needed to order
  // invalidations by dependency. Server-side selection picks one row per
  // (url, type) with priority: this pass's staged non-deleted row >
  // production > this pass's staged tombstone, applied via a window function
  // over UNION ALL of both tables. Avoids the
  // double client-side merge and the dead-weight `error_doc` payload that
  // `getDependencyRows` carries for the error fan-out path.
  async getOrderingDependencyRows(
    urls: string[],
  ): Promise<Pick<DependencyIndexRow, 'url' | 'type' | 'deps'>[]> {
    await this.ready;
    if (urls.length === 0) {
      return [];
    }

    let uniqueUrls = [...new Set(urls)];
    // SQLite has a lower parameter limit than Postgres. Each batch binds
    // `realm_url` and the URL list once per source table, so the per-batch
    // param count is roughly 2 * (urlBatchSize + 1). Keep the per-call total
    // within safe bounds for both adapters.
    let urlBatchSize = this.#dbAdapter.kind === 'sqlite' ? 450 : 2500;
    let selected: Pick<DependencyIndexRow, 'url' | 'type' | 'deps'>[] = [];
    for (let i = 0; i < uniqueUrls.length; i += urlBatchSize) {
      let urlBatch = uniqueUrls.slice(i, i + urlBatchSize);
      let batchRows = await this.queryOrderingDependencyRows(urlBatch);
      selected.push(...batchRows);
    }
    return selected;
  }

  private async queryOrderingDependencyRows(
    urls: string[],
  ): Promise<Pick<DependencyIndexRow, 'url' | 'type' | 'deps'>[]> {
    if (urls.length === 0) {
      return [];
    }
    let rows = (await this.#query([
      'SELECT url, type, deps FROM (',
      'SELECT url, type, deps,',
      'ROW_NUMBER() OVER (PARTITION BY url, type ORDER BY source_priority) AS rn',
      'FROM (',
      'SELECT url, type, deps,',
      'CASE WHEN is_deleted THEN 2 ELSE 0 END AS source_priority',
      'FROM boxel_index_pending WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ['staging_id =', param(this.#stagingId)],
        [
          'url IN',
          ...addExplicitParens(
            separatedByCommas(urls.map((url) => [param(url)])),
          ),
        ],
        any([
          ['type =', param('instance')],
          ['type =', param('file')],
        ]),
      ]),
      'UNION ALL',
      'SELECT url, type, deps, 1 AS source_priority',
      'FROM boxel_index WHERE',
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        [
          'url IN',
          ...addExplicitParens(
            separatedByCommas(urls.map((url) => [param(url)])),
          ),
        ],
        any([
          ['type =', param('instance')],
          ['type =', param('file')],
        ]),
      ]),
      ') candidates',
      ') ranked',
      'WHERE rn = 1',
    ] as Expression)) as Pick<BoxelIndexTable, 'url' | 'type' | 'deps'>[];

    return rows.map((row) => ({
      url: row.url,
      type: row.type,
      deps: row.deps ?? null,
    }));
  }

  async getDependencyRows(urls: string[]): Promise<DependencyIndexRow[]> {
    await this.ready;
    if (urls.length === 0) {
      return [];
    }

    let uniqueUrls = [...new Set(urls)];
    // Dependency-error bookkeeping is the only mid-pass reader of this pass's
    // own writes. Flush the write-behind buffer when this query would touch a
    // still-buffered URL so the dependent sees the dependency's row. The check
    // matches on the same URL strings the SQL below binds into `url IN (...)`,
    // so it flushes exactly when the query could otherwise miss a held row —
    // and skips the flush (preserving batching) when it wouldn't.
    if (
      this.#writeBuffer.length > 0 &&
      uniqueUrls.some((url) => this.#writeBufferUrls.has(url))
    ) {
      await this.flushWriteBuffer();
    }
    // SQLite has a lower parameter limit than Postgres. Chunk URL lookups to
    // keep IN-clause parameter counts within safe bounds for both adapters.
    let urlBatchSize = this.#dbAdapter.kind === 'sqlite' ? 900 : 5000;
    let pendingRows: DependencyIndexRow[] = [];
    let productionRows: DependencyIndexRow[] = [];
    for (let i = 0; i < uniqueUrls.length; i += urlBatchSize) {
      let urlBatch = uniqueUrls.slice(i, i + urlBatchSize);
      let [pendingBatchRows, productionBatchRows] = await Promise.all([
        this.queryDependencyRows('boxel_index_pending', urlBatch),
        this.queryDependencyRows('boxel_index', urlBatch),
      ]);
      pendingRows.push(...pendingBatchRows);
      productionRows.push(...productionBatchRows);
    }

    let rowsByKey = new Map<
      string,
      {
        pending?: DependencyIndexRow;
        production?: DependencyIndexRow;
      }
    >();

    for (let row of pendingRows) {
      let key = `${row.url}|${row.type}`;
      let existing = rowsByKey.get(key) ?? {};
      existing.pending = row;
      rowsByKey.set(key, existing);
    }

    for (let row of productionRows) {
      let key = `${row.url}|${row.type}`;
      let existing = rowsByKey.get(key) ?? {};
      existing.production = row;
      rowsByKey.set(key, existing);
    }

    let selectedRows: DependencyIndexRow[] = [];
    for (let { pending, production } of rowsByKey.values()) {
      if (pending && !pending.isDeleted) {
        selectedRows.push(pending);
        continue;
      }
      if (pending?.isDeleted && production) {
        selectedRows.push(production);
        continue;
      }
      if (pending) {
        selectedRows.push(pending);
        continue;
      }
      if (production) {
        selectedRows.push(production);
      }
    }

    return selectedRows;
  }

  // `boxel_index_pending` is read only for this pass's own staged rows.
  private async queryDependencyRows(
    tableName: 'boxel_index' | 'boxel_index_pending',
    urls: string[],
  ): Promise<DependencyIndexRow[]> {
    if (urls.length === 0) {
      return [];
    }

    let rows = (await this.#query([
      `SELECT url, type, deps, has_error, is_deleted, error_doc FROM ${tableName} WHERE`,
      ...every([
        ['realm_url =', param(this.realmURL.href)],
        ...(tableName === 'boxel_index_pending'
          ? [['staging_id =', param(this.#stagingId)] as Expression]
          : []),
        [
          'url IN',
          ...addExplicitParens(
            separatedByCommas(urls.map((url) => [param(url)])),
          ),
        ],
        any([
          ['type =', param('instance')],
          ['type =', param('file')],
        ]),
      ]),
    ] as Expression)) as Pick<
      BoxelIndexTable,
      'url' | 'type' | 'deps' | 'has_error' | 'is_deleted' | 'error_doc'
    >[];

    return rows.map((row) => ({
      url: row.url,
      type: row.type,
      deps: row.deps ?? null,
      hasError: Boolean(row.has_error),
      isDeleted: Boolean(row.is_deleted),
      errorDoc: row.error_doc ?? null,
    }));
  }

  private async itemsThatReference(
    resolvedPath: string,
  ): Promise<ReferencingItem[]> {
    let start = Date.now();
    const pageSize = 1000;
    // Also search for the prefix form of the path (e.g. @cardstack/catalog/...)
    // since deps may be stored in prefix form for portability
    let unresolvedPath = this.unresolveURL(resolvedPath);
    let searchBothForms =
      unresolvedPath !== resolvedPath &&
      this.isRegisteredPrefix(unresolvedPath);
    type ScannedRow = Pick<BoxelIndexTable, 'url' | 'file_alias'> & {
      type: BoxelIndexTable['type'];
      index_edge?: boolean;
    };
    let depCondition = (column: 'deps' | 'relationship_deps'): Expression =>
      searchBothForms
        ? (any([
            [
              dbExpression({
                sqlite: `deps_array_element =`,
                pg: `i.${column} @>`,
              }),
              param({
                sqlite: resolvedPath,
                pg: `["${resolvedPath}"]`,
              }),
            ],
            [
              dbExpression({
                sqlite: `deps_array_element =`,
                pg: `i.${column} @>`,
              }),
              param({
                sqlite: unresolvedPath,
                pg: `["${unresolvedPath}"]`,
              }),
            ],
          ]) as Expression)
        : ([
            dbExpression({
              sqlite: `deps_array_element =`,
              pg: `i.${column} @>`,
            }),
            param({ sqlite: resolvedPath, pg: `["${resolvedPath}"]` }),
          ] as Expression);
    // `withLinks` (Postgres only) matches `deps` or `relationship_deps` in one
    // query, and says per row whether `deps` matched, so a row found only
    // through its links is a render edge.
    let scanTable = async (
      tableName: 'boxel_index_pending' | 'prerendered_html' | 'boxel_index',
      {
        column = 'deps',
        withLinks = false,
      }: { column?: 'deps' | 'relationship_deps'; withLinks?: boolean } = {},
    ) => {
      let results: ScannedRow[] = [];
      let rows: ScannedRow[] = [];
      let pageNumber = 0;
      do {
        // SQLite does not support cursors when used in the worker thread since
        // the API for using cursors cannot be serialized over the postMessage
        // boundary. so we use a handcrafted paging approach
        rows = (await this.#query([
          ...(withLinks
            ? ([
                'SELECT i.url, i.file_alias, i.type, (',
                ...depCondition('deps'),
                ') AS index_edge',
              ] as Expression)
            : ['SELECT i.url, i.file_alias, i.type']),
          `FROM ${tableName} as i`,
          dbExpression({
            sqlite: `CROSS JOIN LATERAL jsonb_array_elements_text(i.${column}) as deps_array_element`,
          }),
          'WHERE',
          ...every([
            withLinks
              ? (any([
                  depCondition('deps'),
                  depCondition('relationship_deps'),
                ]) as Expression)
              : depCondition(column),
            // probably need to reevaluate this condition when we get to cross
            // realm invalidation
            [`i.realm_url =`, param(this.realmURL.href)],
            ...(tableName === 'boxel_index_pending'
              ? [['i.staging_id =', param(this.#stagingId)] as Expression]
              : []),
            // A promoted tombstone is a deleted file — it has nothing to
            // re-render, and pulling it into the fan-out would visit a path
            // with no backing file. The pending and prerendered scans can
            // carry tombstones too — the pending scan only this pass's own,
            // for URLs already in its invalidation set — and the visit's
            // skip logic handles them, so only the production scan filters.
            ...(tableName === 'boxel_index'
              ? [
                  any([
                    ['i.is_deleted = false'],
                    ['i.is_deleted IS NULL'],
                  ]) as Expression,
                ]
              : []),
          ]),
          // Pages are only disjoint over a stable order. Without one the
          // database may hand back overlapping pages, and the dependents a
          // reference with more than one page of them misses go stale.
          'ORDER BY i.url, i.type',
          `LIMIT ${pageSize} OFFSET ${pageNumber * pageSize}`,
        ] as Expression)) as ScannedRow[];
        results.push(...rows);
        pageNumber++;
      } while (rows.length === pageSize);
      return { results, pageNumber };
    };
    // The reference graph spans both channels: `boxel_index.deps` carries
    // the index visit's edges (the search-doc walk), while
    // `prerendered_html.deps` carries edges only the format renders discover
    // — a rendered non-searchable link, the scoped-CSS artifacts of linked
    // instances. Both edge sets must feed the fan-out or a change to a
    // render-only dependency would never re-render its consumers. Each item
    // says which kind of edge found it, so the caller can keep render-only
    // consumers out of the index visit (see `calculateInvalidations`).
    //
    // This pass's own staged rows in `boxel_index_pending` are scanned as
    // well, so an edge the pass has written but not yet committed still
    // fans out. A peer pass's staged rows are not: until that pass commits,
    // its edges are not part of the index this pass is working from. Rows
    // present in both tables collapse in the (url, type) dedup below.
    //
    // On the split path a card's links are a render edge before its HTML
    // exists too. A card+json GET assembles `included` from the card's links,
    // so the served document depends on each of them, but a link the index
    // visit did not read is in neither `deps` nor, until the card's
    // `prerender_html` job runs, `prerendered_html.deps`. The index row
    // records every link in `relationship_deps`, and the production scan
    // reads it. The pending scan need not: every row this pass staged is
    // already in its invalidation set, so a link edge from one adds nothing.
    // The fused path renders the HTML in the same pass, so its
    // `prerendered_html.deps` has no such window.
    let linkEdges = this.#splitPrerenderHtml;
    let combined = linkEdges && this.#dbAdapter.kind === 'pg';
    let [pendingScan, prerenderedScan, productionScan, productionLinkScan] =
      await Promise.all([
        scanTable('boxel_index_pending'),
        scanTable('prerendered_html'),
        scanTable('boxel_index', { withLinks: combined }),
        linkEdges && !combined
          ? scanTable('boxel_index', { column: 'relationship_deps' })
          : { results: [] as ScannedRow[], pageNumber: 0 },
      ]);
    let productionIndexRows = productionScan.results.filter(
      (row) => !combined || row.index_edge,
    );
    let productionLinkRows = combined
      ? productionScan.results.filter((row) => !row.index_edge)
      : productionLinkScan.results;
    let seen = new Set<string>();
    let results: ReferencingItem[] = [];
    for (let [rows, renderEdge] of [
      [pendingScan.results, false],
      [productionIndexRows, false],
      [prerenderedScan.results, true],
      [productionLinkRows, true],
    ] as const) {
      for (let { url, file_alias, type } of rows) {
        let key = `${url}|${type}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        results.push({ url, alias: file_alias, type, renderEdge });
      }
    }
    this.#perfLog.debug(
      `${jobIdentity(this.jobInfo)} time to determine items that reference ${resolvedPath} ${
        Date.now() - start
      } ms (page count=${
        pendingScan.pageNumber +
        prerenderedScan.pageNumber +
        productionScan.pageNumber +
        productionLinkScan.pageNumber
      })`,
    );
    return results;
  }

  // The dependents of `resolvedPath`, transitively, along the edges `walk`
  // follows. With `followRenderEdges` off, the walk stays on index edges: a
  // consumer found only through `prerendered_html.deps` is neither returned
  // nor recursed through, because nothing its index visit reads came from
  // the change. The reference scans are memoized on `walk.references`, which
  // the index walk and the full walk share.
  private async calculateInvalidations(
    resolvedPath: string,
    walk: FanOutWalk,
  ): Promise<string[]> {
    if (
      walk.visited.has(resolvedPath) ||
      (walk.stopsAtPass &&
        this.nodeResolvedInvalidations.includes(rri(resolvedPath)))
    ) {
      return [];
    }
    walk.visited.add(resolvedPath);
    let scan = walk.references.get(resolvedPath);
    if (!scan) {
      scan = this.itemsThatReference(resolvedPath);
      walk.references.set(resolvedPath, scan);
    }
    let items = (await scan).filter(
      ({ renderEdge }) => walk.followRenderEdges || !renderEdge,
    );
    let invalidations = items.map(({ url }) => url);
    let aliases = items.map(({ alias, type, url }) =>
      this.invalidationTraversalAlias({ alias, type, url }),
    );
    let results = [
      ...invalidations,
      ...flatten(
        await Promise.all(
          aliases
            .filter((a): a is string => Boolean(a))
            .map((a) => this.calculateInvalidations(a, walk)),
        ),
      ),
    ];
    return [...new Set(results)];
  }

  // The union of `calculateInvalidations` over `seeds`. On Postgres the whole
  // closure is one recursive query, so a change that reaches N cards costs
  // one statement per walk rather than three or four per card, and the
  // worker holds only the dependents' URLs rather than every node's scan.
  async #dependentsOf(seeds: string[], walk: FanOutWalk): Promise<string[]> {
    let [dependents] = await this.#dependentsOfEach(seeds, [walk]);
    return dependents;
  }

  // `#dependentsOf` for each of `walks`, from the same seeds. A realm with a
  // registered prefix answers them all from one read of its edges, which is
  // most of what its walk costs (see `#walkRealmEdgesInOneQuery`).
  async #dependentsOfEach(
    seeds: string[],
    walks: FanOutWalk[],
  ): Promise<string[][]> {
    if (seeds.length === 0) {
      return walks.map(() => []);
    }
    if (
      this.#dbAdapter.kind === 'pg' &&
      this.#prefixSpelling(this.realmURL.href) !== null &&
      walks.every(({ stopsAtPass }) => stopsAtPass === walks[0].stopsAtPass)
    ) {
      return await this.#walkRealmEdgesInOneQuery(
        seeds,
        walks.map(({ followRenderEdges }) => followRenderEdges),
        walks[0].stopsAtPass ? this.nodeResolvedInvalidations : [],
      );
    }
    let results: string[][] = [];
    for (let walk of walks) {
      results.push(await this.#walkOne(seeds, walk));
    }
    return results;
  }

  async #walkOne(seeds: string[], walk: FanOutWalk): Promise<string[]> {
    if (this.#dbAdapter.kind === 'pg') {
      let walked = await this.#walkDependentsInOneQuery(
        seeds,
        walk.followRenderEdges,
        walk.stopsAtPass ? this.nodeResolvedInvalidations : [],
      );
      if (walked) {
        return walked;
      }
    }
    let results = new Set<string>();
    for (let seed of seeds) {
      for (let dependent of await this.calculateInvalidations(seed, walk)) {
        results.add(dependent);
      }
    }
    return [...results];
  }

  // The second spelling a dependency on `path` may be stored under: its
  // registered-prefix form, the form `unresolveURLs` writes into `deps`.
  #prefixSpelling(path: string): string | null {
    let unresolved = this.unresolveURL(path);
    return unresolved !== path && this.isRegisteredPrefix(unresolved)
      ? unresolved
      : null;
  }

  // The same walk as `calculateInvalidations`, edge for edge, as one
  // recursive query. A dependency may be stored under a second spelling, its
  // registered-prefix form, and only the virtual network may produce one
  // (ADR 002 §1.2), so the query can't spell a node it reaches itself. Each
  // seed carries the spelling the virtual network gives it. Every other node
  // is a row of this realm, so the query runs only for a realm with no
  // registered prefix, where those rows have no second spelling (a realm with
  // one takes `#walkRealmEdgesInOneQuery`); a node the
  // virtual network spells all the same (a URL mapping) is caught afterwards.
  // Either way it answers `undefined`, and the caller walks node by node.
  async #walkDependentsInOneQuery(
    seeds: string[],
    followRenderEdges: boolean,
    // Nodes the walk does not cross (see `FanOutWalk.stopsAtPass`).
    stopAt: string[],
  ): Promise<string[] | undefined> {
    let realm = this.realmURL.href;
    if (this.#prefixSpelling(realm) !== null) {
      return undefined;
    }
    let edgeCondition = (column: 'deps' | 'relationship_deps'): Expression => [
      `(i.${column} @> jsonb_build_array(w.node) OR (w.spelling IS NOT NULL AND i.${column} @> jsonb_build_array(w.spelling)))`,
    ];
    // The containment test sits alone in a fenced subquery (`OFFSET 0` keeps
    // the realm test from being pushed into it), so the only index that can
    // serve it is the GIN on the column. Given the realm test as well, the
    // planner reaches for the realm's btree and filters every row of the
    // realm on each probe, which makes a wide walk quadratic.
    let containing = (
      table: 'boxel_index' | 'prerendered_html',
      column: 'deps' | 'relationship_deps',
    ): Expression => [
      `SELECT i.url, i.file_alias, i.type FROM (SELECT i.url, i.file_alias, i.type, i.realm_url, i.is_deleted FROM ${table} i WHERE`,
      ...edgeCondition(column),
      'OFFSET 0) i WHERE i.realm_url =',
      param(realm),
      ...(table === 'boxel_index'
        ? ['AND (i.is_deleted = false OR i.is_deleted IS NULL)']
        : []),
    ];
    let sources: Expression[] = [
      [
        'SELECT i.url, i.file_alias, i.type FROM boxel_index_pending i WHERE i.realm_url =',
        param(realm),
        'AND i.staging_id =',
        param(this.#stagingId),
        'AND',
        ...edgeCondition('deps'),
      ],
      containing('boxel_index', 'deps'),
    ];
    if (followRenderEdges) {
      sources.push(containing('prerendered_html', 'deps'));
      if (this.#splitPrerenderHtml) {
        sources.push(containing('boxel_index', 'relationship_deps'));
      }
    }
    let nextNode = nextNodeSQL('e');
    // The walk's rows are (node, spelling, url): the node to recurse through,
    // its second spelling, and the dependent that led to it. UNION drops a
    // row the walk has already produced, which ends it on a cycle.
    let rows = (await this.#query([
      'WITH RECURSIVE resolved AS (SELECT CAST(',
      param(JSON.stringify(stopAt)),
      'AS jsonb) AS nodes),',
      'walk(node, spelling, url) AS (',
      'SELECT s->>0, s->>1, NULL::text FROM jsonb_array_elements(CAST(',
      param(
        JSON.stringify(seeds.map((seed) => [seed, this.#prefixSpelling(seed)])),
      ),
      'AS jsonb)) s',
      'UNION',
      'SELECT n.node, NULL::text, e.url',
      'FROM walk w CROSS JOIN resolved CROSS JOIN LATERAL (',
      ...sources.flatMap((source, index) =>
        index === 0 ? source : ['UNION ALL', ...source],
      ),
      `) e CROSS JOIN LATERAL (SELECT ${nextNode} AS node) n`,
      'WHERE NOT (resolved.nodes ? w.node)',
      ') SELECT DISTINCT node, url FROM walk WHERE url IS NOT NULL',
    ] as Expression)) as { node: string; url: string }[];
    let urls = new Set<string>();
    for (let { node, url } of rows) {
      if (this.#prefixSpelling(node) !== null) {
        return undefined;
      }
      urls.add(url);
    }
    return [...urls];
  }

  // The same walk as `calculateInvalidations`, for a realm with a registered
  // prefix, as one recursive query over the realm's own dependency edges. It
  // answers several walks from the same seeds at once, one closure per entry
  // of `followRenderEdges`, in the order given.
  //
  // Such a realm's dependencies are stored in prefix form, and every realm
  // that uses one of its modules or cards names it in that same form. A GIN
  // probe for a prefix-form dependency therefore fetches the matching rows of
  // every realm, and rechecks each by reading its `deps`, only to discard all
  // but this realm's. The walk instead reads the realm's own rows once,
  // unnests their dependencies, and follows the edges in the database. That
  // read is most of what the walk costs, so walks answered together share it.
  //
  // Why the walk needs the virtual network at all: the two ends of an edge are
  // stored in different forms. A row's `deps` hold identifiers, written in
  // RRI form, so a dependency on a module of this realm reads
  // `@scope/realm/module`. A row's own keys, `url` and `file_alias`, are
  // served URLs (ADR 002 §1.1 lists index-row keys as URLs, not identifiers).
  // Each step of the walk takes a row it reached and looks for the rows whose
  // `deps` name it, so it has to turn that row's URL into the RRI its
  // dependents stored. A realm with no prefix has no second form, which is
  // why the probe walk needs none of this. Rows carry no RRI column to join
  // on, and a dependency may also be stored under the URL, so a node matches
  // either spelling, as in the probe walk.
  //
  // Only the virtual network may convert between the forms (ADR 002 §1.2),
  // and it can't run inside SQL, so the conversion happens before the query:
  // the realm's nodes are read first, the virtual network spells each one,
  // and each node's URL and prefix form are bound as `spellings`, keyed to
  // the node. The query then only looks up strings. An edge is a dependency
  // that is one of those spellings, recorded against its node.
  async #walkRealmEdgesInOneQuery(
    seeds: string[],
    followRenderEdges: boolean[],
    // Nodes the walk does not cross (see `FanOutWalk.stopsAtPass`).
    stopAt: string[],
  ): Promise<string[][]> {
    let realm = this.realmURL.href;
    let notDeleted = 'AND (i.is_deleted = false OR i.is_deleted IS NULL)';
    // The rows a dependent can be found in, and whether a row found there is
    // a render edge: one found through `prerendered_html.deps`, or on the
    // split path through `boxel_index.relationship_deps` (see
    // `itemsThatReference`).
    let sources: Expression[] = [
      [
        'SELECT i.url, i.file_alias, i.type, i.deps AS deps, false AS render FROM boxel_index_pending i WHERE i.realm_url =',
        param(realm),
        'AND i.staging_id =',
        param(this.#stagingId),
      ],
      [
        'SELECT i.url, i.file_alias, i.type, i.deps, false FROM boxel_index i WHERE i.realm_url =',
        param(realm),
        notDeleted,
      ],
    ];
    if (followRenderEdges.some(Boolean)) {
      sources.push([
        'SELECT i.url, i.file_alias, i.type, i.deps, true FROM prerendered_html i WHERE i.realm_url =',
        param(realm),
      ]);
      if (this.#splitPrerenderHtml) {
        sources.push([
          'SELECT i.url, i.file_alias, i.type, i.relationship_deps, true FROM boxel_index i WHERE i.realm_url =',
          param(realm),
          notDeleted,
        ]);
      }
    }
    let union = (): Expression =>
      sources.flatMap((source, index) =>
        index === 0 ? source : ['UNION ALL', ...source],
      );
    let nodes = (await this.#query([
      `SELECT DISTINCT ${nextNodeSQL('e')} AS node FROM (`,
      ...union(),
      ') e',
    ] as Expression)) as { node: string }[];
    // Each spelling a dependency on a node may be stored under, keyed to the
    // node: its URL, and its prefix form when it has one.
    let spellings: Record<string, string> = {};
    for (let node of new Set([...seeds, ...nodes.map(({ node }) => node)])) {
      spellings[node] = node;
      let prefixForm = this.#prefixSpelling(node);
      if (prefixForm !== null) {
        spellings[prefixForm] = node;
      }
    }
    // `edges` holds (dep, url, node, render): the node a dependency names,
    // the row that depends on it, the node that row is recursed through, and
    // whether the edge is a render edge. Each walk's rows are (node, url) as
    // in the probe walk, and UNION drops a row the walk has already produced,
    // which ends it on a cycle.
    let walks = followRenderEdges.map(
      (followsRender, index): Expression => [
        `walk${index}(node, url) AS (`,
        'SELECT s, NULL::text FROM jsonb_array_elements_text(CAST(',
        param(JSON.stringify(seeds)),
        'AS jsonb)) s',
        'UNION',
        `SELECT e.node, e.url FROM walk${index} w CROSS JOIN resolved JOIN edges e ON e.dep = w.node`,
        'WHERE NOT (resolved.nodes ? w.node)',
        ...(followsRender ? [] : ['AND NOT e.render']),
        ')',
      ],
    );
    let rows = (await this.#query([
      'WITH RECURSIVE resolved AS (SELECT CAST(',
      param(JSON.stringify(stopAt)),
      'AS jsonb) AS nodes),',
      'spellings AS (SELECT CAST(',
      param(JSON.stringify(spellings)),
      'AS jsonb) AS forms),',
      // A key lookup per dependency rather than a join: the realm's unnested
      // dependencies outnumber its spellings by hundreds to one, and a join
      // the planner hashes on the dependencies side spills to disk.
      'edges AS MATERIALIZED (SELECT sp.forms ->> d.dep AS dep, e.url,',
      nextNodeSQL('e'),
      'AS node, e.render FROM (',
      ...union(),
      ') e CROSS JOIN spellings sp CROSS JOIN LATERAL jsonb_array_elements_text(e.deps) d(dep)',
      'WHERE sp.forms ? d.dep),',
      ...walks.flatMap((walk, index) => (index === 0 ? walk : [',', ...walk])),
      ...followRenderEdges.flatMap((_, index) => [
        ...(index === 0 ? [] : ['UNION ALL']),
        `SELECT DISTINCT ${index} AS walk, url FROM walk${index} WHERE url IS NOT NULL`,
      ]),
    ] as Expression)) as { walk: number; url: string }[];
    let results = followRenderEdges.map(() => new Set<string>());
    for (let { walk, url } of rows) {
      results[Number(walk)].add(url);
    }
    return results.map((urls) => [...urls]);
  }

  private invalidationTraversalAlias({
    alias,
    type,
    url,
  }: {
    alias: string | null;
    type: BoxelIndexTable['type'];
    url: string;
  }): string {
    if (type === 'instance') {
      // for instances we expect that deps include concrete .json URLs
      return url;
    }
    if (hasExecutableExtension(url) && alias) {
      // executable file invalidation needs node-style alias traversal
      return alias;
    }
    // non-executable files should recurse by concrete URL
    return url;
  }

  // The diagnostics of the row's current production row, errored or not, and
  // when it was written: the run of transient failures a new one may extend is
  // on it either way, and the write time says whether the new one is that
  // run's due retry.
  async #priorTransientAttempt(
    url: URL,
    type: BoxelIndexTable['type'],
  ): Promise<PriorTransientAttempt | undefined> {
    let [row] = (await this.#query([
      'SELECT url, diagnostics, indexed_at FROM boxel_index WHERE',
      ...every([
        any([
          ['url =', param(url.href)],
          ['file_alias =', param(url.href)],
        ]),
        ['type =', param(type)],
      ]),
    ] as Expression)) as {
      url: string;
      diagnostics: Diagnostics | null;
      indexed_at: number | string | null;
    }[];
    return row
      ? {
          url: row.url,
          type,
          diagnostics: row.diagnostics ?? null,
          attemptedAt: row.indexed_at,
        }
      : undefined;
  }

  // The run of transient failures a new failed attempt at `prior` would
  // extend, as the reconcile sweep counts it: the run its writer recorded plus
  // the sweep's retries that died without writing it
  // (`unwrittenTransientAttempts`), last attempted at the latest of them.
  // Without the count a retry that dies and one that fails alternately would
  // each be forgotten at the next write, and the row would get more attempts
  // than the cap allows. The dead retries are read from the jobs table, so only
  // on Postgres and only for a run within the cap, the one a retry continues.
  async #priorTransientRun(
    table: 'boxel_index' | 'prerendered_html',
    prior: PriorTransientAttempt | undefined,
  ): Promise<TransientRun | undefined> {
    let failedRenders = Number(
      prior?.diagnostics?.transientRenderFailureRenders,
    );
    let attemptedAt = Number(prior?.attemptedAt);
    if (
      !prior ||
      !Number.isFinite(failedRenders) ||
      !Number.isFinite(attemptedAt)
    ) {
      return undefined;
    }
    if (
      this.#dbAdapter.kind === 'pg' &&
      prior.diagnostics?.transientRenderFailureJobId != null &&
      failedRenders >= 1 &&
      failedRenders <= TRANSIENT_RENDER_FAILURE_RETRY_CAP
    ) {
      let unwritten = await unwrittenTransientAttempts(this.#dbAdapter, {
        table,
        realmURL: this.realmURL.href,
        url: prior.url,
        type: prior.type,
      });
      failedRenders += unwritten.attempts;
      attemptedAt = Math.max(attemptedAt, unwritten.lastFinishedAt ?? 0);
    }
    return { failedRenders, attemptedAt };
  }

  // The render that used up a row's transient-failure retries: say so where
  // an operator reads, once, as the row goes stale. `_indexing-errors` keeps
  // listing it afterwards.
  #noteTransientRetriesExhausted(url: URL, diagnostics: Diagnostics) {
    if (
      diagnostics.transientRenderFailureRenders ===
      TRANSIENT_RENDER_FAILURE_RETRY_CAP + 1
    ) {
      this.#log.warn(
        `${jobIdentity(this.jobInfo)} ${url.href} failed to render transiently ${diagnostics.transientRenderFailureRenders} times in a row (${diagnostics.transientRenderError?.message ?? 'no message'}); its retries are exhausted, so it keeps its last good content and is listed by _indexing-errors as transient-render-retries-exhausted`,
      );
    }
  }

  private normalizeErrorDoc(
    error: SerializedError,
    entryURL: URL,
  ): SerializedError {
    let deps = error.deps
      ? [
          ...new Set(
            error.deps.map((dep) => this.normalizeDependency(dep, entryURL)),
          ),
        ]
      : undefined;
    // Clamp before persistence so a runaway `additionalErrors` tree
    // (or an oversized stack/message) can't trip Postgres's 256 MiB
    // jsonb-array container limit on upsert.
    return clampSerializedError({
      ...error,
      id: error.id ?? entryURL.href,
      ...(deps ? { deps } : {}),
    });
  }

  private normalizeDependency(dep: string, entryURL: URL): string {
    // A specifier that is neither URL-like nor a registered prefix (an npm
    // package, or a prefix this process has no mapping for) names nothing
    // relative to the entry, so it is kept as it was recorded rather than
    // joined onto the entry's URL.
    if (!isUrlLike(dep) && !this.virtualNetwork.isRegisteredPrefix(dep)) {
      return dep;
    }
    return normalizeDependencyForLookup(dep, entryURL, this.virtualNetwork);
  }

  // Rewrite inline scoped-CSS deps (the `glimmer-scoped-css` form that
  // base64-embeds the entire stylesheet in the URL) to their hashed form,
  // interning the CSS bytes into the content-addressed `scoped_css` table.
  // The stylesheet text was by far the largest share of `deps` storage; the
  // hashed form keeps the dependency identity (and the realm's ability to
  // serve the stylesheet — by hash lookup) without carrying the bytes in
  // every referencing row. Non-scoped-CSS deps, already-hashed deps, and
  // unparseable entries pass through verbatim.
  private async internScopedCSSDeps(deps: string[]): Promise<string[]> {
    let toInsert: { hash: string; css: string }[] = [];
    let rewritten = deps.map((dep) => {
      if (
        typeof dep !== 'string' ||
        !isScopedCSSRequest(dep) ||
        isHashedScopedCSSRequest(dep)
      ) {
        return dep;
      }
      let hashed = this.#hashedScopedCSSDeps.get(dep);
      if (hashed !== undefined) {
        return hashed;
      }
      let parsed: ReturnType<typeof parseScopedCSSRequest>;
      try {
        parsed = parseScopedCSSRequest(dep);
      } catch (_err) {
        return dep;
      }
      if (parsed.form !== 'inline') {
        return dep;
      }
      let hash = md5(parsed.css);
      if (!this.#internedScopedCSSHashes.has(hash)) {
        this.#internedScopedCSSHashes.add(hash);
        toInsert.push({ hash, css: parsed.css });
      }
      hashed = encodeHashedScopedCSSRequest(parsed.fromFile, hash);
      this.#hashedScopedCSSDeps.set(dep, hashed);
      return hashed;
    });
    // Modest chunks: each value carries a whole stylesheet, and a from-scratch
    // pass interns at most one row per distinct stylesheet in the realm.
    // The upsert refreshing `last_interned_at` on conflict is load-bearing:
    // the scheduled GC's grace window (see `sweepUnreferencedScopedCSS`)
    // relies on every intern — including one whose bytes were already
    // stored — marking the row recently touched, so a pass that re-interns a
    // currently-unreferenced row protects it until the pass promotes.
    const rowsPerUpsert = 20;
    for (let i = 0; i < toInsert.length; i += rowsPerUpsert) {
      let slice = toInsert.slice(i, i + rowsPerUpsert);
      let expressions = slice.map(({ hash, css }) =>
        asExpressions({
          realm_url: this.realmURL.href,
          hash,
          css,
          last_interned_at: Date.now(),
        }),
      );
      await this.#query([
        ...upsertMultipleRows(
          'scoped_css',
          'scoped_css_pkey',
          expressions[0].nameExpressions,
          expressions.map((e) => e.valueExpressions),
        ),
      ]);
    }
    return rewritten;
  }
}

// Whether the host routes a commit stores differ from the routes the realm
// stored before it. The stored tree has been through JSON, which drops what
// is undefined and may give an object's keys in another order, so the new
// tree goes through JSON too and the two are compared by value. A realm that
// stored no tree counts as one with no routes.
function hostRoutesChanged(
  stored: StoredHostRoutes | undefined,
  committed: StoredHostRoutes | undefined,
): boolean {
  let routes = (tree: StoredHostRoutes | undefined) =>
    JSON.parse(JSON.stringify(tree?.routes ?? []));
  return !isEqual(routes(stored), routes(committed));
}

// The largest of `columns`, a NULL counting as 0, in the adapter's spelling.
function dbGreatest(kind: DBAdapter['kind'], columns: string[]): string {
  let values = columns.map((column) => `COALESCE(${column}, 0)`).join(', ');
  return kind === 'pg' ? `GREATEST(${values})` : `max(${values})`;
}

// A numeric field of a JSON column, in the adapter's spelling.
function dbJsonNumber(
  kind: DBAdapter['kind'],
  column: string,
  field: string,
): string {
  return kind === 'pg'
    ? `(${column}->>'${field}')::bigint`
    : `json_extract(${column}, '$.${field}')`;
}

function baseTypeFromError(entry: {
  type: 'instance-error' | 'file-error';
}): Extract<BoxelIndexTable['type'], 'instance' | 'file'> {
  switch (entry.type) {
    case 'instance-error':
      return 'instance';
    case 'file-error':
      return 'file';
  }
}

// The `boxel_index` row type an entry lands under — the pkey is
// (url, realm_url, type), so this keys the flush dedup that keeps a single
// multi-row upsert from touching one conflict target twice.
// The `prerendered_html` row an entry writes to, error entries folded onto
// the row they preserve — the render channel's `rowType`.
function indexGenerationKey(url: string, type: string): string {
  return `${type} ${url}`;
}

function prerenderedRowType(
  entry: PrerenderedHtmlEntry | PrerenderedHtmlErrorEntry,
): BoxelIndexTable['type'] {
  switch (entry.type) {
    case 'instance-error':
      return 'instance';
    case 'file-error':
      return 'file';
    default:
      return entry.type;
  }
}

function rowType(entry: SearchIndexEntry): BoxelIndexTable['type'] {
  return isErrorEntry(entry) ? baseTypeFromError(entry) : entry.type;
}

// Roughly how many bytes a row serializes to, measured without serializing
// it: every string's length plus every key's, and a flat few bytes for any
// other value. Strings are what make a row large (a file's extracted text,
// rendered HTML), so this tracks a row's real size closely enough to bound
// the write buffer and its flush by. Each object is counted once.
function approximateSize(row: unknown): number {
  let size = 0;
  let seen = new WeakSet<object>();
  let pending: unknown[] = [row];
  while (pending.length > 0) {
    let value = pending.pop();
    if (typeof value === 'string') {
      size += value.length;
    } else if (value === null || typeof value !== 'object') {
      size += 8;
    } else if (!seen.has(value)) {
      seen.add(value);
      if (Array.isArray(value) || value instanceof Set) {
        for (let item of value) {
          pending.push(item);
        }
      } else {
        for (let [key, item] of Object.entries(value)) {
          size += key.length;
          pending.push(item);
        }
      }
    }
  }
  return size;
}

// A `boxel_index_pending` row payload built but not yet upserted, plus the
// paired `prerendered_html` entry the fused path writes for it.
interface PreparedIndexRow {
  preparedEntry: Record<string, unknown>;
  htmlEntry: PrerenderedHtmlEntry | PrerenderedHtmlErrorEntry;
}

// Return a copy of `obj` with its keys in `keys` order, so a batch of rows
// sharing the same key set serializes to value tuples aligned with one shared
// column list.
function orderKeys(
  obj: Record<string, unknown>,
  keys: string[],
): Record<string, unknown> {
  let ordered: Record<string, unknown> = {};
  for (let key of keys) {
    ordered[key] = obj[key];
  }
  return ordered;
}
