// What invalidation keeps for each card field a rule fills from a query.
//
// One row per filled field of an owner card: the rule that fills it, the key
// the rule's query is run with, and the value it last produced. The value is
// kept here as well as in the owner's index row because an index pass builds
// a row from the stored file, which does not hold a filled value; the pass
// puts the value back from this table when it promotes the row. The index is
// UNLOGGED and this table is not, so a filled value also survives a crash
// that empties the index.
//
// `computed_generation` is the realm generation the value was computed at, so
// an older computation never replaces a newer one. `pending_since` marks a
// field whose value is due a refresh. `threshold` is reserved: nothing reads
// it yet.
//
// Server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS invalidation_watches (
      realm_url text NOT NULL,
      owner_url text NOT NULL,
      field text NOT NULL,
      rule_id text NOT NULL,
      fingerprint text NOT NULL,
      key_value text,
      value jsonb,
      computed_generation bigint,
      pending_since timestamptz,
      valid_until date,
      last_run_at timestamptz,
      last_error jsonb,
      threshold jsonb,
      PRIMARY KEY (owner_url, field)
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS invalidation_watches_rule_key_idx
      ON invalidation_watches (realm_url, rule_id, key_value)
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS invalidation_watches_pending_idx
      ON invalidation_watches (realm_url, pending_since)
      WHERE pending_since IS NOT NULL
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS invalidation_watches`);
};
