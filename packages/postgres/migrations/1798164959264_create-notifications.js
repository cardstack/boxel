// The working copy of users' notifications. The lasting record is in each
// user's notifications realm: a card and two logs for each thread, which this
// can be rebuilt from (docs/adr/draft-keep-notifications-as-cards.md).
//
// - `notification_threads` is a thread as its log leaves it. `state` is the
//   whole of it; the other columns are what it is found by.
// - `notification_log` is the log itself: what happened, and what the user did
//   about it. A `dedupe_key` is recorded once for a thread.
// - `unwritten_since` is when the realm's files first fell behind, null while
//   they are up to date. A server writing them holds `write_claim` until
//   `claimed_until`.
// - `is_removed` marks a thread whose files are still to be deleted.

exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS notification_threads (
      id uuid PRIMARY KEY,
      user_id varchar NOT NULL,
      thread_key varchar NOT NULL,
      state jsonb NOT NULL,
      rev integer NOT NULL,
      is_removed boolean NOT NULL DEFAULT false,
      unwritten_since timestamptz,
      write_claim uuid,
      claimed_until timestamptz
    )
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS notification_threads_key_idx
      ON notification_threads (user_id, thread_key) WHERE NOT is_removed
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS notification_threads_prefix_idx
      ON notification_threads (thread_key varchar_pattern_ops)
  `);
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS notification_threads_unwritten_idx
      ON notification_threads (unwritten_since)
      WHERE unwritten_since IS NOT NULL
  `);
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS notification_log (
      thread_id uuid NOT NULL
        REFERENCES notification_threads (id) ON DELETE CASCADE,
      rev integer NOT NULL,
      line jsonb NOT NULL,
      dedupe_key varchar,
      PRIMARY KEY (thread_id, rev)
    )
  `);
  pgm.sql(`
    CREATE UNIQUE INDEX IF NOT EXISTS notification_log_once_idx
      ON notification_log (thread_id, dedupe_key)
      WHERE dedupe_key IS NOT NULL
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DROP TABLE IF EXISTS notification_log`);
  pgm.sql(`DROP TABLE IF EXISTS notification_threads`);
};
