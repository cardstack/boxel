// A run's staged removal (ADR 027 §1.2). A row with `removed` set stages the
// removal of the file at its path: it holds no bytes (`content` is empty and
// `size` is 0), the run's reads find nothing at the path, and the run's commit
// removes the file. A complete Preview keeps its removals with its batch, so
// `automation_preview_files` carries the flag too.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE run_overlay_files
      ADD COLUMN IF NOT EXISTS removed boolean NOT NULL DEFAULT false
  `);
  pgm.sql(`
    ALTER TABLE automation_preview_files
      ADD COLUMN IF NOT EXISTS removed boolean NOT NULL DEFAULT false
  `);
};

exports.down = (pgm) => {
  pgm.sql(`ALTER TABLE automation_preview_files DROP COLUMN IF EXISTS removed`);
  pgm.sql(`ALTER TABLE run_overlay_files DROP COLUMN IF EXISTS removed`);
};
