import type { DBAdapter } from '../db.ts';
import type { ModuleDefinitionResult } from '../index.ts';
import { param, query } from '../expression.ts';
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
// until the check. ADR 075 records the rule.
//
// `due` says that the sources changed since the verdict, and the shadow
// hasn't checked them yet.
export type DefinitionTrust =
  | { trusted: true; due: boolean }
  | { trusted: false; reason: UntrustedReason };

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
  | 'new-builder';

// A definition's latest verdict, as `shadow_definitions` has it.
export interface StoredVerdict {
  name: string;
  verdict: DefinitionVerdict;
  reasons: string[];
  // The newest `indexer_version` known to build what was checked the same way.
  indexerVersion: string;
  nodeBuiltAt: number;
  sourceHash: string | null;
  definitionHash: string | null;
  builderChangedVersion: string | null;
}

// The latest verdict on each definition of a module, by export.
export async function readVerdicts(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL }: Pick<ModuleEntry, 'realmURL' | 'moduleURL'>,
): Promise<Map<string, StoredVerdict>> {
  let rows = (await query(dbAdapter, [
    `SELECT name, verdict, reasons, indexer_version, node_built_at, source_hash,
            definition_hash, builder_changed_version
     FROM shadow_definitions WHERE realm_url =`,
    param(realmURL),
    'AND module_url =',
    param(moduleURL),
  ])) as {
    name: string;
    verdict: DefinitionVerdict;
    reasons: string[];
    indexer_version: string;
    node_built_at: string;
    source_hash: string | null;
    definition_hash: string | null;
    builder_changed_version: string | null;
  }[];
  return new Map(
    rows.map((row) => [
      row.name,
      {
        name: row.name,
        verdict: row.verdict,
        reasons: row.reasons,
        indexerVersion: row.indexer_version,
        nodeBuiltAt: Number(row.node_built_at),
        sourceHash: row.source_hash,
        definitionHash: row.definition_hash,
        builderChangedVersion: row.builder_changed_version,
      },
    ]),
  );
}

// Whether each definition of a Node entry is trusted, by export. An entry that
// holds an error has none. `indexerVersion` is the version that built it.
//
// What it finds about a new version is recorded. A definition it builds
// differently from the sources that were checked is marked, so that a later
// edit doesn't bring the trust back before the shadow checks it. A verdict it
// builds the same is stamped with it, so that a later edit keeps the trust.
export async function definitionTrust(
  dbAdapter: DBAdapter,
  node: ModuleEntry,
  indexerVersion: string,
): Promise<Map<string, DefinitionTrust>> {
  let verdicts = await readVerdicts(dbAdapter, node);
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
      await recordVersion(dbAdapter, node, verdict, {
        builder_changed_version: indexerVersion,
      });
    } else if (
      verdict &&
      answer.trusted &&
      !answer.due &&
      verdict.indexerVersion !== indexerVersion
    ) {
      await recordVersion(dbAdapter, node, verdict, {
        indexer_version: indexerVersion,
      });
    }
    trust.set(name, answer);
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
  if (!verdict.sourceHash || !verdict.definitionHash) {
    return { trusted: false, reason: 'never-checked' };
  }
  if (isRejected(current)) {
    return { trusted: false, reason: 'rejected' };
  }
  if (verdict.sourceHash === current.sourceHash) {
    return verdict.definitionHash === current.definitionHash
      ? { trusted: true, due: false }
      : { trusted: false, reason: 'builder-changed' };
  }
  return verdict.indexerVersion === indexerVersion
    ? { trusted: true, due: true }
    : { trusted: false, reason: 'new-builder' };
}

// Whether a module's verdicts all hold for its Node entry as it is, so that
// checking it again would compare what was compared before. For an entry
// with definitions, that is when nothing parity covers, the sources read and
// the translation's outcome included, changed since. An entry that holds an
// error, or no definitions, says nothing of that, so its verdicts are current
// when they were checked against that very entry.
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
  let [{ sourceHash }] = definitions.values();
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
    [...verdicts.values()].every((verdict) => verdict.sourceHash === sourceHash)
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

// Records what a version was found to build from the sources a verdict was
// checked against, unless the verdict has changed meanwhile.
async function recordVersion(
  dbAdapter: DBAdapter,
  { realmURL, moduleURL }: ModuleEntry,
  { name, sourceHash, definitionHash, indexerVersion }: StoredVerdict,
  set: { builder_changed_version: string } | { indexer_version: string },
): Promise<void> {
  let [[column, value]] = Object.entries(set);
  await query(dbAdapter, [
    `UPDATE shadow_definitions SET ${column} =`,
    param(value),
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
