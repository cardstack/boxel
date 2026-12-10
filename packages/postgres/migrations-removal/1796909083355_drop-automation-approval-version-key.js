// Drops `automation_key_approvals.version_key` and `call_api_calls`, and
// `automation_runs.version_key` and `version_call_api_calls`. An approval
// and a run's recorded version match on `capability_key` and the caps
// (`caps`, `version_capability_key`, `version_caps`), and nothing reads or
// writes these four columns.
//
// Dropping a column only changes the catalog, so each table's ACCESS
// EXCLUSIVE lock is held briefly.
//
// `down()` puts the columns back. An approval's `version_key` is filled with
// its `capability_key` and its `call_api_calls` with its `callApiCalls`
// ceiling (or the cap its `version` names), so the columns can be NOT NULL
// again. Nothing compares either column, so these values only stand in for
// the ones the approval was written with. A run's two columns stay null, as
// they are for a run no attempt has recorded a version for.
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
  pgm.sql(`
    UPDATE automation_key_approvals
      SET version_key = COALESCE(version_key, capability_key, ''),
          call_api_calls = COALESCE(
            call_api_calls,
            (caps ->> 'callApiCalls')::integer,
            (version -> 'caps' ->> 'callApiCalls')::integer,
            0
          )
      WHERE version_key IS NULL
         OR call_api_calls IS NULL
  `);
  pgm.sql(`
    ALTER TABLE automation_key_approvals
      ALTER COLUMN version_key SET NOT NULL,
      ALTER COLUMN call_api_calls SET NOT NULL
  `);
};
