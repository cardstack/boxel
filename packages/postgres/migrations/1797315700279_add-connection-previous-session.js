// Boxel Connect renewal (ADR 052): a renewal replaces a connection's current
// session and keeps the one it replaced, with when, so a racing tab that
// presents the replaced session just after is given the same successor rather
// than ending the connection. Presenting it any later, or after its successor
// was itself renewed, ends the connection.
//
// Server-only: `realm_connections` is excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE realm_connections
      ADD COLUMN IF NOT EXISTS previous_jti text,
      ADD COLUMN IF NOT EXISTS previous_jti_rotated_at timestamptz
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE realm_connections
      DROP COLUMN IF EXISTS previous_jti_rotated_at,
      DROP COLUMN IF EXISTS previous_jti
  `);
};
