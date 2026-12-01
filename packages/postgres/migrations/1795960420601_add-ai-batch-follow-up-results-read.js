// `ai_batches.follow_up_results_read_at` records when the batch's follow-up
// run first read the batch for its results and got them: the batch had
// completed and no run had found it late. The console reads a batch as
// completed from this, rather than from the follow-up's run state, since a
// follow-up can start, or end, before it reads the batch at all.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS follow_up_results_read_at timestamptz
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS follow_up_results_read_at
  `);
};
