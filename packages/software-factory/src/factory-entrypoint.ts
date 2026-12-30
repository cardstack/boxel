import { parseArgs as parseNodeArgs } from 'node:util';

import {
  AiCreditsNotAllowedError,
  BoxelCLIClient,
} from '@cardstack/boxel-cli/api';

import {
  ControlPlaneSync,
  ensureControlPlaneIgnoreFile,
  ensureScratchIgnoreFile,
} from './control-plane-sync.ts';
import {
  linkBoardToRealmIndex,
  writeControlRealmDashboard,
  writeRealmDashboardCard,
  type LinkBoardToRealmIndexOptions,
} from './factory-realm-index.ts';
import { inferDarkfactoryModuleUrl } from './factory-seed.ts';
import { initRunTrace, withSpan } from './run-trace.ts';
import {
  parseAgentFlag,
  type FactoryAgentProvider,
} from './factory-agent/index.ts';
import {
  loadFactoryBrief,
  loadGitHubBrief,
  type FactoryBrief,
} from './factory-brief.ts';
import { FactoryEntrypointUsageError } from './factory-entrypoint-errors.ts';
import {
  FACTORY_PHASES,
  parseFactoryPhase,
  type FactoryPhase,
} from './factory-phase.ts';
import {
  assertAgentProviderImplemented,
  runFactoryIssueLoop,
  type IssueLoopWiringConfig,
} from './factory-issue-loop-wiring.ts';
import { runSlugForBriefUrl } from './run-log.ts';
import {
  ANALYSIS_ISSUE_PATH,
  boardPathForBrief,
  createSeedIssue,
  DESIGN_FOUNDATION_ISSUE_PATH,
  linkProjectToSeedIssue,
  type LinkProjectToSeedIssueOptions,
  type SeedIssueResult,
} from './factory-seed.ts';
import {
  bootstrapFactoryTargetRealm,
  resolveFactoryTargetRealm,
  type FactoryTargetRealmBootstrapResult,
  type FactoryTargetRealmResolution,
  type ResolveFactoryTargetRealmOptions,
} from './factory-target-realm.ts';
import type { IssueLoopResult } from './issue-loop.ts';
import { logger } from './logger.ts';
import { withStdoutRedirected } from './redirect-stdout.ts';
import {
  ensureWorkspaceDir,
  resetWorkspaceDir,
  resolveWorkspaceDir,
} from './workspace-fs.ts';

let log = logger('factory-entrypoint');

// Retries the post-loop backstop spends polling the realm index for the
// bootstrap board/Project before giving up. At the default ~1s delay this
// covers a few seconds of indexer lag after a fire-and-forget board sync.
const BOOTSTRAP_LINK_SEARCH_RETRIES = 5;

export interface FactoryEntrypointOptions {
  /**
   * A Boxel brief card URL — OUR authored content describing what to
   * build. Exactly one of `briefUrl` / `repoUrl` is required.
   */
  briefUrl?: string;
  /**
   * A GitHub repository URL for an inspired-by port. The factory
   * synthesizes the brief from the repo and seeds a PORT-ANALYSIS issue
   * that digs into the repo's code — dependencies, specialized logic,
   * tests and fixtures — before bootstrap plans anything.
   */
  repoUrl?: string;
  targetRealm: string | null;
  /**
   * Control realm (split): issues, tracker cards, validations, and the
   * run log live here; the target realm keeps only the built product.
   * Created if missing, like the target realm. Null = no split
   * (everything in the target realm).
   */
  controlRealm?: string | null;
  realmServerUrl: string | null;
  agent: FactoryAgentProvider;
  /** Only set when agent === 'openrouter' and the flag carried a `=<id>` suffix. */
  openRouterModel?: string;
  /**
   * OpenRouter API key for direct billing on the `--agent openrouter`
   * path. Read from `--openrouter-api-key <key>` or env
   * `OPENROUTER_API_KEY`. When unset, the OpenRouter path falls
   * through to the realm-server `/_openrouter/chat/completions`
   * passthrough (boxel tokens). Ignored on every other backend.
   */
  openRouterApiKey?: string;
  debug?: boolean;
  retryBlocked?: boolean;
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
   * Defaults to true. `--no-catalog-reuse` turns it off.
   */
  enableCatalogReuse?: boolean;
  /** Context forking: prime once per brief, fork every implementation turn. */
  forkContext?: boolean;
  /**
   * Run the lifecycle through this phase (inclusive): design |
   * implementation | hardening | polishing. Later-phase issues stay on
   * the board awaiting operator approval. Default `implementation`.
   */
  toPhase?: FactoryPhase;
  /**
   * Model for fix iterations (inner iterations ≥ 2 — mechanical lint/parse
   * fix-ups). Pass `inherit` to keep the session model for every turn.
   */
  fixModel?: string;
  /** Effort for fix iterations (low|medium|high|xhigh|max). Default `medium`. */
  fixEffort?: string;
  /**
   * Phase-split: run each implementation issue as a DESIGN turn
   * (flagship budget) + a BUILD turn (cheap budget) forked from the
   * design session. DEFAULT ON; `--no-phase-split` opts out. Explicit
   * `--phase-split` forces it on.
   */
  phaseSplit?: boolean;
  /**
   * Render gate + acceptance walkthrough: post-issue screenshot
   * capture via `POST /_capture` and a verifier turn that reads the
   * PNGs, verdicts acceptance criteria, and files defect issues. Default
   * on; `--no-render-gate` opts out.
   */
  renderGate?: boolean;
  /** Model for phase-split build turns. Default `claude-sonnet-5`; `inherit` keeps the session model. */
  buildModel?: string;
  /** Effort for phase-split build turns. Default `medium`. */
  buildEffort?: string;
  /**
   * Model for the design turns (per-issue design + design foundation).
   * Unset = inherit the session flagship (taste turns). Set e.g.
   * `claude-sonnet-5` to run the whole factory on a cheaper flagship;
   * `inherit` is an explicit no-op. Applies to both design turn types.
   */
  designModel?: string;
  /** Effort for the design turns when --design-model is set. Default `medium`. */
  designEffort?: string;
  /**
   * Model for the bootstrap turn (planning + tracker-card writing).
   * Defaults to `claude-sonnet-5` — the turn's output is mostly
   * mechanical JSON; pass `inherit` to keep the session flagship.
   */
  bootstrapModel?: string;
  /** Effort for the bootstrap turn. Default `medium`. */
  bootstrapEffort?: string;
  /**
   * Model for the review turn (the PM gate after the render gate). By
   * default the review inherits the session flagship — cheap-tier reviews
   * shipped false verdicts, so downgrading is an explicit experiment, not
   * a default. Pass e.g. `claude-sonnet-5` to opt in; `inherit` is a
   * no-op.
   */
  reviewModel?: string;
  /** Effort for the review turn when --review-model is set. Default `medium`. */
  reviewEffort?: string;
  /**
   * Orchestrator monitor level: quiet | normal | verbose. Default `normal` — stall narration, per-turn telemetry,
   * scheduler notes, and sync failures on the run log.
   */
  monitorLevel?: 'quiet' | 'normal' | 'verbose';
}

export interface FactoryEntrypointAction {
  name: string;
  status: 'ok';
  detail: string;
}

export interface FactoryEntrypointBriefSummary extends FactoryBrief {
  url: string;
}

export interface FactoryEntrypointSeedSummary {
  seedIssueId: string;
  seedIssueStatus: SeedIssueResult['status'];
}

export interface FactoryEntrypointIssueLoopSummary {
  outcome: IssueLoopResult['outcome'];
  outerCycles: number;
  issueResults: {
    issueId: string;
    exitReason: string;
    innerIterations: number;
    toolCallCount: number;
  }[];
}

export interface FactoryEntrypointSummary {
  command: 'factory:go';
  brief: FactoryEntrypointBriefSummary;
  targetRealm: {
    url: string;
    ownerUsername: string;
  };
  seedIssue: FactoryEntrypointSeedSummary;
  actions: FactoryEntrypointAction[];
  issueLoop?: FactoryEntrypointIssueLoopSummary;
  result: {
    status: 'ready' | 'completed' | 'failed';
    nextStep: string;
  };
}

export interface RunFactoryEntrypointDependencies {
  fetch?: typeof globalThis.fetch;
  resolveTargetRealm?: (
    options: ResolveFactoryTargetRealmOptions,
  ) => FactoryTargetRealmResolution;
  bootstrapTargetRealm?: (
    resolution: FactoryTargetRealmResolution,
  ) => Promise<FactoryTargetRealmBootstrapResult>;
  createSeed?: (
    brief: FactoryBrief,
    options: {
      darkfactoryModuleUrl: string;
      workspaceDir: string;
    },
  ) => Promise<SeedIssueResult>;
  runIssueLoop?: (config: IssueLoopWiringConfig) => Promise<IssueLoopResult>;
  /**
   * Pull the target realm into the workspace. Tests stub this out so
   * they don't make real HTTP calls. Defaults to `client.pull`.
   */
  pullTargetRealm?: (
    client: BoxelCLIClient,
    realmUrl: string,
    workspaceDir: string,
  ) => Promise<void>;
  /**
   * Push the workspace to the target realm (prefer-local) and wait for
   * the realm's indexer to settle before returning. Tests stub this
   * out. Defaults to `client.sync({ preferLocal: true, waitForIndex: true })`.
   */
  syncWorkspaceToRealm?: (
    client: BoxelCLIClient,
    realmUrl: string,
    workspaceDir: string,
  ) => Promise<void>;
  /**
   * Write the realm's index page. Defaults to
   * `writeRealmDashboardCard`, which makes a freshly-created realm open
   * to the `RealmDashboard` dashboard. Tests stub this out.
   */
  writeRealmIndex?: typeof writeRealmDashboardCard;
  /**
   * Link the realm index's `board` relationship to the IssueTracker the
   * bootstrap issue created. Defaults to `linkBoardToRealmIndex`. Returns
   * `true` when it modified the index so the entrypoint syncs. Tests stub
   * this out.
   */
  linkRealmIndexBoard?: (
    options: LinkBoardToRealmIndexOptions,
  ) => Promise<boolean>;
  /**
   * Link the bootstrap seed issue's `project` relationship to the Project the
   * bootstrap issue created. Defaults to `linkProjectToSeedIssue`. Returns
   * `true` when it modified the seed issue so the entrypoint syncs. Tests stub
   * this out.
   */
  linkBootstrapIssueProject?: (
    options: LinkProjectToSeedIssueOptions,
  ) => Promise<boolean>;
}
export { FactoryEntrypointUsageError } from './factory-entrypoint-errors.ts';

export function getFactoryEntrypointUsage(): string {
  return [
    'Usage:',
    '  pnpm factory:go --brief-url <url> --target-realm <realm> [options]',
    '  pnpm factory:go --repo-url <github url> --target-realm <realm> [options]',
    '',
    'Required (exactly one of --brief-url / --repo-url, plus --target-realm):',
    '  --brief-url <url>           Absolute URL for the source brief card (your authored content)',
    '  --repo-url <url>            GitHub repository URL for an inspired-by port. Seeds a',
    '                              PORT-ANALYSIS issue ahead of bootstrap that clones the repo,',
    '                              reads its media AND code (dependencies, specialized logic,',
    '                              tests + fixtures), and writes the port background + code',
    '                              analysis Knowledge Articles bootstrap plans from.',
    '  --target-realm <realm>      Target realm (URL form, e.g. http://localhost:4201/me/realm/)',
    '',
    'Options:',
    '  --realm-server-url <url>   Realm server URL (default: from active Boxel profile)',
    '  --control-realm <realm>     Control realm for the control/product split. Issues,',
    '                              tracker cards, validation artifacts, and the run log live',
    '                              here (raw-written, immune to the atomic FieldDef strip);',
    '                              the target realm keeps only the built product — so product',
    '                              .gts updates never invalidate the run log the operator is',
    '                              watching, and control churn never re-runs product queries.',
    '                              Created if missing. Omit for single-realm behavior.',
    '  --no-retry-blocked          Skip retrying blocked issues (by default, blocked issues are reset to backlog)',
    '  --agent <provider>          LLM backend: "claude" (default, uses Claude Code Agent SDK),',
    '                              "codex" (not yet implemented),',
    '                              "openrouter" (defaults to anthropic/claude-opus-4-7, runs',
    '                              via the opencode SDK with native fs / Bash),',
    '                              or "openrouter=<model-id>" to pick a specific OpenRouter model',
    '                              (e.g., "openrouter=anthropic/claude-sonnet-4").',
    '  --openrouter-api-key <key>  OpenRouter API key for the openrouter backend.',
    '                              When set, opencode talks to OpenRouter directly with this key.',
    '                              When unset (and OPENROUTER_API_KEY env is also unset), the',
    '                              backend falls back to the realm server passthrough at',
    '                              `/_openrouter/chat/completions` — burns boxel tokens.',
    '  --debug                     Log LLM prompts and responses to stderr',
    '  --no-phase-split            Disable the default phase-split (DESIGN turn on the',
    '                              flagship model + BUILD turn on claude-sonnet-5, forked).',
    '  --bootstrap-model <model>   Model for the bootstrap (planning) turn. Default:',
    '                              claude-sonnet-5 — mostly mechanical tracker JSON. Pass',
    '                              `inherit` to keep the session flagship.',
    '  --bootstrap-effort <effort> Effort for the bootstrap turn (low|medium|high|xhigh|max).',
    '                              Default medium.',
    '  --review-model <model>      Model for the post-issue review turn. Default: inherit the',
    '                              session flagship (cheap-tier reviews shipped false verdicts,',
    '                              so downgrading is an explicit experiment). `inherit` is a no-op.',
    '  --review-effort <effort>    Effort for the review turn when --review-model is set',
    '                              (low|medium|high|xhigh|max). Default medium.',
    '  --design-model <model>      Model for the design turns (per-issue design + design',
    '                              foundation). Default: inherit the session flagship — taste',
    '                              turns. Set e.g. claude-sonnet-5 to run the whole factory on',
    '                              a cheaper flagship. `inherit` is a no-op.',
    '  --design-effort <effort>    Effort for the design turns when --design-model is set',
    '                              (low|medium|high|xhigh|max). Default medium.',
    '  --to-phase <phase>           Run the lifecycle through this phase (inclusive):',
    '                              design | implementation | hardening | polishing.',
    '                              Default implementation. Later-phase issues stay on the',
    '                              board awaiting operator approval. hardening synthesizes',
    '                              one QUnit test-pass issue per shipped implementation',
    "                              issue; polishing also executes the bootstrap's",
    '                              pass-2 enhancement scope unattended.',
    '  --no-render-gate            Skip the render gate + acceptance walkthrough (post-issue',
    '                              POST /_capture captures and the verifier turn that reads',
    '                              them, verdicts acceptance criteria, and files defect issues).',
    '  --monitor-level <level>     Orchestrator monitor verbosity on the run log:',
    '                              "quiet" (stalls + failures only), "normal" (default — adds',
    '                              per-turn telemetry and scheduler notes), "verbose" (adds turn',
    '                              starts, heals, and sync successes).',
    "  --no-catalog-reuse          Stop the agent consulting the catalog before it authors\n                              (drops the reuse skills, closes the cross-realm\n                              firewall, and removes the turn prompts' reuse steps).",
    '                              Catalog reuse is on by default: the agent gets the',
    '                              catalog-reuse and boxel-ui-component-discovery skills and',
    '                              the system prompt opens the cross-realm firewall to catalog',
    '                              searches. Pass this to run without any of that.',
    '  --help                      Show this usage information',
    '',
    'Auth:',
    '  Authentication uses the active Boxel profile (see: boxel profile add).',
    '  The target realm owner is determined from the active profile username.',
    '  For public briefs, no further auth setup is needed.',
    '  For private briefs, factory:go authenticates via the active Boxel profile.',
    '  The realm server URL comes from --realm-server-url, or the active Boxel profile.',
    '  It is never inferred from --target-realm.',
  ].join('\n');
}

export function parseFactoryEntrypointArgs(
  argv: string[],
): FactoryEntrypointOptions {
  let normalizedArgv = argv[0] === '--' ? argv.slice(1) : argv;
  let parsed;

  try {
    parsed = parseNodeArgs({
      args: normalizedArgv,
      allowPositionals: true,
      strict: true,
      options: {
        'brief-url': {
          type: 'string',
        },
        'repo-url': {
          type: 'string',
        },
        'target-realm': {
          type: 'string',
        },
        'control-realm': {
          type: 'string',
        },
        'realm-server-url': {
          type: 'string',
        },
        help: {
          type: 'boolean',
        },
        'no-retry-blocked': {
          type: 'boolean',
        },
        agent: {
          type: 'string',
        },
        'openrouter-api-key': {
          type: 'string',
        },
        debug: {
          type: 'boolean',
        },
        'no-catalog-reuse': {
          type: 'boolean',
        },
        // Superseded by the single `catalog-reuse` flag. Accepted so an
        // external caller still passing it does not fail argument parsing;
        // it selects nothing, because catalog reuse is on by default.
        'enable-boxel-ui-discovery': {
          type: 'boolean',
        },
        'fork-context': {
          type: 'boolean',
        },
        'to-phase': {
          type: 'string',
        },
        'fix-model': {
          type: 'string',
        },
        'fix-effort': {
          type: 'string',
        },
        'phase-split': {
          type: 'boolean',
        },
        'no-phase-split': {
          type: 'boolean',
        },
        'no-render-gate': {
          type: 'boolean',
        },
        'review-model': {
          type: 'string',
        },
        'bootstrap-model': {
          type: 'string',
        },
        'bootstrap-effort': {
          type: 'string',
        },
        'review-effort': {
          type: 'string',
        },
        'build-model': {
          type: 'string',
        },
        'build-effort': {
          type: 'string',
        },
        'design-model': {
          type: 'string',
        },
        'design-effort': {
          type: 'string',
        },
        'monitor-level': {
          type: 'string',
        },
      },
    });
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    throw new FactoryEntrypointUsageError(message);
  }

  if (parsed.positionals.length > 0) {
    throw new FactoryEntrypointUsageError(
      `Unexpected positional arguments: ${parsed.positionals.join(', ')}`,
    );
  }

  let rawBriefUrl =
    typeof parsed.values['brief-url'] === 'string' &&
    parsed.values['brief-url'].trim() !== ''
      ? parsed.values['brief-url']
      : undefined;
  let rawRepoUrl =
    typeof parsed.values['repo-url'] === 'string' &&
    parsed.values['repo-url'].trim() !== ''
      ? parsed.values['repo-url']
      : undefined;
  if (!rawBriefUrl && !rawRepoUrl) {
    throw new FactoryEntrypointUsageError(
      'Missing required input: pass --brief-url <brief card> (your authored content) or --repo-url <github repo> (inspired-by port).',
    );
  }
  if (rawBriefUrl && rawRepoUrl) {
    throw new FactoryEntrypointUsageError(
      '--brief-url and --repo-url are mutually exclusive — a run has one source.',
    );
  }
  let targetRealm = requireStringValue(
    parsed.values['target-realm'],
    '--target-realm',
  );
  let realmServerUrl =
    typeof parsed.values['realm-server-url'] === 'string'
      ? normalizeUrl(parsed.values['realm-server-url'], '--realm-server-url')
      : null;

  let agentRaw =
    typeof parsed.values.agent === 'string' ? parsed.values.agent : undefined;
  let parsedAgent;
  try {
    parsedAgent = parseAgentFlag(agentRaw);
  } catch (error) {
    throw new FactoryEntrypointUsageError(
      error instanceof Error ? error.message : String(error),
    );
  }

  let openRouterApiKey: string | undefined;
  let rawOpenRouterApiKey = parsed.values['openrouter-api-key'];
  if (typeof rawOpenRouterApiKey === 'string') {
    let trimmed = rawOpenRouterApiKey.trim();
    if (trimmed !== '') {
      openRouterApiKey = trimmed;
    }
  }

  return {
    briefUrl: rawBriefUrl
      ? normalizeUrl(rawBriefUrl, '--brief-url')
      : undefined,
    repoUrl: rawRepoUrl ? normalizeUrl(rawRepoUrl, '--repo-url') : undefined,
    targetRealm: normalizeUrl(targetRealm, '--target-realm'),
    controlRealm:
      typeof parsed.values['control-realm'] === 'string'
        ? normalizeUrl(parsed.values['control-realm'], '--control-realm')
        : null,
    realmServerUrl,
    agent: parsedAgent.provider,
    openRouterModel: parsedAgent.openRouterModel,
    openRouterApiKey,
    debug: parsed.values.debug === true ? true : undefined,
    retryBlocked: parsed.values['no-retry-blocked'] === true ? false : true,
    // On by default: the design-first loop must consult the catalog before
    // authoring, so reuse is the normal path rather than an opt-in.
    enableCatalogReuse: parsed.values['no-catalog-reuse'] !== true,
    forkContext: parsed.values['fork-context'] === true ? true : undefined,
    toPhase: parseToPhase(parsed.values['to-phase']),
    fixModel:
      typeof parsed.values['fix-model'] === 'string'
        ? parsed.values['fix-model']
        : undefined,
    fixEffort:
      typeof parsed.values['fix-effort'] === 'string'
        ? parsed.values['fix-effort']
        : undefined,
    // Tri-state: --no-phase-split wins; explicit --phase-split forces on;
    // otherwise undefined lets the default (on) apply downstream.
    phaseSplit:
      parsed.values['no-phase-split'] === true
        ? false
        : parsed.values['phase-split'] === true
          ? true
          : undefined,
    renderGate: parsed.values['no-render-gate'] === true ? false : undefined,
    reviewModel:
      typeof parsed.values['review-model'] === 'string'
        ? parsed.values['review-model']
        : undefined,
    bootstrapModel:
      typeof parsed.values['bootstrap-model'] === 'string'
        ? parsed.values['bootstrap-model']
        : undefined,
    bootstrapEffort:
      typeof parsed.values['bootstrap-effort'] === 'string'
        ? parsed.values['bootstrap-effort']
        : undefined,
    reviewEffort:
      typeof parsed.values['review-effort'] === 'string'
        ? parsed.values['review-effort']
        : undefined,
    buildModel:
      typeof parsed.values['build-model'] === 'string'
        ? parsed.values['build-model']
        : undefined,
    buildEffort:
      typeof parsed.values['build-effort'] === 'string'
        ? parsed.values['build-effort']
        : undefined,
    designModel:
      typeof parsed.values['design-model'] === 'string'
        ? parsed.values['design-model']
        : undefined,
    designEffort:
      typeof parsed.values['design-effort'] === 'string'
        ? parsed.values['design-effort']
        : undefined,
    monitorLevel: parseMonitorLevel(parsed.values['monitor-level']),
  };
}

function parseToPhase(raw: unknown): FactoryPhase | undefined {
  try {
    return parseFactoryPhase(raw);
  } catch (error) {
    throw new FactoryEntrypointUsageError(
      `Invalid --to-phase: ${error instanceof Error ? error.message : String(error)} Valid values: ${FACTORY_PHASES.join(', ')}.`,
    );
  }
}

function parseMonitorLevel(
  raw: unknown,
): 'quiet' | 'normal' | 'verbose' | undefined {
  if (typeof raw !== 'string') return undefined;
  if (raw === 'quiet' || raw === 'normal' || raw === 'verbose') {
    return raw;
  }
  throw new FactoryEntrypointUsageError(
    `Invalid --monitor-level: "${raw}". Valid values: quiet, normal, verbose.`,
  );
}

/**
 * Turn the CLI's budget flags into the loop's model policy. Orchestrator-
 * owned: budgets key off turn TYPE (prime/bootstrap/build/fix), never off
 * issue content.
 *
 * Cache-family heuristic (why the default tunes EFFORT, not model):
 * provider prompt cache is per-model. Switching a fork turn to another
 * model re-ingests the whole primed prefix uncached — roughly
 *   cost_switch ≈ prefix_tokens × input_price(new)
 *   savings     ≈ turn_tokens × (price(old) − price(new))
 * Fix turns are short (small turn_tokens) against a large primed prefix,
 * so in-family effort reduction wins: same model keeps the cache hit AND
 * effort='medium'/'low' cuts the thinking that dominated profiled turns.
 * Cross-family switching only pays when the turn's output is large
 * relative to the prefix (e.g. bulk BUILD emission) — that's an explicit
 * `--fix-model <model>` opt-in, never the default.
 *
 * Default: fix iterations (mechanical lint/parse fix-ups) inherit the
 * session model at effort='medium'. `--fix-effort low|...` tunes it;
 * `--fix-model claude-sonnet-5` (or an OpenRouter id under the opencode
 * backend) opts into a family switch; `--fix-model inherit --fix-effort
 * high` effectively disables the policy.
 */
type TurnBudget = {
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
};

function normalizeEffort(
  value: string | undefined,
  fallback: 'low' | 'medium' | 'high' | 'xhigh' | 'max',
): 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  return value && ['low', 'medium', 'high', 'xhigh', 'max'].includes(value)
    ? (value as 'low' | 'medium' | 'high' | 'xhigh' | 'max')
    : fallback;
}

export function buildModelPolicy(options: {
  /**
   * Agent backend. The claude-sonnet-5 DEFAULTS (bootstrap/build/harden)
   * are Anthropic-SDK model ids and only apply on the claude backend —
   * other backends (opencode/OpenRouter) have their own model namespace,
   * where an unqualified Anthropic id is "Model not found". Explicit
   * --*-model flags always pass through untouched on every backend.
   */
  agent?: string;
  fixModel?: string;
  fixEffort?: string;
  phaseSplit?: boolean;
  buildModel?: string;
  buildEffort?: string;
  reviewModel?: string;
  reviewEffort?: string;
  bootstrapModel?: string;
  bootstrapEffort?: string;
  designModel?: string;
  designEffort?: string;
}):
  | {
      bootstrap?: TurnBudget;
      design?: TurnBudget;
      build?: TurnBudget;
      fix?: TurnBudget;
      acceptance?: TurnBudget;
      harden?: TurnBudget;
    }
  | undefined {
  let cheapDefault =
    options.agent === undefined || options.agent === 'claude'
      ? 'claude-sonnet-5'
      : undefined;

  // Fix turns: short output vs a big primed prefix — in-family effort
  // reduction wins (cache preserved); family switch is explicit opt-in.
  let fixModel =
    options.fixModel === 'inherit' || options.fixModel === undefined
      ? undefined
      : options.fixModel;
  let policy: {
    bootstrap?: TurnBudget;
    design?: TurnBudget;
    build?: TurnBudget;
    fix?: TurnBudget;
    acceptance?: TurnBudget;
    harden?: TurnBudget;
  } = {
    fix: {
      ...(fixModel ? { model: fixModel } : {}),
      effort: normalizeEffort(options.fixEffort, 'medium'),
    },
    // Review turn (PM gate): NOT budgeted by default — it inherits the
    // session flagship. The reviewer makes taste + product judgments
    // (ship / bounce / reprioritize the backlog) that the cheap tier
    // shipped false verdicts on; a fresh unforked context has no
    // cache-family concern either way. (Operator directive 2026-07-17:
    // review is the powerful model's job.) `--review-model` opts into a
    // downgrade as an explicit experiment.
  };

  let reviewModel =
    options.reviewModel === 'inherit' ? undefined : options.reviewModel;
  if (reviewModel !== undefined || options.reviewEffort !== undefined) {
    policy.acceptance = {
      ...(reviewModel ? { model: reviewModel } : {}),
      effort: normalizeEffort(options.reviewEffort, 'medium'),
    };
  }

  // Hardening turns write QUnit test files against an already-shipped,
  // already-reviewed card — mechanical translation work with the test
  // step as its gate, so the cheap tier is the default.
  policy.harden = {
    ...(cheapDefault ? { model: cheapDefault } : {}),
    effort: 'medium',
  };

  // Bootstrap: plans the project and writes tracker JSON — long mechanical
  // output where the family switch beats flagship cost, like build turns.
  let bootstrapModel =
    options.bootstrapModel === 'inherit'
      ? undefined
      : (options.bootstrapModel ?? cheapDefault);
  policy.bootstrap = {
    ...(bootstrapModel ? { model: bootstrapModel } : {}),
    effort: normalizeEffort(options.bootstrapEffort, 'medium'),
  };

  // Design + design-foundation turns are taste work and inherit the
  // session flagship by default (unbudgeted). `--design-model` opts into
  // a specific model — e.g. running the whole factory on a cheaper
  // flagship — and applies to BOTH the per-issue design turn and the
  // design-foundation turn. `inherit` is an explicit no-op.
  let designModel =
    options.designModel === 'inherit' ? undefined : options.designModel;
  if (designModel !== undefined || options.designEffort !== undefined) {
    policy.design = {
      ...(designModel ? { model: designModel } : {}),
      effort: normalizeEffort(options.designEffort, 'medium'),
    };
  }

  // Phase-split build turns: LARGE output (the .gts emissions) — the one
  // turn type where a family switch beats the cache re-ingest cost, so
  // the default IS a switch (claude-sonnet-5 @ medium).
  if (options.phaseSplit === true) {
    let buildModel =
      options.buildModel === 'inherit'
        ? undefined
        : (options.buildModel ?? cheapDefault);
    policy.build = {
      ...(buildModel ? { model: buildModel } : {}),
      effort: normalizeEffort(options.buildEffort, 'medium'),
    };
  }

  return policy;
}

// Defined in preflight.ts, which the CLI can import before this module: it has
// to detect --help while loading boxel-cli is still unsafe. Re-exported here so
// callers that already have this module keep reaching it by the same name.
export { wantsFactoryEntrypointHelp } from './preflight.ts';

export async function runFactoryEntrypoint(
  options: FactoryEntrypointOptions,
  dependencies?: RunFactoryEntrypointDependencies,
): Promise<FactoryEntrypointSummary> {
  // Reject unsupported agent backends before any realm/brief side effects
  // run — otherwise `--agent codex` would create a seed issue and mutate
  // the target realm only to fail later when the loop tries to build the
  // (unimplemented) agent.
  assertAgentProviderImplemented(options.agent);

  let targetRealmResolution = (
    dependencies?.resolveTargetRealm ?? resolveFactoryTargetRealm
  )({
    targetRealm: options.targetRealm,
    realmServerUrl: options.realmServerUrl,
  });

  let client = new BoxelCLIClient();

  // The OpenRouter agent without a key of its own goes through the realm
  // server's passthrough, which spends the user's AI credits. A profile signed
  // in with OAuth without --allow-ai-credits can't, so that is said before
  // anything touches the brief or the target realm.
  let ownOpenRouterKey =
    options.openRouterApiKey?.trim() || process.env.OPENROUTER_API_KEY?.trim();
  if (
    options.agent === 'openrouter' &&
    !ownOpenRouterKey &&
    client.canSpendAiCredits() === false
  ) {
    throw new AiCreditsNotAllowedError();
  }

  // One source per run: a brief card (our authored content) or a GitHub
  // repo (inspired-by port — the analysis issue does the deep reading).
  let brief = await withSpan('startup', 'load-brief', undefined, () =>
    options.repoUrl
      ? loadGitHubBrief(options.repoUrl, { fetch: dependencies?.fetch })
      : loadFactoryBrief(requireBriefSource(options), {
          client,
          fetch: dependencies?.fetch,
        }),
  );
  // Downstream (run slug, loop config, bootstrap prompt) keys off one
  // source URL regardless of which flag provided it.
  let briefSourceUrl = brief.sourceUrl;

  let targetRealm = await withSpan(
    'startup',
    'bootstrap-target-realm',
    undefined,
    () =>
      (dependencies?.bootstrapTargetRealm ?? bootstrapFactoryTargetRealm)(
        targetRealmResolution,
      ),
  );

  // The dashboard links to these from the start; the run writes them later.
  let runCard = `Runs/${runSlugForBriefUrl(briefSourceUrl)}`;
  let dashboardLinks = {
    board: boardPathForBrief(brief),
    runLog: runCard,
    runTelemetry: `${runCard}-telemetry`,
  };

  // control/product split: resolve + bootstrap the control realm the
  // same way as the target (created if missing). A control realm equal to
  // the target degenerates to the single-realm flow.
  let controlRealmUrl: string | undefined;
  if (options.controlRealm) {
    let controlResolution = (
      dependencies?.resolveTargetRealm ?? resolveFactoryTargetRealm
    )({
      targetRealm: options.controlRealm,
      realmServerUrl: options.realmServerUrl,
    });
    let controlRealm = await (
      dependencies?.bootstrapTargetRealm ?? bootstrapFactoryTargetRealm
    )(controlResolution);
    if (controlRealm.url !== targetRealm.url) {
      controlRealmUrl = controlRealm.url;
      if (controlRealm.createdRealm) {
        // Before anything else that can fail: a re-run finds the realm already
        // there and leaves its home page alone. The page is a view onto the
        // run, so failing to write it must not stop the run.
        try {
          await writeControlRealmDashboard(
            client,
            controlRealmUrl,
            dashboardLinks,
          );
        } catch (err) {
          log.warn(
            `Could not set the control realm's index page: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  let darkfactoryModuleUrl = inferDarkfactoryModuleUrl(targetRealm.url);

  // Establish the local workspace for target-realm I/O. Every factory
  // read/write against the target realm happens against this directory;
  // the realm itself is reached only via `client.pull` / `client.sync`.
  // The path is deterministic per realm so re-runs reuse state.
  //
  // When the realm was just created by bootstrap, any pre-existing
  // workspace state is guaranteed to be orphaned (the remote has only
  // index.json, so local files from a prior run would fail the
  // subsequent atomic sync). Reset in that case so users don't need to
  // `rm -rf` by hand when iterating against a recreated realm.
  let workspaceDir = resolveWorkspaceDir(targetRealm.url);
  if (targetRealm.createdRealm) {
    await resetWorkspaceDir(workspaceDir);
    log.info(`Reset workspace for freshly-created realm: ${workspaceDir}`);
  } else {
    await ensureWorkspaceDir(workspaceDir);
    log.info(`Workspace directory: ${workspaceDir}`);
  }

  // Span-trace telemetry for the whole run (see run-trace.ts for the
  // schema). Spans recorded before this point were buffered and flush now.
  initRunTrace({
    workspaceDir,
    tags: {
      targetRealm: targetRealm.url,
      controlRealm: controlRealmUrl,
      brief: briefSourceUrl,
    },
  });

  let pullTargetRealm = dependencies?.pullTargetRealm ?? defaultPullTargetRealm;
  await withSpan('startup', 'pull-target-realm', undefined, () =>
    pullTargetRealm(client, targetRealm.url, workspaceDir),
  );

  // `.factory-scratch/` (the port-analysis turn's download area) never
  // syncs anywhere — always ignored, split or not.
  await ensureScratchIgnoreFile(workspaceDir);

  // Under the split: exclude control-plane paths from the product atomic
  // sync (BEFORE the first sync below), then pull the control realm's
  // control-plane files into the shared workspace so resume runs see
  // prior issues/run logs.
  let controlSync: ControlPlaneSync | undefined;
  if (controlRealmUrl) {
    await ensureControlPlaneIgnoreFile(workspaceDir);
    controlSync = new ControlPlaneSync({
      client,
      controlRealm: controlRealmUrl,
      workspaceDir,
    });
    let controlPull = await withSpan(
      'startup',
      'pull-control-realm',
      undefined,
      () => controlSync!.pull(),
    );
    if (!controlPull.ok) {
      // Proceeding on an incomplete pull means resume state (seeds, the
      // enriched Project) looks absent, gets recreated, and the next sync
      // overwrites completed remote state with fresh stubs.
      throw new Error(
        `Control realm pull failed — refusing to run against incomplete resume state: ${controlPull.error ?? 'unknown error'}`,
      );
    }
  }

  // The dashboard goes on the realm that holds the run's cards: the control
  // realm under the split, otherwise the target. Under the split the PRODUCT
  // realm keeps its stock index — it is the user's deliverable, not a factory
  // surface.
  if (targetRealm.createdRealm && !controlRealmUrl) {
    let writeRealmIndex =
      dependencies?.writeRealmIndex ?? writeRealmDashboardCard;
    await writeRealmIndex(workspaceDir, targetRealm.url, dashboardLinks);
  }

  // Create the seed issue locally
  let seedResult = await withSpan('seed', 'create-seed', undefined, () =>
    (dependencies?.createSeed ?? createSeedIssue)(brief, {
      darkfactoryModuleUrl,
      workspaceDir,
      // Hierarchical design — a design-foundation issue (brand guide,
      // tokens, family coherence sheet) runs between bootstrap and the
      // implementation issues.
      designFoundation: true,
    }),
  );

  // Push the freshly-written seed (and any other pre-existing workspace
  // state) to the realm. `defaultSyncWorkspaceToRealm` uses
  // `waitForIndex: true` so the realm-server only responds after the
  // indexer has processed the batch — the next step is `listIssues()`,
  // which hits the index, and CS-11003 PR 2 made `+source` POSTs
  // fire-and-forget by default.
  let syncWorkspaceToRealm =
    dependencies?.syncWorkspaceToRealm ?? defaultSyncWorkspaceToRealm;
  await syncWorkspaceToRealm(client, targetRealm.url, workspaceDir);

  // Under the split the seed issue is a control-plane file — excluded from
  // the product sync above — so push it to the control realm now. Raw
  // writes don't wait for indexing; the loop wiring bounded-polls
  // listIssues before starting.
  if (controlSync) {
    let controlPush = await controlSync.sync();
    if (!controlPush.ok) {
      throw new Error(
        `Initial control-plane sync failed — the seed issue may not have reached the control realm: ${controlPush.error ?? 'unknown error'}`,
      );
    }
  }

  // Wire the artifacts the bootstrap issue creates into the realm. The
  // bootstrap agent may make an IssueTracker board and a Project of its own;
  // the index card and seed issue were both written before those existed.
  // These find the board/Project and patch `index.json` and the seed issue in
  // place. Each reports whether it changed its card; sync once if either did.
  // Idempotent — a no-op once the links are set or while nothing is indexed.
  // Only freshly-created realms get a RealmDashboard page, so callers gate this
  // on `createdRealm`.
  let linkBoard = dependencies?.linkRealmIndexBoard ?? linkBoardToRealmIndex;
  let linkSeedProject =
    dependencies?.linkBootstrapIssueProject ?? linkProjectToSeedIssue;
  let wireBootstrapArtifacts = async ({ waitForIndex = true } = {}) => {
    // The board/Project are pushed to the realm fire-and-forget (no
    // waitForIndex), so a search right after can race the indexer. Both the
    // in-loop hook and the post-loop backstop therefore retry on an empty
    // result: the hook is the only wiring a run that stalls or is interrupted
    // before the backstop ever gets, so it can't afford to lose that race.
    let searchRetries = waitForIndex ? BOOTSTRAP_LINK_SEARCH_RETRIES : 0;
    // Under the split the bootstrap agent's IssueTracker/Project land in
    // the CONTROL realm: search there.
    let linkArgs = {
      client,
      realmUrl: controlRealmUrl ?? targetRealm.url,
      workspaceDir,
      darkfactoryModuleUrl,
      searchRetries,
    };
    // The two links patch independent files (index.json vs the seed issue)
    // and share no state, so run them concurrently. When the realm has
    // neither card yet, each search otherwise burns its full retry budget in
    // turn; overlapping them halves the worst-case wait.
    // Under the split the workspace's index.json is the product realm's stock
    // one, with no board relationship to patch — skip linkBoard entirely; only
    // the seed issue's project link (a control-plane file) still gets wired.
    // The design-foundation and port-analysis seeds are written by the
    // seeder before any Project exists and nothing else ever links them —
    // leaving the project-scoped board blind to the issue the loop is
    // actively working. Link them alongside the bootstrap seed; a seed
    // that doesn't exist for this run shape is a no-op.
    let [boardLinked, projectLinked, foundationLinked, analysisLinked] =
      await Promise.all([
        controlRealmUrl ? Promise.resolve(false) : linkBoard(linkArgs),
        linkSeedProject(linkArgs),
        linkSeedProject({
          ...linkArgs,
          seedIssuePath: DESIGN_FOUNDATION_ISSUE_PATH,
        }),
        linkSeedProject({ ...linkArgs, seedIssuePath: ANALYSIS_ISSUE_PATH }),
      ]);
    if (boardLinked || projectLinked || foundationLinked || analysisLinked) {
      await syncWorkspaceToRealm(client, targetRealm.url, workspaceDir);
      // The seed issue's project link is a control-plane change.
      if (controlSync) {
        await controlSync.sync();
      }
    }
  };

  let summary = buildFactoryEntrypointSummary(
    options,
    brief,
    targetRealm,
    seedResult,
  );

  // Phase-split is the default economics (design on the flagship, build
  // on the cheap model, forked). --no-phase-split opts out.
  let phaseSplit = options.phaseSplit ?? true;

  // Run the issue-driven loop
  let loopFn = dependencies?.runIssueLoop ?? runFactoryIssueLoop;
  let loopResult = await loopFn({
    briefUrl: briefSourceUrl,
    targetRealm: targetRealm.url,
    controlRealm: controlRealmUrl,
    controlSync,
    realmServerUrl: targetRealm.serverUrl,
    ownerUsername: targetRealm.ownerUsername,
    client,
    workspaceDir,
    agent: options.agent,
    openRouterModel: options.openRouterModel,
    openRouterApiKey: options.openRouterApiKey,
    debug: options.debug,
    retryBlocked: options.retryBlocked,
    enableCatalogReuse: options.enableCatalogReuse !== false,
    runTitle: brief.title,
    forkContext: options.forkContext,
    toPhase: options.toPhase,
    modelPolicy: buildModelPolicy({ ...options, phaseSplit }),
    phaseSplit,
    renderGate: options.renderGate,
    monitorLevel: options.monitorLevel,
    // Wire the board and the seed issue's project the moment the bootstrap
    // issue finishes, rather than after the whole loop returns — so a run
    // whose later issues stall or get interrupted still ends up with the
    // dashboard and seed issue wired up. The post-loop call below is an
    // idempotent backstop for runs that complete normally.
    onBootstrapComplete: targetRealm.createdRealm
      ? wireBootstrapArtifacts
      : undefined,
  });

  summary.issueLoop = {
    outcome: loopResult.outcome,
    outerCycles: loopResult.outerCycles,
    issueResults: loopResult.issueResults.map((ir) => ({
      issueId: ir.issueId,
      exitReason: ir.exitReason,
      innerIterations: ir.innerIterations,
      toolCallCount: ir.toolCallLog.length,
    })),
  };

  // Backstop after the loop returns. The bootstrap-complete hook above is the
  // primary trigger (it fires even when the loop never reaches here), but this
  // re-wires idempotently for runs that complete normally, covering the case
  // where the hook exhausted its retry budget before the index caught up. A
  // no-op when the board and project are already linked. Best-effort, like the
  // hook: a wiring failure here must not turn an otherwise-successful run into
  // a failure.
  if (targetRealm.createdRealm) {
    try {
      await wireBootstrapArtifacts({ waitForIndex: true });
    } catch (err) {
      log.warn(
        `wireBootstrapArtifacts backstop failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  let succeeded = loopResult.outcome === 'all_issues_done';
  summary.result = {
    status: succeeded ? 'completed' : 'failed',
    nextStep: succeeded ? 'all-issues-completed' : `loop-${loopResult.outcome}`,
  };

  return summary;
}

export function buildFactoryEntrypointSummary(
  _options: FactoryEntrypointOptions,
  brief: FactoryBrief,
  targetRealm: FactoryTargetRealmBootstrapResult,
  seedResult: SeedIssueResult,
): FactoryEntrypointSummary {
  let actions: FactoryEntrypointAction[] = [
    {
      name: 'validated-inputs',
      status: 'ok',
      detail: 'accepted required CLI inputs',
    },
    {
      name: 'resolved-target-realm-owner',
      status: 'ok',
      detail: targetRealm.ownerUsername,
    },
    {
      name: 'fetched-brief',
      status: 'ok',
      detail: brief.sourceUrl,
    },
    {
      name: 'normalized-brief',
      status: 'ok',
      detail: 'prepared-brief-data',
    },
    {
      name: 'resolved-target-realm',
      status: 'ok',
      detail: targetRealm.url,
    },
    {
      name: 'bootstrapped-target-realm',
      status: 'ok',
      detail: targetRealm.createdRealm
        ? 'created realm via realm server API'
        : 'target realm already existed',
    },
    {
      name: 'created-seed-issue',
      status: 'ok',
      detail: `${seedResult.issueId} (${seedResult.status})`,
    },
  ];

  return {
    command: 'factory:go',
    brief: {
      ...brief,
      url: brief.sourceUrl,
    },
    targetRealm: {
      url: targetRealm.url,
      ownerUsername: targetRealm.ownerUsername,
    },
    seedIssue: {
      seedIssueId: seedResult.issueId,
      seedIssueStatus: seedResult.status,
    },
    actions,
    result: {
      status: 'ready',
      nextStep: 'run-issue-loop',
    },
  };
}

async function defaultPullTargetRealm(
  client: BoxelCLIClient,
  realmUrl: string,
  workspaceDir: string,
): Promise<void> {
  // A workspace reused from an interrupted run can hold edits the agent
  // never synced. Keep them, as the prefer-local sync that follows would.
  let result = await withStdoutRedirected(() =>
    client.pull(realmUrl, workspaceDir, { preferLocal: true }),
  );
  if (result.error) {
    throw new Error(
      `Failed to pull target realm into workspace ${workspaceDir}: ${result.error}`,
    );
  }
  log.info(
    `Pulled ${result.files.length} file(s) from target realm into workspace`,
  );
}

async function defaultSyncWorkspaceToRealm(
  client: BoxelCLIClient,
  realmUrl: string,
  workspaceDir: string,
): Promise<void> {
  // `waitForIndex: true` makes the realm-server's `_atomic` handler block
  // on indexing before responding (`?waitForIndex=true` query param).
  // Required here because the next step is `runFactoryIssueLoop` →
  // `listIssues()`, which hits the realm's index. Without this the loop
  // would race CS-11003 PR 2's deferred `+source` POST and exit with
  // `outcome=all_issues_done, issues=0` despite a freshly-synced seed.
  let result = await withStdoutRedirected(() =>
    client.sync(realmUrl, workspaceDir, {
      preferLocal: true,
      waitForIndex: true,
    }),
  );
  if (result.error) {
    throw new Error(`Failed to sync workspace to realm: ${result.error}`);
  }
  // The initial post-seed sync is load-bearing: if any file failed to
  // upload, the seed issue isn't actually on the realm, and the loop
  // would immediately exit with `all_issues_done` and zero iterations —
  // silently masking the real failure. Fail fast instead.
  if (result.hasError) {
    throw new Error(
      'Initial workspace sync completed with per-file errors — see prior log lines. ' +
        'The seed issue and any other workspace state may not have reached the realm, ' +
        'which would cause the issue loop to exit immediately with zero issues.',
    );
  }
}

function requireBriefSource(options: FactoryEntrypointOptions): string {
  if (options.briefUrl) {
    return options.briefUrl;
  }
  throw new FactoryEntrypointUsageError(
    'Missing required input: pass --brief-url <brief card> or --repo-url <github repo>.',
  );
}

function requireStringValue(
  value: string | boolean | undefined,
  flagName: string,
): string {
  if (typeof value === 'string' && value.trim() !== '') {
    return value;
  }

  throw new FactoryEntrypointUsageError(`Missing required ${flagName}`);
}

function normalizeUrl(rawUrl: string, flagName: string): string {
  try {
    return new URL(rawUrl).href;
  } catch (_error) {
    throw new FactoryEntrypointUsageError(
      `Expected ${flagName} to be an absolute URL, received: ${rawUrl}`,
    );
  }
}
