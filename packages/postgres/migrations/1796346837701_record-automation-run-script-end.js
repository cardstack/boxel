// `script_ended_at` is when a run's script ended and its commit began: the
// run task stamps it once the script has returned, before it asks any realm
// to commit. A run's last milestone ends there, and a run that ends with an
// error after it failed in its commit, not in a milestone. That holds for a
// commit a realm refuses before the run claims it (`commit_started_at`), and
// for one whose claim is released, which `commit_started_at` alone doesn't
// record.
//
// A row without it reads `commit_started_at` in its place.

exports.up = (pgm) => {
  pgm.sql(
    `ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS script_ended_at timestamptz`,
  );
};

exports.down = (pgm) => {
  pgm.sql(`ALTER TABLE automation_runs DROP COLUMN IF EXISTS script_ended_at`);
};
