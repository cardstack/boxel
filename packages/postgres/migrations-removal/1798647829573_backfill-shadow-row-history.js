// Fills `shadow_row_history` and `shadow_failing_cards` from the checks that
// `shadow_index` holds, so that a definition's history starts with its first
// check rather than with the deploy that added the tables.
//
// It drops nothing. It runs in this phase because the workers of the release
// before it record checks without a history, and here they have all stopped, so
// no check is missed. The jobs of this release have written both tables since
// they started. What is worked out from `shadow_index` is merged with what the
// tables hold by the rules `recordChecks` has, so this can run again at any
// time, even once the oldest checks have expired. It has to after a rollback,
// whose workers record checks without a history too.
//
// The lock keeps a job from recording checks, and a realm from being deleted,
// meanwhile; reads go on. It takes the tables in the order a deletion does.
//
// The release before this one left out the definition of a card that the
// browser never rendered. Node's row of a mismatch has it, unless Node couldn't
// load the card's type either. Such a check is of no definition, and is left out.
//
// The checks of a realm that no longer exists are left out too. The release
// before this one keeps them when it unpublishes a realm, whose history is gone.
exports.up = (pgm) => {
  pgm.sql(`
    LOCK TABLE shadow_index, shadow_failing_cards, shadow_row_history
      IN SHARE ROW EXCLUSIVE MODE
  `);
  pgm.sql(`
    CREATE TEMPORARY TABLE counted_checks ON COMMIT DROP AS
    SELECT * FROM (
      SELECT id, realm_url, url, verdict, checked_at, indexer_version,
             coalesce(definition, node_row->'instance'->'types'->>0) AS definition
        FROM shadow_index
       WHERE verdict IN ('match', 'mismatch', 'timeout')
         AND realm_url IN (SELECT url FROM realm_registry)
    ) counted
     WHERE definition IS NOT NULL
  `);
  pgm.sql(`
    INSERT INTO shadow_row_history AS h
      (definition, first_checked_at, last_matched_at, last_failed_at,
       last_failed_url, last_failed_version)
    SELECT c.definition, c.first_checked_at, c.last_matched_at,
           f.checked_at, f.url, f.indexer_version
      FROM (SELECT definition, min(checked_at) AS first_checked_at,
                   max(checked_at) FILTER (WHERE verdict = 'match') AS last_matched_at
              FROM counted_checks
             GROUP BY definition) c
      LEFT JOIN (SELECT DISTINCT ON (definition)
                        definition, checked_at, url, indexer_version
                   FROM counted_checks
                  WHERE verdict <> 'match'
                  ORDER BY definition, checked_at DESC, id DESC) f
        ON f.definition = c.definition
    ON CONFLICT (definition) DO UPDATE SET
      first_checked_at = least(excluded.first_checked_at, h.first_checked_at),
      last_matched_at = greatest(excluded.last_matched_at, h.last_matched_at),
      last_failed_at = greatest(excluded.last_failed_at, h.last_failed_at),
      last_failed_url =
        CASE WHEN h.last_failed_at IS NULL
               OR excluded.last_failed_at >= h.last_failed_at
             THEN excluded.last_failed_url ELSE h.last_failed_url END,
      last_failed_version =
        CASE WHEN h.last_failed_at IS NULL
               OR excluded.last_failed_at >= h.last_failed_at
             THEN excluded.last_failed_version ELSE h.last_failed_version END
  `);
  pgm.sql(`
    CREATE TEMPORARY TABLE latest_checks ON COMMIT DROP AS
    SELECT DISTINCT ON (realm_url, url) *
      FROM counted_checks
     ORDER BY realm_url, url, checked_at DESC, id DESC
  `);
  pgm.sql(`
    DELETE FROM shadow_failing_cards f USING latest_checks l
     WHERE l.verdict = 'match' AND f.realm_url = l.realm_url AND f.url = l.url
       AND l.checked_at >= f.failed_at
  `);
  pgm.sql(`
    INSERT INTO shadow_failing_cards AS f
      (realm_url, url, definition, failed_at, indexer_version)
    SELECT realm_url, url, definition, checked_at, indexer_version
      FROM latest_checks
     WHERE verdict <> 'match'
    ON CONFLICT (realm_url, url) DO UPDATE SET
      definition = excluded.definition,
      failed_at = excluded.failed_at,
      indexer_version = excluded.indexer_version
     WHERE excluded.failed_at >= f.failed_at
  `);
};

// The tables go with the migration that made them.
exports.down = () => {};
