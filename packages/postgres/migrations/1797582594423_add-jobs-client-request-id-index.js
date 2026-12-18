// Partial GIN index finding the index jobs that carry a write's client
// request id (`X-Boxel-Client-Request-Id`), so the indexing errors report can
// answer for one write (`_indexing-errors?touchedBy=<id>`) from the jobs table
// on whichever replica is asked. Each `incremental-index` job records its
// callers in `args.coalescedCallers`, one entry per write, and a pass that
// absorbs another merges the two lists, so the lookup is containment over that
// array; a btree on one value per row couldn't hold a merged job's several ids.
//
// Partial on the job type: only `incremental-index` jobs carry callers, and
// the table keeps every job of every type, so the index skips the rest and
// inserting them costs nothing extra. `jsonb_path_ops` because the lookup is
// containment alone, which keeps the index smaller.
//
// The lookup in `awaitWriteIndexed` (runtime-common/jobs/indexing.ts) must
// spell the expression and the job type exactly as here, or the planner will
// not use the index.
//
// `gin_pending_list_limit` as `1793725918936_gin-pending-list-limit.js` sets it
// on the other GIN indexes: a lookup runs right after its write's job was
// inserted, so it would otherwise scan up to 4 MB of entries not yet merged
// into the index.
//
// CONCURRENTLY avoids locking queue writes during the build in production; it
// cannot run inside a transaction, hence noTransaction(). node-pg-migrate logs
// `#> WARNING: Need to break single transaction! <` when applying this
// migration; that is expected, not a failure.
//
// An interrupted CONCURRENTLY build leaves an INVALID index under the target
// name, which `IF NOT EXISTS` would treat as done, and the planner never uses
// an invalid index. The CREATE is therefore preceded by an unconditional DROP,
// so a retry rebuilds it.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS jobs_incremental_index_client_request_id_idx;`,
  );
  pgm.sql(`
    CREATE INDEX CONCURRENTLY jobs_incremental_index_client_request_id_idx
      ON jobs USING gin ((args->'coalescedCallers') jsonb_path_ops)
      WITH (gin_pending_list_limit = 256)
      WHERE job_type = 'incremental-index';
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    DROP INDEX CONCURRENTLY IF EXISTS jobs_incremental_index_client_request_id_idx;
  `);
};
