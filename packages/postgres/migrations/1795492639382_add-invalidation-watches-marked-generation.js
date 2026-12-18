// The generation of the commit that last marked an invalidation watch as due.
//
// A refresh notes it when it starts reading and clears the mark only if it
// has not moved since, in the statement that stores the value. That is what
// keeps a mark that arrives while a refresh is reading from being cleared by
// it, whichever process the mark and the refresh run in.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches
      ADD COLUMN IF NOT EXISTS marked_generation bigint
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE invalidation_watches DROP COLUMN IF EXISTS marked_generation
  `);
};
