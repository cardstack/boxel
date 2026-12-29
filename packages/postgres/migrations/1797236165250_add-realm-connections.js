// Boxel Connect (ADR 052).
//
// A row of `realm_connections` is one visitor connected to one realm on one
// host URL from one device. Reconnecting on the same device updates the live
// row rather than adding one. A realm accepts a connect session only while
// its row has no `ended_at` and names the session as `current_jti`. Deleting
// the host URL deletes its connections.
//
// A row of `realm_connect_codes` is a single-use code the secure origin hands
// a site, which the site exchanges at the realm for a connect session. Only
// the code's hash is stored.
//
// Server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS realm_connections (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      realm_url text NOT NULL,
      host_url_id uuid NOT NULL REFERENCES realm_host_urls (id) ON DELETE CASCADE,
      device_id text NOT NULL,
      device_label text,
      current_jti text,
      current_jti_issued_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_signed_in_at timestamptz,
      last_renewed_at timestamptz,
      ended_at timestamptz,
      ended_reason text
    )
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS realm_connections_live_idx
      ON realm_connections (user_id, realm_url, host_url_id, device_id)
      WHERE ended_at IS NULL
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS realm_connections_host_url_id_idx
      ON realm_connections (host_url_id)
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS realm_connect_codes (
      code_hash text PRIMARY KEY,
      connection_id uuid NOT NULL REFERENCES realm_connections (id) ON DELETE CASCADE,
      nonce_hash text NOT NULL,
      origin text NOT NULL,
      expires_at timestamptz NOT NULL,
      used_at timestamptz
    )
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS realm_connect_codes`);
  pgm.sql(`DROP TABLE IF EXISTS realm_connections`);
};
