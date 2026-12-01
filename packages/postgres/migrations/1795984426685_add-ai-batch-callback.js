// `ai_batches.callback_key` holds the event id (or, for an event without
// one, the `X-OpenRouter-Idempotency-Key`) of the completion webhook
// delivery the batch handled, and `callback_received_at` when it arrived. A
// delivery whose key matches is a repeat, and is dropped. `waiting_checked_at` records when the minute
// tick last tried to read the batch's status for its waiting run, whatever
// came of it, so the tick reads the batches it tried longest ago first.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS callback_key text,
      ADD COLUMN IF NOT EXISTS callback_received_at timestamptz,
      ADD COLUMN IF NOT EXISTS waiting_checked_at timestamptz
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS callback_key,
      DROP COLUMN IF EXISTS callback_received_at,
      DROP COLUMN IF EXISTS waiting_checked_at
  `);
};
