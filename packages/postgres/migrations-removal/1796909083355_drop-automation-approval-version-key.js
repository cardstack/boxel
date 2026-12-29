// Drops `automation_key_approvals.version_key` and `call_api_calls`, and
// `automation_runs.version_key` and `version_call_api_calls`. An approval
// and a run's recorded version match on `capability_key` and the caps
// (`caps`, `version_capability_key`, `version_caps`), and nothing reads or
// writes these four columns.
//
// Dropping a column only changes the catalog, so each table's ACCESS
// EXCLUSIVE lock is held briefly.
//
// `down()` puts the columns back as nullable, the shape
// `migrations/1796910095272_relax-automation-approval-version-key-not-null.js`
// gives them; reverting that migration fills an approval's pair and makes it
// NOT NULL again. A run's two columns stay null, as they are for a run no
// attempt has recorded a version for.
//
// The tables are server-only, and excluded from the SQLite schema dump.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_key_approvals
      DROP COLUMN IF EXISTS version_key,
      DROP COLUMN IF EXISTS call_api_calls
  `);
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP COLUMN IF EXISTS version_key,
      DROP COLUMN IF EXISTS version_call_api_calls
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS version_key text,
      ADD COLUMN IF NOT EXISTS version_call_api_calls integer
  `);
  pgm.sql(`
    ALTER TABLE automation_key_approvals
      ADD COLUMN IF NOT EXISTS version_key text,
      ADD COLUMN IF NOT EXISTS call_api_calls integer
  `);
};
