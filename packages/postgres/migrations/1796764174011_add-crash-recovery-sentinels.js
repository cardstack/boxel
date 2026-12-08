// One row per running realm server, written when it starts listening for
// index notifications. UNLOGGED on purpose: Postgres empties every unlogged
// table when it recovers from a crash or fails over to a standby, and that
// takes the unlogged index tables (`boxel_index`, `realm_generations`) with
// it. A realm server that finds its own row gone after its database
// connection comes back knows the index was emptied, which no write can hide
// (a write recreates a realm's `realm_generations` row, not this one).
//
// A realm server deletes its row when it shuts down. A process killed before
// it could leaves its row until the next crash empties the table.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE UNLOGGED TABLE crash_recovery_sentinels (
      process_id varchar PRIMARY KEY
    )
  `);
};

exports.down = (pgm) => {
  pgm.dropTable('crash_recovery_sentinels');
};
