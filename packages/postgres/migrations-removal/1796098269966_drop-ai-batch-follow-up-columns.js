// Drops the `ai_batches` columns and indexes of a batch's separate follow-up
// run. A run that sends a batch waits on it and replays its own journal once
// the batch is answered, so nothing reads these:
//
// - `follow_up_run_id`, `follow_up_dropped_at` and their partial index
//   `ai_batches_follow_up_due_idx`
// - `follow_up_held_at`, `follow_up_acts_as`, `follow_up_resumed_at` and
//   their partial index `ai_batches_follow_up_held_idx`
// - `follow_up_results_read_at`, whose values `results_read_at` carries
//
// `up()` runs in one transaction. Dropping a column only changes the catalog,
// so the table's ACCESS EXCLUSIVE lock is held briefly.
//
// `down()` puts the columns and indexes back empty: the values they held are
// gone. It builds the indexes CONCURRENTLY, outside a transaction, so the
// build doesn't block the batch path's or the settle job's writes.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`DROP INDEX IF EXISTS ai_batches_follow_up_due_idx`);
  pgm.sql(`DROP INDEX IF EXISTS ai_batches_follow_up_held_idx`);
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS follow_up_run_id,
      DROP COLUMN IF EXISTS follow_up_dropped_at,
      DROP COLUMN IF EXISTS follow_up_held_at,
      DROP COLUMN IF EXISTS follow_up_acts_as,
      DROP COLUMN IF EXISTS follow_up_resumed_at,
      DROP COLUMN IF EXISTS follow_up_results_read_at
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS follow_up_run_id uuid,
      ADD COLUMN IF NOT EXISTS follow_up_dropped_at timestamptz,
      ADD COLUMN IF NOT EXISTS follow_up_held_at timestamptz,
      ADD COLUMN IF NOT EXISTS follow_up_acts_as text,
      ADD COLUMN IF NOT EXISTS follow_up_resumed_at timestamptz,
      ADD COLUMN IF NOT EXISTS follow_up_results_read_at timestamptz
  `);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ai_batches_follow_up_due_idx`);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY ai_batches_follow_up_due_idx
      ON ai_batches (deadline, batch_id)
      WHERE follow_up_run_id IS NULL AND follow_up_dropped_at IS NULL
  `);
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ai_batches_follow_up_held_idx`);
  pgm.sql(`
    CREATE INDEX CONCURRENTLY ai_batches_follow_up_held_idx
      ON ai_batches (automation_id)
      WHERE follow_up_held_at IS NOT NULL
  `);
};
