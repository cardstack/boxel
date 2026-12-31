import { Sha256 } from '@aws-crypto/sha256-js';
import type { DBAdapter } from './db.ts';
import { logger } from './log.ts';
import {
  addExplicitParens,
  asExpressions,
  param,
  query,
  separatedByCommas,
  upsert,
  type Expression,
} from './expression.ts';
import { uint8ArrayToHex } from './index.ts';
import { effectiveHasError, prerenderedJoin } from './index-query-engine.ts';
import { urlNamesFile } from './file-def-code-ref.ts';

const log = logger('media-cache');

// The MediaCache: a content-addressed store for derived media (captures),
// split across two channels that this module keeps consistent:
//
//   * objects — the output bytes, held in a `MediaCacheAdapter` (S3 in
//     deployment, local disk in dev/tests) under a key that is the hash of
//     the bytes themselves, so identical output is stored exactly once;
//   * the ledger — one `media_cache_ledger` row per capture (source
//     instance × canonical capture spec × generation × the authority it was
//     drawn under) pointing at its object. The ledger is the store's only catalog: GC reclaims objects by
//     scanning ledger rows, never by enumerating the bucket, so every object
//     write is paired with a ledger write here.
//
// This module is browser-safe: it holds the adapter interface, the key
// derivation, the put/touch orchestration, and the GC sweep's read side. The
// adapters themselves are node-only and live in the realm-server package.

// What an adapter knows about a stored object. Content type is recorded here
// for bucket-browsing convenience only — the ledger's `content_type` column
// is the serving-path source of truth (the local-disk adapter stores no
// metadata at all and never reports one).
export interface MediaObjectStat {
  size: number;
  contentType?: string;
}

// One backing store for MediaCache objects. Implementations must be safe to
// call with keys they have never seen: `head`/`getStream` report absence with
// `undefined`, and `delete` of a missing key is a successful no-op (the GC
// sweep re-deletes keys whose ledger rows survived a crashed sweep).
//
// `put` must leave the object durable before resolving, and may skip the
// upload when the key is already stored — the key is a hash of the bytes, so
// an existing object under the same key already holds them (dedupe-on-write).
// The result reports which of the two happened (`deduped: true` = the bytes
// were already stored and no upload ran) so capture telemetry can tell a
// dedupe hit from a real upload.
export interface MediaCacheAdapter {
  put(
    key: string,
    bytes: Uint8Array,
    opts: { contentType: string },
  ): Promise<MediaPutResult>;
  head(key: string): Promise<MediaObjectStat | undefined>;
  getStream(key: string): Promise<AsyncIterable<Uint8Array> | undefined>;
  delete(key: string): Promise<void>;
}

// GC policy differs by how a capture came to exist. A 'declared' capture
// (an indexing-time declared capture) lives until a newer generation
// supersedes it or its source is deleted; an 'on-demand' capture (URL DSL /
// POST) additionally ages out when unused, since nothing re-creates demand
// for it except another request.
export type MediaCacheLane = 'declared' | 'on-demand';

// The `renderedAs` of a capture the realm makes of its own cards (a declared
// capture, rendered by indexing under realm authority). Such a capture is
// the realm's artifact, like its prerendered HTML, and serves to every reader
// of the card, except that a caller who isn't signed in to a realm with a
// host URL is served a card's declared captures only as its publicly
// readable prerender drew them (ADR 062 §1.2).
export const REALM_AUTHORITY_RENDER = '';

// The `renderedAs` of a capture drawn with no session: one asked for by a
// reader who authenticated nobody, or a card's declared capture drawn by its
// publicly readable prerender. It draws what anyone may read, except rows a
// search or query field fetches from a realm with no host URL, which that
// realm draws as its own owner sees them (`docs/adr/remediation/062.md`). It
// serves back to readers who authenticated nobody. The same spelling the
// realm's permissions give everyone.
export const ANONYMOUS_RENDER = '*';

// The `renderedAs` of a capture an OAuth app asked for as `user`. It renders
// with tab tokens its grant bounds (`oauth-tab-token.ts`), never the user's
// sessions, so it may draw less than the user's own capture would, and it
// serves back only to the user's OAuth apps: a reader on the user's own
// session is never served it, nor an OAuth app the session's capture. A Matrix
// user id starts with `@`, so no user's own reader key takes this form.
export function oauthCaptureReader(user: string): string {
  return `oauth:${user}`;
}

// One capture: one source instance under one canonical spec at one
// generation. Which of its ledger rows a reader is served depends on who is
// reading (see `findMediaCacheEntry`).
export interface MediaCacheCaptureKey {
  realmURL: string;
  // The source row's ledger spelling, per `captureLedgerSourceURL`: an
  // instance's captures key on its extensionless card-id form (matching
  // `boxel_index.file_alias`), a file's on the file's own URL with its
  // extension intact (matching `boxel_index.url`). The GC sweep joins this
  // against both index columns, so either spelling resolves — but writers
  // must key through the helper, or serving misses what persist wrote.
  sourceURL: string;
  captureSpecHash: string;
  sourceGeneration: number;
}

// The identity of one ledger row: one capture, drawn under one authority.
export interface MediaCacheEntryKey extends MediaCacheCaptureKey {
  // Whose authority the capture was drawn under: the user who asked for it,
  // `ANONYMOUS_RENDER`, or `REALM_AUTHORITY_RENDER`. A capture a user asks for
  // draws what that user may see, so it is served back only to them.
  renderedAs: string;
}

export interface MediaPutResult {
  deduped: boolean;
}

export interface MediaCacheEntry extends MediaCacheEntryKey {
  objectKey: string;
  sourceContentHash: string | null;
  lane: MediaCacheLane;
  contentType: string;
  sizeBytes: number;
  // Pixel dimensions of the capture, recorded so serving paths that answer
  // from the ledger never decode the bytes; null when the capture engine
  // didn't report them.
  width: number | null;
  height: number | null;
  createdAt: number;
  lastAccessedAt: number;
  // The row's `diagnostics` column (the capture's
  // `CaptureRunPerfEvent`-shaped stage breakdown, written by
  // `updateMediaCacheDiagnostics`) is deliberately NOT part of this shape:
  // `findMediaCacheEntry` answers every `<img>` serve, and no serving path
  // reads the breakdown — read that column with its own query instead.
}

// The content address for a blob of output bytes. sha256 rather than the
// realm-file `computeContentHash`: that one samples large content (head +
// tail) to bound synchronous main-thread cost, which is the wrong trade for
// a true content address — a false key match here would serve one capture's
// bytes under another's identity forever.
export async function computeMediaCacheKey(bytes: Uint8Array): Promise<string> {
  let hash = new Sha256();
  hash.update(bytes);
  return uint8ArrayToHex(await hash.digest());
}

// Stores one capture: derives the content address, makes the object durable,
// then records the ledger row. Object-before-ledger so a ledger row never
// points at bytes that aren't durable; a crash between the two leaves an
// unreferenced object that the capture's own retry re-references (same
// bytes → same key). The ledger write is an upsert on the capture identity:
// a re-capture that produced different bytes repoints the row at the new
// object.
//
// A repoint strips the prior object of this row's reference, and the GC
// sweep structurally cannot recover it — the ledger is the store's only
// catalog, so an object no row names is invisible to every later sweep.
// The put path therefore reclaims inline: once the repointing upsert lands,
// the prior object is deleted (best-effort) unless some other row still
// names it. A failed or crash-interrupted delete permanently leaks that one
// object; this is the same one-object crash exposure the put's own
// object-before-ledger ordering already carries, and is logged when
// observed.
export async function putMedia(
  dbAdapter: DBAdapter,
  adapter: MediaCacheAdapter,
  {
    bytes,
    contentType,
    realmURL,
    sourceURL,
    captureSpecHash,
    sourceGeneration,
    renderedAs,
    sourceContentHash = null,
    lane,
    width = null,
    height = null,
  }: MediaCacheEntryKey & {
    bytes: Uint8Array;
    contentType: string;
    lane: MediaCacheLane;
    sourceContentHash?: string | null;
    width?: number | null;
    height?: number | null;
  },
): Promise<{ objectKey: string; sizeBytes: number; deduped: boolean }> {
  let objectKey = await computeMediaCacheKey(bytes);
  let { deduped } = await adapter.put(objectKey, bytes, { contentType });
  let priorRows = (await query(dbAdapter, [
    `SELECT object_key FROM media_cache_ledger WHERE realm_url =`,
    param(realmURL),
    `AND source_url =`,
    param(sourceURL),
    `AND capture_spec_hash =`,
    param(captureSpecHash),
    `AND source_generation =`,
    param(sourceGeneration),
    `AND rendered_as =`,
    param(renderedAs),
  ] as Expression)) as { object_key: string }[];
  let priorObjectKey = priorRows[0]?.object_key;
  let now = Date.now();
  let { nameExpressions, valueExpressions } = asExpressions({
    realm_url: realmURL,
    source_url: sourceURL,
    capture_spec_hash: captureSpecHash,
    source_generation: sourceGeneration,
    rendered_as: renderedAs,
    object_key: objectKey,
    source_content_hash: sourceContentHash,
    lane,
    content_type: contentType,
    size_bytes: bytes.length,
    width,
    height,
    created_at: now,
    last_accessed_at: now,
  });
  await query(
    dbAdapter,
    upsert(
      'media_cache_ledger',
      'media_cache_ledger_pkey',
      nameExpressions,
      valueExpressions,
    ),
  );
  if (priorObjectKey && priorObjectKey !== objectKey) {
    await reclaimRepointedObject(dbAdapter, adapter, priorObjectKey);
  }
  return { objectKey, sizeBytes: bytes.length, deduped };
}

// Records a capture's stage-telemetry breakdown on its ledger row. A
// separate write from `putMedia` because the breakdown includes the persist
// leg's own duration and outcome, which exist only once the put has
// returned. Callers treat it as best-effort: a missing breakdown never
// affects serving, so this must never fail a capture.
export async function updateMediaCacheDiagnostics(
  dbAdapter: DBAdapter,
  {
    realmURL,
    sourceURL,
    captureSpecHash,
    sourceGeneration,
    renderedAs,
  }: MediaCacheEntryKey,
  diagnostics: Record<string, unknown>,
): Promise<void> {
  await query(dbAdapter, [
    `UPDATE media_cache_ledger SET diagnostics =`,
    param(JSON.stringify(diagnostics)),
    `WHERE realm_url =`,
    param(realmURL),
    `AND source_url =`,
    param(sourceURL),
    `AND capture_spec_hash =`,
    param(captureSpecHash),
    `AND source_generation =`,
    param(sourceGeneration),
    `AND rendered_as =`,
    param(renderedAs),
  ] as Expression);
}

// Reclaims the object a repointing upsert stripped of its reference — unless
// another capture's row still names it (dedupe across captures), in which
// case the bytes stay and the sweep handles them when their last row goes.
// Best-effort by design: a failed delete cannot fail the put (the new
// capture is already durable and recorded), but the orphan is then
// permanently unreachable, so it is logged. Shares the put/GC family of
// accepted races: a concurrent dedupe-put that re-references this key inside
// the check-then-delete window loses its bytes and self-heals on its next
// put, serving misses until then.
async function reclaimRepointedObject(
  dbAdapter: DBAdapter,
  adapter: MediaCacheAdapter,
  objectKey: string,
): Promise<void> {
  let refs = await findMediaCacheKeyReferenceCounts(dbAdapter, [objectKey]);
  if ((refs.get(objectKey) ?? 0) > 0) {
    return;
  }
  try {
    await adapter.delete(objectKey);
  } catch (e) {
    log.warn(
      `failed to delete repointed-away media cache object ${objectKey}; ` +
        `no ledger row references it, so these bytes are leaked`,
      e,
    );
  }
}

// Serving-path bump for the on-demand age-out lane: reading a capture resets
// its idle clock. Coarse is fine — the lane's TTL is measured in days, so
// callers may throttle their bumps.
export async function touchMediaCacheEntry(
  dbAdapter: DBAdapter,
  entryKey: MediaCacheEntryKey,
  now = Date.now(),
): Promise<void> {
  await query(dbAdapter, [
    `UPDATE media_cache_ledger SET last_accessed_at =`,
    param(now),
    `WHERE realm_url =`,
    param(entryKey.realmURL),
    `AND source_url =`,
    param(entryKey.sourceURL),
    `AND capture_spec_hash =`,
    param(entryKey.captureSpecHash),
    `AND source_generation =`,
    param(entryKey.sourceGeneration),
    `AND rendered_as =`,
    param(entryKey.renderedAs),
  ] as Expression);
}

// Serving-path lookup: the ledger entry for one capture. With a
// `sourceGeneration` the lookup is the exact primary key (the caller's cache
// key pins the generation); without one it is the capture's newest
// generation — the row a re-capture repointed, whatever generation stamped
// it. An `objectKey` narrows the lookup to the row holding that exact
// artifact — the `?name=` route pins the object its manifest names, so what
// a URL serves always matches the `hash` the joined `meta.captures`
// advertises for it.
//
// `servedTo` names the reader a capture is being looked up for (a user, or
// `ANONYMOUS_RENDER`), who is answered with the capture drawn as them and,
// failing that, the realm's own. Without one, only the realm's own captures
// answer. A capture drawn as one reader never answers another.
//
// The realm's own captures are its declared ones. An on-demand capture is
// always one a reader asked for, so an on-demand row that names no reader
// says nothing about whose view it drew, and answers no one.
export async function findMediaCacheEntry(
  dbAdapter: DBAdapter,
  {
    realmURL,
    sourceURL,
    captureSpecHash,
    sourceGeneration,
    objectKey,
    servedTo,
  }: Omit<MediaCacheCaptureKey, 'sourceGeneration'> & {
    sourceGeneration?: number;
    objectKey?: string;
    servedTo?: string;
  },
): Promise<MediaCacheEntry | undefined> {
  let reader =
    servedTo === undefined || servedTo === REALM_AUTHORITY_RENDER
      ? undefined
      : servedTo;
  // Explicit columns — exactly `MediaCacheEntry`'s shape — rather than
  // `SELECT *`: this read answers every ledger-served `<img>` request, and
  // `*` would also drag the row's `diagnostics` breakdown (~30 keys nothing
  // on the serve path reads) across the wire on each of them.
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, source_url, capture_spec_hash, source_generation,
            rendered_as, object_key, source_content_hash, lane, content_type,
            size_bytes, width, height, created_at, last_accessed_at
     FROM media_cache_ledger WHERE realm_url =`,
    param(realmURL),
    `AND source_url =`,
    param(sourceURL),
    `AND capture_spec_hash =`,
    param(captureSpecHash),
    `AND (`,
    ...(reader !== undefined
      ? ([`rendered_as =`, param(reader), `OR`] as Expression)
      : []),
    `(rendered_as =`,
    param(REALM_AUTHORITY_RENDER),
    `AND lane = 'declared'))`,
    ...(sourceGeneration != null
      ? ([`AND source_generation =`, param(sourceGeneration)] as Expression)
      : []),
    ...(objectKey != null
      ? ([`AND object_key =`, param(objectKey)] as Expression)
      : []),
    // The reader's own capture ahead of the realm's.
    `ORDER BY source_generation DESC,
       CASE WHEN rendered_as =`,
    param(reader ?? REALM_AUTHORITY_RENDER),
    `THEN 0 ELSE 1 END
     LIMIT 1`,
  ] as Expression)) as {
    realm_url: string;
    source_url: string;
    capture_spec_hash: string;
    source_generation: number | string;
    rendered_as: string;
    object_key: string;
    source_content_hash: string | null;
    lane: MediaCacheLane;
    content_type: string;
    size_bytes: number | string;
    width: number | null;
    height: number | null;
    created_at: number | string;
    last_accessed_at: number | string;
  }[];
  let row = rows[0];
  if (!row) {
    return undefined;
  }
  return {
    realmURL: row.realm_url,
    sourceURL: row.source_url,
    captureSpecHash: row.capture_spec_hash,
    sourceGeneration: Number(row.source_generation),
    renderedAs: row.rendered_as,
    objectKey: row.object_key,
    sourceContentHash: row.source_content_hash,
    lane: row.lane,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    createdAt: Number(row.created_at),
    lastAccessedAt: Number(row.last_accessed_at),
  };
}

// The generation of a live indexed instance, addressable by either its
// extensionless card-id URL or its `.json` file URL — the capture-identity
// resolution a caller needs before it can compute a MediaCache key. Returns
// undefined when the instance is absent, tombstoned, or in effective-error
// state.
//
// "Live" here MUST mean what `IndexQueryEngine.liveInstanceGeneration` (the
// GET `_capture/` serving gate) means, or a capture persisted under this
// probe's generation resolves to a URL that route answers as a miss. The
// row predicate is that method's, built from the same exported fragments
// (`prerenderedJoin`, `effectiveHasError`), plus a realm scope this caller
// has and the engine's path does not need.
export async function findLiveInstanceGeneration(
  dbAdapter: DBAdapter,
  { realmURL, instanceURL }: { realmURL: string; instanceURL: string },
): Promise<number | undefined> {
  return await findLiveRowGeneration(dbAdapter, {
    realmURL,
    url: instanceURL,
    type: 'instance',
  });
}

// The generation of a live index row of either type: an instance (see
// `findLiveInstanceGeneration`) or a file's own row, which is what keys an
// on-demand capture of a workspace file — on `POST /_capture` and on the
// GET `_capture/` route alike, so a file capture one persists resolves on
// the other. Otherwise the predicate is the
// query engine's `#liveRowConditions` for the same type. An instance is
// addressable by its `file_alias` (the extensionless id) as well as its URL,
// but a file only by its own URL: a file row's alias drops `.json` and
// executable extensions, so matching it would let an extensionless file
// request land on the row of `<that>.json` or `<that>.gts` and key its
// capture exactly as a card capture of that id is keyed.
export async function findLiveRowGeneration(
  dbAdapter: DBAdapter,
  {
    realmURL,
    url,
    type,
  }: { realmURL: string; url: string; type: 'instance' | 'file' },
): Promise<number | undefined> {
  let rows = (await query(dbAdapter, [
    `SELECT i.generation FROM boxel_index AS i ${prerenderedJoin()}
     WHERE (i.url =`,
    param(url),
    ...(type === 'instance' ? [`OR i.file_alias =`, param(url)] : []),
    `) AND i.realm_url =`,
    param(realmURL),
    `AND i.type =`,
    param(type),
    `AND (i.is_deleted = FALSE OR i.is_deleted IS NULL)
      AND NOT ${effectiveHasError()}
     LIMIT 1`,
  ] as Expression)) as { generation: number | string }[];
  let row = rows[0];
  return row == null ? undefined : Number(row.generation);
}

// What an on-demand capture of `url` is a capture of: the live row its
// ledger key and its served `_capture/` URL both spell, with that row's
// generation. The two serving surfaces resolve through this one rule —
// `POST /_capture` persists only under the source it names, and the GET
// `_capture/` route serves only that source — so a URL the POST answers
// with always resolves to the capture it persisted.
//
// The ledger keys an instance by its extensionless card id and a file by its
// own URL, extension intact, so `url` is a file's spelling exactly when it
// names a file by a registered extension. A card id can end in one too (the
// card `notes.md.json` has the id `notes.md`), and a URL that a live file and
// a live card both answer to names neither: their captures would share one
// key, so it resolves to nothing. An id ending in `.json` is never a card's,
// since an instance's `.json` is shed from its id. Any other URL names a card:
// an extensionless file is spelled like a card id, so its captures are never
// keyed at all.
export async function resolveOnDemandCaptureSource(
  dbAdapter: DBAdapter,
  { realmURL, url }: { realmURL: string; url: string },
): Promise<{ kind: 'instance' | 'file'; generation: number } | undefined> {
  let instanceGeneration = async () =>
    await findLiveRowGeneration(dbAdapter, { realmURL, url, type: 'instance' });
  if (!urlNamesFile(new URL(url))) {
    let generation = await instanceGeneration();
    return generation === undefined
      ? undefined
      : { kind: 'instance', generation };
  }
  let fileGeneration = await findLiveRowGeneration(dbAdapter, {
    realmURL,
    url,
    type: 'file',
  });
  let cardGeneration = url.endsWith('.json')
    ? undefined
    : await instanceGeneration();
  if (fileGeneration !== undefined && cardGeneration !== undefined) {
    return undefined;
  }
  if (fileGeneration !== undefined) {
    return { kind: 'file', generation: fileGeneration };
  }
  if (cardGeneration !== undefined) {
    return { kind: 'instance', generation: cardGeneration };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// GC sweep read side — mirrors `prerender-html-reconcile.ts`: pure queries
// plus a pure planning step; the enqueue/delete orchestration lives in the
// `media-cache-gc` task. A healthy, fully-live ledger yields no candidates.
// ---------------------------------------------------------------------------

// No row younger than this is ever collected, whatever lane it is in: the
// delay is what keeps the sweep from racing an in-flight capture or serve
// (a row is written moments after its object; a serve streams moments after
// its ledger read).
export const MEDIA_CACHE_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
// The on-demand lane's idle TTL: a DSL/POST capture nobody has requested for
// this long is reclaimed. Anything needing a longer-lived artifact should be
// a declared capture, which never ages out.
export const MEDIA_CACHE_ON_DEMAND_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type MediaCacheGcReason =
  | 'tombstoned'
  | 'superseded'
  | 'unreferenced'
  | 'expired';

export interface MediaCacheGcCandidate extends MediaCacheEntryKey {
  objectKey: string;
  reason: MediaCacheGcReason;
}

// Ledger rows the sweep may reclaim, oldest reasons first:
//   - 'tombstoned': the source row is deleted (every `boxel_index` row —
//     instance or file — matching the ledger spelling is a tombstone) — the
//     capture inherits the deletion. The live-row guard is what keeps an
//     alias collision honest: a deleted `foo.json`'s tombstone matches a
//     live extensionless `foo` file's captures on `file_alias`, and without
//     the guard the sweep would reclaim the live file's bytes.
//   - 'superseded': a newer-generation row exists for the same capture
//     identity, and has for at least the min-age (so a serve that resolved
//     the old row just before the swap can still finish streaming).
//   - 'unreferenced': a declared-lane row whose capture spec hash no live
//     `prerendered_html` row's `captures` manifest names — the slot was
//     renamed, deleted, or re-specced (any identity change mints a new
//     hash), so nothing supersedes the old row and no serve can reach its
//     object (`?name=` serving is pinned to the manifest). Two guards keep
//     this arm honest: it requires a live prerendered row to exist (no
//     evidence is not evidence of absence — a source mid-first-index has no
//     row yet), and it requires every live row's `rendered_at` to be older
//     than min-age, so a manifest published moments ago — an author mid-
//     iteration, a transient capture failure the retry lane is still
//     working — collects nothing until the state has held for a full
//     window. Carry-forwards need no special case: a carried-forward entry
//     keeps its spec hash in the current manifest, which is exactly what
//     protects its older-generation row. Error renders keep the last-known-
//     good manifest, so a failing source protects its captures the same
//     way.
//   - 'expired': an on-demand capture idle past the TTL.
// Every arm additionally requires the row itself to be older than min-age.
// The SQL here is Postgres-only (row-value EXISTS, bigint arithmetic,
// `jsonb_each` over the manifest); like the reconcile scans, the GC task
// runs solely behind the Postgres queue.

// The tombstone arm, verbatim in both the reason CASE and the WHERE below —
// one string so the two can't drift. `IN ('instance', 'file')` covers both
// ledger spellings (`captureLedgerSourceURL`): a non-`.json` file's
// captures have no instance row at all, so an instance-only predicate would
// leak them forever.
const GC_TOMBSTONED_PREDICATE = `
  EXISTS (
    SELECT 1 FROM boxel_index i
    WHERE (i.url = r.source_url OR i.file_alias = r.source_url)
      AND i.realm_url = r.realm_url
      AND i.type IN ('instance', 'file') AND i.is_deleted IS TRUE
  )
  AND NOT EXISTS (
    SELECT 1 FROM boxel_index i
    WHERE (i.url = r.source_url OR i.file_alias = r.source_url)
      AND i.realm_url = r.realm_url
      AND i.type IN ('instance', 'file')
      AND (i.is_deleted = FALSE OR i.is_deleted IS NULL)
  )`;

// A live prerendered row for the ledger row's source, in the row's own realm
// — realm-copied captures are duplicated per realm along with their
// prerendered rows, so each copy answers to its own realm's manifest. The
// ledger spelling (`captureLedgerSourceURL`) matches the row's `url` for
// files and its `file_alias` for instances, the same double match the
// tombstone arm uses; a matching row of either type participates, so an
// alias collision errs toward protecting bytes.
const GC_LIVE_PRERENDERED_ROW = `
  FROM prerendered_html p
  WHERE (p.url = r.source_url OR p.file_alias = r.source_url)
    AND p.realm_url = r.realm_url
    AND p.type IN ('instance', 'file')
    AND (p.is_deleted = FALSE OR p.is_deleted IS NULL)`;

// The unreferenced arm, once in the reason CASE and once in the WHERE via
// this helper so the two can't drift. Carries the min-age cutoff for the
// manifest-stability guard, so unlike the tombstone arm it is an Expression
// rather than a bare string. A row's manifests are its realm's own
// (`captures`) and its publicly readable prerender's, either of which
// protects the slots it names. The `jsonb_typeof` guard keeps a malformed
// manifest (anything but an object) from erroring the whole sweep —
// `jsonb_each` refuses scalars — and a NULL manifest simply protects
// nothing, which is the point: a live row with no manifest says the source
// currently declares no captures at all.
function gcUnreferencedPredicate(minAgeCutoff: number): Expression {
  return [
    `r.lane = 'declared'
     AND EXISTS (SELECT 1 ${GC_LIVE_PRERENDERED_ROW})
     AND NOT EXISTS (SELECT 1 ${GC_LIVE_PRERENDERED_ROW} AND p.rendered_at >=`,
    param(minAgeCutoff),
    `)
     AND NOT EXISTS (
       SELECT 1 ${GC_LIVE_PRERENDERED_ROW}
         AND EXISTS (
           SELECT 1
             FROM (VALUES (p.captures), (p.publicly_readable_prerender_captures)) AS m (manifest)
             CROSS JOIN LATERAL jsonb_each(
               CASE WHEN jsonb_typeof(m.manifest) = 'object' THEN m.manifest END
             ) AS slot
           WHERE slot.value->>'specHash' = r.capture_spec_hash
         )
     )`,
  ];
}

export async function findMediaCacheGcCandidates(
  dbAdapter: DBAdapter,
  {
    now = Date.now(),
    minAgeMs = MEDIA_CACHE_GC_MIN_AGE_MS,
    onDemandTtlMs = MEDIA_CACHE_ON_DEMAND_TTL_MS,
  }: { now?: number; minAgeMs?: number; onDemandTtlMs?: number } = {},
): Promise<MediaCacheGcCandidate[]> {
  let minAgeCutoff = now - minAgeMs;
  let idleCutoff = now - onDemandTtlMs;
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, source_url, capture_spec_hash, source_generation,
       rendered_as, object_key,
       CASE
         WHEN (${GC_TOMBSTONED_PREDICATE}) THEN 'tombstoned'
         WHEN EXISTS (
           SELECT 1 FROM media_cache_ledger n
           WHERE n.realm_url = r.realm_url AND n.source_url = r.source_url
             AND n.capture_spec_hash = r.capture_spec_hash
             AND n.rendered_as = r.rendered_as
             AND n.source_generation > r.source_generation
             AND n.created_at <`,
    param(minAgeCutoff),
    `) THEN 'superseded'
         WHEN (`,
    ...gcUnreferencedPredicate(minAgeCutoff),
    `) THEN 'unreferenced'
         ELSE 'expired'
       END AS reason
     FROM media_cache_ledger r
     WHERE r.created_at <`,
    param(minAgeCutoff),
    `AND (
       (${GC_TOMBSTONED_PREDICATE})
       OR EXISTS (
         SELECT 1 FROM media_cache_ledger n
         WHERE n.realm_url = r.realm_url AND n.source_url = r.source_url
           AND n.capture_spec_hash = r.capture_spec_hash
           AND n.rendered_as = r.rendered_as
           AND n.source_generation > r.source_generation
           AND n.created_at <`,
    param(minAgeCutoff),
    `)
       OR (`,
    ...gcUnreferencedPredicate(minAgeCutoff),
    `)
       OR (r.lane = 'on-demand' AND r.last_accessed_at <`,
    param(idleCutoff),
    `))`,
  ] as Expression)) as {
    realm_url: string;
    source_url: string;
    capture_spec_hash: string;
    source_generation: number | string;
    rendered_as: string;
    object_key: string;
    reason: MediaCacheGcReason;
  }[];
  return rows.map((row) => ({
    realmURL: row.realm_url,
    sourceURL: row.source_url,
    captureSpecHash: row.capture_spec_hash,
    sourceGeneration: Number(row.source_generation),
    renderedAs: row.rendered_as,
    objectKey: row.object_key,
    reason: row.reason,
  }));
}

// Total ledger reference counts for the given object keys — candidates and
// survivors alike — so the planner can tell which objects the sweep's row
// deletions would orphan.
export async function findMediaCacheKeyReferenceCounts(
  dbAdapter: DBAdapter,
  objectKeys: string[],
): Promise<Map<string, number>> {
  let counts = new Map<string, number>();
  if (objectKeys.length === 0) {
    return counts;
  }
  let rows = (await query(dbAdapter, [
    `SELECT object_key, COUNT(*) AS refs FROM media_cache_ledger WHERE object_key IN`,
    ...addExplicitParens(
      separatedByCommas([...new Set(objectKeys)].map((key) => [param(key)])),
    ),
    `GROUP BY object_key`,
  ] as Expression)) as { object_key: string; refs: number | string }[];
  for (let row of rows) {
    counts.set(row.object_key, Number(row.refs));
  }
  return counts;
}

export interface MediaCacheGcPlan {
  rows: MediaCacheGcCandidate[];
  // Object keys whose every ledger reference is in `rows` — deleting the
  // rows orphans the object, so the object goes too.
  objectKeys: string[];
}

// Pure reconciliation: an object is reclaimed only when this sweep's row
// deletions remove its last ledger reference; an object some surviving row
// still points at (dedupe across captures) keeps its bytes.
export function planMediaCacheGcDeletions(
  candidates: MediaCacheGcCandidate[],
  referenceCounts: Map<string, number>,
): MediaCacheGcPlan {
  let candidateRefs = new Map<string, number>();
  for (let candidate of candidates) {
    candidateRefs.set(
      candidate.objectKey,
      (candidateRefs.get(candidate.objectKey) ?? 0) + 1,
    );
  }
  let objectKeys: string[] = [];
  for (let [key, candidateCount] of candidateRefs) {
    if ((referenceCounts.get(key) ?? 0) <= candidateCount) {
      objectKeys.push(key);
    }
  }
  return { rows: candidates, objectKeys };
}

// Removes the given ledger rows by exact identity. Chunked so a large sweep
// never builds one unbounded statement.
const DELETE_ROWS_CHUNK_SIZE = 200;
export async function deleteMediaCacheRows(
  dbAdapter: DBAdapter,
  rows: MediaCacheEntryKey[],
): Promise<void> {
  for (let i = 0; i < rows.length; i += DELETE_ROWS_CHUNK_SIZE) {
    let chunk = rows.slice(i, i + DELETE_ROWS_CHUNK_SIZE);
    await query(dbAdapter, [
      `DELETE FROM media_cache_ledger
       WHERE (realm_url, source_url, capture_spec_hash, source_generation,
              rendered_as) IN`,
      ...addExplicitParens(
        separatedByCommas(
          chunk.map((row) =>
            addExplicitParens(
              separatedByCommas([
                [param(row.realmURL)],
                [param(row.sourceURL)],
                [param(row.captureSpecHash)],
                [param(row.sourceGeneration)],
                [param(row.renderedAs)],
              ]),
            ),
          ),
        ),
      ),
    ] as Expression);
  }
}
