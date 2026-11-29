// Batched AI as one run (ADR 030 §1.2, §1.6). A run whose pass sends its AI
// requests as one batch waits, in a state of its own, and its next pass
// replays the run's journal.
//
// - `automation_runs.state` gains `waiting`.
// - `automation_runs.pass_started_at` is when the run's current pass
//   started, which its time limit counts from; null while it waits. A run
//   running now keeps its first start as its pass's start.
// - `automation_runs.overlay_base_attempt` names the attempt whose staged
//   files a run that has waited starts each later pass from.
// - `automation_runs.passes_tab_ms` is the tab time a run's passes took
//   before its current one, which comes off the time limit its passes share.
// - `automation_run_journals.script_hash` is the hash of the script the
//   journal was made with: a later pass of an edited script doesn't replay.
// - `automation_run_journals` keeps a waiting run's journal, one row per run,
//   with the job input its next pass is enqueued with. It goes with its run.
// - `ai_batches.results_read_at` records when a pass of the batch's run first
//   read the batch and got its results, carried over from the column the
//   batch's follow-up run recorded it in.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP CONSTRAINT IF EXISTS automation_runs_state_check,
      ADD CONSTRAINT automation_runs_state_check
        CHECK (state IN ('pending', 'running', 'waiting', 'complete', 'error', 'canceled')),
      ADD COLUMN IF NOT EXISTS pass_started_at timestamptz,
      ADD COLUMN IF NOT EXISTS overlay_base_attempt bigint,
      ADD COLUMN IF NOT EXISTS passes_tab_ms bigint NOT NULL DEFAULT 0
  `);
  pgm.sql(`
    UPDATE automation_runs SET pass_started_at = started_at
      WHERE state = 'running' AND pass_started_at IS NULL
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS automation_runs_waiting_idx
      ON automation_runs (automation_id)
      WHERE state = 'waiting'
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS automation_run_journals (
      run_id uuid PRIMARY KEY REFERENCES automation_runs (id) ON DELETE CASCADE,
      entries jsonb NOT NULL,
      chars integer NOT NULL,
      job_input jsonb,
      script_hash text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS results_read_at timestamptz
  `);
  pgm.sql(`
    UPDATE ai_batches SET results_read_at = follow_up_results_read_at
      WHERE results_read_at IS NULL AND follow_up_results_read_at IS NOT NULL
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches DROP COLUMN IF EXISTS results_read_at
  `);
  pgm.sql(`DROP TABLE IF EXISTS automation_run_journals`);
  pgm.sql(`DROP INDEX IF EXISTS automation_runs_waiting_idx`);
  pgm.sql(`
    UPDATE automation_runs SET state = 'canceled', finished_at = now()
      WHERE state = 'waiting'
  `);
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP CONSTRAINT IF EXISTS automation_runs_state_check,
      ADD CONSTRAINT automation_runs_state_check
        CHECK (state IN ('pending', 'running', 'complete', 'error', 'canceled')),
      DROP COLUMN IF EXISTS pass_started_at,
      DROP COLUMN IF EXISTS overlay_base_attempt,
      DROP COLUMN IF EXISTS passes_tab_ms
  `);
};
