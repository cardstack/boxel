// `automation_changes` is the history of what a switched-on automation's
// spending answers to: one row when the automation is switched on, and one
// each time its payer, its state, its pause reason, or the daily or monthly
// credit cap in its caps snapshot takes a different value. Each row holds the
// values after the change. `changed_at` is when the change was written: the
// wall clock, not the transaction's start, so two changes in one transaction
// keep their order. The automation card's cost charts read it to mark where a
// step in the spending has a cause the reader can see.
//
// A trigger on `automations` writes the rows, so every path that switches an
// automation on, pauses or resumes it, or changes its payer or caps is
// recorded, whichever code or migration writes it. Switching an automation
// off deletes its `automations` row, and the trigger then writes a row in
// state `off` with the values it had. The history outlives the row, with no
// foreign key to it, because the caps count every charge in a UTC day or
// month, including the charges from before an off and on again within it.
//
// Every automation already switched on gets one row with its current values
// at its switch-on.
//
// The table is server-only, and excluded from the SQLite schema dump.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS automation_changes (
      id bigserial PRIMARY KEY,
      automation_id text NOT NULL,
      payer text NOT NULL,
      state text NOT NULL,
      pause_reason text,
      daily_credits numeric,
      monthly_credits numeric,
      changed_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS automation_changes_automation_idx
      ON automation_changes (automation_id, changed_at)
  `);
  pgm.sql(`
    CREATE OR REPLACE FUNCTION automation_changes_record()
    RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        INSERT INTO automation_changes
            (automation_id, payer, state, pause_reason, daily_credits,
             monthly_credits, changed_at)
          VALUES (OLD.automation_id, OLD.payer, 'off', NULL,
                  (OLD.caps_snapshot->>'dailyCredits')::numeric,
                  (OLD.caps_snapshot->>'monthlyCredits')::numeric,
                  clock_timestamp());
        RETURN NULL;
      END IF;
      IF TG_OP = 'INSERT'
         OR NEW.payer IS DISTINCT FROM OLD.payer
         OR NEW.state IS DISTINCT FROM OLD.state
         OR NEW.pause_reason IS DISTINCT FROM OLD.pause_reason
         OR NEW.caps_snapshot->'dailyCredits'
              IS DISTINCT FROM OLD.caps_snapshot->'dailyCredits'
         OR NEW.caps_snapshot->'monthlyCredits'
              IS DISTINCT FROM OLD.caps_snapshot->'monthlyCredits' THEN
        INSERT INTO automation_changes
            (automation_id, payer, state, pause_reason, daily_credits,
             monthly_credits, changed_at)
          VALUES (NEW.automation_id, NEW.payer, NEW.state, NEW.pause_reason,
                  (NEW.caps_snapshot->>'dailyCredits')::numeric,
                  (NEW.caps_snapshot->>'monthlyCredits')::numeric,
                  clock_timestamp());
      END IF;
      RETURN NULL;
    END
    $$ LANGUAGE plpgsql
  `);
  pgm.sql(`DROP TRIGGER IF EXISTS automation_changes_record ON automations`);
  pgm.sql(`
    CREATE TRIGGER automation_changes_record
      AFTER INSERT OR DELETE OR UPDATE OF payer, state, pause_reason, caps_snapshot
      ON automations
      FOR EACH ROW EXECUTE FUNCTION automation_changes_record()
  `);
  pgm.sql(`
    INSERT INTO automation_changes
        (automation_id, payer, state, pause_reason, daily_credits,
         monthly_credits, changed_at)
    SELECT a.automation_id, a.payer, a.state, a.pause_reason,
           (a.caps_snapshot->>'dailyCredits')::numeric,
           (a.caps_snapshot->>'monthlyCredits')::numeric,
           a.switched_on_at
      FROM automations a
     WHERE NOT EXISTS (SELECT 1 FROM automation_changes c
                        WHERE c.automation_id = a.automation_id)
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TRIGGER IF EXISTS automation_changes_record ON automations`);
  pgm.sql(`DROP FUNCTION IF EXISTS automation_changes_record()`);
  pgm.sql(`DROP TABLE IF EXISTS automation_changes`);
};
