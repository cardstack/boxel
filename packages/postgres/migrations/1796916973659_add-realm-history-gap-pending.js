// Whether a realm has a gap in its history to record. Turning a realm's
// recording back on, when it already has a HEAD, leaves its history missing
// whatever it wrote while recording was off, since the realm server appends
// no event for a realm that doesn't record, and whatever events the journal's
// retention deleted before they were recorded. The trigger sets
// `gap_pending` then, and realm-historian's next reconcile pass records the
// difference as one revision marked `Boxel-Gap: true`, and clears the flag in
// the same transaction.
//
// The trigger fires on `enabled` turning on through any statement, among them
// `scripts/enable.ts`'s upsert. A realm with no HEAD has no history to have a
// gap in: its first revision is its initial snapshot. It also notifies the
// journal's channel with `gap:` and the realm's id, so the task records the
// gap of a realm that writes nothing after it (`historian.ts`).

exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE realm_history_state
      ADD COLUMN IF NOT EXISTS gap_pending boolean NOT NULL DEFAULT false
  `);
  pgm.sql(`
    CREATE OR REPLACE FUNCTION realm_history_state_mark_gap() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      NEW.gap_pending := true;
      PERFORM pg_notify('realm_change_events', 'gap:' || NEW.realm_id);
      RETURN NEW;
    END;
    $$
  `);
  pgm.sql(`
    DROP TRIGGER IF EXISTS realm_history_state_mark_gap ON realm_history_state
  `);
  pgm.sql(`
    CREATE TRIGGER realm_history_state_mark_gap
      BEFORE UPDATE OF enabled ON realm_history_state
      FOR EACH ROW
      WHEN (NOT OLD.enabled AND NEW.enabled AND NEW.head IS NOT NULL)
      EXECUTE FUNCTION realm_history_state_mark_gap()
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS realm_history_state_mark_gap ON realm_history_state
  `);
  pgm.sql(`DROP FUNCTION IF EXISTS realm_history_state_mark_gap()`);
  pgm.sql(`ALTER TABLE realm_history_state DROP COLUMN IF EXISTS gap_pending`);
};
