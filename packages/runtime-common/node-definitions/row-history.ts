import type { DBAdapter } from '../db.ts';
import { param, query } from '../expression.ts';

// How the rows of a definition's cards have compared with the browser's, over
// every realm that holds its cards and for as long as the shadow has checked
// them. The `shadow_index` rows it comes from are deleted after a while, and
// none are added for a card that Node indexes.
//
// Only a check that compared rows counts: a match, or a failure, which is a
// mismatch or a timeout. A superseded or rejected one counts neither way, nor
// does a match of two error rows. Times are epoch milliseconds.
//
// A card with no check that counts leaves no trace here, so a history with no
// failing card doesn't say that every card of the definition was compared. A
// reader that needs that has to count the definition's cards in `boxel_index`.
export interface RowHistory {
  // The first check that counts.
  firstCheckedAt: number;
  lastMatchedAt: number | null;
  lastFailure: RowFailure | null;
  // A card whose latest check that counts failed, however long ago: the one
  // that failed last, when there are several. Null when there is none. A card
  // that has been deleted, or is of another type now, isn't one. An error row
  // says nothing of that: it has no type, or the type of the last good row.
  failingCard: RowFailure | null;
}

export interface RowFailure {
  url: string;
  at: number;
  indexerVersion: string | null;
}

// The history of each definition, by its key, `module/name`. A definition with
// no check that counts has none.
export async function readRowHistory(
  dbAdapter: DBAdapter,
  definitions: string[],
): Promise<Map<string, RowHistory>> {
  let rows = (await query(dbAdapter, [
    `SELECT h.definition, h.first_checked_at, h.last_matched_at,
            h.last_failed_at, h.last_failed_url, h.last_failed_version,
            f.failed_at, f.url, f.indexer_version
       FROM shadow_row_history h
       LEFT JOIN LATERAL (
         SELECT c.failed_at, c.url, c.indexer_version
           FROM shadow_failing_cards c
          WHERE c.definition = h.definition
            AND EXISTS (
              SELECT 1 FROM boxel_index i
               WHERE i.url = c.url AND i.realm_url = c.realm_url
                 AND i.is_deleted IS NOT TRUE
                 AND (i.has_error
                      OR coalesce(i.types->>0, c.definition) = c.definition))
          ORDER BY c.failed_at DESC, c.url LIMIT 1
       ) f ON true
      WHERE h.definition IN (SELECT jsonb_array_elements_text(`,
    param(JSON.stringify(definitions)),
    `::jsonb))`,
  ])) as {
    definition: string;
    first_checked_at: string;
    last_matched_at: string | null;
    last_failed_at: string | null;
    last_failed_url: string | null;
    last_failed_version: string | null;
    failed_at: string | null;
    url: string | null;
    indexer_version: string | null;
  }[];
  return new Map(
    rows.map((row) => [
      row.definition,
      {
        firstCheckedAt: Number(row.first_checked_at),
        lastMatchedAt:
          row.last_matched_at === null ? null : Number(row.last_matched_at),
        lastFailure: failureOf(
          row.last_failed_url,
          row.last_failed_at,
          row.last_failed_version,
        ),
        failingCard: failureOf(row.url, row.failed_at, row.indexer_version),
      },
    ]),
  );
}

function failureOf(
  url: string | null,
  at: string | null,
  indexerVersion: string | null,
): RowFailure | null {
  return url === null ? null : { url, at: Number(at), indexerVersion };
}

// Deletes a realm's failing cards that it no longer has. It locks the realm's
// registry row first, for the reason `recordChecks` does.
export async function deleteFailuresOfMissingCards(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    `WITH realm AS MATERIALIZED (
     SELECT url FROM realm_registry WHERE url =`,
    param(realmURL),
    `FOR KEY SHARE
     )
     DELETE FROM shadow_failing_cards f USING realm
      WHERE f.realm_url = realm.url
        AND NOT EXISTS (
          SELECT 1 FROM boxel_index i
           WHERE i.url = f.url AND i.realm_url = f.realm_url
             AND i.is_deleted IS NOT TRUE)`,
  ]);
}
