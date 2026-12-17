// Hand-off tokens: the single-use credential an account switch signs the app
// in with (ADR 061). Only a token's hash is stored, beside its user, the
// Matrix device it signs in as, the secure session it was minted under, when
// it expires and when it was used.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS handoff_tokens (
      token_hash varchar PRIMARY KEY,
      user_id varchar NOT NULL,
      device_id varchar NOT NULL,
      secure_session_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      expires_at timestamptz NOT NULL,
      used_at timestamptz
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS handoff_tokens_user_created
      ON handoff_tokens (user_id, created_at)
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS handoff_tokens_secure_session
      ON handoff_tokens (secure_session_id)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS handoff_tokens`);
};
