exports.shorthands = undefined;

// Which version of the Node indexer computed each index row.
//
// `indexer_version` is a hash of the code that shapes what the Node indexer
// writes (`packages/runtime-common/indexer-version.ts`). A row whose version
// differs from the running one was computed by code that has since changed,
// which is the population to index again after a deploy. A hash has no order,
// so the question is "differs from", never "below".
//
// It is to a row Node computed what `host_shell_generation` is to one a
// browser rendered, and a row has at most one of the two.
//
// Nullable, with no default and no backfill: null means Node didn't compute
// the row, which is true of every row written before this column existed.
// Adding such a column is a catalog edit and is instant. The index over it is
// built by the next migration, concurrently.
//
// This column is a write stamp. Nothing that decides whether a row is live may
// read it.
//
// `boxel_index_pending` takes the column too: a commit copies every
// production column out of the pending row.
exports.up = (pgm) => {
  for (let table of ['boxel_index', 'boxel_index_pending']) {
    pgm.addColumn(table, {
      indexer_version: { type: 'varchar' },
    });
  }
};

exports.down = (pgm) => {
  for (let table of ['boxel_index', 'boxel_index_pending']) {
    pgm.dropColumn(table, 'indexer_version');
  }
};
