// The shared-key openings a realm's policy may put in force: the grants that
// let people who aren't signed in make a `callApi` that sends a key shared
// into the realm. A policy whose rules are computed can come to open one
// without any write of its card, so the realm puts an opening that a bound
// share reaches in force only once it is recorded here
// (`policy-share-audit.ts` in the realm server).
//
// One row per realm and opening, kept while the realm's policy holds the
// opening. `opening` names the grant's rule type and operation, as
// `<type key>#<operation>`. `accepted_by` is the person who confirmed it, null
// when the realm accepted it on its own because it reached no share bound in
// the realm. `seen_at` is when a screen of the realm's policy first found it in
// force, null for an opening a write accepted as it landed, until the policy it
// wrote comes into force. `bindings` lists
// the bound operations (`<module>#<export>.<operation>`) the opening reached
// when it was accepted: once it reaches one outside that list, it is held
// again until a direct writer confirms it.
//
// The table holds nothing secret, so it stays readable to the read-only role.
// It is excluded from the SQLite schema dump: only the realm server reads it.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS policy_shared_key_openings (
      realm_url varchar NOT NULL,
      opening varchar NOT NULL,
      policy_card varchar,
      accepted_by varchar,
      accepted_at timestamptz NOT NULL DEFAULT NOW(),
      seen_at timestamptz,
      bindings jsonb NOT NULL DEFAULT '[]'::jsonb,
      PRIMARY KEY (realm_url, opening)
    )
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS policy_shared_key_openings`);
};
