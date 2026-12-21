// Which cards an index pass need not visit again for a write's row patch.
//
// A row patch names the cards it changed in the commit ledger, so that a pass
// in flight that read one of them before the write visits it again rather
// than promote a row older than the patch. But a write's own pass can begin
// before the write's patch commits: the refresher patches the rows from the write
// path while the pass is queued, and either can reach the index first. That
// pass read the bytes the patch was built from, and visiting the card again
// renders the same file a second time for nothing.
//
// So a card that only row patches named since the pass validated is not
// visited again when the pass read the bytes the realm has on record for its
// file now. A patch changes a row only while `realm_file_meta` names the
// bytes it was built from, so whatever any patch merged came from bytes the
// file held when it committed, and the row the pass promotes is built from
// the file as it stands. A card a pass's commit named, or one the pass read
// from other bytes, is visited again as before.

import { param, type Expression } from '../expression.ts';
import type { Run } from './watches.ts';

// Begins the ledger `pass_id` of a row patch's commit, which is how a pass
// tells a patch from a peer pass among the commits it validates against.
export const ROW_PATCH_PASS_PREFIX = 'row-patch:';

export function rowPatchPassId(id: string): string {
  return `${ROW_PATCH_PASS_PREFIX}${id}`;
}

export interface LedgerCommit {
  pass_id: string;
  urls: string[] | null;
}

// The candidates the pass need not visit again: every commit among `peers`
// that names one is a row patch, and the hash of the bytes the pass read for
// it (`read`, by URL, with the file's realm-relative path) is the hash the
// realm has on record for that file now. Read under the commit lock, so no
// write can be recorded between this and the commit.
export async function readAsRecorded(
  run: Run,
  realmURL: string,
  peers: LedgerCommit[],
  candidates: string[],
  read: Map<string, { path: string; contentHash: string }>,
): Promise<Set<string>> {
  let byPass = new Set<string>();
  for (let { pass_id, urls } of peers) {
    if (!pass_id.startsWith(ROW_PATCH_PASS_PREFIX)) {
      for (let url of urls ?? []) {
        byPass.add(url);
      }
    }
  }
  let asked = candidates.filter((url) => !byPass.has(url) && read.has(url));
  if (asked.length === 0) {
    return new Set();
  }
  let rows = (await run([
    `SELECT r.url FROM jsonb_to_recordset(`,
    param(
      JSON.stringify(
        asked.map((url) => ({
          url,
          path: read.get(url)!.path,
          hash: read.get(url)!.contentHash,
        })),
      ),
    ),
    `::jsonb) AS r(url text, path text, hash text)
       JOIN realm_file_meta m
         ON m.realm_url =`,
    param(realmURL),
    `AND m.file_path = r.path AND m.content_hash = r.hash`,
  ] as Expression)) as { url: string }[];
  return new Set(rows.map(({ url }) => url));
}
