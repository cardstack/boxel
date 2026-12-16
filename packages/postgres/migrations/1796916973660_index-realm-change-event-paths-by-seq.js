// An index on `realm_change_event_paths.seq`, which serves realm-historian's
// journal retention: it deletes expired events in batches, and each event's
// path rows with it, by `seq`. The primary key `(realm_id, path, seq)` can't
// find a `seq`'s rows without reading every path of the realm.
//
// CONCURRENTLY because an ordinary build takes a lock that blocks every
// insert into `realm_change_event_paths` for its whole duration, and every
// write to a realm that records history inserts into it. It cannot run inside
// a transaction, hence noTransaction(). node-pg-migrate logs
// `#> WARNING: Need to break single transaction! <` when applying this
// migration; that is expected, not a failure.
//
// An interrupted CONCURRENTLY build leaves an INVALID index under the target
// name, which `IF NOT EXISTS` would treat as done. The CREATE is therefore
// preceded by an unconditional DROP, so a retry rebuilds it.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS realm_change_event_paths_seq_idx;`,
  );
  pgm.sql(`
    CREATE INDEX CONCURRENTLY realm_change_event_paths_seq_idx
      ON realm_change_event_paths (seq);
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS realm_change_event_paths_seq_idx;`,
  );
};
