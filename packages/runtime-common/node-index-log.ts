// The Node indexer's events, one JSON object per log line on the
// `boxel:node-index` channel, with an explicit `channel` field so Loki's
// `| json` parse reads it and every duration a flat top-level `*Ms` field
// LogQL can `unwrap` (the convention `boxel:capture-perf` follows). Lines
// carry URLs, counts, reason codes and timings, never field values.
//
// Stage 1 emits one event per `shadow_index` job that succeeds
// (`shadow-job`), and one per definition a job checks (`definition-verdict`).
// Each codemod dry run that stores its outcome emits one too
// (`codemod-dry-run`), and each realm a codemod batch converts or leaves
// (`codemod-apply`).
// The `node-index-diagnosis` skill reads this channel.
import { logger } from './log.ts';
import type { DefinitionCheck } from './node-definitions/compare-definitions.ts';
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
  // How many of the recorded verdicts were `rejected`, and why.
  rejected: number;
  reason: string;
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
  | DefinitionVerdictEvent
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
