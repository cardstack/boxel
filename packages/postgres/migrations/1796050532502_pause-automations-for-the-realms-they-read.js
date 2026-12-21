// An automation whose card comes to name another realm for its runs to read,
// one the payer didn't agree to, pauses with `pause_reason`
// `realms-changed`. One whose payer is no longer a direct writer of a realm
// its runs read pauses with `realm-access-lost`, and one that reads a realm
// someone archived or deleted pauses with `read-realm-archived` or
// `read-realm-deleted`. A resume ends each.
//
// `title` keeps the card's title as switch-on or the last resume read it, so
// a realm the runs read can name the automation without reading its card.
//
// Widening the check and adding a nullable column are additive: code that
// never writes the new reasons or the column runs against them unchanged.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automations
      ADD COLUMN IF NOT EXISTS title text,
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realms-changed',
           'realm-access-lost', 'read-realm-archived', 'read-realm-deleted',
           'realm-archived', 'repeated-failures', 'invalid-declaration'))
  `);
};

exports.down = (pgm) => {
  // The narrower check refuses a row paused for the realms it reads, so those
  // rows read as paused by request, which a resume ends the same way: it
  // checks the realms again and the payer confirms.
  pgm.sql(`
    UPDATE automations SET pause_reason = 'requested', pause_problems = NULL
     WHERE pause_reason IN ('realms-changed', 'realm-access-lost',
                            'read-realm-archived', 'read-realm-deleted')
  `);
  pgm.sql(`
    ALTER TABLE automations
      DROP COLUMN IF EXISTS title,
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realm-archived',
           'repeated-failures', 'invalid-declaration'))
  `);
};
