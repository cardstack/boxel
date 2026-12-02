// The backoff for a batch that completed and whose results couldn't be read
// from OpenRouter, on `ai_batches`:
//
// - `unreadable_count` counts the times a pass of the batch's run found the
//   batch completed and couldn't read its results.
// - `retry_at` is when the tick may start the run's next pass again: each
//   attempt waits longer than the last, so a batch that stays unreadable costs
//   a read now and then, not every minute.
//
// They take over from `follow_up_unreadable_count` and `follow_up_retry_at`,
// whose values are copied across. The copy runs only while those columns
// exist, so a database that has already dropped them runs this migration
// harmlessly.
//
// The two pairs aren't kept in step after the copy. While a deploy rolls out,
// or after a rollback, code reading one pair doesn't see a backoff recorded in
// the other, so a batch that stays unreadable is read once more than its
// backoff allows and starts one step lower. That costs one extra read of the
// batch from OpenRouter, nothing more.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS unreadable_count integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS retry_at timestamptz
  `);
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'ai_batches'
          AND column_name = 'follow_up_unreadable_count'
      ) AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'ai_batches'
          AND column_name = 'follow_up_retry_at'
      ) THEN
        UPDATE ai_batches
          SET unreadable_count = follow_up_unreadable_count,
              retry_at = follow_up_retry_at
          WHERE follow_up_unreadable_count <> 0
             OR follow_up_retry_at IS NOT NULL;
      END IF;
    END
    $$
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS retry_at,
      DROP COLUMN IF EXISTS unreadable_count
  `);
};
