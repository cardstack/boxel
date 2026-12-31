exports.shorthands = undefined;

// How the rows of each definition's cards have compared with the browser's,
// kept after the `shadow_index` rows it comes from are deleted. The shadow job
// writes both tables in the statement that records its checks.
//
// Only a check that compared rows counts: `match`, and the failures `mismatch`
// and `timeout`. A `superseded` or `rejected` one counts neither way.
//
// `shadow_row_history` has one row per definition, across every realm that
// holds its cards.
//
// - `definition` is `module/name`, as `shadow_index.definition` spells it.
// - `first_checked_at` is the first check that counts, `last_matched_at` the
//   latest match and `last_failed_at` the latest failure, in epoch
//   milliseconds.
// - `last_failed_url` and `last_failed_version` are the card and the
//   `indexer_version` of that failure.
//
// A history lasts through edits to its module, and through the module being
// deleted and made again while the realm lives. It goes with the realm.
//
// `shadow_failing_cards` has one row per card whose latest check that counts
// failed, however long ago. The next match on the card deletes it. Changing the
// card's type doesn't, and once the card is deleted its row stays until the
// realm's next shadow job, so a reader counts a row only while the card has a
// live `boxel_index` row that names no other type.
exports.up = (pgm) => {
  pgm.createTable('shadow_row_history', {
    definition: { type: 'varchar', primaryKey: true },
    first_checked_at: { type: 'bigint', notNull: true },
    last_matched_at: { type: 'bigint' },
    last_failed_at: { type: 'bigint' },
    last_failed_url: { type: 'varchar' },
    last_failed_version: { type: 'varchar' },
  });
  pgm.createTable('shadow_failing_cards', {
    realm_url: { type: 'varchar', notNull: true, primaryKey: true },
    url: { type: 'varchar', notNull: true, primaryKey: true },
    definition: { type: 'varchar', notNull: true },
    failed_at: { type: 'bigint', notNull: true },
    indexer_version: { type: 'varchar' },
  });
  pgm.createIndex('shadow_failing_cards', 'definition');
};

exports.down = (pgm) => {
  pgm.dropTable('shadow_failing_cards');
  pgm.dropTable('shadow_row_history');
};
