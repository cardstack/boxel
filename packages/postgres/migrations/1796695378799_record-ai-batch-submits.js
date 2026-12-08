// One `ai_batch_submits` row per batch submit in flight to OpenRouter (ADR
// 030 §1.4). The submit handler writes it before it sends the submit, keyed by
// the reservation the batch takes on its run's AI spending cap
// (`run_ai_reservation`), with what an operator needs to record the batch:
// the run, the person it acted as, its realm and automation (canonical
// identifiers, as `ai_batches` spells them), the model, the request count and
// the estimate. `sent_at` is when the submit was sent, and `answer_by` when
// the handler stops waiting for OpenRouter's answer (its outbound total
// timeout from `sent_at`).
//
// The handler drops the row once the submit's outcome is known: OpenRouter
// refused it, or it never left, or its batch's `ai_batches` row is written. A
// submit whose outcome stays unknown is reported to Sentry, and the handler
// stamps `reported_at`. A row the handler never got back to is a submit cut
// off by a process stop: the settle job reports each row with no
// `ai_batches` row whose `answer_by` has passed with a margin, and stamps
// `reported_at` as it claims it, so it is reported once. That reads only
// this environment's database, so a shared OpenRouter workspace raises no
// report for another environment's batch. The settle job also drops each row
// whose `ai_batches` row exists (an operator recorded the batch, or the
// handler stopped before it dropped the row), and each reported row older
// than a batch's credit hold, by when OpenRouter has deleted its results.
//
// `ai_batches_run_ai_reservation_idx` serves the search for a submit's
// `ai_batches` row by its reservation.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS ai_batch_submits (
      run_ai_reservation text PRIMARY KEY,
      run_id uuid NOT NULL,
      acts_as text NOT NULL,
      realm text NOT NULL,
      automation_id text NOT NULL,
      model text NOT NULL,
      request_count integer NOT NULL,
      estimated_usd numeric NOT NULL,
      sent_at timestamptz NOT NULL DEFAULT now(),
      answer_by timestamptz NOT NULL,
      reported_at timestamptz
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS ai_batch_submits_unreported_idx
      ON ai_batch_submits (answer_by)
      WHERE reported_at IS NULL
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS ai_batches_run_ai_reservation_idx
      ON ai_batches (run_ai_reservation)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP INDEX IF EXISTS ai_batches_run_ai_reservation_idx`);
  pgm.sql(`DROP TABLE IF EXISTS ai_batch_submits`);
};
