// The shared-key openings a realm's policy may put in force: the grants that
// let people who aren't signed in make a `callApi` that sends a key shared
// into the realm. A policy whose rules are computed can come to open one
// without any write of its card, so the realm puts an opening in force only
// once it is recorded here (`policy-share-audit.ts` in the realm server).
//
// One row per realm and opening. `opening` names the grant's rule type and
// operation, as `<type key>#<operation>`. `accepted_by` is the person who
// confirmed it, null when the realm accepted it on its own: an opening that
// reached no share bound in the realm, or one in force when the realm's
// openings were first recorded.
//
// `policy_shared_key_baselines` has a row for each realm whose openings in
// force have been recorded once, so that only openings added after that need
// a confirmation.
//
// Neither table holds anything secret, so both stay readable to the read-only
// role. Both are excluded from the SQLite schema dump: only the realm server
// reads them.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS policy_shared_key_openings (
      realm_url varchar NOT NULL,
      opening varchar NOT NULL,
      policy_card varchar,
      accepted_by varchar,
      accepted_at timestamptz NOT NULL DEFAULT NOW(),
      PRIMARY KEY (realm_url, opening)
    )
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS policy_shared_key_baselines (
      realm_url varchar PRIMARY KEY,
      recorded_at timestamptz NOT NULL DEFAULT NOW()
    )
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS policy_shared_key_openings`);
  pgm.sql(`DROP TABLE IF EXISTS policy_shared_key_baselines`);
};
