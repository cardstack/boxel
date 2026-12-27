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
import type {
  ModuleEntry,
  NodeDefinitions,
  PopulateOptions,
} from './node-definitions.ts';

const log = logger('node-definitions');

// How many of a definition's differences its log line lists. The verdict's
// row has them all.
const MAX_LOGGED_DIFFERENCES = 20;

export interface DefinitionParityChecked {
  // Verdicts recorded, by verdict.
  verdicts: Record<DefinitionVerdict, number>;
  // Modules whose definitions couldn't be compared, because one side's build
  // didn't finish or was discarded, or a module they reach changed meanwhile.
  // Their earlier verdicts stay.
  unchecked: number;
}

// Compares the definitions of each module as the Node builder and a prerender
// tab build them, and records a verdict for each in `shadow_definitions`.
//
// A tab entry the cache lacks is built at the shadow's priority, below
// everything else that asks for a tab, and kept, so the reader that would have
// built it finds it there. A module whose Node entry already has its verdicts
// is passed over. A difference is recorded only between entries built by this
// run, except that the Node builder still can't build a module.
//
// `beforeEach` is called ahead of each module, and of each build that confirms
// a difference, and ends the run by answering false.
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
      let node = await nodeDefinitions.entryOf(moduleURL);
      if (!node) {
        checked.unchecked++;
        continue;
      }
      let identity = identityOf(node, indexerVersion);
      let recorded = await recordedVerdicts(dbAdapter, identity);
      if (
        recorded.some(({ nodeBuiltAt }) => nodeBuiltAt === identity.nodeBuiltAt)
      ) {
        continue;
      }
      let tab = await tabEntryOf(moduleURL, {
        // A module that neither side can build has nothing to compare, so its
        // error isn't worth another render.
        acceptExpiredErrors: Boolean(node.entry.error),
      });
      if (!tab) {
        checked.unchecked++;
        continue;
      }
      let checks = compareDefinitions(tab.entry, node.entry);
      if (differ(checks) && !isRecordedNodeError(checks, recorded)) {
        let rebuilt = await rebuild(moduleURL);
        if (!rebuilt) {
          checked.unchecked++;
          continue;
        }
        ({ identity, checks } = rebuilt);
      }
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

  async function tabEntryOf(moduleURL: string, options: PopulateOptions) {
    return await nodeDefinitions.entryOf(moduleURL, {
      lookup: tabLookup,
      priority: shadowIndexPriority,
      persistErrors: 'finished',
      ...options,
    });
  }

  // Compares a module's definitions again as both sides build them now. An
  // edit to a module of another realm that this one reaches drops neither
  // cached entry, so a difference between two of those may only be their age.
  //
  // The tab's render can wait a long time behind others, so the Node side is
  // built before it and after it. When those two agree, no edit that matters
  // here landed in between, and the tab read the same source as they did.
  //
  // A tab learns of edits to the module's own realm only, so when a module
  // that reaches another realm still differs, a tab builds it once more after
  // dropping the modules it holds. So it does when the tab left no entry: an
  // old module it holds can lack an export that a newer one imports. That
  // build loads every module again, in a tab of its own, so it isn't done
  // sooner.
  //
  // Undefined when the two Node builds don't agree, when a build left no
  // entry, or when the run ends.
  async function rebuild(moduleURL: string) {
    let before = await nodeDefinitions.entryOf(moduleURL, {
      notBefore: Date.now(),
    });
    for (let reloadModules of [false, true]) {
      if (!before || (beforeEach && !beforeEach())) {
        return undefined;
      }
      let tab = await tabEntryOf(moduleURL, {
        notBefore: Date.now(),
        reloadModules,
      });
      let rebuilt;
      if (tab) {
        let node = await nodeDefinitions.entryOf(moduleURL, {
          notBefore: Date.now(),
        });
        if (!node || differ(compareDefinitions(before.entry, node.entry))) {
          return undefined;
        }
        let checks = compareDefinitions(tab.entry, node.entry);
        rebuilt = { identity: identityOf(node, indexerVersion), checks };
        if (!differ(checks)) {
          return rebuilt;
        }
        before = node;
      }
      if (reloadModules || !(await nodeDefinitions.reachesOtherRealm(before))) {
        return rebuilt;
      }
    }
    return undefined;
  }
}

function differ(checks: DefinitionCheck[]): boolean {
  return checks.some(({ differences }) => differences.length > 0);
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
  if (entry.createdAt === undefined) {
    throw new Error(`the Node entry of ${moduleURL} has no creation time`);
  }
  return {
    realmURL,
    moduleURL,
    indexerVersion,
    nodeBuiltAt: entry.createdAt,
  };
}

interface RecordedVerdict {
  name: string;
  nodeBuiltAt: number;
  isNodeError: boolean;
}

// The verdicts this version of the Node builder has on a module.
async function recordedVerdicts(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL, indexerVersion }: EntryIdentity,
): Promise<RecordedVerdict[]> {
  let rows = (await query(dbAdapter, [
    `SELECT name, node_built_at, reasons = '["node-error"]'::jsonb AS is_node_error
     FROM shadow_definitions WHERE realm_url =`,
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
    'AND indexer_version =',
    param(indexerVersion),
  ])) as { name: string; node_built_at: string; is_node_error: boolean }[];
  return rows.map(({ name, node_built_at, is_node_error }) => ({
    name,
    nodeBuiltAt: Number(node_built_at),
    isNodeError: is_node_error,
  }));
}

// Whether all that is wrong is that the Node builder can't build the module,
// and that is already on record. Its error entry expires and is built again,
// so without this each job would have a tab confirm it.
function isRecordedNodeError(
  checks: DefinitionCheck[],
  recorded: RecordedVerdict[],
): boolean {
  let known = new Set(
    recorded.filter(({ isNodeError }) => isNodeError).map(({ name }) => name),
  );
  return checks.every(
    ({ name, differences }) =>
      known.has(name) && differences.every(({ code }) => code === 'node-error'),
  );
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
