// Temporary stand-in for the Connect switch column that the host URL Connect
// switch change adds in its own migration. Idempotent, so it is a no-op once
// that migration has run; delete this file when rebasing onto it.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE realm_host_urls
      ADD COLUMN IF NOT EXISTS connect_enabled boolean NOT NULL DEFAULT false
  `);
};

exports.down = () => {};
