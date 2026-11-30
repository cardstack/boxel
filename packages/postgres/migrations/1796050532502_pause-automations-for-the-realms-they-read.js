// An automation whose card comes to name another realm for its runs to read,
// one the payer didn't agree to, pauses with `pause_reason`
// `realms-changed`. One whose payer is no longer a direct writer of a realm
// its runs read pauses with `realm-access-lost`. A resume ends either.
//
// Widening the check is additive: code that never writes the new reasons runs
// against it unchanged.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automations
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realms-changed',
           'realm-access-lost', 'realm-archived', 'repeated-failures',
           'invalid-declaration'))
  `);
};

exports.down = (pgm) => {
  // The narrower check refuses a row paused for the realms it reads, so those
  // rows read as paused by request, which a resume ends the same way: it
  // checks the realms again and the payer confirms.
  pgm.sql(`
    UPDATE automations SET pause_reason = 'requested'
     WHERE pause_reason IN ('realms-changed', 'realm-access-lost')
  `);
  pgm.sql(`
    ALTER TABLE automations
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realm-archived',
           'repeated-failures', 'invalid-declaration'))
  `);
};
