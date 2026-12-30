// An index over `boxel_index.indexer_version`, for the query the column exists
// for: a realm's rows that another version of the Node indexer computed.
//
// Keyed `(realm_url, indexer_version)`, equality column first, because rows are
// indexed again one realm at a time. A btree can't walk `<>`, so the query has
// to spell "differs" as two ranges:
//
//   realm_url = $1 AND (indexer_version < $2 OR indexer_version > $2)
//     AND is_deleted IS NOT TRUE
//
// The last condition is a filter on the rows the ranges find. A deleted row
// keeps its version and is never visited again, so without it the query would
// return the row for good.
//
// Each range is a scan of this index that reads only rows of other versions. With
// `<>`, every Node row of the realm is read and then filtered, including when
// none differ, which is the usual answer.
//
// Partial, because neither range matches null, which is what every row a
// browser rendered has.
//
// CONCURRENTLY because an ordinary build takes a lock that blocks writes for
// its whole duration, and `boxel_index` is both the largest table here and one
// the previous revision is still writing to while this runs — the additive
// phase applies before the new code is deployed. It cannot run inside a
// transaction, hence noTransaction(). node-pg-migrate logs
// `#> WARNING: Need to break single transaction! <` when applying this
// migration; that is expected, not a failure.
//
// Separate from the migration that adds the column so a build that is
// interrupted does not take the column with it on retry.
//
// An interrupted CONCURRENTLY build leaves an INVALID index under the target
// name, which the planner ignores and `IF NOT EXISTS` would treat as done. The
// CREATE is therefore preceded by an unconditional DROP, so a retry rebuilds
// it.
//
// `boxel_index_pending` gets no index: its rows live only until their pass
// commits, and nothing looks for old ones there.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS boxel_index_indexer_version_index;`,
  );
  pgm.sql(`
    CREATE INDEX CONCURRENTLY boxel_index_indexer_version_index
      ON boxel_index (realm_url, indexer_version)
      WHERE indexer_version IS NOT NULL;
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS boxel_index_indexer_version_index;`,
  );
};
