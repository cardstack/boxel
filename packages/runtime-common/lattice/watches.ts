// The values rules have filled, kept beside the index.
//
// A filled value is not in the owner card's file, so an index pass, which
// builds a row from the file, would promote a row without it. `lattice_watches`
// holds each value, and a pass merges them into the rows it staged before it
// promotes them. That is what keeps a filled value through a pass, and through
// a crash that empties the index.
//
// Every function takes the query function to run on, so a caller inside an
// index commit can keep these statements in that commit's transaction.

import type { DBAdapter } from '../db.ts';
import { param, query, type Expression } from '../expression.ts';

export type Run = (
  expression: Expression,
) => Promise<Record<string, unknown>[]>;

// Runs on the adapter, outside any transaction.
export function runOn(dbAdapter: DBAdapter): Run {
  return async (expression) =>
    (await query(dbAdapter, expression)) as Record<string, unknown>[];
}

export interface FilledValue {
  // The owner card's file URL, which is the URL its index row is keyed by.
  ownerUrl: string;
  field: string;
  ruleId: string;
  fingerprint: string;
  keyValue: string | null;
  value: unknown;
  // The realm generation the value was computed at.
  computedGeneration: number;
}

// Records the values, and clears what marked their fields as due. A field
// that already holds a value computed at a later generation is left as it is.
// Returns the values that were stored.
export async function storeValues(
  run: Run,
  realmURL: string,
  values: FilledValue[],
): Promise<FilledValue[]> {
  if (values.length === 0) {
    return [];
  }
  let stored = (await run([
    `INSERT INTO lattice_watches
       (realm_url, owner_url, field, rule_id, fingerprint, key_value, value,
        computed_generation, pending_since, last_run_at, last_error)
     SELECT`,
    param(realmURL),
    `, v.owner_url, v.field, v.rule_id, v.fingerprint, v.key_value, v.value,
        v.computed_generation, NULL, now(), NULL
       FROM jsonb_to_recordset(`,
    param(
      JSON.stringify(
        values.map((v) => ({
          owner_url: v.ownerUrl,
          field: v.field,
          rule_id: v.ruleId,
          fingerprint: v.fingerprint,
          key_value: v.keyValue,
          value: v.value ?? null,
          computed_generation: v.computedGeneration,
        })),
      ),
    ),
    `::jsonb) AS v(owner_url text, field text, rule_id text, fingerprint text,
                   key_value text, value jsonb, computed_generation bigint)
     ON CONFLICT (owner_url, field) DO UPDATE
        SET realm_url = EXCLUDED.realm_url,
            rule_id = EXCLUDED.rule_id,
            fingerprint = EXCLUDED.fingerprint,
            key_value = EXCLUDED.key_value,
            value = EXCLUDED.value,
            computed_generation = EXCLUDED.computed_generation,
            pending_since = NULL,
            last_run_at = EXCLUDED.last_run_at,
            last_error = NULL
      WHERE lattice_watches.computed_generation IS NULL
         OR lattice_watches.computed_generation <= EXCLUDED.computed_generation
     RETURNING owner_url, field`,
  ] as Expression)) as { owner_url: string; field: string }[];
  let kept = new Set(stored.map((row) => `${row.owner_url}\n${row.field}`));
  return values.filter((v) => kept.has(`${v.ownerUrl}\n${v.field}`));
}

// The filled values of the given owners: owner URL to field to value.
export async function valuesFor(
  run: Run,
  realmURL: string,
  ownerUrls: string[],
): Promise<Map<string, Record<string, unknown>>> {
  let found = new Map<string, Record<string, unknown>>();
  if (ownerUrls.length === 0) {
    return found;
  }
  let rows = (await run([
    `SELECT w.owner_url, w.field, w.value
       FROM lattice_watches w
       JOIN jsonb_array_elements_text(`,
    param(JSON.stringify(ownerUrls)),
    `::jsonb) AS u(url) ON u.url = w.owner_url
      WHERE w.computed_generation IS NOT NULL AND w.realm_url =`,
    param(realmURL),
  ] as Expression)) as { owner_url: string; field: string; value: unknown }[];
  for (let row of rows) {
    let fields = found.get(row.owner_url) ?? {};
    fields[row.field] = row.value ?? null;
    found.set(row.owner_url, fields);
  }
  return found;
}

// Forgets everything kept for owners that no longer exist.
export async function removeOwners(
  run: Run,
  ownerUrls: string[],
): Promise<void> {
  if (ownerUrls.length === 0) {
    return;
  }
  await run([
    `DELETE FROM lattice_watches w
      USING jsonb_array_elements_text(`,
    param(JSON.stringify(ownerUrls)),
    `::jsonb) AS u(url) WHERE w.owner_url = u.url`,
  ] as Expression);
}

export async function removeOwner(run: Run, ownerUrl: string): Promise<void> {
  await removeOwners(run, [ownerUrl]);
}

// Whether the realm turns Lattice on, as an index commit can tell: from the
// realm's own `realm.json` row, as this pass staged it or as the index holds
// it. A pass runs in a worker that has no realm to ask, and a pass rebuilding
// an emptied index has no live row to read, so both rows are looked at.
export async function realmFillsValues(
  run: Run,
  realmURL: string,
  stagingId: string,
): Promise<boolean> {
  let config = `${realmURL}realm.json`;
  let rows = await run([
    `SELECT 1 FROM (
       SELECT pristine_doc FROM boxel_index_pending
        WHERE type = 'instance' AND realm_url =`,
    param(realmURL),
    `AND staging_id =`,
    param(stagingId),
    `AND url =`,
    param(config),
    `UNION ALL
       SELECT pristine_doc FROM boxel_index
        WHERE type = 'instance' AND realm_url =`,
    param(realmURL),
    `AND url =`,
    param(config),
    `) d
      WHERE d.pristine_doc #> '{attributes,config,lattice}' = 'true'::jsonb
      LIMIT 1`,
  ] as Expression);
  return rows.length > 0;
}

// Merges each owner's filled values into the rows a pass has staged, before
// it promotes them. Every promoted row is written in full, so without this a
// pass would erase the values. Returns how many staged rows it changed.
export async function overlayStagedRows(
  run: Run,
  realmURL: string,
  stagingId: string,
): Promise<number> {
  let rows = await run([
    `UPDATE boxel_index_pending p
        SET search_doc = COALESCE(p.search_doc, '{}'::jsonb) || v.doc,
            pristine_doc = CASE
              WHEN p.pristine_doc IS NULL THEN NULL
              ELSE p.pristine_doc || jsonb_build_object(
                'attributes',
                COALESCE(p.pristine_doc -> 'attributes', '{}'::jsonb) || v.doc)
            END
       FROM (
         SELECT w.owner_url, jsonb_object_agg(w.field, w.value) AS doc
           FROM lattice_watches w
          WHERE w.computed_generation IS NOT NULL AND w.realm_url =`,
    param(realmURL),
    `AND w.owner_url IN (
                  SELECT s.url FROM boxel_index_pending s
                   WHERE s.type = 'instance' AND s.realm_url =`,
    param(realmURL),
    `AND s.staging_id =`,
    param(stagingId),
    `)
          GROUP BY w.owner_url
       ) v
      WHERE p.url = v.owner_url AND p.type = 'instance'
        AND p.is_deleted IS NOT TRUE AND p.has_error IS NOT TRUE
        AND p.realm_url =`,
    param(realmURL),
    `AND p.staging_id =`,
    param(stagingId),
    `RETURNING p.url`,
  ] as Expression);
  return rows.length;
}
