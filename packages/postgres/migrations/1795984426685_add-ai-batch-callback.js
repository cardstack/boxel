// `ai_batches.callback_key` holds the `X-OpenRouter-Idempotency-Key` of the
// completion webhook delivery that started the batch's run, and
// `callback_received_at` when it arrived. A delivery whose key matches is a
// repeat, and is dropped.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS callback_key text,
      ADD COLUMN IF NOT EXISTS callback_received_at timestamptz
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS callback_key,
      DROP COLUMN IF EXISTS callback_received_at
  `);
};
