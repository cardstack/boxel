// SQLite JSONL / log-file `let` binding executor for Query 2.2 parity.
// Reads `card_passages` rows where `heading = 'log'` for the target log URL(s).

import type { DBAdapter } from '../db.ts';
import type { PgPrimitive } from '../expression.ts';
import type { Query } from '../query.ts';

export async function executeLogLetBindingSqlite(
  dbAdapter: DBAdapter,
  realmURL: URL,
  bindingQuery: Query & {
    log?: string;
    logs?: string[] | { under: string };
  },
): Promise<Array<{ url: string; search_doc?: Record<string, unknown> }>> {
  let conds: string[] = [`cp.realm_url = $1`, `cp.heading = 'log'`];
  let binds: PgPrimitive[] = [realmURL.href];

  if (typeof bindingQuery.log === 'string') {
    let resolved = /^https?:\/\//i.test(bindingQuery.log)
      ? bindingQuery.log
      : new URL(bindingQuery.log, realmURL).href;
    binds.push(resolved);
    conds.push(`cp.url = $${binds.length}`);
  } else if (Array.isArray(bindingQuery.logs) && bindingQuery.logs.length > 0) {
    let placeholders: string[] = [];
    for (let u of bindingQuery.logs) {
      let resolved = /^https?:\/\//i.test(u) ? u : new URL(u, realmURL).href;
      binds.push(resolved);
      placeholders.push(`$${binds.length}`);
    }
    conds.push(`cp.url IN (${placeholders.join(', ')})`);
  } else if (
    bindingQuery.logs &&
    typeof bindingQuery.logs === 'object' &&
    'under' in bindingQuery.logs
  ) {
    let prefix = /^https?:\/\//i.test(bindingQuery.logs.under)
      ? bindingQuery.logs.under
      : new URL(bindingQuery.logs.under, realmURL).href;
    binds.push(prefix);
    conds.push(`instr(cp.url, $${binds.length}) = 1`);
  }

  let limit = bindingQuery.page?.size ?? 200;
  let sql = `SELECT cp.url AS url, cp.body AS body FROM card_passages AS cp WHERE ${conds.join(' AND ')} ORDER BY cp.passage_index ASC LIMIT ${limit}`;
  let rows = (await dbAdapter.execute(sql, { bind: binds })) as Array<{
    url: string;
    body: string;
  }>;

  return rows.map((r) => {
    try {
      let parsed = JSON.parse(r.body);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { url: r.url, search_doc: parsed as Record<string, unknown> };
      }
    } catch {
      // Plain text log line
    }
    return { url: r.url, search_doc: { body: r.body } };
  });
}
