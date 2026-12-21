// The last good version of each derived-field rule a realm declares, as the
// lowered rule. An edit that makes a rule refused keeps the rule that was
// running, so its fields go on being refreshed; kept here, that survives a
// restart of the process. Rows are written when a rule is lowered with a new
// fingerprint and removed when no declaration names the rule any more.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS derived_field_accepted_rules (
      realm_url text NOT NULL,
      rule_id text NOT NULL,
      fingerprint text NOT NULL,
      rule jsonb NOT NULL,
      kept_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (realm_url, rule_id)
    )
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS derived_field_accepted_rules`);
};
