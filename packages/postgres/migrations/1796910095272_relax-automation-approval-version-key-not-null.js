// Lets `automation_key_approvals.version_key` and `call_api_calls` be null.
// A realm server that writes an approval with only its `capability_key` and
// `caps` leaves both empty, and it serves before the removal phase drops
// them (`migrations-removal/1796909083355_drop-automation-approval-version-key.js`),
// so the columns must accept that write once this additive phase has run.
//
// Dropping NOT NULL only changes the catalog, so the table's ACCESS
// EXCLUSIVE lock is held briefly.
//
// `down()` fills an approval missing either value, `version_key` with its
// `capability_key` and `call_api_calls` with its `callApiCalls` ceiling (or
// the cap its `version` names), and makes both NOT NULL again. Nothing
// compares either column, so these values only stand in for ones the
// approval was never written with.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_key_approvals
      ALTER COLUMN version_key DROP NOT NULL,
      ALTER COLUMN call_api_calls DROP NOT NULL
  `);
};

exports.down = (pgm) => {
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
