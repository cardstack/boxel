// Fills `shadow_row_history` and `shadow_failing_cards` from the checks that
// `shadow_index` holds, so that a definition's history starts with its first
// check rather than with the deploy that added the tables.
//
// It drops nothing. It runs in this phase because the workers of the release
// before it record checks without a history, and here they have all stopped, so
// no check is missed. The jobs of this release have written both tables since
// they started, and `shadow_index` has those checks too, so what is worked out
// from it replaces what they wrote. The lock keeps a job from recording checks
// meanwhile; reads go on.
//
// The release before this one left out the definition of a card that the
// browser never rendered. Node's row of a mismatch has it.
exports.up = (pgm) => {
  pgm.sql(`LOCK TABLE shadow_index IN SHARE MODE`);
  pgm.sql(`
    CREATE TEMPORARY TABLE counted_checks ON COMMIT DROP AS
    SELECT id, realm_url, url, verdict, checked_at, indexer_version,
           coalesce(definition, node_row->'instance'->'types'->>0) AS definition
      FROM shadow_index
     WHERE verdict IN ('match', 'mismatch', 'timeout')
  `);
  pgm.sql(`
    INSERT INTO shadow_row_history
      (definition, first_checked_at, last_matched_at, last_failed_at,
       last_failed_url, last_failed_version)
    SELECT c.definition, c.first_checked_at, c.last_matched_at,
           f.checked_at, f.url, f.indexer_version
      FROM (SELECT definition, min(checked_at) AS first_checked_at,
                   max(checked_at) FILTER (WHERE verdict = 'match') AS last_matched_at
              FROM counted_checks
             WHERE definition IS NOT NULL
             GROUP BY definition) c
      LEFT JOIN (SELECT DISTINCT ON (definition)
                        definition, checked_at, url, indexer_version
                   FROM counted_checks
                  WHERE verdict <> 'match'
                  ORDER BY definition, checked_at DESC, id DESC) f
        ON f.definition = c.definition
    ON CONFLICT (definition) DO UPDATE SET
      first_checked_at = excluded.first_checked_at,
      last_matched_at = excluded.last_matched_at,
      last_failed_at = excluded.last_failed_at,
      last_failed_url = excluded.last_failed_url,
      last_failed_version = excluded.last_failed_version
  `);
  pgm.sql(`
    INSERT INTO shadow_failing_cards
      (realm_url, url, definition, failed_at, indexer_version)
    SELECT realm_url, url, definition, checked_at, indexer_version
      FROM (SELECT DISTINCT ON (realm_url, url) *
              FROM counted_checks
             WHERE verdict = 'match' OR definition IS NOT NULL
             ORDER BY realm_url, url, checked_at DESC, id DESC) latest
     WHERE verdict <> 'match'
    ON CONFLICT (realm_url, url) DO NOTHING
  `);
};

// The tables go with the migration that made them.
exports.down = () => {};
