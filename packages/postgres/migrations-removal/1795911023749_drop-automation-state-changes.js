// Drops `automation_state_changes`, the trigger on `automations` that wrote a
// row on every state or pause-reason change, and the trigger's function. The
// daily storage charge bills every day an automation is switched on, whatever
// its state, so no code reads the history.
//
// The trigger goes first: it lives on `automations`, so dropping the table
// alone would leave it calling a function that inserts into a missing table.
//
// `down()` puts the table, function and trigger back with an empty history:
// the rows the table held are gone.

exports.up = (pgm) => {
  pgm.sql(
    `DROP TRIGGER IF EXISTS automation_state_changes_record ON automations`,
  );
  pgm.sql(`DROP FUNCTION IF EXISTS automation_state_changes_record()`);
  pgm.sql(`DROP TABLE IF EXISTS automation_state_changes`);
};

exports.down = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS automation_state_changes (
      id bigserial PRIMARY KEY,
      automation_id text NOT NULL
        REFERENCES automations (automation_id) ON DELETE CASCADE,
      state text NOT NULL,
      pause_reason text,
      changed_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS automation_state_changes_automation_idx
      ON automation_state_changes (automation_id, changed_at)
  `);
  pgm.sql(`
    CREATE OR REPLACE FUNCTION automation_state_changes_record()
    RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT'
         OR NEW.state IS DISTINCT FROM OLD.state
         OR NEW.pause_reason IS DISTINCT FROM OLD.pause_reason THEN
        INSERT INTO automation_state_changes
            (automation_id, state, pause_reason, changed_at)
          VALUES (NEW.automation_id, NEW.state, NEW.pause_reason,
                  clock_timestamp());
      END IF;
      RETURN NULL;
    END
    $$ LANGUAGE plpgsql
  `);
  pgm.sql(`
    DROP TRIGGER IF EXISTS automation_state_changes_record ON automations
  `);
  pgm.sql(`
    CREATE TRIGGER automation_state_changes_record
      AFTER INSERT OR UPDATE OF state, pause_reason ON automations
      FOR EACH ROW EXECUTE FUNCTION automation_state_changes_record()
  `);
};
