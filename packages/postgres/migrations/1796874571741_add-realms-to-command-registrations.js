// The realms a webhook command's or bot command's runs hold a session for,
// beyond the realm each run is against: a JSON array of realm URLs, or NULL
// when the registration names none. Each is held to the registration owner's
// permissions there when a command runs.

exports.shorthands = undefined;

exports.up = (pgm) => {
  pgm.addColumn('webhook_commands', {
    realms: { type: 'jsonb' },
  });
  pgm.addColumn('bot_commands', {
    realms: { type: 'jsonb' },
  });
};

exports.down = (pgm) => {
  pgm.dropColumn('bot_commands', 'realms');
  pgm.dropColumn('webhook_commands', 'realms');
};
