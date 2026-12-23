// An automation whose runs created as many files as it may keep pauses with
// `pause_reason` `too-many-files`. A resume ends the pause.
//
// Widening the check is additive: code that never writes the new reason runs
// against it unchanged.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automations
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realms-changed',
           'realm-access-lost', 'read-realm-archived', 'read-realm-deleted',
           'realm-archived', 'repeated-failures', 'too-many-files',
           'invalid-declaration'))
  `);
};

exports.down = (pgm) => {
  // The narrower check refuses a row paused for its files, so those rows read
  // as paused by request, which a resume ends the same way.
  pgm.sql(`
    UPDATE automations SET pause_reason = 'requested'
     WHERE pause_reason = 'too-many-files'
  `);
  pgm.sql(`
    ALTER TABLE automations
      DROP CONSTRAINT IF EXISTS automations_pause_reason_value_check,
      ADD CONSTRAINT automations_pause_reason_value_check
        CHECK (pause_reason IS NULL OR pause_reason IN
          ('requested', 'payer-lost-access', 'caps-raised', 'batched-ai-enabled',
           'webhook-changed', 'webhook-owner-lost-access', 'realms-changed',
           'realm-access-lost', 'read-realm-archived', 'read-realm-deleted',
           'realm-archived', 'repeated-failures', 'invalid-declaration'))
  `);
};
