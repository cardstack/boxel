// The credits a run's admission held for its AI (`ai_hold_credits`): a
// pessimistic estimate from the automation's past runs, which is part of the
// run's `cost_ceiling_credits` and covers the AI requests and batches it
// sends. Null when the automation had no past runs to estimate from, or for
// a run admitted before this column: then the run's hold grows with what its
// AI requests and batches reserve, each checked against the balance as it
// is made.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS ai_hold_credits numeric
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP COLUMN IF EXISTS ai_hold_credits
  `);
};
