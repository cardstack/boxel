import type {
  AgentContext,
  IssueData,
  KnowledgeArticleData,
  ProjectData,
  TestResult,
  ValidationResults,
} from './factory-agent/index.ts';

import type { ResolvedSkill } from './factory-agent/index.ts';

import {
  enforceSkillBudget,
  type SkillLoaderInterface,
  type SkillResolver,
} from './factory-skill-loader.ts';
import { buildHostToolsSkill } from './host-import-manifest.ts';
import { logger } from './logger.ts';
import { startSpan } from './run-trace.ts';

let log = logger('factory-context-builder');

// ---------------------------------------------------------------------------
// Issue relationship loader
// ---------------------------------------------------------------------------

/**
 * Loads related cards from an issue's relationships.
 *
 * The `buildForIssue()` method uses this to traverse the issue's
 * linksTo / linksToMany fields (project, relatedKnowledge)
 * without coupling ContextBuilder to the realm I/O layer.
 */
export interface IssueRelationshipLoader {
  loadProject(issue: IssueData): Promise<ProjectData | undefined>;
  loadKnowledge(issue: IssueData): Promise<KnowledgeArticleData[]>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface ContextBuilderConfig {
  skillResolver: SkillResolver;
  skillLoader: SkillLoaderInterface;
  /** Maximum token budget for skills. When set, enforceSkillBudget() trims. */
  maxSkillTokens?: number;
  /** Loader for traversing issue relationships (required for buildForIssue). */
  issueLoader?: IssueRelationshipLoader;
  /**
   * Sanctions reading the catalog realm. Three things move together, and
   * all three have to, or the run gets contradictory instruction:
   *
   * 1. the `catalog-reuse` and `boxel-ui-component-discovery` skills are
   *    loaded into the core (`DefaultSkillResolver`);
   * 2. the system prompt's cross-realm firewall opens to catalog searches;
   * 3. the turn prompts render their reuse steps — the REUSE section, the
   *    Reuse decisions table and its `searched:` line, and the build turn's
   *    wiring step and self-audit.
   *
   * Base-realm type selection is deliberately NOT gated: picking `EmailField`
   * over `StringField` is not catalog reuse and survives the flag being off.
   *
   * The built AgentContext carries it so the prompt loaders can read it.
   */
  enableCatalogReuse?: boolean;
  /**
   * Valid `@cardstack/boxel-host/tools/<name>` module names derived from
   * the host build (import gate). When set, every built context gains
   * a generated `host-tools-import-manifest` skill so the agent writes
   * imports against the real catalogue instead of its prior — the
   * `commands/`→`tools/` rename failure class.
   */
  hostToolImports?: string[];
}

// ---------------------------------------------------------------------------
// ContextBuilder
// ---------------------------------------------------------------------------

export class ContextBuilder {
  private skillResolver: SkillResolver;
  private skillLoader: SkillLoaderInterface;
  private maxSkillTokens: number | undefined;
  private issueLoader: IssueRelationshipLoader | undefined;
  private enableCatalogReuse: boolean;
  private hostToolImports: string[] | undefined;

  constructor(config: ContextBuilderConfig) {
    this.skillResolver = config.skillResolver;
    this.skillLoader = config.skillLoader;
    this.maxSkillTokens = config.maxSkillTokens;
    this.issueLoader = config.issueLoader;
    // `!== false`, matching factory-issue-loop-wiring.ts and
    // factory-entrypoint.ts. This read used to be `=== true`, so an omitted
    // flag meant off here and on in both callers — latent only because both
    // pass it explicitly.
    this.enableCatalogReuse = config.enableCatalogReuse !== false;
    this.hostToolImports = config.hostToolImports;
  }

  /**
   * The generated host-tools manifest skill, appended AFTER the budget
   * trim: it's the authoritative import catalogue and must never be the
   * thing the token budget drops.
   */
  private withGeneratedSkills(skills: ResolvedSkill[]): ResolvedSkill[] {
    if (!this.hostToolImports || this.hostToolImports.length === 0) {
      return skills;
    }
    return [...skills, buildHostToolsSkill(this.hostToolImports)];
  }

  /**
   * Assemble a complete AgentContext for one iteration of the execution loop.
   *
   * Steps:
   * 1. Resolve skill names from issue + project context
   * 2. Load all resolved skills from disk
   * 3. Apply skill budget if configured
   * 4. Return AgentContext (tools are provided separately as FactoryTool[])
   */
  async build(params: {
    project: ProjectData;
    issue: IssueData;
    knowledge: KnowledgeArticleData[];
    targetRealm: string;
    darkfactoryModuleUrl?: string;
    /** @deprecated Use validationResults/validationContext via buildForIssue() instead. */
    testResults?: TestResult;
  }): Promise<AgentContext> {
    let { project, issue, knowledge, targetRealm, darkfactoryModuleUrl } =
      params;

    // Step 1: Resolve which skills are needed for this issue
    let skillNames = this.skillResolver.resolve(issue, project);

    // Step 2: Load skill content from disk
    let skills: ResolvedSkill[] = await this.skillLoader.loadAll(
      skillNames,
      issue,
    );

    // Step 3: Enforce token budget if configured
    skills = this.withGeneratedSkills(
      enforceSkillBudget(skills, this.maxSkillTokens),
    );

    // Step 4: Assemble the context
    let context: AgentContext = {
      project,
      issue,
      knowledge,
      skills,
      targetRealm,
      enableCatalogReuse: this.enableCatalogReuse,
      ...(darkfactoryModuleUrl ? { darkfactoryModuleUrl } : {}),
    };

    // @deprecated — Phase 1 test results. Use buildForIssue() with validationContext instead.
    if (params.testResults) {
      context.testResults = params.testResults;
    }

    return context;
  }

  /**
   * Build agent context from the current issue (issue-driven loop).
   *
   * Unlike `build()` which takes pre-loaded project/knowledge, this method
   * traverses issue relationships to load them automatically:
   * - project from issue.project
   * - knowledge from issue.relatedKnowledge
   *
   * Accepts optional validationResults and pre-formatted validationContext
   * from the prior inner-loop iteration so the agent can self-correct on failures.
   */
  async buildForIssue(params: {
    issue: IssueData;
    targetRealm: string;
    darkfactoryModuleUrl?: string;
    validationResults?: ValidationResults;
    /** Pre-formatted validation context string from Validator.formatForContext(). */
    validationContext?: string;
    /** What validation warned about while every step passed. */
    validationWarnings?: string;
    briefUrl?: string;
  }): Promise<AgentContext> {
    if (!this.issueLoader) {
      throw new Error(
        'buildForIssue() requires an issueLoader in ContextBuilderConfig',
      );
    }

    let endContextSpan = startSpan('context', 'build-for-issue', {
      issue: String(params.issue.id).split('/').filter(Boolean).pop(),
    });
    try {
      return await this.#buildForIssueInner(params);
    } finally {
      endContextSpan();
    }
  }

  async #buildForIssueInner(params: {
    issue: IssueData;
    targetRealm: string;
    darkfactoryModuleUrl?: string;
    validationResults?: ValidationResults;
    validationContext?: string;
    validationWarnings?: string;
    briefUrl?: string;
  }): Promise<AgentContext> {
    let { issue, targetRealm, darkfactoryModuleUrl } = params;

    // Re-assert for the type system — the public wrapper already threw if
    // the loader is missing.
    let issueLoader = this.issueLoader;
    if (!issueLoader) {
      throw new Error(
        'buildForIssue() requires an issueLoader in ContextBuilderConfig',
      );
    }

    // Step 1: Traverse issue relationships
    let [project, knowledge] = await Promise.all([
      issueLoader.loadProject(issue),
      issueLoader.loadKnowledge(issue),
    ]);

    if (!project) {
      // A missing project link is normal on several paths — bootstrap
      // (the agent creates the Project), PORT-0 analysis (runs ahead of
      // bootstrap by blockedBy design), and agent-authored issues like
      // the acceptance walkthrough's auto-filed defects, whose JSON may
      // omit relationships entirely. Throwing here killed a whole run
      // over one unlinked defect issue (wardrobe, 2026-07-17); the
      // project is orientation context, not a correctness requirement,
      // so degrade to a stub and log instead. AgentContext.project stays
      // required.
      let issueType = (issue as Record<string, unknown>).issueType;
      if (
        issueType !== 'bootstrap' &&
        issueType !== 'analysis' &&
        issueType !== 'design'
      ) {
        log.warn(
          `Issue "${issue.id}" has no linked project — building context with a stub`,
        );
      }
      project = { id: 'bootstrap-pending' };
    }

    // Step 2: Resolve and load skills
    let skillNames = this.skillResolver.resolve(issue, project);
    let skills: ResolvedSkill[] = await this.skillLoader.loadAll(
      skillNames,
      issue,
    );

    // Step 3: Enforce token budget if configured
    skills = this.withGeneratedSkills(
      enforceSkillBudget(skills, this.maxSkillTokens),
    );

    // Step 4: Assemble the context
    let context: AgentContext = {
      project,
      issue,
      knowledge,
      skills,
      targetRealm,
      enableCatalogReuse: this.enableCatalogReuse,
      ...(darkfactoryModuleUrl ? { darkfactoryModuleUrl } : {}),
    };

    if (params.validationResults) {
      context.validationResults = params.validationResults;
    }

    if (params.validationContext) {
      context.validationContext = params.validationContext;
    }

    if (params.validationWarnings) {
      context.validationWarnings = params.validationWarnings;
    }

    if (params.briefUrl) {
      context.briefUrl = params.briefUrl;
    }

    return context;
  }
}
