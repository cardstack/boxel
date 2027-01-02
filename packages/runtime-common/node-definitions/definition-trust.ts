import type { DBAdapter } from '../db.ts';
import type { ModuleDefinitionResult } from '../index.ts';
import {
  addExplicitParens,
  param,
  query,
  separatedByCommas,
  type Expression,
} from '../expression.ts';
import type { ResolvedDefinition } from '../definition-resolver/types.ts';
import type { DefinitionVerdict } from './compare-definitions.ts';
import type { ModuleEntry } from './node-definitions.ts';

// Whether the Node builder's definition can be used in place of the one a
// prerender tab builds.
//
// A definition is trusted when its last verdict is `match` and the Node
// builder can still express it, so its translation isn't `rejected`. An edit
// doesn't take that away: the definition stays trusted, and due a check, until
// the shadow checks the new source, and stops being trusted if that check
// finds a difference. So an author doesn't wait for the browser to index
// again after each edit, at the cost that a Node builder bug reaches readers
// until the check. The exception is an edit that changes `types`, the
// adoption chain: operation-permission policies decide which rules apply from
// it, so it isn't trusted until the shadow has checked the new chain. ADR 075
// records the rule.
//
// `due` says that the sources changed since the verdict, and the shadow
// hasn't checked them yet.
export type DefinitionTrust =
  | { trusted: true; due: boolean }
  | {
      trusted: false;
      reason: UntrustedReason;
      // When the sources first changed since the last match, for a definition
      // that was trusted through the change. What was made from Node's
      // definition since then hasn't been checked.
      sourcesChangedAt?: number;
    };

export type UntrustedReason =
  // No verdict, or one recorded before verdicts had hashes.
  | 'never-checked'
  // The last verdict found a difference.
  | 'mismatch'
  // The Node builder can't express the definition, now or when it was checked.
  | 'rejected'
  // This `indexer_version` built a different definition from the sources that
  // were checked. The builder changed, not the card, so it can affect many
  // definitions at once. This holds through later edits, until a check.
  | 'builder-changed'
  // This `indexer_version` built it only from sources other than those
  // checked, so nothing shows that it builds the checked sources the same way:
  // an edit since a deploy could hide a builder change.
  | 'new-builder'
  // The sources changed since the verdict, and with them `types`, the
  // adoption chain that decides which permission rules apply. This holds
  // until the shadow checks the new chain, or an edit puts back the one that
  // was checked.
  | 'chain-changed';

// How long a `mismatch` stands before a job that reaches its module checks it
// again. Long enough that a run of saves doesn't build a module in a tab each
// time, and short enough that one found during a deploy is gone soon after.
const MISMATCH_RECHECK_MS = 10 * 60 * 1000;

// A definition's latest verdict, as `shadow_definitions` has it.
export interface StoredVerdict {
  name: string;
  verdict: DefinitionVerdict;
  reasons: string[];
  // The `indexer_version` that was checked, and others since found to build
  // the checked sources the same way.
  indexerVersion: string;
  confirmedVersions: string[];
  nodeBuiltAt: number;
  checkedAt: number;
  sourceHash: string | null;
  definitionHash: string | null;
  platformHash: string | null;
  // The `types` that were checked, in order.
  types: string[] | null;
  builderChangedVersion: string | null;
  // When the first Node entry found to have other sources than the last match
  // was built. Null when none was.
  sourcesChangedAt: number | null;
}

// The latest verdict on each definition of a module, by export.
export async function readVerdicts(
  dbAdapter: DBAdapter,
  module: Pick<ModuleEntry, 'realmURL' | 'moduleURL'>,
): Promise<Map<string, StoredVerdict>> {
  let [verdicts] = await readVerdictsOfEach(dbAdapter, [module]);
  return verdicts;
}

// The same for each of several modules, in one query.
async function readVerdictsOfEach(
  dbAdapter: DBAdapter,
  modules: Pick<ModuleEntry, 'realmURL' | 'moduleURL'>[],
): Promise<Map<string, StoredVerdict>[]> {
  if (modules.length === 0) {
    return [];
  }
  let oneOf = (values: string[]) =>
    addExplicitParens(
      separatedByCommas([...new Set(values)].map((value) => [param(value)])),
    ) as Expression;
  let rows = (await query(dbAdapter, [
    `SELECT realm_url, module_url, name, verdict, reasons, indexer_version, confirmed_versions,
            node_built_at, checked_at, source_hash, definition_hash,
            platform_hash, types, builder_changed_version, sources_changed_at
     FROM shadow_definitions WHERE realm_url IN`,
    ...oneOf(modules.map(({ realmURL }) => realmURL)),
    'AND module_url IN',
    ...oneOf(modules.map(({ moduleURL }) => moduleURL)),
  ])) as {
    realm_url: string;
    module_url: string;
    name: string;
    verdict: DefinitionVerdict;
    reasons: string[];
    indexer_version: string;
    confirmed_versions: string[] | null;
    node_built_at: string;
    checked_at: string;
    source_hash: string | null;
    definition_hash: string | null;
    platform_hash: string | null;
    types: string[] | null;
    builder_changed_version: string | null;
    sources_changed_at: string | null;
  }[];
  let keyOf = (realmURL: string, moduleURL: string) =>
    `${realmURL} ${moduleURL}`;
  let byModule = new Map(
    modules.map(({ realmURL, moduleURL }) => [
      keyOf(realmURL, moduleURL),
      new Map<string, StoredVerdict>(),
    ]),
  );
  for (let row of rows) {
    byModule.get(keyOf(row.realm_url, row.module_url))?.set(row.name, {
      name: row.name,
      verdict: row.verdict,
      reasons: row.reasons,
      indexerVersion: row.indexer_version,
      confirmedVersions: row.confirmed_versions ?? [],
      nodeBuiltAt: Number(row.node_built_at),
      checkedAt: Number(row.checked_at),
      sourceHash: row.source_hash,
      definitionHash: row.definition_hash,
      platformHash: row.platform_hash,
      types: row.types,
      builderChangedVersion: row.builder_changed_version,
      sourcesChangedAt:
        row.sources_changed_at === null ? null : Number(row.sources_changed_at),
    });
  }
  return modules.map(
    ({ realmURL, moduleURL }) => byModule.get(keyOf(realmURL, moduleURL))!,
  );
}

// Whether each definition of a Node entry is trusted, by export. An entry that
// holds an error has none. `indexerVersion` is the version that built it.
//
// What it finds about a new version is recorded. A definition it builds
// differently from the sources that were checked is marked, so that a later
// edit doesn't bring the trust back before the shadow checks it. A version
// that builds them the same way is added to the verdict's confirmed versions,
// so that a later edit keeps the trust under it, as under the others. The time
// of a trusted definition's first change is recorded too, since a check that
// then finds a difference replaces what the verdict says of the match. It is
// cleared when the definition is again the one that was checked, as after an
// edit is undone, since no check follows to clear it.
export async function definitionTrust(
  dbAdapter: DBAdapter,
  node: ModuleEntry,
  indexerVersion: string,
): Promise<Map<string, DefinitionTrust>> {
  return await trustGiven(
    await readVerdicts(dbAdapter, node),
    dbAdapter,
    node,
    indexerVersion,
  );
}

// The same for each of several Node entries, with an export that the last check
// found only in the tab's entry too, as one that isn't trusted. `isPromoted`
// needs to know of it: a Node entry says nothing of an export the builder
// doesn't take for a definition.
export async function moduleTrust(
  dbAdapter: DBAdapter,
  nodes: ModuleEntry[],
  indexerVersion: string,
): Promise<Map<string, DefinitionTrust>[]> {
  let verdicts = await readVerdictsOfEach(dbAdapter, nodes);
  return await Promise.all(
    nodes.map((node, i) =>
      withMissing(verdicts[i], dbAdapter, node, indexerVersion),
    ),
  );
}

async function withMissing(
  verdicts: Map<string, StoredVerdict>,
  dbAdapter: DBAdapter,
  node: ModuleEntry,
  indexerVersion: string,
): Promise<Map<string, DefinitionTrust>> {
  let trust = await trustGiven(verdicts, dbAdapter, node, indexerVersion);
  for (let { name, verdict, reasons } of verdicts.values()) {
    if (
      !trust.has(name) &&
      verdict === 'mismatch' &&
      reasons.includes('missing-in-node')
    ) {
      trust.set(name, { trusted: false, reason: verdict });
    }
  }
  return trust;
}

// Whether a module is promoted, given its `moduleTrust`: it exports at least
// one definition, and each one it exports is trusted. Readers of a whole
// module use its Node entry then, and the tab's otherwise.
export function isPromoted(trust: Map<string, DefinitionTrust>): boolean {
  return trust.size > 0 && [...trust.values()].every(({ trusted }) => trusted);
}

async function trustGiven(
  verdicts: Map<string, StoredVerdict>,
  dbAdapter: DBAdapter,
  node: ModuleEntry,
  indexerVersion: string,
): Promise<Map<string, DefinitionTrust>> {
  let trust = new Map<string, DefinitionTrust>();
  for (let [name, definition] of nodeDefinitionsOf(node)) {
    let verdict = verdicts.get(name);
    let answer = trustOf(verdict, definition, indexerVersion);
    if (
      verdict &&
      answer.trusted === false &&
      answer.reason === 'builder-changed' &&
      verdict.builderChangedVersion !== indexerVersion
    ) {
      await recordOnVerdict(dbAdapter, node, verdict, [
        'builder_changed_version =',
        param(indexerVersion),
      ]);
    } else if (
      verdict?.verdict === 'match' &&
      verdict.sourceHash === definition.sourceHash &&
      verdict.definitionHash === definition.definitionHash &&
      !isKnownVersion(verdict, indexerVersion)
    ) {
      await recordOnVerdict(dbAdapter, node, verdict, [
        'confirmed_versions = confirmed_versions || jsonb_build_array(',
        param(indexerVersion),
        '::text)',
      ]);
    }
    if (
      verdict &&
      answer.trusted &&
      answer.due &&
      verdict.sourcesChangedAt === null &&
      node.entry.createdAt !== undefined
    ) {
      await recordOnVerdict(dbAdapter, node, verdict, [
        'sources_changed_at = coalesce(sources_changed_at,',
        param(node.entry.createdAt),
        '::bigint)',
      ]);
    } else if (
      verdict &&
      answer.trusted &&
      !answer.due &&
      verdict.sourcesChangedAt !== null
    ) {
      await recordOnVerdict(dbAdapter, node, verdict, [
        'sources_changed_at = NULL',
      ]);
    }
    trust.set(
      name,
      !answer.trusted && verdict && verdict.sourcesChangedAt !== null
        ? { ...answer, sourcesChangedAt: verdict.sourcesChangedAt }
        : answer,
    );
  }
  return trust;
}

// Whether a definition that `indexerVersion` built is trusted, given its
// latest verdict. A builder change binds only the version that made it, so a
// rollback, or the old version during a rolling deploy, still trusts what it
// builds as it was checked.
export function trustOf(
  verdict: StoredVerdict | undefined,
  current: ModuleDefinitionResult,
  indexerVersion: string,
): DefinitionTrust {
  if (!verdict) {
    return { trusted: false, reason: 'never-checked' };
  }
  if (verdict.builderChangedVersion === indexerVersion) {
    return { trusted: false, reason: 'builder-changed' };
  }
  if (verdict.verdict !== 'match') {
    return { trusted: false, reason: verdict.verdict };
  }
  if (!verdict.sourceHash || !verdict.definitionHash || !verdict.types) {
    return { trusted: false, reason: 'never-checked' };
  }
  if (isRejected(current)) {
    return { trusted: false, reason: 'rejected' };
  }
  if (verdict.sourceHash === current.sourceHash) {
    if (verdict.definitionHash !== current.definitionHash) {
      return { trusted: false, reason: 'builder-changed' };
    }
    // The base realm's modules changed, as a deploy changes them. Node builds
    // the same definition, but the tab may not, so a check is due.
    return {
      trusted: true,
      due: verdict.platformHash !== current.platformHash,
    };
  }
  if (JSON.stringify(verdict.types) !== JSON.stringify(current.types)) {
    return { trusted: false, reason: 'chain-changed' };
  }
  return isKnownVersion(verdict, indexerVersion)
    ? { trusted: true, due: true }
    : { trusted: false, reason: 'new-builder' };
}

// Whether a version is the one that was checked, or one since found to build
// the checked sources the same way.
function isKnownVersion(verdict: StoredVerdict, indexerVersion: string) {
  return (
    verdict.indexerVersion === indexerVersion ||
    verdict.confirmedVersions.includes(indexerVersion)
  );
}

// Whether a module's verdicts all hold for its Node entry as it is, so that
// checking it again would compare what was compared before. For an entry
// with definitions, that is when nothing parity covers, the sources read and
// the translation's outcome included, changed since. An entry that holds an
// error, or no definitions, says nothing of that, so its verdicts are current
// when they were checked against that very entry.
//
// For an entry with definitions, a `mismatch` is current only for
// `MISMATCH_RECHECK_MS`: what differs can be the tab's side, whose changes no
// hash here covers. During a deploy the tab can also read modules that an
// outgoing realm server compiled. Passed over for good, the definition would
// stay untrusted after both sides agree.
export function verdictsAreCurrent(
  node: ModuleEntry,
  verdicts: Map<string, StoredVerdict>,
  indexerVersion: string,
): boolean {
  let definitions = nodeDefinitionsOf(node);
  if (node.entry.error || definitions.size === 0) {
    return [...verdicts.values()].some(
      ({ nodeBuiltAt }) => nodeBuiltAt === node.entry.createdAt,
    );
  }
  let [{ sourceHash, platformHash }] = definitions.values();
  return (
    [...definitions].every(([name, definition]) => {
      let verdict = verdicts.get(name);
      return (
        verdict !== undefined &&
        verdict.builderChangedVersion !== indexerVersion &&
        verdict.definitionHash === definition.definitionHash &&
        outcomeOf(verdict) === outcomeOf(definition)
      );
    }) &&
    // Those of exports only the tab's entry has too.
    [...verdicts.values()].every(
      (verdict) =>
        (verdict.verdict !== 'mismatch' ||
          Date.now() - verdict.checkedAt < MISMATCH_RECHECK_MS) &&
        verdict.sourceHash === sourceHash &&
        verdict.platformHash === platformHash,
    )
  );
}

// A Node entry's definitions, by export.
export function nodeDefinitionsOf(
  node: ModuleEntry,
): Map<string, ModuleDefinitionResult> {
  return new Map(
    Object.entries(node.entry.definitions).flatMap(([key, entry]) =>
      entry.type === 'definition'
        ? [[key.slice(key.lastIndexOf('/') + 1), entry]]
        : [],
    ),
  );
}

// Why the Node builder can't express a definition, or undefined when it can.
function rejectionOf({
  definition,
}: ModuleDefinitionResult): string[] | undefined {
  let translation = (definition as ResolvedDefinition).translation;
  return translation?.status === 'rejected'
    ? translation.reasons.map(({ code }) => code)
    : undefined;
}

function isRejected(definition: ModuleDefinitionResult): boolean {
  return rejectionOf(definition) !== undefined;
}

// What a verdict says of the translation, or what a definition says now:
// rejected and why, or not.
function outcomeOf(from: StoredVerdict | ModuleDefinitionResult): string {
  let codes =
    'verdict' in from
      ? from.verdict === 'rejected'
        ? from.reasons
        : undefined
      : rejectionOf(from);
  return codes ? `rejected ${[...new Set(codes)].sort().join(' ')}` : '';
}

// Records on a verdict what was found since it was checked, unless the verdict
// has changed meanwhile.
async function recordOnVerdict(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL }: ModuleEntry,
  { name, sourceHash, definitionHash, indexerVersion }: StoredVerdict,
  set: Expression,
): Promise<void> {
  await query(dbAdapter, [
    'UPDATE shadow_definitions SET',
    ...set,
    'WHERE realm_url =',
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
    'AND name =',
    param(name),
    'AND source_hash =',
    param(sourceHash),
    'AND definition_hash =',
    param(definitionHash),
    'AND indexer_version =',
    param(indexerVersion),
  ]);
}
