// Boxel Connect remembered consent (ADR 052).
//
// A row of `realm_connect_consents` is one visitor's consent for one site
// (its origin) and the one workspace (realm URL) it reaches, given on the
// consent screen. While `cleared_at` is null the secure origin skips the
// consent screen for that visitor, site and workspace. Disconnect, a reused
// session and a host URL losing Connect clear it; a connection that merely ran
// out of renewals does not. The row is kept once cleared, so "has this visitor
// ever connected to this site" stays answerable, and is updated in place when
// the visitor allows again. Deleting the host URL deletes its consents.
//
// Server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS realm_connect_consents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      origin text NOT NULL,
      realm_url text NOT NULL,
      host_url_id uuid NOT NULL REFERENCES realm_host_urls (id) ON DELETE CASCADE,
      consented_at timestamptz NOT NULL DEFAULT now(),
      cleared_at timestamptz
    )
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS realm_connect_consents_visitor_site_idx
      ON realm_connect_consents (user_id, origin, realm_url)
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS realm_connect_consents_host_url_id_idx
      ON realm_connect_consents (host_url_id)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS realm_connect_consents`);
};
