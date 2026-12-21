// The values rules have filled, kept beside the index.
//
// A filled value is not in the owner card's file, so an index pass, which
// builds a row from the file, would promote a row without it. `invalidation_watches`
// holds each value, and a pass merges them into the rows it staged before it
// promotes them. That is what keeps a filled value through a pass, and through
// a crash that empties the index.
//
// Every function takes the query function to run on, so a caller inside an
// index commit can keep these statements in that commit's transaction.

import type { DBAdapter } from '../db.ts';
import { param, query, type Expression } from '../expression.ts';
import { ALL_TYPES_KEY } from '../index-structure.ts';
import { pause, pausing } from './jitter.ts';
import { LIVE_QUERY_PATH } from './live-queries.ts';

export type Run = (
  expression: Expression,
) => Promise<Record<string, unknown>[]>;

// Runs on the adapter, outside any transaction.
export function runOn(dbAdapter: DBAdapter): Run {
  return async (expression) => {
    if (pausing()) {
      await pause('db.statement', {
        statement: expression
          .filter((part) => typeof part === 'string')
          .join(' '),
      });
    }
    return (await query(dbAdapter, expression)) as Record<string, unknown>[];
  };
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
  // For a rule with a sort and a limit: where the page this value was read
  // from ended. Left out, the stored one is cleared.
  threshold?: { score: unknown; members: number } | null;
  // The watch's `marked_generation` as the refresh found it before it read.
  // The mark is cleared only if it is still that: a mark that arrived while
  // the refresh was reading stays, and the field is refreshed again. Left
  // out, the mark is cleared whatever it is.
  noted?: number | null;
  // For a rule that reads `$today`: the first day (a day number) on which
  // this value may no longer be right, the day after the one it was computed
  // for. The daily sweep makes the field due from that day. Null or left out
  // for a rule that does not read the date.
  validUntil?: number | null;
}

// A day number as a date, in SQL.
const dayDate = (column: string) =>
  `CASE WHEN ${column} IS NULL THEN NULL ELSE DATE '1970-01-01' + ${column} END`;

// Every statement that changes more than one watch row takes the rows' locks
// in one order, by owner and then field. Two statements that took them in
// different orders could each hold a row the other waits for, and Postgres
// would end one of them. A value commit is a transaction that is run again,
// but a mark is a statement of its own: a mark that is ended is a change no
// field hears of, and the fields it was for keep values computed without it.
// In one order, the second statement waits for the first and both land.
//
// `conditions` picks the rows, with the table as `w`. The rows are locked in
// that order, the conditions tested again on each row as it is locked, before
// the statement changes any of them; the statement then changes only rows
// among them (`amongLocked`). Any order a statement takes rows in outside
// SQL, as a transaction that takes one owner's rows after another's does,
// is the same one: owner URLs compared as plain text.
function lockedInOrder(conditions: Expression): Expression {
  return [
    `WITH locked AS MATERIALIZED (
       SELECT w.owner_url, w.field FROM invalidation_watches w WHERE`,
    ...conditions,
    `ORDER BY w.owner_url COLLATE "C", w.field COLLATE "C"
       FOR UPDATE OF w)`,
  ] as Expression;
}
const amongLocked = `(w.owner_url, w.field) IN
   (SELECT l.owner_url, l.field FROM locked l)`;

// Records the values, and in the same statement clears what marked their
// fields as due, for each field whose mark has not moved since the refresh
// noted it. A field that already holds a value computed at a later generation
// is left as it is, and so is one computed at the same generation when the
// mark has moved. Returns the values that were stored.
export async function storeValues(
  run: Run,
  realmURL: string,
  values: FilledValue[],
): Promise<FilledValue[]> {
  if (values.length === 0) {
    return [];
  }
  let given: Expression = [
    `jsonb_to_recordset(`,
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
          threshold: v.threshold ?? null,
          noted: v.noted ?? null,
          any_mark: v.noted === undefined,
          valid_until: v.validUntil ?? null,
        })),
      ),
    ),
    `::jsonb) AS v(owner_url text, field text, rule_id text, fingerprint text,
                   key_value text, value jsonb, computed_generation bigint,
                   threshold jsonb, noted bigint, any_mark boolean,
                   valid_until int)`,
  ];
  // Whether the watch's mark is the one the refresh noted before it read.
  let unmoved = `(v.any_mark OR w.marked_generation IS NOT DISTINCT FROM v.noted)`;
  let updated = (await run([
    ...lockedInOrder([
      `(w.owner_url, w.field) IN (SELECT v.owner_url, v.field FROM`,
      ...given,
      `)`,
    ] as Expression),
    `UPDATE invalidation_watches w
        SET realm_url =`,
    param(realmURL),
    `,      rule_id = v.rule_id,
            fingerprint = v.fingerprint,
            key_value = v.key_value,
            value = v.value,
            computed_generation = v.computed_generation,
            pending_since =
              CASE WHEN ${unmoved} THEN NULL ELSE w.pending_since END,
            -- A refresh is run after everything the field reads, so the
            -- value it leaves is behind nothing it noted.
            behind_since =
              CASE WHEN ${unmoved} THEN NULL ELSE w.behind_since END,
            last_run_at = now(),
            last_error = NULL,
            valid_until = ${dayDate('v.valid_until')},
            -- A page read before a later mark is not the page as it is now.
            threshold = CASE WHEN ${unmoved} THEN v.threshold END
       FROM`,
    ...given,
    // The generation a refresh is filed under is read before its search, so
    // of two filed under the same one either may have read later. Between
    // those the mark decides: the one whose mark has moved read before a
    // change that another refresh is coming for, and must not write over
    // what that one stored.
    `WHERE w.owner_url = v.owner_url AND w.field = v.field
        AND ${amongLocked}
        AND (w.computed_generation IS NULL
             OR w.computed_generation < v.computed_generation
             OR (w.computed_generation = v.computed_generation
                 AND ${unmoved}))
        -- A field a save wrote over keeps what was written.
        AND w.overridden IS NOT TRUE
     RETURNING w.owner_url, w.field`,
  ] as Expression)) as { owner_url: string; field: string }[];
  // A field with no watch yet gets one, current. Not for an owner whose row
  // is gone: a refresh that was reading when its owner was removed must not
  // bring the watch back.
  let inserted = (await run([
    `INSERT INTO invalidation_watches
       (realm_url, owner_url, field, rule_id, fingerprint, key_value, value,
        computed_generation, pending_since, last_run_at, last_error, threshold,
        valid_until)
     SELECT`,
    param(realmURL),
    `, v.owner_url, v.field, v.rule_id, v.fingerprint, v.key_value, v.value,
        v.computed_generation, NULL, now(), NULL, v.threshold,
        ${dayDate('v.valid_until')}
       FROM`,
    ...given,
    `WHERE EXISTS (
           SELECT 1 FROM boxel_index i
            WHERE i.url = v.owner_url AND i.type = 'instance'
              AND i.is_deleted IS NOT TRUE AND i.realm_url =`,
    param(realmURL),
    `)
     ON CONFLICT (owner_url, field) DO NOTHING
     RETURNING owner_url, field`,
  ] as Expression)) as { owner_url: string; field: string }[];
  let kept = new Set(
    [...updated, ...inserted].map((row) => `${row.owner_url}\n${row.field}`),
  );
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
       FROM invalidation_watches w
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

// Forgets the leases of a realm's live queries that have lapsed, then every
// stand-in record no lease holds, with its watch. The record and its watch go
// in one statement, so a holder that registers the query again while this
// runs either keeps the record or makes it, and its watch, anew. Returns the
// records that went.
export async function removeLapsedStandIns(
  run: Run,
  realmURL: string,
): Promise<string[]> {
  let standIns = `${realmURL}${LIVE_QUERY_PATH}%`;
  await run([
    `DELETE FROM live_query_holders
      WHERE expires_at < now() AND owner_url LIKE`,
    param(standIns),
  ] as Expression);
  let rows = await run([
    `WITH gone AS (
       DELETE FROM live_queries q
        WHERE q.realm_url =`,
    param(realmURL),
    `AND NOT EXISTS (
            SELECT 1 FROM live_query_holders h
             WHERE h.owner_url = q.owner_url)
       RETURNING q.owner_url),
     locked AS MATERIALIZED (
       SELECT w.owner_url, w.field FROM invalidation_watches w
        WHERE w.owner_url IN (SELECT g.owner_url FROM gone g)
        ORDER BY w.owner_url COLLATE "C", w.field COLLATE "C"
        FOR UPDATE OF w),
     removed AS (
       DELETE FROM invalidation_watches w
        WHERE (w.owner_url, w.field) IN
              (SELECT l.owner_url, l.field FROM locked l))
     SELECT owner_url FROM gone`,
  ] as Expression);
  return rows.map((row) => String(row.owner_url));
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
    ...lockedInOrder([`w.owner_url IN`, ...urlList(ownerUrls)] as Expression),
    `DELETE FROM invalidation_watches w WHERE ${amongLocked}`,
  ] as Expression);
}

export async function removeOwner(run: Run, ownerUrl: string): Promise<void> {
  await removeOwners(run, [ownerUrl]);
}

// Forgets what was kept for the owners a pass is about to tombstone: the
// instance rows it staged as deleted. Run in the pass's commit, before the
// tombstones are promoted, so a card that goes by any road (a write, a file
// removed on disk, a reindex that no longer finds it) takes its watches with
// it. Returns how many watch rows went.
export async function removeTombstonedOwners(
  run: Run,
  realmURL: string,
  stagingId: string,
): Promise<number> {
  let rows = await run([
    ...lockedInOrder([
      `(w.owner_url, w.realm_url) IN (
         SELECT p.url, p.realm_url FROM boxel_index_pending p
          WHERE p.type = 'instance' AND p.is_deleted = TRUE AND p.realm_url =`,
      param(realmURL),
      `AND p.staging_id =`,
      param(stagingId),
      `)`,
    ] as Expression),
    `DELETE FROM invalidation_watches w WHERE ${amongLocked}
     RETURNING w.owner_url`,
  ] as Expression);
  return rows.length;
}

// Whether the realm keeps values its rules filled beside the index, as an
// index commit can tell: it turns derived fields on in its own `realm.json` row, as
// this pass staged it or as the index holds it, or it holds values filled
// while it had derived fields on. A pass runs in a worker that has no realm to ask,
// and a pass rebuilding an emptied index has no live row to read, so both
// rows are looked at.
//
// A realm that turned derived fields off keeps what was filled: its fields are no
// longer refreshed, but a pass rebuilding a card from its file, which does
// not hold them, must not erase them from the row, just as a field that is
// no longer derived keeps its last value. Turned on again, the realm takes
// the fields up from there (see `markDiffering`).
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
      WHERE d.pristine_doc #> '{attributes,config,derivedFields}' = 'true'::jsonb
     UNION ALL
     SELECT 1 FROM invalidation_watches w
      WHERE w.computed_generation IS NOT NULL AND w.realm_url =`,
    param(realmURL),
    `LIMIT 1`,
  ] as Expression);
  return rows.length > 0;
}

// Marks the fields whose owner's index row does not hold the value the
// watch was last filled with, and forgets that they were filled, so the
// refresh that follows stores its value and puts it in the row even when it
// computes the same one. A row loses a filled value when a pass rebuilds it
// from the card's file without the values put back in, as a pass did while
// a realm had derived fields off before such passes kept them. Run when a realm's
// watches are reconciled in full: at its first look in a process, and when
// derived fields are turned on again. A value of JSON null and no value are the
// same here. Returns how many were marked.
export async function markDiffering(
  run: Run,
  realmURL: string,
): Promise<number> {
  let rows = await run([
    ...lockedInOrder([
      `w.computed_generation IS NOT NULL AND w.overridden IS NOT TRUE
         AND w.realm_url =`,
      param(realmURL),
      `AND EXISTS (
         SELECT 1 FROM boxel_index i
          WHERE i.url = w.owner_url AND i.realm_url = w.realm_url
            AND i.type = 'instance' AND i.is_deleted IS NOT TRUE
            AND i.has_error IS NOT TRUE AND i.pristine_doc IS NOT NULL
            AND COALESCE(i.pristine_doc -> 'attributes' -> w.field, 'null'::jsonb)
                IS DISTINCT FROM COALESCE(w.value, 'null'::jsonb))`,
    ] as Expression),
    `UPDATE invalidation_watches w
        SET ${marked}, computed_generation = NULL
      WHERE ${amongLocked}
     RETURNING 1 AS marked`,
  ] as Expression);
  return rows.length;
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
           FROM invalidation_watches w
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

// ---------------------------------------------------------------------------
// The watch rows themselves: one per owner card and rule. A watch holds the
// owner's key for the rule, which is what a changed card is matched against,
// and `pending_since`, which says the field is due a refresh.

const urlList = (urls: string[]): Expression => [
  `(SELECT jsonb_array_elements_text(`,
  param(JSON.stringify(urls)),
  `::jsonb))`,
];

const liveOwner = `i.url = w.owner_url AND i.realm_url = w.realm_url
   AND i.type = 'instance' AND i.is_deleted IS NOT TRUE
   AND i.has_error IS NOT TRUE`;

export interface OwnerKey {
  url: string;
  key: string | null;
}

// Gives each owner a watch for the rule, or moves the watch it has to the
// owner's new key, and marks it due either way. A moved key no longer
// describes the page the threshold was taken from, so that goes.
export async function upsertOwners(
  run: Run,
  realmURL: string,
  rule: { id: string; field: string; fingerprint: string },
  owners: OwnerKey[],
): Promise<number> {
  if (owners.length === 0) {
    return 0;
  }
  let rows = await run([
    `INSERT INTO invalidation_watches
       (realm_url, owner_url, field, rule_id, fingerprint, key_value,
        pending_since, marked_generation)
     SELECT`,
    param(realmURL),
    `, o.url,`,
    param(rule.field),
    `,`,
    param(rule.id),
    `,`,
    param(rule.fingerprint),
    `, o.key, now(),
        (SELECT g.current_generation FROM realm_generations g
          WHERE g.realm_url =`,
    param(realmURL),
    `)
       FROM (SELECT * FROM jsonb_to_recordset(`,
    param(JSON.stringify(owners)),
    // In the order every statement takes watch rows in (see
    // `lockedInOrder`): the rows are taken as they are inserted or updated.
    `::jsonb) AS r(url text, key text) ORDER BY r.url COLLATE "C") o
     ON CONFLICT (owner_url, field) DO UPDATE
        SET realm_url = EXCLUDED.realm_url,
            rule_id = EXCLUDED.rule_id,
            fingerprint = EXCLUDED.fingerprint,
            key_value = EXCLUDED.key_value,
            pending_since = CASE
              WHEN invalidation_watches.overridden THEN NULL
              ELSE COALESCE(invalidation_watches.pending_since, now())
            END,
            marked_generation = GREATEST(
              COALESCE(invalidation_watches.marked_generation, 0),
              EXCLUDED.marked_generation),
            threshold = NULL
     RETURNING owner_url`,
  ] as Expression);
  return rows.length;
}

// Gives each owner a watch for the rule, due, unless it has one already, in
// which case the watch is left as it is. For a live query's stand-in record,
// which a holder may hold again any number of times.
export async function addOwners(
  run: Run,
  realmURL: string,
  rule: { id: string; field: string; fingerprint: string },
  owners: OwnerKey[],
): Promise<number> {
  if (owners.length === 0) {
    return 0;
  }
  let rows = await run([
    `INSERT INTO invalidation_watches
       (realm_url, owner_url, field, rule_id, fingerprint, key_value,
        pending_since, marked_generation)
     SELECT`,
    param(realmURL),
    `, o.url,`,
    param(rule.field),
    `,`,
    param(rule.id),
    `,`,
    param(rule.fingerprint),
    `, o.key, now(),
        (SELECT g.current_generation FROM realm_generations g
          WHERE g.realm_url =`,
    param(realmURL),
    `)
       FROM (SELECT * FROM jsonb_to_recordset(`,
    param(JSON.stringify(owners)),
    `::jsonb) AS r(url text, key text) ORDER BY r.url COLLATE "C") o
     ON CONFLICT (owner_url, field) DO NOTHING
     RETURNING owner_url`,
  ] as Expression);
  return rows.length;
}

// The generation the realm's index is at, as a mark records it.
const realmGeneration = `(SELECT g.current_generation FROM realm_generations g
                           WHERE g.realm_url = w.realm_url)`;

// What a mark sets: the field is due, and the mark is stamped with the
// realm's generation as it is now, which is at or past the commit that
// caused the mark. A refresh clears only a mark it noted before it read, so
// one that arrives while it is reading, from this process or another, stays:
// a mark with a later stamp was caused by a commit the refresh may not have
// read, and one with the same stamp by a commit it certainly did.
//
// A field a save wrote over is not filled, so no mark makes it due.
const marked = `pending_since = CASE
     WHEN w.overridden THEN NULL
     ELSE COALESCE(w.pending_since, now())
   END,
   marked_generation =
     GREATEST(COALESCE(w.marked_generation, 0), ${realmGeneration})`;

// A mark of the rows `conditions` picks, with the table as `w`, taken in
// order (see `lockedInOrder`).
const markWhere = (conditions: Expression): Expression =>
  [
    ...lockedInOrder(conditions),
    `UPDATE invalidation_watches w SET ${marked} WHERE ${amongLocked}`,
  ] as Expression;

// What a mark did: how many fields it reached, and the owners of those it
// made due. One already due keeps the time it was first marked, so a field
// whose time is this statement's own was not due before it.
export interface Marked {
  marked: number;
  newlyDue: string[];
}
const returningMarked = `RETURNING w.owner_url, (w.pending_since = now()) AS newly`;
function markedBy(rows: Record<string, unknown>[]): Marked {
  return {
    marked: rows.length,
    newlyDue: [
      ...new Set(
        rows.filter((row) => row.newly).map((row) => String(row.owner_url)),
      ),
    ],
  };
}
export const nothingMarked: Marked = { marked: 0, newlyDue: [] };

// Marks the owners of a rule whose key is one of these. Returns how many.
export async function markKeys(
  run: Run,
  realmURL: string,
  ruleId: string,
  keys: string[],
): Promise<Marked> {
  if (keys.length === 0) {
    return nothingMarked;
  }
  let rows = await run([
    ...markWhere([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(ruleId),
      `AND w.key_value IN`,
      ...urlList(keys),
    ] as Expression),
    returningMarked,
  ] as Expression);
  return markedBy(rows);
}

// Marks every owner of a rule.
export async function markRule(
  run: Run,
  realmURL: string,
  ruleId: string,
): Promise<Marked> {
  let rows = await run([
    ...markWhere([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(ruleId),
    ] as Expression),
    returningMarked,
  ] as Expression);
  return markedBy(rows);
}

// Marks the owners of a rule whose value was computed for a day before
// `today` (a day number), or for no day. A rule that reads the date uses it
// at the start of each day.
export async function markDayPassed(
  run: Run,
  realmURL: string,
  ruleId: string,
  today: number,
): Promise<Marked> {
  let rows = await run([
    ...markWhere([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(ruleId),
      `AND (w.valid_until IS NULL OR w.valid_until <= DATE '1970-01-01' +`,
      param(today),
      `::int)`,
    ] as Expression),
    returningMarked,
  ] as Expression);
  return markedBy(rows);
}

// Of these card URLs, the ones whose file was written since the earliest
// refresh of a rule's fields, or all of them when none has run. An index
// pass after a module write rewrites the row of every card the module
// defines, from files it did not touch; only a card whose file moved since
// the rule last read can hold anything the rule has not seen. The index row
// keeps the file's modification time in whole seconds, so a write within the
// same second as a refresh counts as later.
export async function filesWrittenSinceRuns(
  run: Run,
  realmURL: string,
  ruleId: string,
  urls: string[],
): Promise<string[]> {
  if (urls.length === 0) {
    return [];
  }
  let rows = await run([
    `SELECT i.url FROM boxel_index i
      WHERE i.type = 'instance' AND i.realm_url =`,
    param(realmURL),
    `AND i.url IN`,
    ...urlList(urls),
    `AND (i.last_modified IS NULL
           OR to_timestamp(i.last_modified + 1) >= COALESCE(
                (SELECT MIN(w.last_run_at) FROM invalidation_watches w
                  WHERE w.realm_url =`,
    param(realmURL),
    `AND w.rule_id =`,
    param(ruleId),
    `), '-infinity'::timestamptz))`,
  ] as Expression);
  return rows.map((row) => String(row.url));
}

// The kept values of rules not among `ruleIds`: what a realm's watches hold
// for fields that are no longer derived. A live query's watch is not one:
// it goes when its last holder does, not when a declaration does.
export async function watchesOfOtherRules(
  run: Run,
  realmURL: string,
  ruleIds: string[],
): Promise<
  {
    ownerUrl: string;
    field: string;
    ruleId: string;
    value: unknown;
    computed: boolean;
  }[]
> {
  let rows = await run([
    `SELECT w.owner_url, w.field, w.rule_id, w.value,
            w.computed_generation IS NOT NULL AS computed
       FROM invalidation_watches w
      WHERE w.realm_url =`,
    param(realmURL),
    `AND w.owner_url NOT LIKE`,
    param(`${realmURL}${LIVE_QUERY_PATH}%`),
    ...(ruleIds.length > 0
      ? [`AND w.rule_id NOT IN`, ...urlList(ruleIds)]
      : []),
    `ORDER BY w.owner_url, w.field`,
  ] as Expression);
  return rows.map((row) => ({
    ownerUrl: String(row.owner_url),
    field: String(row.field),
    ruleId: String(row.rule_id),
    value: row.value ?? null,
    computed: Boolean(row.computed),
  }));
}

// Forgets the watches of the given rules.
export async function removeRuleWatches(
  run: Run,
  realmURL: string,
  ruleIds: string[],
): Promise<void> {
  if (ruleIds.length === 0) {
    return;
  }
  await run([
    ...lockedInOrder([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id IN`,
      ...urlList(ruleIds),
    ] as Expression),
    `DELETE FROM invalidation_watches w WHERE ${amongLocked}`,
  ] as Expression);
}

// Marks the named owners of a rule.
export async function markOwners(
  run: Run,
  realmURL: string,
  ruleId: string,
  ownerUrls: string[],
): Promise<Marked> {
  if (ownerUrls.length === 0) {
    return nothingMarked;
  }
  let rows = await run([
    ...markWhere([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(ruleId),
      `AND w.owner_url IN`,
      ...urlList(ownerUrls),
    ] as Expression),
    returningMarked,
  ] as Expression);
  return markedBy(rows);
}

export interface WatchRow {
  ownerUrl: string;
  field: string;
  ruleId: string;
  keyValue: string | null;
  value: unknown;
  computed: boolean;
  pending: boolean;
  threshold: { score: unknown; members: number } | null;
  // The owner's index row. Null when it has none that can be read: not
  // indexed yet, or its last pass failed.
  ownerDoc: Record<string, any> | null;
  ownerTypes: string[];
  // The stamp of the watch's last mark, which a refresh notes before it
  // reads.
  markedGeneration: number | null;
}

const watchColumns = `w.owner_url, w.field, w.rule_id, w.key_value, w.value,
   w.computed_generation IS NOT NULL AS computed,
   w.pending_since IS NOT NULL AS pending, w.threshold,
   w.marked_generation,
   COALESCE(i.search_doc, q.params) AS owner_doc, i.types AS owner_types`;

// The owner's row, and for a live query's stand-in record, which has none,
// the record: its fields are the values bound to the query's parameters.
const ownerJoins = `LEFT JOIN boxel_index i ON ${liveOwner}
   LEFT JOIN live_queries q ON q.owner_url = w.owner_url`;

function watchRow(row: Record<string, any>): WatchRow {
  return {
    ownerUrl: row.owner_url,
    field: row.field,
    ruleId: row.rule_id,
    keyValue: row.key_value ?? null,
    value: row.value ?? null,
    computed: Boolean(row.computed),
    pending: Boolean(row.pending),
    threshold: row.threshold ?? null,
    ownerDoc: row.owner_doc ?? null,
    ownerTypes: row.owner_types ?? [],
    markedGeneration:
      row.marked_generation == null ? null : Number(row.marked_generation),
  };
}

// The owners of a rule a change could concern, with what deciding needs:
// every owner, or the ones whose key is among `keys`.
export async function candidates(
  run: Run,
  realmURL: string,
  ruleId: string,
  keys: string[] | undefined,
): Promise<WatchRow[]> {
  if (keys && keys.length === 0) {
    return [];
  }
  let rows = await run([
    `SELECT ${watchColumns}
       FROM invalidation_watches w
       ${ownerJoins}
      WHERE w.realm_url =`,
    param(realmURL),
    `AND w.rule_id =`,
    param(ruleId),
    ...(keys ? [`AND w.key_value IN`, ...urlList(keys)] : []),
  ] as Expression);
  return rows.map(watchRow);
}

// The watches of these rules that are due, with their owners' index rows.
export async function pendingWatches(
  run: Run,
  realmURL: string,
  ruleIds: string[],
): Promise<WatchRow[]> {
  if (ruleIds.length === 0) {
    return [];
  }
  let rows = await run([
    `SELECT ${watchColumns}
       FROM invalidation_watches w
       ${ownerJoins}
      WHERE w.pending_since IS NOT NULL AND w.realm_url =`,
    param(realmURL),
    `AND w.rule_id IN`,
    ...urlList(ruleIds),
    `ORDER BY w.owner_url, w.field`,
  ] as Expression);
  return rows.map(watchRow);
}

export interface Settled {
  ownerUrl: string;
  field: string;
  // The refresh left the field current, so it is no longer due.
  clear: boolean;
  generation: number | null;
  threshold: { score: unknown; members: number } | null;
  error: unknown;
  // See `FilledValue.noted`.
  noted: number | null;
  // For a refresh that found the value unchanged: the value it compared
  // with. Given, the row is touched only if it still holds that value.
  value?: unknown;
  // See `FilledValue.validUntil`.
  validUntil?: number | null;
}

// Records refreshes that stored no value: one that found the value it already
// had, and one that failed. A failure keeps the value and its reason, and is
// no longer due.
//
// Returns the fields it recorded, as `<owner>\n<field>`. One left out held a
// different value than the refresh compared with.
export async function settleWatches(
  run: Run,
  settled: Settled[],
): Promise<string[]> {
  if (settled.length === 0) {
    return [];
  }
  let given: Expression = [
    `jsonb_to_recordset(`,
    param(
      JSON.stringify(
        settled.map((s) => ({
          owner_url: s.ownerUrl,
          field: s.field,
          clear: s.clear,
          generation: s.generation,
          threshold: s.threshold,
          error: s.error ?? null,
          noted: s.noted,
          compared: s.value !== undefined,
          value: s.value ?? null,
          valid_until: s.validUntil ?? null,
        })),
      ),
    ),
    `::jsonb) AS s(owner_url text, field text, clear boolean,
                   generation bigint, threshold jsonb, error jsonb,
                   noted bigint, compared boolean, value jsonb,
                   valid_until int)`,
  ];
  let rows = await run([
    ...lockedInOrder([
      `(w.owner_url, w.field) IN (SELECT s.owner_url, s.field FROM`,
      ...given,
      `)`,
    ] as Expression),
    `UPDATE invalidation_watches w
        SET last_run_at = now(),
            last_error = s.error,
            valid_until = ${dayDate('s.valid_until')},
            threshold = CASE
              WHEN w.marked_generation IS NOT DISTINCT FROM s.noted
              THEN s.threshold
            END,
            pending_since = CASE
              WHEN s.clear AND w.marked_generation IS NOT DISTINCT FROM s.noted
              THEN NULL
              ELSE w.pending_since
            END,
            computed_generation = CASE
              WHEN s.clear AND s.generation IS NOT NULL
              THEN GREATEST(COALESCE(w.computed_generation, 0), s.generation)
              ELSE w.computed_generation
            END
       FROM`,
    ...given,
    `WHERE w.owner_url = s.owner_url AND w.field = s.field
        AND ${amongLocked}
        AND (NOT s.compared
             OR COALESCE(w.value, 'null'::jsonb)
                = COALESCE(s.value, 'null'::jsonb))
     RETURNING w.owner_url, w.field`,
  ] as Expression);
  return rows.map((row) => `${row.owner_url}\n${row.field}`);
}

// A watch computed under another version of its rule is due again, and the
// page its threshold describes is not this rule's.
export async function markChangedRule(
  run: Run,
  realmURL: string,
  rule: { id: string; fingerprint: string },
): Promise<number> {
  let rows = await run([
    ...lockedInOrder([
      `w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(rule.id),
      `AND w.fingerprint <>`,
      param(rule.fingerprint),
    ] as Expression),
    `UPDATE invalidation_watches w
        SET fingerprint =`,
    param(rule.fingerprint),
    `, ${marked}, threshold = NULL
      WHERE ${amongLocked}
     RETURNING 1 AS marked`,
  ] as Expression);
  return rows.length;
}

// Marks the watches of a rule that were computed before the index last
// moved for the type the rule queries. The index writer stamps each type, and
// a key that stands for every type, with the generation of each commit that
// touched a row of it, so this is one statement and reads no index row.
// A watch that was never computed is behind. Returns how many were marked.
export async function markBehind(
  run: Run,
  realmURL: string,
  rule: { id: string; queriedType?: string },
): Promise<number> {
  let rows = await run([
    ...markWhere([
      `w.pending_since IS NULL AND w.overridden IS NOT TRUE
         AND w.realm_url =`,
      param(realmURL),
      `AND w.rule_id =`,
      param(rule.id),
      // A failed run counts as a run: it read the index as it was then.
      `AND GREATEST(COALESCE(w.computed_generation, -1),
                    COALESCE((w.last_error ->> 'generation')::bigint, -1))
           < COALESCE((
             SELECT MAX(t.index_generation) FROM realm_type_generations t
              WHERE t.realm_url =`,
      param(realmURL),
      `AND t.type_key IN (`,
      param(rule.queriedType ?? ALL_TYPES_KEY),
      `,`,
      param(ALL_TYPES_KEY),
      `)), 0)`,
    ] as Expression),
    `RETURNING 1 AS marked`,
  ] as Expression);
  return rows.length;
}

// Marks the fields whose last refresh failed: the named fields of one owner,
// and every owner's field of the named rules.
export async function markFailed(
  run: Run,
  realmURL: string,
  which: { ownerUrl: string; fields: string[]; ruleIds: string[] },
): Promise<number> {
  let rows = await run([
    ...markWhere([
      `w.last_error IS NOT NULL AND w.realm_url =`,
      param(realmURL),
      `AND ((w.owner_url =`,
      param(which.ownerUrl),
      `AND w.field IN`,
      ...urlList(which.fields),
      `) OR w.rule_id IN`,
      ...urlList(which.ruleIds),
      `)`,
    ] as Expression),
    `RETURNING 1 AS marked`,
  ] as Expression);
  return rows.length;
}

// The owners of a rule with the key each watch holds and the owner's index
// row, for finding the ones whose key moved. `urls` narrows it to those
// owners.
export async function ownersWatched(
  run: Run,
  realmURL: string,
  ruleId: string,
  urls?: string[],
): Promise<{ url: string; key: string | null; doc: Record<string, any> }[]> {
  if (urls && urls.length === 0) {
    return [];
  }
  let rows = await run([
    `SELECT w.owner_url, w.key_value, i.search_doc AS doc
       FROM invalidation_watches w
       JOIN boxel_index i ON ${liveOwner}
      WHERE w.realm_url =`,
    param(realmURL),
    `AND w.rule_id =`,
    param(ruleId),
    ...(urls ? [`AND w.owner_url IN`, ...urlList(urls)] : []),
  ] as Expression);
  return rows.map((row) => ({
    url: row.owner_url as string,
    key: (row.key_value as string | null) ?? null,
    doc: (row.doc as Record<string, any>) ?? {},
  }));
}

// The indexed cards of a type that have no watch for a field yet.
export async function ownersWithout(
  run: Run,
  realmURL: string,
  ownerType: string,
  field: string,
): Promise<{ url: string; doc: Record<string, any> }[]> {
  let rows = await run([
    `SELECT i.url, i.search_doc AS doc
       FROM boxel_index i
      WHERE i.type = 'instance' AND i.is_deleted IS NOT TRUE
        AND i.has_error IS NOT TRUE AND i.realm_url =`,
    param(realmURL),
    `AND COALESCE(i.types, '[]'::jsonb) @>`,
    param(JSON.stringify([ownerType])),
    `::jsonb
        AND NOT EXISTS (
          SELECT 1 FROM invalidation_watches w
           WHERE w.owner_url = i.url AND w.field =`,
    param(field),
    `)`,
  ] as Expression);
  return rows.map((row) => ({
    url: row.url as string,
    doc: (row.doc as Record<string, any>) ?? {},
  }));
}

export interface IndexedCard {
  url: string;
  types: string[];
  doc: Record<string, any>;
}

// The live, readable index rows of these cards.
export async function indexedCards(
  run: Run,
  realmURL: string,
  urls: string[],
): Promise<Map<string, IndexedCard>> {
  let found = new Map<string, IndexedCard>();
  if (urls.length === 0) {
    return found;
  }
  let rows = await run([
    `SELECT i.url, i.types, i.search_doc AS doc
       FROM boxel_index i
      WHERE i.type = 'instance' AND i.is_deleted IS NOT TRUE
        AND i.has_error IS NOT TRUE AND i.realm_url =`,
    param(realmURL),
    `AND i.url IN`,
    ...urlList(urls),
  ] as Expression);
  for (let row of rows) {
    found.set(row.url as string, {
      url: row.url as string,
      types: (row.types as string[]) ?? [],
      doc: (row.doc as Record<string, any>) ?? {},
    });
  }
  return found;
}

export async function currentGeneration(
  run: Run,
  realmURL: string,
): Promise<number> {
  let [row] = await run([
    `SELECT current_generation::int AS generation FROM realm_generations
      WHERE realm_url =`,
    param(realmURL),
  ] as Expression);
  return Number(row?.generation ?? 0);
}

// How a rule's fields stand, as the realm reports it.
export interface RuleStatus {
  watches: number;
  // Fields due a refresh the realm will run by itself.
  pending: number;
  errored: number;
  // Fields out of date until somebody reads them fresh: due, and refreshed
  // only by a fresh read, or not due themselves and reading, at some depth,
  // a field that is.
  behind: number;
  // When the rule's longest-waiting pending field was marked, in
  // milliseconds since the epoch. Null when none is pending.
  oldestPending: number | null;
}

// The counts a rule's watch rows give, before they are told apart by whether
// the realm refreshes the rule by itself.
export interface WatchCounts {
  watches: number;
  // Fields due, whatever refreshes them.
  pending: number;
  // Of those, the ones never computed.
  pendingUncomputed: number;
  errored: number;
  // Fields not due themselves that read, at some depth, one that is.
  behind: number;
  oldestPending: number | null;
  oldestPendingUncomputed: number | null;
}

// How many watches each rule has, how many are due and how many last failed.
export async function watchStatus(
  run: Run,
  realmURL: string,
): Promise<Map<string, WatchCounts>> {
  let rows = await run([
    `SELECT w.rule_id,
            COUNT(*)::int AS watches,
            COUNT(w.pending_since)::int AS pending,
            (COUNT(*) FILTER (WHERE w.pending_since IS NOT NULL
                                AND w.computed_generation IS NULL))::int
              AS pending_uncomputed,
            COUNT(w.last_error)::int AS errored,
            (COUNT(*) FILTER (WHERE w.behind_since IS NOT NULL
                                AND w.pending_since IS NULL))::int AS behind,
            (EXTRACT(EPOCH FROM MIN(w.pending_since)) * 1000)::float8
              AS oldest_pending,
            (EXTRACT(EPOCH FROM MIN(w.pending_since)
               FILTER (WHERE w.computed_generation IS NULL)) * 1000)::float8
              AS oldest_pending_uncomputed
       FROM invalidation_watches w
      WHERE w.realm_url =`,
    param(realmURL),
    `GROUP BY w.rule_id`,
  ] as Expression);
  let time = (value: unknown) => (value == null ? null : Number(value));
  return new Map(
    rows.map((row) => [
      row.rule_id as string,
      {
        watches: Number(row.watches),
        pending: Number(row.pending),
        pendingUncomputed: Number(row.pending_uncomputed),
        errored: Number(row.errored),
        behind: Number(row.behind),
        oldestPending: time(row.oldest_pending),
        oldestPendingUncomputed: time(row.oldest_pending_uncomputed),
      },
    ]),
  );
}

// The rules an owner has watches for.
export async function rulesWatching(
  run: Run,
  ownerUrl: string,
): Promise<string[]> {
  let rows = await run([
    `SELECT w.rule_id FROM invalidation_watches w WHERE w.owner_url =`,
    param(ownerUrl),
  ] as Expression);
  return rows.map((row) => row.rule_id as string);
}

// One of an owner's fields as it is kept: whether it is due, when it last
// ran, and why its last run failed.
export interface FieldStatus {
  field: string;
  ruleId: string;
  // Whether a refresh has ever left a value for the field.
  computed: boolean;
  // When the field became due, in milliseconds since the epoch. Null when it
  // is current.
  pendingSince: number | null;
  lastRunAt: number | null;
  lastError: unknown;
  // A save wrote the field's value over the computed one, and it is not
  // being filled.
  overridden: boolean;
  // A field this one reads, at some depth, is due and waits for a read.
  behind: boolean;
  // The fingerprint of the rule the kept value was computed under. One that
  // is not the running rule's names a value computed under another version
  // of the rule or of the engine, which the next reconcile makes due.
  fingerprint?: string;
}

// What is kept for each of an owner's fields.
export async function ownerStatus(
  run: Run,
  realmURL: string,
  ownerUrl: string,
): Promise<FieldStatus[]> {
  return (await ownersStatus(run, realmURL, [ownerUrl])).get(ownerUrl) ?? [];
}

// What is kept for each field of each of these owners, in one statement. An
// owner with nothing kept is not in the answer.
export async function ownersStatus(
  run: Run,
  realmURL: string,
  ownerUrls: string[],
): Promise<Map<string, FieldStatus[]>> {
  let found = new Map<string, FieldStatus[]>();
  if (ownerUrls.length === 0) {
    return found;
  }
  let rows = await run([
    `SELECT w.field, w.rule_id,
            w.computed_generation IS NOT NULL AS computed,
            (EXTRACT(EPOCH FROM w.pending_since) * 1000)::float8
              AS pending_since,
            (EXTRACT(EPOCH FROM w.last_run_at) * 1000)::float8 AS last_run_at,
            w.last_error, w.overridden,
            w.behind_since IS NOT NULL AS behind, w.fingerprint,
            w.owner_url
       FROM invalidation_watches w
      WHERE w.realm_url =`,
    param(realmURL),
    `AND w.owner_url IN`,
    ...urlList(ownerUrls),
    `ORDER BY w.field`,
  ] as Expression);
  for (let row of rows) {
    let owner = String(row.owner_url);
    let kept = found.get(owner) ?? [];
    kept.push(fieldStatus(row));
    found.set(owner, kept);
  }
  return found;
}

function fieldStatus(row: Record<string, unknown>): FieldStatus {
  return {
    field: row.field as string,
    ruleId: row.rule_id as string,
    computed: Boolean(row.computed),
    pendingSince: row.pending_since == null ? null : Number(row.pending_since),
    lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
    // Without the generation the failure is filed under, which is for
    // telling whether the index has moved since.
    lastError: row.last_error
      ? { message: (row.last_error as { message?: unknown }).message ?? null }
      : null,
    overridden: Boolean(row.overridden),
    behind: Boolean(row.behind),
    ...(typeof row.fingerprint === 'string'
      ? { fingerprint: row.fingerprint }
      : {}),
  };
}

// -- behind -------------------------------------------------------------------

// Marks the owners of a rule behind: a field they read, at some depth, is
// due and nothing will refresh it until it is read. Every owner of the rule,
// or the ones whose key is among `keys`. Returns the owners it reached and
// those that were not behind before. The time is always this statement's, so
// a read that clears what it brought up to date leaves a later mark alone.
export async function markBehindKeys(
  run: Run,
  realmURL: string,
  ruleId: string,
  keys: string[] | undefined,
): Promise<{ owners: string[]; newly: string[] }> {
  if (keys && keys.length === 0) {
    return { owners: [], newly: [] };
  }
  let rows = await run([
    `UPDATE invalidation_watches w
        SET behind_since = now()
       FROM (SELECT o.owner_url, o.field, o.behind_since AS was
               FROM invalidation_watches o
              WHERE o.realm_url =`,
    param(realmURL),
    `AND o.rule_id =`,
    param(ruleId),
    ...(keys ? [`AND o.key_value IN`, ...urlList(keys)] : []),
    // In the order every statement takes watch rows in (see `lockedInOrder`).
    `AND o.overridden IS NOT TRUE
              ORDER BY o.owner_url COLLATE "C", o.field COLLATE "C"
              FOR UPDATE) o
      WHERE w.owner_url = o.owner_url AND w.field = o.field
     RETURNING w.owner_url, (o.was IS NULL) AS newly`,
  ] as Expression);
  return {
    owners: [...new Set(rows.map((row) => String(row.owner_url)))],
    newly: [
      ...new Set(
        rows.filter((row) => row.newly).map((row) => String(row.owner_url)),
      ),
    ],
  };
}

// The database's clock, for telling a mark made before a read began from one
// made while it ran.
export async function databaseNow(run: Run): Promise<string> {
  let [row] = await run([`SELECT now()::text AS now`] as Expression);
  return String(row.now);
}

// Takes the behind mark off the fields a read has brought up to date: the
// named fields of one owner and every field of the named rules, where the
// field is not due and was marked no later than `asOf`. Returns the owners.
export async function clearBehind(
  run: Run,
  realmURL: string,
  which: { ownerUrl: string; fields: string[]; ruleIds: string[] },
  asOf: string,
): Promise<string[]> {
  let rows = await run([
    ...lockedInOrder([
      `w.behind_since IS NOT NULL AND w.pending_since IS NULL
         AND w.behind_since <=`,
      param(asOf),
      `::timestamptz AND w.realm_url =`,
      param(realmURL),
      `AND ((w.owner_url =`,
      param(which.ownerUrl),
      `AND w.field IN`,
      ...urlList(which.fields),
      `) OR w.rule_id IN`,
      ...urlList(which.ruleIds),
      `)`,
    ] as Expression),
    `UPDATE invalidation_watches w SET behind_since = NULL
      WHERE ${amongLocked}
     RETURNING w.owner_url`,
  ] as Expression);
  return [...new Set(rows.map((row) => String(row.owner_url)))];
}

// -- a save that writes a derived field ---------------------------------------

// What is kept for one field of an owner, for comparing a written value with.
export interface HeldField {
  value: unknown;
  // A refresh, or a save, has left the field a value.
  computed: boolean;
  overridden: boolean;
}

export async function heldFields(
  run: Run,
  realmURL: string,
  ownerUrl: string,
): Promise<Map<string, HeldField>> {
  let rows = await run([
    `SELECT w.field, w.value, w.overridden,
            w.computed_generation IS NOT NULL AS computed
       FROM invalidation_watches w
      WHERE w.realm_url =`,
    param(realmURL),
    `AND w.owner_url =`,
    param(ownerUrl),
    // Held until the commit ends, so a refresh storing a value for the same
    // field waits and then finds the field written over. In the order every
    // statement takes watch rows in (see `lockedInOrder`).
    `ORDER BY w.field COLLATE "C" FOR UPDATE`,
  ] as Expression);
  return new Map(
    rows.map((row) => [
      String(row.field),
      {
        value: row.value ?? null,
        computed: Boolean(row.computed),
        overridden: Boolean(row.overridden),
      },
    ]),
  );
}

export interface WrittenValue {
  ownerUrl: string;
  field: string;
  ruleId: string;
  fingerprint: string;
  value: unknown;
}

// Keeps values a save wrote over the computed ones. Each becomes its field's
// value, the field is marked as written over, and it is no longer due. The
// value is filed under the realm's generation as it is now, so a refresh that
// read before the save cannot count as later.
export async function overrideValues(
  run: Run,
  realmURL: string,
  values: WrittenValue[],
): Promise<void> {
  if (values.length === 0) {
    return;
  }
  await run([
    `INSERT INTO invalidation_watches
       (realm_url, owner_url, field, rule_id, fingerprint, value,
        computed_generation, pending_since, last_run_at, last_error,
        threshold, overridden)
     SELECT`,
    param(realmURL),
    `, v.owner_url, v.field, v.rule_id, v.fingerprint, v.value,
        COALESCE((SELECT g.current_generation FROM realm_generations g
                   WHERE g.realm_url =`,
    param(realmURL),
    `), 0), NULL, NULL, NULL, NULL, true
       FROM jsonb_to_recordset(`,
    param(
      JSON.stringify(
        values.map((v) => ({
          owner_url: v.ownerUrl,
          field: v.field,
          rule_id: v.ruleId,
          fingerprint: v.fingerprint,
          value: v.value ?? null,
        })),
      ),
    ),
    // In the order every statement takes watch rows in (see
    // `lockedInOrder`): the rows are taken as they are inserted or updated.
    `::jsonb) AS v(owner_url text, field text, rule_id text,
                   fingerprint text, value jsonb)
      ORDER BY v.owner_url COLLATE "C", v.field COLLATE "C"
     ON CONFLICT (owner_url, field) DO UPDATE
        SET value = EXCLUDED.value,
            computed_generation = GREATEST(
              COALESCE(invalidation_watches.computed_generation, 0),
              EXCLUDED.computed_generation),
            pending_since = NULL,
            last_error = NULL,
            threshold = NULL,
            overridden = true`,
  ] as Expression);
}

// Takes the mark off fields a save cleared, and makes each due: it is filled
// again from here on. The field keeps the written value until its refresh
// lands. Returns the fields that were written over.
export async function resumeFields(
  run: Run,
  realmURL: string,
  ownerUrl: string,
  fields: string[],
): Promise<string[]> {
  if (fields.length === 0) {
    return [];
  }
  let rows = await run([
    ...lockedInOrder([
      `w.overridden AND w.realm_url =`,
      param(realmURL),
      `AND w.owner_url =`,
      param(ownerUrl),
      `AND w.field IN`,
      ...urlList(fields),
    ] as Expression),
    `UPDATE invalidation_watches w
        SET overridden = false,
            pending_since = now(),
            marked_generation =
              GREATEST(COALESCE(w.marked_generation, 0), ${realmGeneration})
      WHERE ${amongLocked}
     RETURNING w.field`,
  ] as Expression);
  return rows.map((row) => String(row.field));
}
