// The credits an unsettled batch holds against its payer's balance
// (`held_credits`): a pessimistic estimate of its bill from what its
// automation's recent batches billed per request, no more than
// `reserved_credits`, its worst case, which its run's AI spending cap still
// counts. Null for a batch recorded before this column, which holds its
// whole reservation.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      ADD COLUMN IF NOT EXISTS held_credits numeric
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE ai_batches
      DROP COLUMN IF EXISTS held_credits
  `);
};
