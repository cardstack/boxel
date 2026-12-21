exports.shorthands = undefined;

// The shadow indexer's results: one row per URL each `shadow_index` job
// checked, appended, so parity and speed can be read over time. The browser
// indexer stays the indexer of record; nothing reads this table to serve a
// request, and the job never writes `boxel_index`.
//
// - `node_row` is the row the Node indexer produced (null when it produced
//   none, as on a `rejected` verdict).
// - `verdict` is `match`, `mismatch`, `superseded`, `timeout` or `rejected`,
//   and `reason` its reason code, such as `node-producer-unavailable`.
// - `differences` lists each mismatching column and JSON path, with its
//   allowed-difference code when it has one. Paths and codes only, never
//   field values.
// - `browser_cost_ms` is the committed row's index visit round trip
//   (`diagnostics.indexVisitClientMs.indexVisit`) and `node_cost_ms` the Node
//   indexer's time from reading the file to having the row ready.
// - `browser_generation` is the committed row's generation the check read.
// - `pass_id` is the index pass that wrote the committed row the check read
//   (its `diagnostics.passId`), and `pass_committed_at` that pass's ledger
//   commit time, so `checked_at - pass_committed_at` is the shadow lag.
// - `indexer_version` is the Node indexer's build hash, null until it exists.
//
// Times are epoch milliseconds. Each job deletes its own realm's rows older
// than the retention window, which `(realm_url, checked_at)` serves.
exports.up = (pgm) => {
  pgm.createTable('shadow_index', {
    id: { type: 'bigserial', primaryKey: true },
    realm_url: { type: 'varchar', notNull: true },
    url: { type: 'varchar', notNull: true },
    job_id: { type: 'integer' },
    pass_id: { type: 'varchar' },
    browser_generation: { type: 'integer' },
    verdict: { type: 'varchar', notNull: true },
    reason: { type: 'varchar' },
    node_row: { type: 'jsonb' },
    differences: { type: 'jsonb' },
    browser_cost_ms: { type: 'double precision' },
    node_cost_ms: { type: 'double precision' },
    indexer_version: { type: 'varchar' },
    pass_committed_at: { type: 'bigint' },
    checked_at: { type: 'bigint', notNull: true },
  });
  pgm.createIndex('shadow_index', ['realm_url', 'checked_at']);
  pgm.createIndex('shadow_index', ['realm_url', 'url', 'checked_at']);
};

exports.down = (pgm) => {
  pgm.dropTable('shadow_index');
};
