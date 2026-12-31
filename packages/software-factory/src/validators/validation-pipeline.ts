/**
 * Modular validation pipeline for the issue-driven loop.
 *
 * Each validation step is a separate module implementing `ValidationStepRunner`.
 * The pipeline runs all steps concurrently via `Promise.allSettled()` and
 * aggregates results. Adding a new step = creating a new module + one line
 * in `createDefaultPipeline()`.
 */

import type { BoxelCLIClient } from '@cardstack/boxel-cli/api';

import type {
  ValidationStep,
  ValidationStepResult,
  ValidationResults,
} from '../factory-agent/index.ts';

import type { Validator } from '../issue-loop.ts';
import { startSpan } from '../run-trace.ts';

import { TestValidationStep } from './test-step.ts';
import { LintValidationStep } from './lint-step.ts';
import { EvalValidationStep } from './eval-step.ts';
import { ImportsValidationStep } from './imports-step.ts';
import { InstantiateValidationStep } from './instantiate-step.ts';
import { ParseValidationStep } from './parse-step.ts';

import type { TestValidationStepConfig } from './test-step.ts';
import type { LintValidationStepConfig } from './lint-step.ts';
import type { EvalValidationStepConfig } from './eval-step.ts';
import type { InstantiateValidationStepConfig } from './instantiate-step.ts';
import type { ParseValidationStepConfig } from './parse-step.ts';

import { logger } from '../logger.ts';
import type { ValidationRunCache } from '../validation-run-cache.ts';

let log = logger('validation-pipeline');

// ---------------------------------------------------------------------------
// ValidationStepRunner interface
// ---------------------------------------------------------------------------

/**
 * Contract that every validation step module must implement.
 *
 * Each step:
 * - Returns a result even when there's nothing to validate (passed: true)
 * - Provides step-specific `details` on the result for context formatting
 * - Implements `formatForContext()` to produce LLM-friendly output
 */
export interface ValidationStepRunner {
  readonly step: ValidationStep;
  run(targetRealm: string, iteration?: number): Promise<ValidationStepResult>;
  /** Format step results for LLM context. Returns human-readable string, empty if nothing to report. */
  formatForContext(result: ValidationStepResult): string;
}

// ---------------------------------------------------------------------------
// ValidationPipeline
// ---------------------------------------------------------------------------

/**
 * Implements the `Validator` interface from issue-loop.ts.
 * Runs all step runners concurrently via `Promise.allSettled()`.
 * A failure or exception in one step does not prevent others from completing.
 */
export class ValidationPipeline implements Validator {
  private runners: ValidationStepRunner[];

  constructor(runners: ValidationStepRunner[]) {
    this.runners = runners;
  }

  async validate(
    targetRealm: string,
    iteration?: number,
  ): Promise<ValidationResults> {
    if (this.runners.length === 0) {
      return { passed: true, steps: [] };
    }

    // Steps run concurrently, so step spans overlap inside the pipeline
    // span — the visualization should treat the pipeline duration as the
    // wall-clock cost and the step durations as attribution.
    let settled = await Promise.allSettled(
      this.runners.map(async (runner) => {
        let endStepSpan = startSpan('validation', runner.step, { iteration });
        try {
          let result = await runner.run(targetRealm, iteration);
          endStepSpan({ passed: result.passed });
          return result;
        } catch (error) {
          endStepSpan({ passed: false, error: true });
          throw error;
        }
      }),
    );

    let stepResults: ValidationStepResult[] = [];
    let allPassed = true;

    for (let i = 0; i < settled.length; i++) {
      let outcome = settled[i];
      if (outcome.status === 'fulfilled') {
        stepResults.push(outcome.value);
        if (!outcome.value.passed) {
          allPassed = false;
        }
      } else {
        // Step threw an exception — capture as a failed result
        let reason = outcome.reason;
        let message = reason instanceof Error ? reason.message : String(reason);
        log.error(
          `Validation step "${this.runners[i].step}" threw: ${message}`,
        );
        stepResults.push({
          step: this.runners[i].step,
          passed: false,
          errors: [{ message }],
        });
        allPassed = false;
      }
    }

    return { passed: allPassed, steps: stepResults };
  }

  /**
   * Format all validation results for LLM context.
   * Delegates to each step runner's `formatForContext()`.
   * Returns a combined markdown string suitable for inclusion in the agent prompt.
   * When every step passed, it holds only the steps with warnings, if any.
   */
  formatForContext(results: ValidationResults): string {
    if (results.passed && results.steps.every((s) => s.passed)) {
      let warned = this.formatSteps(
        results.steps.filter((s) => s.warnings?.length),
      );
      return warned.length > 0
        ? warned.join('\n\n')
        : 'All validation steps passed.';
    }

    let sections: string[] = [];

    // Summary line
    let failedSteps = results.steps.filter((s) => !s.passed);
    let passedSteps = results.steps.filter((s) => s.passed);
    sections.push(
      `Validation: ${failedSteps.length} step(s) failed, ${passedSteps.length} passed.`,
    );

    sections.push(...this.formatSteps(results.steps));

    return sections.join('\n\n');
  }

  /** Per-step details from runners, leaving out steps with nothing to report. */
  private formatSteps(steps: ValidationStepResult[]): string[] {
    let sections: string[] = [];
    for (let runner of this.runners) {
      let stepResult = steps.find((s) => s.step === runner.step);
      if (!stepResult) {
        continue;
      }

      let formatted = runner.formatForContext(stepResult);
      if (formatted) {
        sections.push(formatted);
      }
    }
    return sections;
  }
}

// ---------------------------------------------------------------------------
// Factory function
// ---------------------------------------------------------------------------

export interface ValidationPipelineConfig {
  client: BoxelCLIClient;
  realmServerUrl: string;
  hostAppUrl: string;
  testResultsModuleUrl: string;
  lintResultsModuleUrl: string;
  evalResultsModuleUrl: string;
  instantiateResultsModuleUrl: string;
  parseResultsModuleUrl: string;
  /**
   * Local workspace directory mirroring the target realm. Validator steps
   * read source cards and write artifact cards (ParseResult, LintResult,
   * EvalResult, InstantiateResult, TestRun) against this directory.
   */
  workspaceDir: string;
  issueId?: string;
  /**
   * Shared with the agent's run_* tools — lets each step reuse an engine
   * run already executed against the same workspace state instead of
   * re-running it. Artifact cards are still written per step.
   */
  cache?: ValidationRunCache;
  /** Injected for testing — passed through to TestValidationStep, LintValidationStep, EvalValidationStep, and ParseValidationStep. */
  fetchFilenames?: TestValidationStepConfig['fetchFilenames'];
  /** Injected for testing — passed through to InstantiateValidationStep and ParseValidationStep. */
  searchSpecsFn?: InstantiateValidationStepConfig['searchSpecsFn'];
  /** Injected for testing — passed through to ParseValidationStep. */
  parseSearchSpecsFn?: ParseValidationStepConfig['searchSpecsFn'];
  /**
   * Include the QUnit test step (default true). The V2 lean loop sets this
   * to false — tests belong to a separate hardening phase, so the per-issue
   * pipeline is parse/lint/eval/instantiate only.
   */
  includeTestStep?: boolean;
  /**
   * Valid `@cardstack/boxel-host/tools/<name>` module names, derived from
   * the host build at run start (import gate). When set, the pipeline
   * gains an in-process `imports` step that fails any workspace .gts
   * importing a host tool that doesn't exist — the class of failure that
   * previously only surfaced at runtime in the browser. Absent = no gate.
   */
  hostToolImports?: string[];
}

/**
 * Create the default validation pipeline with all 5 steps.
 */
export function createDefaultPipeline(
  config: ValidationPipelineConfig,
): ValidationPipeline {
  let parseConfig: ParseValidationStepConfig = {
    client: config.client,
    cache: config.cache,
    realmServerUrl: config.realmServerUrl,
    parseResultsModuleUrl: config.parseResultsModuleUrl,
    workspaceDir: config.workspaceDir,
    issueId: config.issueId,
    fetchFilenames: config.fetchFilenames,
    searchSpecsFn: config.parseSearchSpecsFn,
  };

  let testConfig: TestValidationStepConfig = {
    client: config.client,
    cache: config.cache,
    realmServerUrl: config.realmServerUrl,
    hostAppUrl: config.hostAppUrl,
    testResultsModuleUrl: config.testResultsModuleUrl,
    workspaceDir: config.workspaceDir,
    issueId: config.issueId,
    fetchFilenames: config.fetchFilenames,
  };

  let lintConfig: LintValidationStepConfig = {
    client: config.client,
    cache: config.cache,
    realmServerUrl: config.realmServerUrl,
    lintResultsModuleUrl: config.lintResultsModuleUrl,
    workspaceDir: config.workspaceDir,
    issueId: config.issueId,
    fetchFilenames: config.fetchFilenames,
  };

  let evalConfig: EvalValidationStepConfig = {
    client: config.client,
    cache: config.cache,
    realmServerUrl: config.realmServerUrl,
    evalResultsModuleUrl: config.evalResultsModuleUrl,
    workspaceDir: config.workspaceDir,
    issueId: config.issueId,
    fetchFilenames: config.fetchFilenames,
  };

  let instantiateConfig: InstantiateValidationStepConfig = {
    client: config.client,
    cache: config.cache,
    realmServerUrl: config.realmServerUrl,
    instantiateResultsModuleUrl: config.instantiateResultsModuleUrl,
    workspaceDir: config.workspaceDir,
    issueId: config.issueId,
    searchSpecsFn: config.searchSpecsFn,
    fetchFilenames: config.fetchFilenames,
  };

  let steps: ValidationStepRunner[] = [
    new ParseValidationStep(parseConfig),
    new LintValidationStep(lintConfig),
    new EvalValidationStep(evalConfig),
    new InstantiateValidationStep(instantiateConfig),
  ];
  if (config.hostToolImports) {
    steps.unshift(
      new ImportsValidationStep({
        workspaceDir: config.workspaceDir,
        hostToolImports: config.hostToolImports,
      }),
    );
  }
  if (config.includeTestStep !== false) {
    steps.push(new TestValidationStep(testConfig));
  }
  return new ValidationPipeline(steps);
}
