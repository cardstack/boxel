// Drops `ai_batches.follow_up_unreadable_count` and
// `ai_batches.follow_up_retry_at`. The backoff for a batch that completed and
// whose results couldn't be read lives in `unreadable_count` and `retry_at`,
// which took over these columns' values, and nothing reads these two.
//
// Dropping a column only changes the catalog, so the table's ACCESS EXCLUSIVE
// lock is held briefly.
//
// `down()` puts the columns back and fills them from `unreadable_count` and
// `retry_at`, so code reading either pair starts from the same backoff.
// Nothing keeps the two pairs in step after that copy.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS follow_up_unreadable_count,
      DROP COLUMN IF EXISTS follow_up_retry_at
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS follow_up_unreadable_count integer NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS follow_up_retry_at timestamptz
  `);
  pgm.sql(`
    UPDATE ai_batches
      SET follow_up_unreadable_count = unreadable_count,
          follow_up_retry_at = retry_at
      WHERE unreadable_count <> 0
         OR retry_at IS NOT NULL
  `);
};
