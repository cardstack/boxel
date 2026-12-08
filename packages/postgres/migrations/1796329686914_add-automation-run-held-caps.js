// The per-run caps an attempt of a run was held to (`held_caps`): each of
// `callApiCalls`, `responseBytes`, `resolveCalls`, `aiCredits`, `writes` and
// `seconds`, as the card set it, lowered to what the payer agreed to (the
// automation's caps snapshot) and, for `seconds`, to the longest run the
// platform allows. The worker records them when it admits the attempt, and
// every call the run makes is held to them, so a card edited while the run
// goes changes later runs, not this one, and the automation's view judges
// what a run used against the limits that run was held to. Null for a run no
// attempt admitted.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      ADD COLUMN IF NOT EXISTS held_caps jsonb
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE automation_runs
      DROP COLUMN IF EXISTS held_caps
  `);
};
