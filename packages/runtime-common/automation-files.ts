// The files an automation's runs created, one `automation_files` row each:
// what the automation's storage charge prices and the console's storage view
// lists.
//
// A run's batch commits through the realm's own write path, which records the
// files the batch created in the same transaction as their `realm_file_meta`
// rows. Every write forgets the files it deletes or creates in that same
// transaction, before recording any, so a file counts from the commit that
// created it until whoever deletes it, a file the run only changed counts for
// no automation, and a file someone else creates at a path never inherits an
// earlier file's automation.
//
// Files are spelled as `realm_file_meta` spells them, the realm's URL and the
// file's realm-local path, so the measurement below reads each file's size by
// primary key.

import type { DBAdapter } from './db.ts';
import {
  addExplicitParens,
  dbAdapterQuerier,
  param,
  separatedByCommas,
  type Expression,
  type Querier,
} from './expression.ts';
import type { RealmResourceIdentifier } from './realm-identifiers.ts';

// The run a write commits for: set on a write by the commit of an automation
// run's batch, and on no other write.
export interface AutomationRunWrite {
  // The `automation_runs` id.
  runId: string;
  // The automation card's canonical identifier.
  automationId: RealmResourceIdentifier;
}

// Records `paths`, files a run's commit just created in `realmURL`, as the
// run's automation's. The write forgets these paths first (see
// `forgetAutomationFiles`), so no row is in the way.
export async function recordAutomationFiles(
  querier: Querier,
  realmURL: string,
  run: AutomationRunWrite,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  let rows = paths.map(
    (path) =>
      addExplicitParens(
        separatedByCommas([
          [param(realmURL)],
          [param(path)],
          [param(run.automationId)],
          [param(run.runId)],
        ]),
      ) as Expression,
  );
  await querier([
    'INSERT INTO automation_files (realm_url, file_path, automation_id, run_id) VALUES',
    ...separatedByCommas(rows),
    'ON CONFLICT (realm_url, file_path) DO NOTHING',
  ] as Expression);
}

// Forgets `paths`, files just deleted from or created in `realmURL`, whichever
// automation created them.
export async function forgetAutomationFiles(
  querier: Querier,
  realmURL: string,
  paths: string[],
): Promise<void> {
  if (paths.length === 0) {
    return;
  }
  await querier([
    'DELETE FROM automation_files WHERE realm_url =',
    param(realmURL),
    'AND file_path IN',
    ...(addExplicitParens(
      separatedByCommas(paths.map((path) => [param(path)])),
    ) as Expression),
  ] as Expression);
}

// How many files that exist an automation's runs may have created: in one
// folder, and in all. A run after which the automation is past either pauses it
// (see `pauseForTooManyFiles`).
//
// Credits don't bound this. Small files cost almost nothing to store, while
// every listing, index pass and copy of their realm grows with their number.
export const AUTOMATION_FOLDER_FILE_LIMIT = 10_000;
export const AUTOMATION_FILE_LIMIT = 25_000;

export interface AutomationFileLimits {
  folder: number;
  total: number;
}

// Whether the files the automation's runs created that still exist number more
// than one of `limits` allows.
export async function hasTooManyAutomationFiles(
  querier: Querier,
  automationId: RealmResourceIdentifier,
  { folder, total }: AutomationFileLimits,
): Promise<boolean> {
  let [row] = await querier([
    `SELECT COALESCE(SUM(files), 0) AS total, COALESCE(MAX(files), 0) AS folder
     FROM (SELECT COUNT(*) AS files FROM automation_files WHERE automation_id =`,
    param(automationId),
    `GROUP BY realm_url, regexp_replace(file_path, '[^/]*$', '')) folders`,
  ]);
  return Number(row!.total) > total || Number(row!.folder) > folder;
}

// A folder holding files an automation's runs created, and how many of those
// files still exist. `path` is the folder's path in the realm, ending in `/`,
// or empty for the realm's top folder.
export interface AutomationFolder {
  realmURL: string;
  path: string;
  files: number;
}

// The folder holding the most files the automation's runs created, or
// undefined when none of those files exist.
export async function fullestAutomationFolder(
  querier: Querier,
  automationId: RealmResourceIdentifier,
): Promise<AutomationFolder | undefined> {
  let [row] = await querier([
    `SELECT realm_url, regexp_replace(file_path, '[^/]*$', '') AS path, COUNT(*) AS files
     FROM automation_files WHERE automation_id =`,
    param(automationId),
    'GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 1',
  ]);
  return row
    ? {
        realmURL: String(row.realm_url),
        path: String(row.path),
        files: Number(row.files),
      }
    : undefined;
}

// One file an automation's runs created, and the bytes it takes:
//
// - `fileBytes`: its size on disk, as its write recorded it.
// - `indexBytes`: the size of the values in its index rows, as Postgres stores
//   them: every `boxel_index` and `prerendered_html` row for it, such as a
//   card's `instance` row and every file's `file` row. A file that isn't
//   indexed yet has none.
export interface AutomationFile {
  realmURL: string;
  path: string;
  runId: string;
  createdAt: string;
  fileBytes: number;
  indexBytes: number;
}

export interface AutomationStorage {
  files: AutomationFile[];
  fileBytes: number;
  indexBytes: number;
}

// SQL for the stored size of one row of `table`, summed over its columns.
// `pg_column_size` of a column reads the size Postgres recorded for the value.
// Of a whole row, it first fetches every large value the row keeps out of line,
// which for an automation with many files reads gigabytes to add up sizes.
async function storedRowBytes(
  query: Querier,
  table: 'boxel_index' | 'prerendered_html',
  alias: string,
): Promise<string> {
  let columns = await query([
    `SELECT quote_ident(attname) AS name FROM pg_attribute
     WHERE attrelid = '${table}'::regclass AND attnum > 0 AND NOT attisdropped
     ORDER BY attnum`,
  ]);
  return columns
    .map(({ name }) => `COALESCE(pg_column_size(${alias}.${name}), 0)`)
    .join(' + ');
}

// How many files one query measures. Each file takes a few disk reads, so on a
// disk slowed to 80 ms a read a page still takes minutes, not hours.
const FILES_PER_MEASUREMENT = 1000;

// The files the automation's runs created that still exist, and the bytes they
// take on disk and in the index. They are measured a page at a time, and
// `onProgress` is called after each page.
export async function getAutomationStorage(
  dbAdapter: DBAdapter,
  automationId: RealmResourceIdentifier,
  { onProgress }: { onProgress?: () => void } = {},
): Promise<AutomationStorage> {
  let query = dbAdapterQuerier(dbAdapter);
  let indexRowBytes = await storedRowBytes(query, 'boxel_index', 'i');
  let htmlRowBytes = await storedRowBytes(query, 'prerendered_html', 'h');
  let files: AutomationFile[] = [];
  let measured: number;
  do {
    let last = files.at(-1);
    let rows = await query([
      `SELECT f.realm_url, f.file_path, f.run_id, f.created_at,
       COALESCE(f.content_size, 0) AS file_bytes,
       COALESCE((SELECT SUM(${indexRowBytes}) FROM boxel_index i
         WHERE i.realm_url = f.realm_url AND i.url = f.realm_url || f.file_path
           AND i.is_deleted IS NOT TRUE), 0)
       + COALESCE((SELECT SUM(${htmlRowBytes}) FROM prerendered_html h
         WHERE h.realm_url = f.realm_url AND h.url = f.realm_url || f.file_path
           AND h.is_deleted IS NOT TRUE), 0)
         AS index_bytes
     FROM (
       SELECT a.realm_url, a.file_path, a.run_id, a.created_at, m.content_size
       FROM automation_files a
       JOIN realm_file_meta m
         ON m.realm_url = a.realm_url AND m.file_path = a.file_path
       WHERE a.automation_id =`,
      param(automationId),
      ...(last
        ? [
            'AND (a.realm_url, a.file_path) > (',
            param(last.realmURL),
            ',',
            param(last.path),
            ')',
          ]
        : []),
      `ORDER BY a.realm_url, a.file_path LIMIT ${FILES_PER_MEASUREMENT}
     ) f
     ORDER BY f.realm_url, f.file_path`,
    ]);
    for (let row of rows) {
      files.push({
        realmURL: String(row.realm_url),
        path: String(row.file_path),
        runId: String(row.run_id),
        createdAt: new Date(row.created_at as string).toISOString(),
        fileBytes: Number(row.file_bytes),
        indexBytes: Number(row.index_bytes),
      });
    }
    measured = rows.length;
    onProgress?.();
  } while (measured === FILES_PER_MEASUREMENT);
  return {
    files,
    fileBytes: files.reduce((sum, file) => sum + file.fileBytes, 0),
    indexBytes: files.reduce((sum, file) => sum + file.indexBytes, 0),
  };
}
