// What a run needed on AI when the balance refused one of its AI requests or
// batches partway through (`ai_credits_needed`): what it had already spent and
// reserved, plus the reservation the balance didn't cover. The estimate a
// later run's admission holds for AI never drops below it, so an automation
// waiting for credits stays waiting until the balance covers what the refused
// run asked for. Null for every other run.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS ai_credits_needed numeric
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP COLUMN IF EXISTS ai_credits_needed
  `);
};
