// Runtime Query-Tier Classifier & Heap-Scan Guard for Query 2.2 (Postgres).
//
// Classifies every compiled Postgres SQL statement into an explicit execution
// tier so accidental fallbacks to `boxel_index.search_doc` heap/TOAST scans
// never go unnoticed:
//   - `card_meta`                 narrow metadata table (zero boxel_index heap reads)
//   - `boxel_index_values`        covering inverted value index (zero search_doc TOAST)
//   - `vector_distance`             exact cosine distance over card embeddings
//   - `gin_path_ops`              boxel_index with selective GIN/FTS/PK predicate
//   - `boxel_index_heap_fallback` boxel_index scan without selective index path
//
// Emits a structured warning on the `boxel:query-plan` log channel whenever a
// query hits `boxel_index_heap_fallback` above budget or exceeds the slow-query
// budget, and notifies an optional request-scoped observer (used by realm-server
// to emit the `X-Boxel-Query-Plan` diagnostic response header).

import { logger } from '../log.ts';

export type QueryExecutionTier =
  | 'card_meta'
  | 'boxel_index_values'
  | 'vector_distance'
  | 'gin_path_ops'
  | 'boxel_index_heap_fallback';

export type QueryPlanKind = 'search' | 'algebraic' | 'facets' | 'count';

export interface QueryPlanClassification {
  tier: QueryExecutionTier;
  fallbackReason?: string;
}

export interface QueryPlanObservation {
  kind: QueryPlanKind;
  tier: QueryExecutionTier;
  durationMs: number;
  rowCount: number;
  totalCount?: number;
  realmUrl?: string;
  fallbackReason?: string;
  warning?: 'heap_scan_fallback' | 'slow_query_budget';
}

export type QueryPlanObserver = (obs: QueryPlanObservation) => void;

const HEAP_FALLBACK_WARN_MS = 50;
const HEAP_FALLBACK_WARN_ROWS = 250;
const SLOW_QUERY_WARN_MS = 100;

let planLog: ReturnType<typeof logger> | undefined;
let planObserver: QueryPlanObserver | undefined;

export function setQueryPlanObserver(
  observer: QueryPlanObserver | undefined,
): void {
  planObserver = observer;
}

const READS_BOXEL_INDEX_RE = /\bFROM\s+boxel_index\b|\bJOIN\s+boxel_index\b/i;
const LATE_MATERIALIZED_WINNERS_RE =
  /^\s*WITH\s+(?:biv\s+AS\s+MATERIALIZED\s*\([\s\S]*?\)\s*,\s*)?winners\s+AS\s*\([\s\S]*?\bFROM\s+card_meta\b[\s\S]*?\)\s*SELECT\b/i;
const LATE_MATERIALIZED_BIV_PLAN_RE =
  /^\s*WITH\s+biv_base\s+AS\s+MATERIALIZED\b/i;
const READS_CARD_META_RE = /\bFROM\s+card_meta\b/i;
const READS_BIV_RE = /\bFROM\s+boxel_index_values\b/i;
const USES_DISTANCE_RE = /\bcosine_distance\s*\(/i;
const HAS_SELECTIVE_INDEX_PREDICATE_RE =
  /\bsearch_doc\s*@>|\bsearch_tsv\s*@@|\bmarkdown_tsv\s*@@|\bto_tsvector\s*\([^)]*\)\s*@@|\bpattern_text\s*~|\bsearch_keys\s*@>|\bi\.url\s*(=|IN\b|=\s*ANY\b)|\bi\.file_alias\s*=/i;
const READS_SEARCH_DOC_RE = /\bsearch_doc\b/i;

export function classifyQueryExecutionTier(
  sql: string,
): QueryPlanClassification {
  // A distance expression alone gives no evidence of an HNSW scan.
  if (USES_DISTANCE_RE.test(sql)) {
    return { tier: 'vector_distance' };
  }
  // Late-materialized Top-N queries drive the filter & sort from `card_meta`
  // (+ `boxel_index_values`) and PK-join `boxel_index` only on the winning page rows.
  if (
    LATE_MATERIALIZED_WINNERS_RE.test(sql) ||
    LATE_MATERIALIZED_BIV_PLAN_RE.test(sql)
  ) {
    return {
      tier: READS_BIV_RE.test(sql) ? 'boxel_index_values' : 'card_meta',
    };
  }
  let readsBoxelIndex = READS_BOXEL_INDEX_RE.test(sql);
  if (!readsBoxelIndex) {
    if (READS_CARD_META_RE.test(sql)) {
      return { tier: 'card_meta' };
    }
    if (READS_BIV_RE.test(sql)) {
      return { tier: 'boxel_index_values' };
    }
  }

  if (HAS_SELECTIVE_INDEX_PREDICATE_RE.test(sql)) {
    return { tier: 'gin_path_ops' };
  }

  let fallbackReason = READS_SEARCH_DOC_RE.test(sql)
    ? 'boxel_index_search_doc_heap_scan'
    : 'boxel_index_unindexed_scan';

  return {
    tier: 'boxel_index_heap_fallback',
    fallbackReason,
  };
}

export function recordQueryPlanObservation(opts: {
  kind: QueryPlanKind;
  sql: string;
  durationMs: number;
  rowCount: number;
  totalCount?: number;
  realmUrl?: string;
}): QueryPlanObservation {
  let { tier, fallbackReason } = classifyQueryExecutionTier(opts.sql);
  let durationMs = Math.round(opts.durationMs * 10) / 10;
  let effectiveRows = Math.max(opts.rowCount, opts.totalCount ?? 0);

  let warning: QueryPlanObservation['warning'];
  if (
    tier === 'boxel_index_heap_fallback' &&
    (durationMs >= HEAP_FALLBACK_WARN_MS ||
      effectiveRows >= HEAP_FALLBACK_WARN_ROWS)
  ) {
    warning = 'heap_scan_fallback';
  } else if (durationMs >= SLOW_QUERY_WARN_MS) {
    warning = 'slow_query_budget';
  }

  let obs: QueryPlanObservation = {
    kind: opts.kind,
    tier,
    durationMs,
    rowCount: opts.rowCount,
    ...(opts.totalCount !== undefined ? { totalCount: opts.totalCount } : {}),
    ...(opts.realmUrl ? { realmUrl: opts.realmUrl } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(warning ? { warning } : {}),
  };

  if (warning) {
    (planLog ??= logger('boxel:query-plan')).warn(
      JSON.stringify({
        event: 'query-plan-guard',
        ...obs,
      }),
    );
  }

  if (planObserver) {
    try {
      planObserver(obs);
    } catch {
      // Never let telemetry observers break query execution.
    }
  }

  return obs;
}

export function formatQueryPlanHeader(
  observations: readonly QueryPlanObservation[],
): string {
  return observations
    .map((o) => {
      let parts = [`${o.kind}:${o.tier}(${o.durationMs}ms)`];
      if (o.warning) {
        parts[0] = `${o.kind}:${o.tier}(${o.durationMs}ms,warn=${o.warning})`;
      }
      return parts[0];
    })
    .join('; ');
}
