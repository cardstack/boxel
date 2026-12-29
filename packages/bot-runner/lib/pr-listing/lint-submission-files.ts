import {
  isLintNotRunRuleId,
  LINT_NOT_RUN_RULE_IDS,
  logger,
  userInitiatedPriority,
  type LintArgs,
  type LintMessage,
  type LintResult,
  type QueuePublisher,
} from '@cardstack/runtime-common';
import { isLintableFilename } from '@cardstack/runtime-common/tasks/lint';

export interface SubmissionFile {
  filename: string;
  contents: string;
}

// The attributes of the workflow card's `LintWarningField`.
export interface DefinitionWarning {
  file: string;
  // Counted in the fixed file, which is the one the pull request gets.
  line: number;
  // Without the reference link that lint ends it with.
  message: string;
  referenceUrl: string | null;
}

export interface LintOutcome {
  passed: boolean;
  fixedFiles: SubmissionFile[];
  lintErrors: string[];
  // At most the first MAX_LINT_WARNINGS of the definition warnings found, which
  // never fail a submission. `lintWarningCount` counts all of them.
  lintWarnings: DefinitionWarning[];
  lintWarningCount: number;
  fixedFileCount: number;
  // True when the lint thread ran out of memory on a file. That is a fault
  // in the lint worker, not in the submitted code.
  lintRanOutOfMemory: boolean;
}

const log = logger('bot-runner');

const LINT_JOB_TIMEOUT_SEC = 30;

const DEFINITION_SYNTAX_RULE = '@cardstack/boxel/definition-syntax';

// Keeps the workflow card small when a large listing has many warnings.
export const MAX_LINT_WARNINGS = 50;

// How `definition-syntax` ends a message: its reason code, and the link to that
// code's entry in the authoring reference.
const REFERENCE_SUFFIX = /\s*\([a-z-]+: (https?:\/\/[^\s)]+)\)$/;

export function makeLintSubmissionFiles(queuePublisher: QueuePublisher) {
  return async function lintSubmissionFiles(
    files: SubmissionFile[],
    opts: { roomId: string; listingId: string },
  ): Promise<LintOutcome> {
    let lintableCount = files.filter((f) =>
      isLintableFilename(f.filename),
    ).length;
    log.info('submission lint: publishing lint-source jobs', {
      roomId: opts.roomId,
      listingId: opts.listingId,
      fileCount: files.length,
      lintableCount,
    });

    let results = await Promise.all(
      files.map((file, i) =>
        isLintableFilename(file.filename)
          ? lintFileViaJob(queuePublisher, file, i)
          : null,
      ),
    );

    let fixedFiles: SubmissionFile[] = [];
    let lintErrors: string[] = [];
    let lintWarnings: DefinitionWarning[] = [];
    let fixedFileCount = 0;
    let lintRanOutOfMemory = false;
    for (let [i, file] of files.entries()) {
      let result = results[i];
      if (!result) {
        fixedFiles.push(file);
        continue;
      }
      let contents =
        result.fixed &&
        typeof result.output === 'string' &&
        result.output !== file.contents
          ? result.output
          : file.contents;
      if (contents !== file.contents) {
        fixedFileCount++;
      }
      fixedFiles.push({ filename: file.filename, contents });
      for (let message of result.messages) {
        // A file the engines did not run on (too large, or out of lint
        // memory) comes back passing with a warning, so that saving it still
        // works. A submission must actually pass lint, so here it fails.
        if (message.severity === 2 || isLintNotRunRuleId(message.ruleId)) {
          lintErrors.push(formatLintError(file.filename, message));
        } else if (message.ruleId === DEFINITION_SYNTAX_RULE) {
          lintWarnings.push(toDefinitionWarning(file.filename, message));
        }
        if (message.ruleId === LINT_NOT_RUN_RULE_IDS.outOfMemory) {
          lintRanOutOfMemory = true;
        }
      }
    }

    let outcome: LintOutcome = {
      passed: lintErrors.length === 0,
      fixedFiles,
      lintErrors,
      lintWarnings: lintWarnings.slice(0, MAX_LINT_WARNINGS),
      lintWarningCount: lintWarnings.length,
      fixedFileCount,
      lintRanOutOfMemory,
    };
    log.info('submission lint: completed', {
      roomId: opts.roomId,
      listingId: opts.listingId,
      passed: outcome.passed,
      errorCount: lintErrors.length,
      definitionWarningCount: lintWarnings.length,
      fixedFileCount,
      lintRanOutOfMemory,
    });
    return outcome;
  };
}

async function lintFileViaJob(
  queuePublisher: QueuePublisher,
  file: SubmissionFile,
  index: number,
): Promise<LintResult> {
  let job = await queuePublisher.publish<LintResult>({
    jobType: 'lint-source',
    // 10-way shard (mirroring the realm _lint endpoint's spread, keyed by
    // file index here) so concurrent submissions can lint in parallel
    // without flooding the worker pool.
    concurrencyGroup: `lint:submission:${index % 10}`,
    timeout: LINT_JOB_TIMEOUT_SEC,
    priority: userInitiatedPriority,
    args: {
      source: file.contents,
      filename: file.filename,
      // A submitted file is complete, so every unused import goes, as the
      // catalog's own lint requires.
      final: true,
    } satisfies LintArgs,
  });
  try {
    return await job.done;
  } catch (err) {
    throw new Error(
      `lint-source job failed for ${file.filename}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
}

function formatLintError(filename: string, message: LintMessage): string {
  let rule = message.ruleId ?? 'lint';
  return `${filename}:${message.line}:${message.column} [${rule}] ${message.message}`;
}

function toDefinitionWarning(
  filename: string,
  message: LintMessage,
): DefinitionWarning {
  return {
    file: filename,
    line: message.line,
    message: message.message.replace(REFERENCE_SUFFIX, ''),
    referenceUrl: message.message.match(REFERENCE_SUFFIX)?.[1] ?? null,
  };
}
