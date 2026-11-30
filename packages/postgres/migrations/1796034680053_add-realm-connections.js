// Boxel Connect (ADR 052). `connect_enabled` is a realm administrator's switch
// that lets visitors sign in on a host URL. Only a host URL whose path prefix is
// `/` may have it on, which the writer checks.
//
// A row of `realm_connections` is one visitor connected on one host URL. The
// connect session a site holds names its row, and a realm accepts the session
// only while the row has no `ended_at` and its host URL still has Connect on.
// Deleting the host URL or the realm deletes its connections.
//
// Server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE realm_host_urls
      ADD COLUMN IF NOT EXISTS connect_enabled boolean NOT NULL DEFAULT false
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS realm_connections (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      realm_id uuid NOT NULL REFERENCES realm_registry (id) ON DELETE CASCADE,
      host_url_id uuid NOT NULL REFERENCES realm_host_urls (id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      ended_at timestamptz
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS realm_connections_host_url_id_idx
      ON realm_connections (host_url_id)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS realm_connections`);
  pgm.sql(`ALTER TABLE realm_host_urls DROP COLUMN IF EXISTS connect_enabled`);
};
