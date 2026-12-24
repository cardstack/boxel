import type { DBAdapter } from '../db.ts';
import type { DefinitionLookup } from '../definition-lookup.ts';
import { param, query } from '../expression.ts';
import { logger } from '../log.ts';
import { emitNodeIndex } from '../node-index-log.ts';
import { shadowIndexPriority } from '../queue.ts';
import {
  compareDefinitions,
  type DefinitionCheck,
  type DefinitionVerdict,
} from './compare-definitions.ts';
import type { ModuleEntry, NodeDefinitions } from './node-definitions.ts';

const log = logger('node-definitions');

// How many of a definition's differences its log line lists. The verdict's
// row has them all.
const MAX_LOGGED_DIFFERENCES = 20;

export interface DefinitionParityChecked {
  // Verdicts recorded, by verdict.
  verdicts: Record<DefinitionVerdict, number>;
  // Modules whose definitions couldn't be compared, because one side's build
  // didn't finish or was discarded. Their earlier verdicts stay.
  unchecked: number;
}

// Compares the definitions of each module as the Node builder and a prerender
// tab build them, and records a verdict for each in `shadow_definitions`.
//
// A tab entry the cache lacks is built at the shadow's priority, below
// everything else that asks for a tab, and kept, so the reader that would have
// built it finds it there. A module whose Node entry already has its verdicts
// is passed over.
//
// `beforeEach` is called ahead of each module and ends the run by answering
// false.
export async function checkDefinitionParity(
  moduleURLs: string[],
  {
    dbAdapter,
    nodeDefinitions,
    tabLookup,
    jobId,
    beforeEach,
  }: {
    dbAdapter: DBAdapter;
    nodeDefinitions: NodeDefinitions;
    tabLookup: DefinitionLookup;
    jobId: number | null;
    beforeEach?: () => boolean;
  },
): Promise<DefinitionParityChecked> {
  let checked: DefinitionParityChecked = {
    verdicts: { match: 0, mismatch: 0, rejected: 0 },
    unchecked: 0,
  };
  let { indexerVersion } = nodeDefinitions;
  for (let moduleURL of moduleURLs) {
    if (beforeEach && !beforeEach()) {
      break;
    }
    try {
      let startedAt = Date.now();
      let node = await nodeDefinitions.entryOf(moduleURL);
      if (
        node &&
        (await hasVerdicts(dbAdapter, identityOf(node, indexerVersion)))
      ) {
        continue;
      }
      let tab = await tabEntryOf(moduleURL);
      if (!node || !tab) {
        checked.unchecked++;
        continue;
      }
      let checks = compareDefinitions(tab.entry, node.entry);
      if (checks.some(({ differences }) => differences.length > 0)) {
        // An entry already in the cache can be older than an edit to a module
        // of another realm that this one reaches. So a difference counts only
        // between two entries built now.
        node = await nodeDefinitions.entryOf(moduleURL, {
          notBefore: startedAt,
        });
        tab = await tabEntryOf(moduleURL, startedAt);
        if (!node || !tab) {
          checked.unchecked++;
          continue;
        }
        checks = compareDefinitions(tab.entry, node.entry);
      }
      let identity = identityOf(node, indexerVersion);
      await recordVerdicts(dbAdapter, identity, checks, jobId);
      for (let check of checks) {
        checked.verdicts[check.verdict]++;
        emitVerdict(identity, check, jobId);
      }
    } catch (error) {
      log.warn(`could not check the definitions of ${moduleURL}`, error);
      checked.unchecked++;
    }
  }
  return checked;

  async function tabEntryOf(moduleURL: string, notBefore?: number) {
    return await nodeDefinitions.entryOf(moduleURL, {
      lookup: tabLookup,
      priority: shadowIndexPriority,
      persistErrors: 'finished',
      notBefore,
    });
  }
}

// Deletes the verdicts on modules a realm no longer has.
export async function deleteVerdictsOfMissingModules(
  dbAdapter: DBAdapter,
  realmURL: string,
): Promise<void> {
  await query(dbAdapter, [
    'DELETE FROM shadow_definitions d WHERE d.realm_url =',
    param(realmURL),
    `AND NOT EXISTS (
       SELECT 1 FROM boxel_index i
       WHERE i.realm_url = d.realm_url AND i.file_alias = d.module_url
         AND i.type = 'file' AND i.is_deleted IS NOT TRUE
     )`,
  ]);
}

// The Node entry a module's verdicts are about.
interface EntryIdentity {
  realmURL: string;
  moduleURL: string;
  indexerVersion: string;
  nodeBuiltAt: number;
}

function identityOf(
  { realmURL, moduleURL, entry }: ModuleEntry,
  indexerVersion: string,
): EntryIdentity {
  return {
    realmURL,
    moduleURL,
    indexerVersion,
    nodeBuiltAt: entry.createdAt ?? 0,
  };
}

async function hasVerdicts(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL, indexerVersion, nodeBuiltAt }: EntryIdentity,
): Promise<boolean> {
  let rows = await query(dbAdapter, [
    'SELECT 1 FROM shadow_definitions WHERE realm_url =',
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
    'AND indexer_version =',
    param(indexerVersion),
    'AND node_built_at =',
    param(nodeBuiltAt),
    'LIMIT 1',
  ]);
  return rows.length > 0;
}

// Replaces a module's verdicts, those of exports it no longer has included.
// Jobs of two realms can check one module at the same time, so verdicts on a
// newer entry are left in place.
async function recordVerdicts(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL, indexerVersion, nodeBuiltAt }: EntryIdentity,
  checks: DefinitionCheck[],
  jobId: number | null,
): Promise<void> {
  await query(dbAdapter, [
    `WITH checked AS (
       SELECT * FROM jsonb_to_recordset(`,
    param(JSON.stringify(checks)),
    `::jsonb) AS c(name text, verdict text, reasons jsonb, differences jsonb,
                    translation jsonb)
     ), gone AS (
       DELETE FROM shadow_definitions WHERE realm_url =`,
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
    'AND node_built_at <=',
    param(nodeBuiltAt),
    `AND name NOT IN (SELECT name FROM checked)
     )
     INSERT INTO shadow_definitions
       (realm_url, module_url, name, verdict, reasons, differences,
        translation, indexer_version, node_built_at, job_id, checked_at)
     SELECT`,
    param(realmURL),
    ',',
    param(moduleURL),
    `, name, verdict, reasons, differences, translation,`,
    param(indexerVersion),
    ',',
    param(nodeBuiltAt),
    '::bigint,',
    param(jobId),
    '::integer,',
    param(Date.now()),
    `::bigint FROM checked ORDER BY name
     ON CONFLICT (realm_url, module_url, name) DO UPDATE SET
       verdict = EXCLUDED.verdict,
       reasons = EXCLUDED.reasons,
       differences = EXCLUDED.differences,
       translation = EXCLUDED.translation,
       indexer_version = EXCLUDED.indexer_version,
       node_built_at = EXCLUDED.node_built_at,
       job_id = EXCLUDED.job_id,
       checked_at = EXCLUDED.checked_at
     WHERE shadow_definitions.node_built_at <= EXCLUDED.node_built_at`,
  ]);
}

function emitVerdict(
  { realmURL, moduleURL, indexerVersion }: EntryIdentity,
  { name, verdict, reasons, differences, translation }: DefinitionCheck,
  jobId: number | null,
) {
  emitNodeIndex({
    event: 'definition-verdict',
    realmURL,
    jobId,
    module: moduleURL,
    name,
    verdict,
    reasons,
    translation: translation?.status ?? null,
    differenceCount: differences.length,
    differences: differences
      .slice(0, MAX_LOGGED_DIFFERENCES)
      .map(({ path, code }) => `${code} ${path}`.trim()),
    indexerVersion,
  });
}
