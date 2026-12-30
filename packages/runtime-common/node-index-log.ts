// The Node indexer's events, one JSON object per log line on the
// `boxel:node-index` channel, with an explicit `channel` field so Loki's
// `| json` parse reads it and every duration a flat top-level `*Ms` field
// LogQL can `unwrap` (the convention `boxel:capture-perf` follows). Lines
// carry URLs, counts, reason codes and timings, never field values.
//
// Stage 1 emits one event per `shadow_index` job that succeeds
// (`shadow-job`), one per file it checks whose rows don't match or whose
// formulas failed (`row-verdict`), and one per definition it checks
// (`definition-verdict`).
// From stage 2, a definition lookup with the Node option emits one when the
// builder that answers for a definition, or why not Node, changes
// (`definition-answer`).
// Each codemod dry run that stores its outcome emits one too
// (`codemod-dry-run`), and each realm a codemod batch converts or leaves
// (`codemod-apply`).
// The `node-index-diagnosis` skill reads this channel.
import { logger } from './log.ts';
import type { IndexResultVerdict } from './index-runner/compare-index-results.ts';
import type { DefinitionCheck } from './node-definitions/compare-definitions.ts';
import type { UntrustedReason } from './node-definitions/definition-trust.ts';
import type { Translation } from './definition-resolver/types.ts';
import type { CodemodRefusal } from './codemod-batch-realms.ts';
import type { RealmReport } from './codemod/realm-report.ts';
import type { CodemodOutcome } from './tasks/codemod-apply.ts';
import type {
  CodemodSkipReason,
  CodemodState,
} from './tasks/codemod-dry-run.ts';

export const NODE_INDEX_CHANNEL = 'boxel:node-index';

export interface ShadowJobEvent {
  event: 'shadow-job';
  realmURL: string;
  jobId: number | null;
  // URLs the job was given, and how many it recorded a verdict for.
  urls: number;
  recorded: number;
  // How many of the recorded verdicts were `rejected`. `reason` is present when
  // all were, because the process runs no Node indexer, and the counts up to
  // `rowsMs` when it runs one.
  rejected: number;
  reason?: string;
  matches?: number;
  mismatches?: number;
  superseded?: number;
  timeouts?: number;
  // URLs that couldn't be checked for a reason that says nothing about them,
  // and so have no verdict.
  failedChecks?: number;
  // Formulas that went over a time, memory or regex limit.
  overBudgetFormulas?: number;
  // How long the visits and comparisons took.
  rowsMs?: number;
  // The index passes the job waited on, and how many of them it stopped
  // waiting on without seeing them commit.
  spawningPasses: number;
  uncommittedPasses: number;
  coalescedPublishes: number;
  // URLs merges left out once the job carried its maximum.
  droppedUrls: number;
  // How long the job waited for its spawning passes to commit.
  spawnGateMs: number;
  // Shadow lag: from the latest spawning pass's commit to the job recording
  // its verdicts. Absent when the job saw no spawning pass commit.
  lagMs?: number;
  // The Node definition entries the job read or built, how many of them hold
  // an error, how many modules it could store no entry for, and how long it
  // took. Absent when Node definition builds are off.
  definitions?: number;
  definitionErrors?: number;
  definitionsFailed?: number;
  definitionsMs?: number;
  // How many definitions the job gave each verdict, how many modules it
  // couldn't compare, and how long comparing took, tab builds included.
  definitionMatches?: number;
  definitionMismatches?: number;
  definitionRejections?: number;
  definitionsUnchecked?: number;
  parityMs?: number;
}

export interface RowVerdictEvent {
  event: 'row-verdict';
  realmURL: string;
  jobId: number;
  url: string;
  verdict: IndexResultVerdict;
  reason: string | null;
  // The definition that fails definition parity, or the card's own type.
  definition: string | null;
  // The first differences, each where the rows differ and its
  // allowed-difference code, and how many there are in all.
  differences: string[];
  differenceCount: number;
  // The first fields whose formulas failed, each with the limit it went over.
  failedFields: string[];
  browserCostMs?: number;
  nodeCostMs?: number;
}

export interface DefinitionVerdictEvent {
  event: 'definition-verdict';
  // The realm that holds the definition's module, which can differ from the
  // job's.
  realmURL: string;
  jobId: number | null;
  // The module's URL without its extension, and the export.
  module: string;
  name: string;
  verdict: DefinitionCheck['verdict'];
  reasons: DefinitionCheck['reasons'];
  // Null when the Node builder has no such definition.
  translation: Translation['status'] | null;
  // The first differences, each a reason code and a path, and how many there
  // are in all.
  differences: string[];
  differenceCount: number;
  indexerVersion: string;
}

// Why a lookup with the Node option answered for a definition with the tab's
// entry: the Node definition isn't trusted (`UntrustedReason`), or
// `unserved-realm`  no realm on this server holds the module, or its owner is
//                   on another homeserver, and the Node builder reads neither;
// `not-built`       the Node entry holds an error or lacks the export, as when
//                   the Node build failed;
// `node-failed`     reading or building the Node entry, or its trust, threw or
//                   took longer than the lookup waits; a build that threw
//                   isn't tried again for 30 s.
export type DefinitionAnswerReason =
  | UntrustedReason
  | 'unserved-realm'
  | 'not-built'
  | 'node-failed';

// One process's answer for a definition, written when it differs from the last
// one the process wrote for that definition, so not once per lookup.
export interface DefinitionAnswerEvent {
  event: 'definition-answer';
  // The realm the definition is cached under: the one that holds the module.
  realmURL: string;
  // The module's URL without its extension, and the export.
  module: string;
  name: string;
  cacheScope: string;
  builder: 'node' | 'tab';
  // For Node's: whether its sources changed since the shadow last checked it,
  // so a check is due.
  due?: boolean;
  // For the tab's: why not Node.
  reason?: DefinitionAnswerReason;
  // The Node builder's version.
  indexerVersion: string;
}

export interface CodemodDryRunEvent {
  event: 'codemod-dry-run';
  realmURL: string;
  jobId: number | null;
  state: CodemodState;
  // Present only for a realm that was skipped, which has no counts.
  skipReason?: CodemodSkipReason;
  // The report's definitions by outcome, and its fields.
  definitionsConverted?: number;
  definitionsPartlyConverted?: number;
  definitionsCommented?: number;
  definitionsNotConverted?: number;
  fieldsConverted?: number;
  fieldsLeft?: number;
  // How many definitions have each reason code.
  reasons?: RealmReport['summary']['reasons'];
  // Files the codemod would change, and files it couldn't read.
  filesToChange?: number;
  filesUnread?: number;
  // The version of the codemod and its translator (`codemodVersion()`).
  translatorVersion: string;
  dryRunMs: number;
}

export interface CodemodApplyEvent {
  event: 'codemod-apply';
  realmURL: string;
  jobId: number;
  batchId: number;
  outcome: CodemodOutcome;
  // Present only for a realm that was refused.
  refusal?: CodemodRefusal;
  // Files that kept changing while the realm was converted.
  filesLeftOut: number;
  translatorVersion: string;
  applyMs: number;
}

export type NodeIndexEvent =
  | ShadowJobEvent
  | RowVerdictEvent
  | DefinitionVerdictEvent
  | DefinitionAnswerEvent
  | CodemodDryRunEvent
  | CodemodApplyEvent;

// Created lazily, as in capture-perf.ts: a module-scope `logger()` can race
// the circular import that installs the log-definitions factory.
let nodeIndexLog: ReturnType<typeof logger> | undefined;

export function emitNodeIndex(event: NodeIndexEvent): void {
  (nodeIndexLog ??= logger(NODE_INDEX_CHANNEL)).info(
    JSON.stringify({ channel: NODE_INDEX_CHANNEL, ...event }),
  );
}
