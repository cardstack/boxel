// A search's page total counts the realm's live rows. Without an index that
// carries the liveness columns, that count reads every row of boxel_index,
// across all realms: a cold first search of a 114,000-card realm read 774 MB
// and took 8.7 s. This partial covering index answers the count from the
// index alone (19 MB for the same realm).
//
// The WHERE clause repeats the search's liveness predicate exactly, so the
// planner can prove the index applies. It is built concurrently so writes
// to boxel_index carry on while it builds; IF NOT EXISTS keeps it a no-op
// where the index was already created by hand.

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    CREATE INDEX CONCURRENTLY IF NOT EXISTS boxel_index_live_realm_type_cover
      ON boxel_index (realm_url, type) INCLUDE (url, generation)
      WHERE ((is_deleted = FALSE OR is_deleted IS NULL) AND NOT COALESCE(has_error, FALSE))
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS boxel_index_live_realm_type_cover`);
};
