import type { RealmReport } from './codemod/realm-report.ts';
import type { DBAdapter } from './db.ts';
import { param, query, type Expression } from './expression.ts';
import type { CodemodSkipReason } from './tasks/codemod-dry-run.ts';

// Which realms the codemod may write to. A report names each realm by its
// identifier, which is its URL for every realm but the repo-backed ones, and
// those are never written to.

// How long a realm's owner must have had its report first.
export interface Notice {
  periodMs: number;
  // Whether an operator waived it, for the realms they convert. It doesn't hold
  // for another realm that one of those needs a helper in.
  waived: boolean;
}

// Why a batch leaves a realm as it is.
export type CodemodRefusal =
  | CodemodSkipReason
  | 'no-such-realm'
  // A published copy of a realm has no history to undo a commit with.
  | 'published'
  // No report is stored for its owner to have read.
  | 'no-dry-run'
  // Its owner hasn't had the report for the notice period.
  | 'in-notice-period'
  // Its revisions aren't recorded, so its owner couldn't undo the commit.
  | 'no-history';

const HAS_CHANGES = `c.report->'files' @> '[{"changed": true}]'`;

const REALMS = `realm_registry r
  LEFT JOIN realm_metadata m ON m.url = r.url
  LEFT JOIN realm_history_state h ON h.realm_id = r.id
  LEFT JOIN realm_codemods c ON c.realm_url = r.url`;

const IS_RECORDED = `COALESCE(h.enabled AND h.head IS NOT NULL, false)`;

const IS_WRITABLE = `r.kind = 'source' AND m.archived_at IS NULL
  AND ${IS_RECORDED} AND c.report IS NOT NULL`;

function noticeGiven({ periodMs, waived }: Notice): Expression {
  return waived
    ? ['true']
    : [
        'COALESCE(c.notice_released_at <=',
        param(Date.now() - periodMs),
        '::bigint, false)',
      ];
}

export async function codemodRefusal(
  dbAdapter: DBAdapter,
  realmURL: string,
  notice: Notice,
): Promise<CodemodRefusal | undefined> {
  let [realm] = (await query(dbAdapter, [
    `SELECT r.kind, m.archived_at IS NOT NULL AS archived,
            ${IS_RECORDED} AS recorded, c.report IS NOT NULL AS has_report,`,
    ...noticeGiven(notice),
    `AS noticed FROM ${REALMS} WHERE r.url =`,
    param(realmURL),
  ])) as {
    kind: string;
    archived: boolean;
    recorded: boolean;
    has_report: boolean;
    noticed: boolean;
  }[];
  if (!realm) {
    return 'no-such-realm';
  }
  if (realm.kind !== 'source') {
    return realm.kind === 'published' ? 'published' : 'repo-backed';
  }
  if (realm.archived) {
    return 'archived';
  }
  if (!realm.has_report) {
    return 'no-dry-run';
  }
  if (!realm.noticed) {
    return 'in-notice-period';
  }
  return realm.recorded ? undefined : 'no-history';
}

// Whether a realm's owner has had notice of what is written to it for
// `forRealm`, which can be the realm itself. An owner of both has read of it in
// either's report.
export async function hasHadNotice(
  dbAdapter: DBAdapter,
  realmURL: string,
  forRealm: string,
  periodMs: number,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM ${REALMS} WHERE (r.url =`,
    param(realmURL),
    'OR (r.url =',
    param(forRealm),
    `AND r.owner_username =
          (SELECT owner_username FROM realm_registry WHERE url =`,
    param(realmURL),
    '))) AND',
    ...noticeGiven({ periodMs, waived: false }),
  ]);
  return rows.length > 0;
}

// The other realms that may be given the helpers this one's fields call. Each
// is one the codemod may write to and has nothing of its own left to convert
// there, and whose owner has put back nothing it wrote. An owner of both realms
// has read of the helpers in this one's report. Any other owner must have had
// notice, unless theirs is one of the `waivedFor`.
export async function realmsOpenToHelpers(
  dbAdapter: DBAdapter,
  realmURL: string,
  { periodMs, waivedFor }: { periodMs: number; waivedFor: string[] },
): Promise<Set<string>> {
  let rows = (await query(dbAdapter, [
    `SELECT r.url FROM ${REALMS}
      WHERE ${IS_WRITABLE} AND NOT (${HAS_CHANGES}) AND c.reverted = '[]'
        AND r.url <>`,
    param(realmURL),
    `AND (r.owner_username =
            (SELECT owner_username FROM realm_registry WHERE url =`,
    param(realmURL),
    `) OR r.url IN (SELECT jsonb_array_elements_text(`,
    param(JSON.stringify(waivedFor)),
    '::jsonb)) OR',
    ...noticeGiven({ periodMs, waived: false }),
    ')',
  ])) as { url: string }[];
  return new Set(rows.map(({ url }) => url));
}

// The next realms to convert: those with something to convert, and those with a
// field that waited for another realm which can now be given its helper. The
// ones whose owners have had their reports longest go first.
export async function nextRealmsToConvert(
  dbAdapter: DBAdapter,
  count: number,
  notice: Notice,
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT r.url, ${HAS_CHANGES} AS has_changes,
            c.report->'convertFirst' AS convert_first
       FROM ${REALMS}
      WHERE ${IS_WRITABLE}
        AND (${HAS_CHANGES} OR c.report->'convertFirst' <> '[]') AND`,
    ...noticeGiven(notice),
    'ORDER BY c.notice_released_at NULLS LAST, r.url',
  ])) as {
    url: string;
    has_changes: boolean;
    convert_first: RealmReport['convertFirst'];
  }[];
  let ready: string[] = [];
  for (let { url, has_changes, convert_first } of rows) {
    if (!has_changes) {
      let open = await realmsOpenToHelpers(dbAdapter, url, {
        periodMs: notice.periodMs,
        waivedFor: [],
      });
      if (!convert_first.some(({ realm }) => open.has(realm))) {
        continue;
      }
    }
    ready.push(url);
  }
  return (await helperRealmsFirst(dbAdapter, ready)).slice(0, count);
}

// The realms in the order given, but for each one after those of them whose
// functions its fields call.
export async function helperRealmsFirst(
  dbAdapter: DBAdapter,
  realmURLs: string[],
): Promise<string[]> {
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, report->'convertFirst' AS convert_first
       FROM realm_codemods
      WHERE report->'convertFirst' <> '[]' AND realm_url IN
        (SELECT jsonb_array_elements_text(`,
    param(JSON.stringify(realmURLs)),
    '::jsonb))',
  ])) as { realm_url: string; convert_first: RealmReport['convertFirst'] }[];
  let needs = new Map(
    rows.map(({ realm_url, convert_first }) => [realm_url, convert_first]),
  );
  let given = new Set(realmURLs);
  let ordered = new Set<string>();
  let visiting = new Set<string>();
  let visit = (url: string) => {
    if (visiting.has(url)) {
      return;
    }
    visiting.add(url);
    for (let { realm } of needs.get(url) ?? []) {
      if (given.has(realm)) {
        visit(realm);
      }
    }
    ordered.add(url);
  };
  realmURLs.forEach(visit);
  return [...ordered];
}
