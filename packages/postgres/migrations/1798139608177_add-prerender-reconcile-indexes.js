// Indexes for the prerender-html reconcile's stale-rows read
// (`findStalePrerenderedHtmlRows`), so the hourly sweep reads indexes instead
// of joining all of `boxel_index` against all of `prerendered_html` and
// unpacking `error_doc` and `diagnostics` on every row.
//
// - `boxel_index_live_generation_index` and `prerendered_html_generation_index`
//   hold every key and generation the generation comparison joins on, so it
//   runs as an index-only join. The first is partial on the rows the sweep
//   repairs (live, with a card to render), whose predicate is the text of
//   `live` in `findStalePrerenderedHtmlRows`.
// - `prerendered_html_retry_lanes_index` holds the renderings that carry a
//   marker one of the retry arms tests (`retryLaneMarkerSQL`, whose text is the
//   predicate here, so the planner matches it). One index serves every arm
//   rather than one per arm: the rows are few either way, and each partial
//   build has to unpack `error_doc` and `diagnostics` on every row of the
//   table, twice, which is the cost this migration exists to stop paying.
//
// They cost no HOT updates: other `prerendered_html` indexes already read the
// same columns, and every write that changes these `boxel_index` columns also
// changes `generation`, which is indexed. Each rewritten row adds an entry to
// its table's generation index (live rows only, for `boxel_index`), and a
// rendering with a retry marker adds one to the retry-lanes index.
//
// CONCURRENTLY because an ordinary build blocks writes for its whole duration,
// and the previous revision is still writing both tables while the additive
// phase runs. It cannot run inside a transaction, hence noTransaction().
// node-pg-migrate logs `#> WARNING: Need to break single transaction! <`; that
// is expected.
//
// A CONCURRENTLY build waits for every transaction older than it, in any
// table, to finish, and reads its table twice. An interrupted build leaves an
// INVALID index under its name, which the planner ignores and `IF NOT EXISTS`
// would treat as done. So `up` builds only the indexes that are missing or
// invalid, dropping an invalid one first: a rerun resumes where the last run
// stopped, and an operator can build any of these by hand ahead of a deploy,
// with the statements below, for the migration to find in place.
//
// When the deploy's migration gate times out, it stops the migration task, not
// the build: Postgres keeps building, and that session keeps node-pg-migrate's
// lock, so a rerun fails with "Another migration is already running" until the
// build ends. Wait for the build in `pg_stat_activity` (or cancel it) before
// rerunning. `up` reads validity once, when it starts, so a hand build must
// also have finished before the deploy runs; one still in progress is dropped
// and built again.
//
// The pending tables get none: the reconcile reads only production rows.

exports.shorthands = undefined;

const INDEXES = [
  {
    name: 'boxel_index_live_generation_index',
    create: `CREATE INDEX CONCURRENTLY boxel_index_live_generation_index
      ON boxel_index (realm_url, url, type, generation)
      WHERE (is_deleted IS NOT TRUE AND has_error IS NOT TRUE AND error_doc IS NULL);`,
  },
  {
    name: 'prerendered_html_generation_index',
    create: `CREATE INDEX CONCURRENTLY prerendered_html_generation_index
      ON prerendered_html (realm_url, url, type, generation);`,
  },
  {
    name: 'prerendered_html_retry_lanes_index',
    create: `CREATE INDEX CONCURRENTLY prerendered_html_retry_lanes_index
      ON prerendered_html (realm_url, url, type)
      WHERE ((error_doc ->> 'renderTimeout') = 'true'
        OR (error_doc ->> 'rendererCrashed') = 'true'
        OR (error_doc ->> 'visitRequestFailure') = 'true'
        OR (error_doc ->> 'gatewayFailure') = 'true'
        OR (error_doc ->> 'sessionExpired') = 'true'
        OR (error_doc ->> 'title') = 'Render timeout'
        OR (error_doc ->> 'message') LIKE 'Render timed-out after %'
        OR (error_doc ->> 'status') = '401'
        OR jsonb_typeof(diagnostics -> 'captureErrors') = 'array'
        OR jsonb_typeof(diagnostics -> 'staleShellFailure') = 'array'
        OR jsonb_typeof(diagnostics -> 'gatewayFailure') = 'array');`,
  },
];

exports.up = async (pgm) => {
  pgm.noTransaction();
  let { rows } = await pgm.db.query(
    `SELECT c.relname
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indisvalid AND c.relname = ANY($1)`,
    [INDEXES.map(({ name }) => name)],
  );
  let valid = new Set(rows.map((row) => row.relname));
  for (let { name, create } of INDEXES) {
    if (valid.has(name)) {
      continue;
    }
    pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${name};`);
    pgm.sql(create);
  }
};

exports.down = (pgm) => {
  pgm.noTransaction();
  for (let { name } of INDEXES) {
    pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${name};`);
  }
};
