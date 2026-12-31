import type { DBAdapter } from '../db.ts';
import { param, query } from '../expression.ts';
import { ensureTrailingSlash } from '../paths.ts';

// Whether `url` is one of the realm's host URLs (ADR 033). SQLite has none.
export async function isHostURLOf(
  dbAdapter: DBAdapter,
  realmURL: string,
  url: string,
): Promise<boolean> {
  let address = URL.parse(ensureTrailingSlash(url));
  if (dbAdapter.kind !== 'pg' || !address) {
    return false;
  }
  let rows = await query(dbAdapter, [
    `SELECT 1 FROM realm_host_urls h JOIN realm_registry r ON r.id = h.realm_id WHERE r.url =`,
    param(realmURL),
    `AND h.host =`,
    param(address.host),
    `AND h.path_prefix =`,
    param(address.pathname),
  ]);
  return rows.length > 0;
}
