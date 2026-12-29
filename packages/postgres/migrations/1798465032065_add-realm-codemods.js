exports.shorthands = undefined;

// Where each realm stands with the BXL codemod: what its last dry run found,
// and what was applied to it. One row per realm, made by the realm's first dry
// run. It goes when the realm's `realm_registry` row does, and follows that
// row's URL.
//
// - `state` is `reported`, `converted`, `partly-converted`, `nothing-to-do` or
//   `skipped`, and `skip_reason` says why a realm was skipped.
// - `report` is the codemod's `RealmReport`: names, module URLs, reason codes,
//   counts and hashes, never source text or a card's values. Its `files` holds
//   the content hash of each file it read, and whether the codemod would change
//   it. Null for a skipped realm.
// - `translator_version` is the build hash of the codemod and the translator it
//   runs (`codemodVersion()`).
// - `applied` lists what was applied, oldest first. A dry run replaces every
//   other column and leaves this one.
//
// `dry_run_at` is in epoch milliseconds.
exports.up = (pgm) => {
  pgm.createTable('realm_codemods', {
    realm_url: {
      type: 'varchar',
      primaryKey: true,
      references: 'realm_registry(url)',
      onDelete: 'CASCADE',
      onUpdate: 'CASCADE',
    },
    state: { type: 'varchar', notNull: true },
    skip_reason: { type: 'varchar' },
    report: { type: 'jsonb' },
    translator_version: { type: 'varchar', notNull: true },
    job_id: { type: 'integer' },
    dry_run_at: { type: 'bigint', notNull: true },
    applied: { type: 'jsonb', notNull: true, default: '[]' },
  });
};

exports.down = (pgm) => {
  pgm.dropTable('realm_codemods');
};
