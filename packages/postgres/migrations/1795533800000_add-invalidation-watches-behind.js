// Whether a derived field reads, at any depth, a field that is due.
//
// A field that waits for a read is refreshed by nothing else, so a field
// above it is not made due by the change beneath: its value is old and no
// refresh is coming until it is read. `behind_since` says so. It is set when
// the field beneath is marked, up through every level, so a read learns it
// from the card's own watch row and asks nothing of the levels beneath, and
// it is cleared when a read has brought the field and what it reads up to
// date.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches
      ADD COLUMN IF NOT EXISTS behind_since timestamptz
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches DROP COLUMN IF EXISTS behind_since
  `);
};
