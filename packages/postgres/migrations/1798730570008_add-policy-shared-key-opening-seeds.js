// The realms whose shared-key openings in force when this deploys are to be
// recorded as accepted, once, so a call visitors could already make isn't held
// back by the deploy that starts holding them (`policy_shared_key_openings`).
// Filled here with every realm that has a share bound to an operation people
// use interactively; a realm server records each one's openings at startup
// and deletes its row. A realm bound later is never added, so a restart never
// accepts an opening a later change put in force.
//
// The table holds nothing secret, so it stays readable to the read-only role.
// It is excluded from the SQLite schema dump: only the realm server reads it.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS policy_shared_key_opening_seeds (
      realm_url varchar PRIMARY KEY
    )
  `);
  pgm.sql(`
    INSERT INTO policy_shared_key_opening_seeds (realm_url)
    SELECT DISTINCT realm_url FROM key_bindings
     WHERE interactive AND state = 'active'
    ON CONFLICT DO NOTHING
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS policy_shared_key_opening_seeds`);
};
