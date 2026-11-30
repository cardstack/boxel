// Whether a save wrote a derived field's value over the one the server
// computes.
//
// A field marked so holds the written value and is not refreshed until a
// save clears it. The flag lives here, beside the value, because only the
// server writes this table: a card's file is whatever a client last sent, so
// a member of the file could not be kept from one.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches
      ADD COLUMN IF NOT EXISTS overridden boolean NOT NULL DEFAULT false
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches DROP COLUMN IF EXISTS overridden
  `);
};
