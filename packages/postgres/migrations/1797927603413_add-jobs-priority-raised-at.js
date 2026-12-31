// When a coalesce join last raised the job's priority. A job's wait is
// measured from `created_at`, but a job that a later, higher-priority publish
// joined has only been waiting at its current priority since that join. The
// claim reports both, so a sweep job that a user's publish raised to the user
// tier does not read as a user who waited for hours.
//
// Nullable: a null means the priority was never raised, and the job has
// waited at its priority since `created_at`. Rows written before this column
// existed read the same way, so nothing needs a backfill. `timestamp`, like
// `created_at`, so the two compare on the same clock.
exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.addColumn(
    'jobs',
    {
      priority_raised_at: { type: 'timestamp' },
    },
    { ifNotExists: true },
  );
};

exports.down = (pgm) => {
  pgm.dropColumn('jobs', 'priority_raised_at');
};
