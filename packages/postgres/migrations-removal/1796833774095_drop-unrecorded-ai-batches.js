// Drops `unrecorded_ai_batches`. The batch settle job doesn't read
// OpenRouter's batch list, so nothing writes or reads the table. A submit
// that may have left a batch with no `ai_batches` row is reported to Sentry
// under the `ai-batch-submit` tag: by the submit handler when it can't learn
// the outcome, or by the settle job from `ai_batch_submits` when a process
// stop cut the submit off.
//
// `down()` recreates the table empty, with the columns it had before the
// drop. Its rows aren't restored.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS unrecorded_ai_batches`);
};

exports.down = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS unrecorded_ai_batches (
      batch_id text PRIMARY KEY,
      model text,
      status text,
      request_count integer,
      cost_usd numeric,
      created_at timestamptz,
      found_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      resolution text
    )
  `);
};
