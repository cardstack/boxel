// Keys `run_overlay_files` and `automation_preview_files` by the realm a file
// is staged for as well as its path, so a run may stage a file at the same
// realm-local path in its own realm and in another realm it writes. The
// unique index the additive phase built becomes each table's primary key, in
// place of the key without the realm. Post-deploy, because the previous
// revision's `ON CONFLICT (run_id, attempt, path)` needs the old key until it
// drains.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE run_overlay_files
      DROP CONSTRAINT IF EXISTS run_overlay_files_pkey,
      ADD CONSTRAINT run_overlay_files_pkey
        PRIMARY KEY USING INDEX run_overlay_files_realm_path
  `);
  pgm.sql(`
    ALTER TABLE automation_preview_files
      DROP CONSTRAINT IF EXISTS automation_preview_files_pkey,
      ADD CONSTRAINT automation_preview_files_pkey
        PRIMARY KEY USING INDEX automation_preview_files_realm_path
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE run_overlay_files
      DROP CONSTRAINT IF EXISTS run_overlay_files_pkey,
      ADD CONSTRAINT run_overlay_files_pkey PRIMARY KEY (run_id, attempt, path)
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS run_overlay_files_realm_path
      ON run_overlay_files (run_id, attempt, granted_realm, path)
  `);
  pgm.sql(`
    ALTER TABLE automation_preview_files
      DROP CONSTRAINT IF EXISTS automation_preview_files_pkey,
      ADD CONSTRAINT automation_preview_files_pkey PRIMARY KEY (run_id, path)
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS automation_preview_files_realm_path
      ON automation_preview_files (run_id, granted_realm, path)
  `);
};
