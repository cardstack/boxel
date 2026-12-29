exports.shorthands = undefined;

// Applying the BXL codemod to realms: what each realm's `realm_codemods` row
// holds for it, and the batches an operator starts.
//
// On `realm_codemods`:
//
// - `notice_released_at` is when the realm's owner could first see its report,
//   in epoch milliseconds. Null until an operator releases it. A dry run
//   leaves it as it is.
// - `reverted` lists the paths of the files whose owner put back what the
//   codemod had converted. The codemod leaves them alone from then on.
// - `applying` describes a commit that is being made, and is null otherwise:
//   `entry` is what `applied` gains once it lands, and `erroredBefore` the
//   realm's files that had error rows before it. One whose job has ended is
//   from a job that died, and may have landed.
//
// `codemod_batches` holds one row for each batch, and at most one is open at a
// time. `waiting` is the realms still to convert, in order. `in_flight` has one
// entry for each realm whose conversion, or the indexing it caused, hasn't
// ended, and `results` one for each realm that has. A batch with a
// `paused_reason` starts no more realms. `notice_period_ms` is how long an
// owner must have had the report. `notice_waived` says the operator waived that
// for the realms of the batch.
//
// `codemod_batches` is server-only, and excluded from the SQLite schema dump
// as `realm_codemods` is.
exports.up = (pgm) => {
  pgm.addColumns(
    'realm_codemods',
    { notice_released_at: { type: 'bigint' } },
    { ifNotExists: true },
  );
  pgm.addColumns('realm_codemods', {
    reverted: { type: 'jsonb', notNull: true, default: '[]' },
    applying: { type: 'jsonb' },
  });
  pgm.createTable('codemod_batches', {
    id: 'id',
    created_at: {
      type: 'timestamp',
      notNull: true,
      default: pgm.func('current_timestamp'),
    },
    finished_at: { type: 'timestamp' },
    paused_reason: { type: 'varchar' },
    waiting: { type: 'jsonb', notNull: true },
    in_flight: { type: 'jsonb', notNull: true, default: '[]' },
    results: { type: 'jsonb', notNull: true, default: '[]' },
    at_once: { type: 'integer', notNull: true },
    notice_period_ms: { type: 'bigint', notNull: true },
    notice_waived: { type: 'boolean', notNull: true },
    include_reverted: { type: 'boolean', notNull: true },
  });
  pgm.createIndex('codemod_batches', '(finished_at IS NULL)', {
    name: 'codemod_batches_one_open',
    unique: true,
    where: 'finished_at IS NULL',
  });
};

exports.down = (pgm) => {
  pgm.dropTable('codemod_batches', { ifExists: true });
  // `notice_released_at` stays: the migration that adds the owners' notices has
  // it too.
  pgm.dropColumns('realm_codemods', ['reverted', 'applying'], {
    ifExists: true,
  });
};
