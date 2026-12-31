import type { DBAdapter } from '../db.ts';
import {
  notifyDefinitionTrustChanged,
  type DefinitionLookup,
} from '../definition-lookup.ts';
import { param, query } from '../expression.ts';
import type { ModuleDefinitionResult } from '../index.ts';
import { logger } from '../log.ts';
import {
  emitNodeIndex,
  type DefinitionVerdictEvent,
} from '../node-index-log.ts';
import { shadowIndexPriority } from '../queue.ts';
import {
  compareDefinitions,
  type DefinitionCheck,
  type DefinitionVerdict,
} from './compare-definitions.ts';
import {
  definitionTrust,
  nodeDefinitionsOf,
  readVerdicts,
  trustOf,
  verdictsAreCurrent,
  type StoredVerdict,
} from './definition-trust.ts';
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
  // Modules passed over because their verdicts are current.
  current: number;
  // Modules whose definitions couldn't be compared, because one side's build
  // didn't finish or was discarded, or a module they reach changed meanwhile.
  // Their earlier verdicts stay.
  unchecked: number;
}

// Compares the definitions of each module as the Node builder and a prerender
// tab build them, and records a verdict for each in `shadow_definitions`.
//
// A module whose verdicts are current (`verdictsAreCurrent`) is passed over
// without a tab build, so verdicts outlive a cache clear and a deploy that
// leave the definitions as they were. Modules with a trusted definition whose
// sources changed are checked first.
//
// A tab entry the cache lacks is built at the shadow's priority, below
// everything else that asks for a tab, and kept, so the reader that would have
// built it finds it there. A difference is recorded only between entries built
// by this run, except that the Node builder still can't build a module, and so
// is a match on a module that reaches another realm: an edit there drops
// neither side's entry, so two old entries can agree.
//
// A module that neither side can build keeps its verdicts, so saving a syntax
// error and fixing it loses none.
//
// `beforeEach` is called ahead of each module, and of each build that confirms
// a verdict, and ends the run by answering false.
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
    current: 0,
    unchecked: 0,
  };
  let { indexerVersion } = nodeDefinitions;
  for (let moduleURL of await dueFirst(moduleURLs)) {
    if (beforeEach && !beforeEach()) {
      break;
    }
    try {
      let node = await nodeDefinitions.entryOf(moduleURL);
      if (!node) {
        checked.unchecked++;
        continue;
      }
      let recorded = await readVerdicts(dbAdapter, node);
      if (verdictsAreCurrent(node, recorded, indexerVersion)) {
        checked.current++;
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
      if (node.entry.error && tab.entry.error) {
        // Nothing to compare, so its verdicts stay as they are.
        checked.unchecked++;
        continue;
      }
      let checks = compareDefinitions(tab.entry, node.entry);
      let confirm = differ(checks)
        ? !isRecordedNodeError(checks, recorded)
        : checks.some(({ verdict }) => verdict === 'match') &&
          (await nodeDefinitions.reachesOtherRealm(node));
      if (confirm) {
        let rebuilt = await rebuild(moduleURL, {
          // The tab entry in place agrees, so only a build from the current
          // modules of every realm can say more.
          fresh: !differ(checks),
        });
        if (!rebuilt) {
          checked.unchecked++;
          continue;
        }
        ({ node, checks } = rebuilt);
      }
      let identity = identityOf(node, indexerVersion);
      await recordVerdicts(dbAdapter, identity, checks, hashesOf(node), jobId);
      await notifyDefinitionTrustChanged(
        dbAdapter,
        identity.realmURL,
        identity.moduleURL,
      );
      let definitions = nodeDefinitionsOf(node);
      for (let check of checks) {
        checked.verdicts[check.verdict]++;
        emitVerdict(
          identity,
          check,
          uncheckedSince(
            recorded.get(check.name),
            definitions.get(check.name),
            indexerVersion,
          ),
          jobId,
        );
      }
    } catch (error) {
      log.warn(`could not check the definitions of ${moduleURL}`, error);
      checked.unchecked++;
    }
  }
  return checked;

  // The modules in the order they are checked: those with a trusted
  // definition whose sources changed first, as readers use those on trust,
  // and those whose edit changed a definition's chain, whose cards wait for
  // this check to use Node's definition again.
  // Finding that out records any definition a new builder changed, which is
  // then no longer trusted, as `definitionTrust` does.
  async function dueFirst(urls: string[]): Promise<string[]> {
    let due: string[] = [];
    let others: string[] = [];
    for (let moduleURL of urls) {
      if (beforeEach && !beforeEach()) {
        break;
      }
      try {
        let node = await nodeDefinitions.entryOf(moduleURL);
        let trust = node
          ? [...(await definitionTrust(dbAdapter, node, indexerVersion))]
          : [];
        let isDue = trust.some(([, answer]) =>
          answer.trusted ? answer.due : answer.reason === 'chain-changed',
        );
        (isDue ? due : others).push(moduleURL);
      } catch (error) {
        log.warn(`could not read the verdicts of ${moduleURL}`, error);
        others.push(moduleURL);
      }
    }
    return [...due, ...others];
  }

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
  // A tab learns of edits to the module's own realm only, so for a module that
  // reaches another realm, a difference or a match counts only once a tab has
  // built it after dropping the modules it holds. So it does when the tab left
  // no entry: an old module it holds can lack an export that a newer one
  // imports. That build loads every module again, in a tab of its own, so it
  // is the last one tried, and the only one when `fresh`.
  //
  // Undefined when the two Node builds don't agree, when a build left no
  // entry, or when the run ends.
  async function rebuild(moduleURL: string, { fresh }: { fresh: boolean }) {
    let before = await nodeDefinitions.entryOf(moduleURL, {
      notBefore: Date.now(),
    });
    for (let reloadModules of fresh ? [true] : [false, true]) {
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
        rebuilt = { node, checks };
        if (
          !differ(checks) &&
          !checks.some(({ verdict }) => verdict === 'match')
        ) {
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

// The hashes each definition of a Node entry has, and the chain beside it,
// which its verdict records.
// A verdict on an export only the tab's entry has records the module's
// sources, which every definition of the entry shares.
function hashesOf(node: ModuleEntry): {
  sourceHash: string | null;
  platformHash: string | null;
  definitionHashes: Map<string, string | null>;
  types: Map<string, string[]>;
} {
  let definitions = nodeDefinitionsOf(node);
  let [first] = definitions.values();
  return {
    sourceHash: first?.sourceHash ?? null,
    platformHash: first?.platformHash ?? null,
    definitionHashes: new Map(
      [...definitions].map(([name, { definitionHash }]) => [
        name,
        definitionHash ?? null,
      ]),
    ),
    types: new Map([...definitions].map(([name, { types }]) => [name, types])),
  };
}

// Whether all that is wrong is that the Node builder can't build the module,
// and that is already on record. Its error entry expires and is built again,
// so without this each job would have a tab confirm it.
function isRecordedNodeError(
  checks: DefinitionCheck[],
  recorded: Map<string, StoredVerdict>,
): boolean {
  return checks.every(
    ({ name, differences }) =>
      ['node-error', 'module-past-limit'].includes(
        recorded.get(name)?.reasons.join() ?? '',
      ) && differences.every(({ code }) => code === 'node-error'),
  );
}

// Replaces a module's verdicts, those of exports it no longer has included,
// with what each was checked against. Jobs of two realms can check one module
// at the same time, so verdicts on a newer entry of the same version are left
// in place. Entries of two versions are built by two processes, whose times
// say nothing of which is newer, so the latest check of either stands.
async function recordVerdicts(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL, indexerVersion, nodeBuiltAt }: EntryIdentity,
  checks: DefinitionCheck[],
  {
    sourceHash,
    platformHash,
    definitionHashes,
    types,
  }: ReturnType<typeof hashesOf>,
  jobId: number | null,
): Promise<void> {
  let rows = checks.map((check) => ({
    ...check,
    source_hash: sourceHash,
    platform_hash: platformHash,
    definition_hash: definitionHashes.get(check.name) ?? null,
    types: types.get(check.name) ?? null,
  }));
  await query(dbAdapter, [
    `WITH checked AS (
       SELECT * FROM jsonb_to_recordset(`,
    param(JSON.stringify(rows)),
    `::jsonb) AS c(name text, verdict text, reasons jsonb, differences jsonb,
                    translation jsonb, source_hash text, definition_hash text,
                    platform_hash text, types jsonb)
     ), gone AS (
       DELETE FROM shadow_definitions WHERE realm_url =`,
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
    'AND (indexer_version <>',
    param(indexerVersion),
    'OR node_built_at <=',
    param(nodeBuiltAt),
    `) AND name NOT IN (SELECT name FROM checked)
     )
     INSERT INTO shadow_definitions
       (realm_url, module_url, name, verdict, reasons, differences,
        translation, indexer_version, node_built_at, job_id, checked_at,
        source_hash, definition_hash, platform_hash, types)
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
    `::bigint, source_hash, definition_hash, platform_hash, types
     FROM checked ORDER BY name
     ON CONFLICT (realm_url, module_url, name) DO UPDATE SET
       verdict = EXCLUDED.verdict,
       reasons = EXCLUDED.reasons,
       differences = EXCLUDED.differences,
       translation = EXCLUDED.translation,
       indexer_version = EXCLUDED.indexer_version,
       node_built_at = EXCLUDED.node_built_at,
       job_id = EXCLUDED.job_id,
       checked_at = EXCLUDED.checked_at,
       source_hash = EXCLUDED.source_hash,
       definition_hash = EXCLUDED.definition_hash,
       platform_hash = EXCLUDED.platform_hash,
       types = EXCLUDED.types,
       builder_changed_version = NULL,
       sources_changed_at = CASE
         WHEN EXCLUDED.verdict = 'match' THEN NULL
         WHEN shadow_definitions.sources_changed_at IS NULL
              AND shadow_definitions.verdict = 'match'
              AND (shadow_definitions.source_hash, shadow_definitions.platform_hash)
                  IS DISTINCT FROM (EXCLUDED.source_hash, EXCLUDED.platform_hash)
           THEN EXCLUDED.node_built_at
         ELSE shadow_definitions.sources_changed_at
       END,
       confirmed_versions = '[]'::jsonb
     WHERE shadow_definitions.indexer_version <> EXCLUDED.indexer_version
        OR shadow_definitions.node_built_at <= EXCLUDED.node_built_at`,
  ]);
}

// How long a trusted definition went unchecked after it changed, given its
// verdict until now and the definition just checked. Nothing when it wasn't
// trusted any more by the time of the check, as after an edit that changed its
// chain, since that ended the time it could be used at a moment not on record.
function uncheckedSince(
  previous: StoredVerdict | undefined,
  current: ModuleDefinitionResult | undefined,
  indexerVersion: string,
): Pick<DefinitionVerdictEvent, 'uncheckedMs' | 'uncheckedChange'> {
  if (!previous || previous.sourcesChangedAt === null || !current) {
    return {};
  }
  let trust = trustOf(previous, current, indexerVersion);
  if (!trust.trusted || !trust.due) {
    return {};
  }
  let edited = previous.sourceHash !== current.sourceHash;
  let deployed = previous.platformHash !== current.platformHash;
  return {
    uncheckedMs: Math.max(0, Date.now() - previous.sourcesChangedAt),
    uncheckedChange: edited && deployed ? 'both' : edited ? 'edit' : 'deploy',
  };
}

function emitVerdict(
  { realmURL, moduleURL, indexerVersion }: EntryIdentity,
  { name, verdict, reasons, differences, translation }: DefinitionCheck,
  unchecked: ReturnType<typeof uncheckedSince>,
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
    ...unchecked,
    indexerVersion,
  });
}
