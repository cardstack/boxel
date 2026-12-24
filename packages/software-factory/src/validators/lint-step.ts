/**
 * Lint validation step — runs ESLint + Prettier on lintable files in the
 * target realm via the realm's `_lint` endpoint.
 *
 * For each `.gts`, `.gjs`, `.ts`, `.js` file discovered in the realm,
 * reads the source and posts it to `_lint`. Collects violations and
 * persists a LintResult card as the validation artifact.
 */

import type { BoxelCLIClient, LintResult } from '@cardstack/boxel-cli/api';

import type {
  ValidationError,
  ValidationStepResult,
} from '../factory-agent/index.ts';
import { deriveIssueSlug } from '../factory-agent/index.ts';

import {
  discoverLintableFiles,
  lintRealmFiles,
  type LintErrorViolation,
} from '../lint-execution.ts';
import { getNextValidationSequenceNumber } from '../realm-operations.ts';
import { createLintResult, completeLintResult } from '../lint-result-cards.ts';
import { logger } from '../logger.ts';

import type { ValidationStepRunner } from './validation-pipeline.ts';
import type { ValidationRunCache } from '../validation-run-cache.ts';

let log = logger('lint-validation-step');

const DEFINITION_SYNTAX_RULE = '@cardstack/boxel/definition-syntax';

/**
 * The most definition warnings the agent's text lists. It gives the total, and
 * names the files of the rest, up to this many files.
 */
export const MAX_DEFINITION_WARNINGS = 20;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LintValidationStepConfig {
  client: BoxelCLIClient;
  realmServerUrl: string;
  /** Memoizes the engine run per workspace fingerprint — see ValidationRunCache. */
  cache?: ValidationRunCache;
  lintResultsModuleUrl: string;
  /**
   * Local workspace directory mirroring the target realm. Source files are
   * read from here; LintResult cards are written here for the orchestrator
   * to sync.
   */
  workspaceDir: string;
  issueId?: string;
  /** Injected for testing — defaults to client.listFiles. */
  fetchFilenames?: (
    realmUrl: string,
  ) => Promise<{ filenames: string[]; error?: string }>;
  /** Injected for testing — defaults to client.lint. */
  lintFileFn?: (
    realmUrl: string,
    source: string,
    filename: string,
  ) => Promise<LintResult>;
  /** Injected for testing — defaults to client.read (content only). */
  readFileFn?: (
    realmUrl: string,
    path: string,
  ) => Promise<{ ok: boolean; content?: string; error?: string }>;
  /** Injected for testing — defaults to getNextValidationSequenceNumber. */
  getNextSequenceNumber?: (
    slug: string,
    targetRealm: string,
  ) => Promise<number>;
}

/** Flattened POJO for lint validation details — not a card, just data. */
export interface LintValidationDetails {
  lintResultId: string;
  filesChecked: number;
  filesWithErrors: number;
  totalViolations: number;
  violations: LintErrorViolation[];
}

// ---------------------------------------------------------------------------
// LintValidationStep
// ---------------------------------------------------------------------------

export class LintValidationStep implements ValidationStepRunner {
  readonly step = 'lint' as const;

  private config: LintValidationStepConfig;
  private lastSequenceNumber = 0;

  private getNextSeqFn: (slug: string, targetRealm: string) => Promise<number>;

  constructor(config: LintValidationStepConfig) {
    this.config = config;
    this.getNextSeqFn =
      config.getNextSequenceNumber ??
      ((slug: string, targetRealm: string) =>
        getNextValidationSequenceNumber(
          config.client,
          slug,
          'Validations/lint_',
          config.lintResultsModuleUrl,
          'LintResult',
          targetRealm,
        ));
  }

  async run(
    targetRealm: string,
    iteration?: number,
  ): Promise<ValidationStepResult> {
    // Step 1: Discover lintable files
    let lintableFiles: string[];
    try {
      lintableFiles = await discoverLintableFiles({
        targetRealm,
        client: this.config.client,
        fetchFilenames: this.config.fetchFilenames,
      });
    } catch (err) {
      return {
        step: 'lint',
        passed: false,
        errors: [
          {
            message: `Failed to discover lintable files: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }

    if (lintableFiles.length === 0) {
      log.info('No lintable files found — nothing to validate');
      return { step: 'lint', passed: true, files: [], errors: [] };
    }

    log.info(
      `Found ${lintableFiles.length} lintable file(s): ${lintableFiles.join(', ')}`,
    );

    // Step 2: Create the LintResult card (status: running)
    let slug = this.config.issueId
      ? deriveIssueSlug(this.config.issueId)
      : 'validation';

    let issueURL = this.config.issueId
      ? new URL(this.config.issueId, targetRealm).href
      : undefined;

    let seq: number;
    if (iteration != null) {
      seq = iteration;
    } else {
      try {
        let realmSeq = await this.getNextSeqFn(slug, targetRealm);
        // Use the higher of realm state vs in-memory floor. The realm index
        // may be stale if the prior lint run just completed (lint is fast),
        // so the floor prevents sequence reuse / artifact overwrite.
        seq = Math.max(realmSeq, this.lastSequenceNumber + 1);
      } catch (err) {
        log.warn(
          `Failed to resolve sequence number, using floor: ${err instanceof Error ? err.message : String(err)}`,
        );
        seq = this.lastSequenceNumber + 1;
      }
    }

    let lintResultId: string;
    let artifactCreated = false;
    try {
      let createResult = await createLintResult(
        slug,
        this.config.lintResultsModuleUrl,
        {
          targetRealm,
          client: this.config.client,
          workspaceDir: this.config.workspaceDir,
          sequenceNumber: seq,
          issueURL,
        },
      );
      lintResultId = createResult.lintResultId;
      if (!createResult.created) {
        log.warn(
          `LintResult card creation returned created: false: ${createResult.error ?? 'unknown'}`,
        );
      } else {
        artifactCreated = true;
        this.lastSequenceNumber = seq;
      }
    } catch (err) {
      log.warn(
        `Failed to create LintResult card: ${err instanceof Error ? err.message : String(err)}`,
      );
      lintResultId = `Validations/lint_${slug}-${seq}`;
    }

    // Step 3: Lint each file via the shared engine.
    let {
      fileResults: allFileResults,
      errorViolations: allViolations,
      durationMs,
    } = await lintRealmFiles(
      {
        targetRealm,
        client: this.config.client,
        workspaceDir: this.config.workspaceDir,
        lintFileFn: this.config.lintFileFn,
        readFileFn: this.config.readFileFn,
        cache: this.config.cache,
      },
      lintableFiles,
    );

    let passed = allViolations.length === 0;

    // Step 4: Complete the LintResult card
    if (artifactCreated) {
      let completeResult = await completeLintResult(
        lintResultId,
        {
          status: passed ? 'passed' : 'failed',
          durationMs,
          fileResults: allFileResults,
        },
        {
          targetRealm,
          client: this.config.client,
          workspaceDir: this.config.workspaceDir,
        },
      );
      if (!completeResult.updated) {
        log.warn(
          `Failed to complete LintResult card ${lintResultId}: ${completeResult.error ?? 'unknown'}`,
        );
      }
    }

    // Step 5: Build result
    let details: LintValidationDetails = {
      lintResultId,
      filesChecked: allFileResults.length,
      filesWithErrors: allFileResults.filter((fr) =>
        fr.violations.some((v) => v.severity === 'error'),
      ).length,
      totalViolations: allViolations.length,
      violations: allViolations,
    };

    let errors = allViolations.map((v) => ({
      file: v.file,
      message: `${v.file}:${v.line} [${v.rule}] ${v.message}`,
    }));

    let warnings = allFileResults
      .flatMap((fr) => fr.violations)
      .filter(
        (v) => v.severity === 'warning' && v.rule === DEFINITION_SYNTAX_RULE,
      )
      .map((v) => ({
        file: v.file,
        message: `${v.file}:${v.line} ${v.message}`,
      }));

    return {
      step: 'lint',
      passed,
      files: lintableFiles,
      errors,
      ...(warnings.length > 0 ? { warnings } : {}),
      details: details as unknown as Record<string, unknown>,
    };
  }

  formatForContext(result: ValidationStepResult): string {
    if (result.passed) {
      let details = result.details as unknown as
        | LintValidationDetails
        | undefined;
      if (details && details.filesChecked > 0) {
        return [
          `## Lint Validation: PASSED`,
          `${details.filesChecked} file(s) checked, no lint errors. (LintResult: ${details.lintResultId})`,
          ...definitionWarningLines(result),
        ].join('\n');
      }
      return '';
    }

    let details = result.details as unknown as
      | LintValidationDetails
      | undefined;
    if (!details) {
      let errorLines = result.errors.map((e) => `- ${e.message}`).join('\n');
      return `## Lint Validation: FAILED\n${errorLines}`;
    }

    let lines: string[] = [
      `## Lint Validation: FAILED`,
      `${details.filesChecked} file(s) checked, ${details.totalViolations} violation(s) in ${details.filesWithErrors} file(s) (LintResult: ${details.lintResultId})`,
    ];

    for (let violation of details.violations) {
      lines.push(
        `  ${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`,
      );
    }

    lines.push(...definitionWarningLines(result));

    return lines.join('\n');
  }
}

/** Each message ends with its reason code and a link to the code's entry. */
function definitionWarningLines({ warnings = [] }: ValidationStepResult) {
  if (warnings.length === 0) {
    return [];
  }
  let listed = warnings.slice(0, MAX_DEFINITION_WARNINGS);
  let unlisted = warnings.slice(MAX_DEFINITION_WARNINGS);
  return [
    '',
    `${warnings.length} card definition warning(s) from ${DEFINITION_SYNTAX_RULE}. They don't fail validation: the card works, but the realm server can't read its definition without running it. Fix the ones in code you added or changed and leave the rest alone:`,
    ...listed.map((w) => `  ${w.message}`),
    ...(unlisted.length > 0
      ? [
          `  … and ${unlisted.length} more: ${countByFile(unlisted)}. run_lint({ path }) lists all of one file's warnings.`,
        ]
      : []),
  ];
}

function countByFile(warnings: ValidationError[]): string {
  let counts = new Map<string, number>();
  for (let { file = 'unknown file' } of warnings) {
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  let files = [...counts].map(([file, count]) => `${file} (${count})`);
  let named = files.slice(0, MAX_DEFINITION_WARNINGS);
  let unnamed = files.length - named.length;
  return [
    ...named,
    ...(unnamed > 0 ? [`and ${unnamed} more file(s)`] : []),
  ].join(', ');
}
