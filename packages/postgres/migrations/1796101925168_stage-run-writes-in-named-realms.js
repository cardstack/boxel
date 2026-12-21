// An automation run's writes to another realm its card gives `write` (ADR 026
// §1.6) are staged in the run's overlay like its writes to its own realm, and
// commit as that realm's own batch.
//
// - `run_overlay_files.granted_realm` and
//   `automation_preview_files.granted_realm` name the realm a staged file is
//   for: the URL the named realm is served at, or '' for the automation's own
//   realm, which every row staged before this column existed is for. A unique
//   index on the realm and the path lets two realms each stage a file at the
//   same realm-local path once the removal phase makes it the primary key in
//   place of the one without the realm. Until then the key without the realm
//   still holds, so for the length of the rollout a run that stages one
//   realm-local path in two realms fails at the second staging. Only a run
//   of a card that gives another realm `write` stages in two realms.
// - `automation_run_realm_commits` holds one row for each realm whose batch a
//   run's commit claimed: `started_at` when the realm claimed it, and
//   `committed_at` once the batch landed. `realm_url` is the URL the realm is
//   served at. A run that writes other realms decides its commit once, for
//   every realm together, in one transaction: each realm's row then carries
//   `decided_at` and the `attempt` whose overlay holds the realm's files, and
//   `applying_at` while a request is writing the realm's batch, so two never
//   write it at once, and `last_tried_at` when a request last failed to land
//   it, so later passes back off a realm that keeps refusing. The run's own `commit_started_at` is when its commit was
//   claimed or decided, and its `committed_at` when every realm's batch had
//   landed. Deleting the run row deletes its rows. The table is server-only,
//   and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE run_overlay_files
      ADD COLUMN IF NOT EXISTS granted_realm text NOT NULL DEFAULT ''
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS run_overlay_files_realm_path
      ON run_overlay_files (run_id, attempt, granted_realm, path)
  `);
  pgm.sql(`
    ALTER TABLE automation_preview_files
      ADD COLUMN IF NOT EXISTS granted_realm text NOT NULL DEFAULT ''
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS automation_preview_files_realm_path
      ON automation_preview_files (run_id, granted_realm, path)
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS automation_run_realm_commits (
      run_id uuid NOT NULL REFERENCES automation_runs (id) ON DELETE CASCADE,
      realm_url text NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(),
      committed_at timestamptz,
      attempt bigint,
      decided_at timestamptz,
      applying_at timestamptz,
      last_tried_at timestamptz,
      PRIMARY KEY (run_id, realm_url)
    )
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS automation_run_realm_commits`);
  pgm.sql(`DROP INDEX IF EXISTS automation_preview_files_realm_path`);
  pgm.sql(`
    ALTER TABLE automation_preview_files DROP COLUMN IF EXISTS granted_realm
  `);
  pgm.sql(`DROP INDEX IF EXISTS run_overlay_files_realm_path`);
  pgm.sql(`
    ALTER TABLE run_overlay_files DROP COLUMN IF EXISTS granted_realm
  `);
};
