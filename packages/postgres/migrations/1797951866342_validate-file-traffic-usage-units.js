// Validates the `credit_charge_usage` unit check the file traffic migration
// added NOT VALID. VALIDATE CONSTRAINT takes a lock that lets charges keep
// writing while it scans the existing rows.
//
// noTransaction() commits that migration first. In one transaction with it, its
// exclusive lock on the table would last through this scan.

exports.up = (pgm) => {
  pgm.noTransaction();
  pgm.sql(`
    ALTER TABLE credit_charge_usage
      VALIDATE CONSTRAINT credit_charge_usage_unit_check
  `);
};

// Validating changes nothing to undo.
exports.down = () => {};
