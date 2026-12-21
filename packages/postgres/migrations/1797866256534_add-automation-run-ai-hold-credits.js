// The credits a run's admission held for its AI (`ai_hold_credits`): a
// pessimistic estimate from the automation's past runs, part of the run's
// `cost_ceiling_credits`, or 0 when those runs spent nothing on AI. A later
// pass raises it to what the run has already spent and reserved. A
// reservation past it is checked against the balance and adds to the run's
// hold. Null for a run admitted before this
// column, whose `cost_ceiling_credits` already covers its AI spending cap.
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
