// Validates the checks the file traffic migration added NOT VALID, and adds the
// index that makes a file traffic charge write once: one per automation, UTC
// day and payer, with a row per credit bucket it draws from. The index also
// finds the last day each payer was charged for.
//
// VALIDATE CONSTRAINT takes a lock that lets charges keep writing while it
// scans the existing rows, and the index is built CONCURRENTLY.
//
// noTransaction() commits the earlier migration first. In one transaction with
// it, its exclusive lock on each table would last through this scan. An
// interrupted CONCURRENTLY build leaves an INVALID index under the target
// name, so the CREATE is preceded by an unconditional DROP, and a retry builds
// it again.

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    ALTER TABLE credit_charge_usage
      VALIDATE CONSTRAINT credit_charge_usage_unit_check
  `);
  pgm.sql(`
    ALTER TABLE credits_ledger
      VALIDATE CONSTRAINT credits_ledger_charge_reference_check
  `);
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS credits_ledger_file_traffic_once_idx`,
  );
  pgm.sql(`
    CREATE UNIQUE INDEX CONCURRENTLY credits_ledger_file_traffic_once_idx
      ON credits_ledger (automation_id, user_id, charge_day, credit_type)
      WHERE charge_kind = 'file_traffic'
  `);
};

exports.down = (pgm) => {
  pgm.noTransaction();
  pgm.sql(
    `DROP INDEX CONCURRENTLY IF EXISTS credits_ledger_file_traffic_once_idx`,
  );
};
