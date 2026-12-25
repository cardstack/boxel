import {
  isPrefixForm,
  isSubmissionBranchName,
  logger,
  resolveRRIReference,
  toBranchName,
  type RealmResourceIdentifier,
  type RunCommandResponse,
} from '@cardstack/runtime-common';
import { isBinaryFilename } from '@cardstack/runtime-common/infer-content-type';
import type { LintOutcome, SubmissionFile } from './lint-submission-files.ts';
import {
  CreateListingPRHandler,
  type BotTriggerEventContent,
} from './create-listing-pr-handler.ts';
import type {
  BotCommandHandler,
  EnqueueRunCommandFn,
} from '../command-runner.ts';
import type { GitHubClient } from '../github.ts';
import { SubmissionRejectedError } from '../submission-rejected-error.ts';

export type LintSubmissionFilesFn = (
  files: SubmissionFile[],
  opts: { roomId: string; listingId: string },
) => Promise<LintOutcome>;

const log = logger('bot-runner');

const COLLECT_SUBMISSION_FILES_COMMAND =
  '@cardstack/catalog/commands/collect-submission-files/default';
const CREATE_PR_CARD_COMMAND =
  '@cardstack/catalog/commands/create-pr-card/default';
const PATCH_CARD_INSTANCE_COMMAND =
  '@cardstack/boxel-host/commands/patch-card-instance/default';
const FETCH_CARD_JSON_COMMAND =
  '@cardstack/boxel-host/commands/fetch-card-json/default';

const PR_LISTING_CREATE = 'pr-listing-create';
const PR_LISTING_RETRY = 'pr-listing-retry';

type FailedStep = 'collect-files' | 'lint' | 'create-pr-card' | 'github-pr';
type FileContent = { filename: string; contents: string; isBinary?: boolean };

interface PrCardData {
  prCardResult: RunCommandResponse;
  prCardUrl: string | null;
  textFiles: FileContent[];
  binaryFiles: FileContent[];
}

interface WorkflowContext {
  runAs: string;
  roomId: string;
  listingId: string;
  listingName: string | null;
  listingSummary: string;
  realmURL: string;
  submissionRealm: string;
  workflowCardUrl: string | null;
  workflowCardRealm: string;
  branchName: string;
  // The realms besides the listing's own that the submitter's tab found the
  // listing's files in. The collect command holds a session only for the
  // listing's realm and these.
  realms: string[] | null;
  // CreateListingPRHandler requires type === 'pr-listing-create', so retry
  // hands it a synthesized event with that shape.
  syntheticCreateEvent: BotTriggerEventContent;
  existingPrCardUrl: string | null;
  isRetry: boolean;
  // Set when a retry moved to a new branch, which the workflow card records.
  startedNewBranch: boolean;
}

class StepError extends Error {
  readonly step: FailedStep;

  constructor(step: FailedStep, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.step = step;
    this.name = 'StepError';
  }
}

export interface PrListingWorkflowHandlerDeps {
  submissionBotUserId: string;
  enqueueRunCommand: EnqueueRunCommandFn;
  githubClient: GitHubClient;
  lintSubmissionFiles: LintSubmissionFilesFn;
  linkCheckDelayMs?: number;
}

// The workflow card's lint findings, cleared.
const NO_LINT_FINDINGS = {
  lintErrors: [],
  lintWarnings: [],
  lintWarningCount: null,
};

const LINK_CHECK_ATTEMPTS = 5;
const DEFAULT_LINK_CHECK_DELAY_MS = 2000;

// Inline orchestrator for the listing-PR workflow. Workaround until
// user-based proxy requests exist (would let users register auth tokens for
// external API calls instead of routing through the bot).
export class PrListingWorkflowHandler implements BotCommandHandler {
  private submissionBotUserId: string;
  private enqueueRunCommand: EnqueueRunCommandFn;
  private createListingPRHandler: CreateListingPRHandler;
  private lintSubmissionFiles: LintSubmissionFilesFn;
  private linkCheckDelayMs: number;

  constructor(deps: PrListingWorkflowHandlerDeps) {
    this.submissionBotUserId = deps.submissionBotUserId;
    this.enqueueRunCommand = deps.enqueueRunCommand;
    this.createListingPRHandler = new CreateListingPRHandler(deps.githubClient);
    this.lintSubmissionFiles = deps.lintSubmissionFiles;
    this.linkCheckDelayMs =
      deps.linkCheckDelayMs ?? DEFAULT_LINK_CHECK_DELAY_MS;
  }

  matches(eventContent: BotTriggerEventContent): boolean {
    return (
      eventContent.type === PR_LISTING_CREATE ||
      eventContent.type === PR_LISTING_RETRY
    );
  }

  async handle(
    runAs: string,
    eventContent: BotTriggerEventContent,
  ): Promise<RunCommandResponse> {
    if (eventContent.type === PR_LISTING_CREATE) {
      let ctx = this.buildCreateContext(runAs, eventContent);
      return this.runWorkflow(ctx);
    }
    if (eventContent.type === PR_LISTING_RETRY) {
      let ctx;
      try {
        ctx = await this.buildRetryContext(runAs, eventContent);
      } catch (err) {
        await this.recordRetryContextFailure(runAs, eventContent, err);
        throw err;
      }
      return this.runWorkflow(ctx);
    }
    throw new Error(
      `PrListingWorkflowHandler received unsupported event type "${eventContent.type}"`,
    );
  }

  // ── Context builders ──

  private buildCreateContext(
    runAs: string,
    eventContent: BotTriggerEventContent,
  ): WorkflowContext {
    let input = eventContent.input as Record<string, unknown>;
    let realmURL = eventContent.realm as string;

    let roomId = requireString(input.roomId, 'roomId');
    let listingId = requireString(input.listingId, 'listingId');
    let listingName = optionalString(input.listingName);
    let listingSummary = optionalString(input.listingSummary) ?? '';
    let workflowCardUrl = optionalString(input.workflowCardUrl);
    let workflowCardRealm = optionalString(input.workflowCardRealm) ?? realmURL;
    // Prefer the trigger's explicit branchName so PrCard, GitHub commit,
    // and the persisted card attribute all use the exact same string.
    let branchName = requireSubmissionBranchName(
      optionalString(input.branchName) ??
        toBranchName(listingName ?? 'UntitledListing'),
    );

    return {
      runAs,
      roomId,
      listingId,
      listingName,
      listingSummary,
      realmURL,
      submissionRealm: new URL('/submissions/', realmURL).href,
      workflowCardUrl,
      workflowCardRealm,
      branchName,
      realms: optionalStringList(input.realms),
      syntheticCreateEvent: {
        ...eventContent,
        input: { ...(input as Record<string, unknown>), branchName },
      },
      existingPrCardUrl: null,
      isRetry: false,
      startedNewBranch: false,
    };
  }

  private async buildRetryContext(
    runAs: string,
    eventContent: BotTriggerEventContent,
  ): Promise<WorkflowContext> {
    let input = eventContent.input as Record<string, unknown>;
    let realmURL = eventContent.realm as string;

    let workflowCardUrl = requireCardId(
      input.workflowCardUrl,
      'workflowCardUrl',
    );
    let workflowCardRealm = optionalString(input.workflowCardRealm) ?? realmURL;

    // Recover the rest from the workflow card itself — single source of truth.
    let workflowDoc = await this.fetchCardDocument({
      cardId: workflowCardUrl,
      runAs,
      realmURL: workflowCardRealm,
    });
    let attrs = (workflowDoc?.data?.attributes ?? {}) as Record<
      string,
      unknown
    >;
    let rels = (workflowDoc?.data?.relationships ?? {}) as Record<string, any>;

    let roomId = requireString(attrs.roomId, 'workflow card roomId');
    // Resolve relative `links.self` against the workflow card id — the
    // realm-server serializes them as e.g. "../CardListing/abc".
    let listingId = requireCardId(
      resolveRRIReference(
        requireString(rels.listing?.links?.self, 'workflow card listing.self'),
        workflowCardUrl,
      ),
      'workflow card listing.self',
    );
    // Reuse the persisted branchName so retry targets the same branch as the
    // original create attempt; recover listingName from `Submit <X>` title
    // for PR title/commit messages.
    let listingName =
      optionalString(attrs.listingName) ??
      stripSubmitPrefix(optionalString(attrs.title));
    let branchName = requireSubmissionBranchName(
      optionalString(attrs.branchName) ??
        toBranchName(listingName ?? 'UntitledListing'),
    );
    let rawPrCardSelf = optionalString(rels.prCard?.links?.self);
    let existingPrCardUrl = rawPrCardSelf
      ? requireCardId(
          resolveRRIReference(rawPrCardSelf, workflowCardUrl),
          'workflow card prCard.self',
        )
      : null;
    // A submission whose pull request was merged or closed goes to a new
    // branch and pull request; one still open takes the new commit.
    let startedNewBranch =
      await this.createListingPRHandler.pullRequestIsSettled(branchName);
    if (startedNewBranch) {
      branchName = toBranchName(listingName ?? 'UntitledListing');
      existingPrCardUrl = null;
    }

    return {
      runAs,
      roomId,
      listingId,
      listingName,
      listingSummary: '',
      realmURL,
      submissionRealm: new URL('/submissions/', realmURL).href,
      workflowCardUrl,
      workflowCardRealm,
      branchName,
      realms: optionalStringList(input.realms),
      syntheticCreateEvent: {
        type: PR_LISTING_CREATE,
        realm: realmURL,
        userId: eventContent.userId,
        input: {
          roomId,
          listingId,
          listingName,
          workflowCardUrl,
          workflowCardRealm,
          // Explicit branchName — see create-listing-pr-handler.ts.
          branchName,
        },
      },
      existingPrCardUrl,
      isRetry: true,
      startedNewBranch,
    };
  }

  // ── Workflow orchestrator ──

  private async runWorkflow(ctx: WorkflowContext): Promise<RunCommandResponse> {
    try {
      if (ctx.isRetry) {
        await this.clearStaleWorkflowError(ctx);
      }
      if (ctx.startedNewBranch) {
        await this.patchWorkflowCard(ctx, {
          attributes: { branchName: ctx.branchName },
          relationships: { prCard: { links: { self: null } } },
        });
      }
      let prCardData = await this.runFreshPrCardFlow(ctx);

      await runStep('github-pr', () => this.pushToGitHub(ctx, prCardData));
      await runStep('github-pr', () =>
        this.clearWorkflowError(ctx, prCardData.prCardUrl),
      );

      return prCardData.prCardResult;
    } catch (err) {
      await this.recordWorkflowFailure(ctx, err);
      throw err;
    }
  }

  private async runFreshPrCardFlow(ctx: WorkflowContext): Promise<PrCardData> {
    let { textFiles, binaryFiles, totalCount } = await runStep(
      'collect-files',
      () => this.collectFiles(ctx),
    );
    let lintedFiles = await runStep('lint', () =>
      this.applyLint(ctx, textFiles),
    );
    let { prCardResult, prCardUrl } = await runStep('create-pr-card', () =>
      this.createPrCard(ctx, lintedFiles, binaryFiles, totalCount),
    );
    await runStep('create-pr-card', () =>
      this.linkPrCardOnWorkflow(ctx, prCardUrl),
    );
    return { prCardResult, prCardUrl, textFiles: lintedFiles, binaryFiles };
  }

  // ── Steps ──

  private async collectFiles(ctx: WorkflowContext): Promise<{
    textFiles: FileContent[];
    binaryFiles: FileContent[];
    totalCount: number;
  }> {
    log.info('pr-listing-create: collecting files', {
      listingId: ctx.listingId,
      realmURL: ctx.realmURL,
    });
    let result = await this.enqueueRunCommand({
      runAs: ctx.runAs,
      realmURL: ctx.realmURL,
      command: COLLECT_SUBMISSION_FILES_COMMAND,
      commandInput: {
        listingId: ctx.listingId,
        listingRealm: ctx.realmURL,
      },
      realms: ctx.realms,
    });
    requireReady(result, 'collect-submission-files');

    // Binaries skip lint and are committed to GitHub as base64 blobs. The
    // collector's isBinary flag says how each file was actually read — a
    // text-extension FileDef (e.g. a generated .js) still carries base64;
    // the extension check is only a fallback for pre-flag collect results.
    let allFiles = extractFileContents(result.cardResultString);
    let isBinaryFile = (f: FileContent) =>
      f.isBinary ?? isBinaryFilename(f.filename);
    let binaryFiles = allFiles.filter((f) => isBinaryFile(f));
    let textFiles = allFiles.filter((f) => !isBinaryFile(f));
    log.info('pr-listing-create: files collected', {
      fileCount: allFiles.length,
      binaryCount: binaryFiles.length,
    });
    return { textFiles, binaryFiles, totalCount: allFiles.length };
  }

  // Lint runs as `lint-source` worker jobs; unfixable errors block the PR.
  // Returns the (possibly autofixed) files that should land on the PrCard.
  private async applyLint(
    ctx: WorkflowContext,
    textFiles: FileContent[],
  ): Promise<FileContent[]> {
    // Drop any prior run's findings as this one starts: every terminal state
    // below writes the findings it produced, so leftovers would contradict it.
    await this.patchWorkflowCard(ctx, {
      attributes: { lintStatus: 'in-progress', ...NO_LINT_FINDINGS },
    });
    log.info('pr-listing-create: linting files', {
      fileCount: textFiles.length,
    });

    let outcome: LintOutcome;
    try {
      outcome = await this.lintSubmissionFiles(textFiles, {
        roomId: ctx.roomId,
        listingId: ctx.listingId,
      });
    } catch (lintError: any) {
      let message = lintError?.message ?? 'lint runner crashed';
      log.error('pr-listing-create: lint runner crashed', { error: message });
      await this.patchWorkflowCard(ctx, {
        attributes: {
          lintStatus: 'failed',
          ...NO_LINT_FINDINGS,
          lintErrors: [message],
        },
      });
      throw new Error(message, { cause: lintError });
    }

    if (!outcome.passed) {
      log[outcome.lintRanOutOfMemory ? 'error' : 'warn'](
        'pr-listing-create: lint found unfixable errors',
        {
          errorCount: outcome.lintErrors.length,
          lintRanOutOfMemory: outcome.lintRanOutOfMemory,
        },
      );
      await this.patchWorkflowCard(ctx, {
        attributes: {
          lintStatus: 'failed',
          lintErrors: outcome.lintErrors,
          lintWarnings: outcome.lintWarnings,
          lintWarningCount: outcome.lintWarningCount,
        },
      });
      // The individual errors are already persisted in lintErrors above;
      // keep the thrown message short so prCreationError doesn't repeat them.
      let message = `Lint failed with ${outcome.lintErrors.length} unfixable error(s)`;
      // An out-of-memory lint thread is a fault in the lint worker, so it is
      // reported. Otherwise the errors are in the user's code, and the
      // submission is rejected.
      if (outcome.lintRanOutOfMemory) {
        throw new Error(message);
      }
      throw new SubmissionRejectedError(message);
    }

    log.info('pr-listing-create: lint passed', {
      fixedFileCount: outcome.fixedFileCount,
    });
    await this.patchWorkflowCard(ctx, {
      attributes: {
        lintStatus: 'passed',
        lintErrors: [],
        lintWarnings: outcome.lintWarnings,
        lintWarningCount: outcome.lintWarningCount,
        lintFixedCount: outcome.fixedFileCount,
      },
    });
    return outcome.fixedFileCount > 0 ? outcome.fixedFiles : textFiles;
  }

  private async createPrCard(
    ctx: WorkflowContext,
    textFiles: FileContent[],
    binaryFiles: FileContent[],
    totalFileCount: number,
  ): Promise<{ prCardResult: RunCommandResponse; prCardUrl: string | null }> {
    // Retry reuses the PrCard linked by the prior attempt; the files pushed
    // to GitHub always come from this run's fresh collection.
    if (ctx.existingPrCardUrl) {
      log.info('pr-listing-retry: reusing existing PrCard', {
        existingPrCardUrl: ctx.existingPrCardUrl,
      });
      return {
        prCardResult: { status: 'ready', cardResultString: null },
        prCardUrl: ctx.existingPrCardUrl,
      };
    }
    let prSummary = buildPrSummary(ctx, totalFileCount);
    let fileManifest = buildFileManifest(textFiles, binaryFiles);
    let prCardResult = await this.enqueueRunCommand({
      runAs: this.submissionBotUserId,
      realmURL: ctx.submissionRealm,
      command: CREATE_PR_CARD_COMMAND,
      commandInput: {
        realm: ctx.submissionRealm,
        branchName: ctx.branchName,
        submittedBy: ctx.runAs,
        prSummary,
        fileManifest,
      },
    });
    if (prCardResult.status !== 'ready') {
      log.error('pr-listing-create: create-pr-card failed', {
        runAs: ctx.runAs,
        submissionBotUserId: this.submissionBotUserId,
        submissionRealm: ctx.submissionRealm,
        branchName: ctx.branchName,
        status: prCardResult.status,
        error: prCardResult.error,
        cardResultString: prCardResult.cardResultString ?? null,
        fileCount: textFiles.length,
        inputPayloadSize: JSON.stringify(fileManifest).length,
      });
      throw new Error(
        prCardResult.error?.trim() ||
          `create-pr-card returned status "${prCardResult.status}"`,
      );
    }
    let prCardUrl = getCardUrl(prCardResult.cardResultString);
    log.info('pr-listing-create: PrCard created', { prCardUrl });
    return { prCardResult, prCardUrl };
  }

  private async pushToGitHub(
    ctx: WorkflowContext,
    prCardData: PrCardData,
  ): Promise<void> {
    await this.createListingPRHandler.ensureCreateListingBranch(
      ctx.syntheticCreateEvent,
    );
    await this.createListingPRHandler.addContentsToCommit(
      ctx.syntheticCreateEvent,
      ctx.runAs,
      prCardData.textFiles.map((f) => ({
        path: f.filename,
        content: f.contents,
      })),
      prCardData.binaryFiles.map((f) => ({
        path: f.filename,
        content: f.contents,
      })),
    );
    let prResult = await this.createListingPRHandler.openCreateListingPR(
      ctx.syntheticCreateEvent,
      ctx.runAs,
      prCardData.textFiles.length + prCardData.binaryFiles.length,
      ctx.workflowCardUrl,
    );
    log.info('pr-listing-create: PR created', {
      prNumber: prResult?.prNumber,
      prUrl: prResult?.prUrl,
    });
  }

  private async linkPrCardOnWorkflow(
    ctx: WorkflowContext,
    prCardUrl: string | null,
  ): Promise<void> {
    if (!ctx.workflowCardUrl || !prCardUrl) return;
    let isNewPrCard = prCardUrl !== ctx.existingPrCardUrl;
    if (isNewPrCard) {
      // The link patch runs as the submitter and loads the PR card, which
      // reads as a 404 to anyone but its writer until its first index pass
      // ends. The bot wrote it, so the bot's read waits for that pass.
      await this.withRetries(() =>
        this.fetchCardDocument({
          cardId: prCardUrl,
          runAs: this.submissionBotUserId,
          realmURL: ctx.submissionRealm,
        }),
      );
    }
    await this.patchWorkflowCard(ctx, {
      relationships: {
        prCard: { links: { self: prCardUrl } },
      },
    });
    if (isNewPrCard) {
      await this.confirmPrCardLinked(ctx, ctx.workflowCardUrl, prCardUrl);
    }
  }

  // A patch job reports ready before its save lands, and a link whose target
  // failed to load is saved as null, so the link is read back.
  private async confirmPrCardLinked(
    ctx: WorkflowContext,
    workflowCardUrl: string,
    prCardUrl: string,
  ): Promise<void> {
    await this.withRetries(async () => {
      let doc = await this.fetchCardDocument({
        cardId: workflowCardUrl,
        runAs: ctx.runAs,
        realmURL: ctx.workflowCardRealm,
      });
      let self = optionalString(doc?.data?.relationships?.prCard?.links?.self);
      let linked = self
        ? resolveRRIReference(self, workflowCardUrl as RealmResourceIdentifier)
        : undefined;
      if (!linked || !sameCardId(linked, prCardUrl)) {
        throw new Error(
          `the workflow card's PR card link did not save (expected ${prCardUrl})`,
        );
      }
    });
  }

  private async withRetries<T>(fn: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < LINK_CHECK_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, this.linkCheckDelayMs));
      }
      try {
        return await fn();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  // Retry reuses a card still carrying the previous attempt's failure and lint
  // findings; clear them up front so an active attempt, or one that fails
  // before it lints, doesn't display them. Cosmetic only — a patch failure must
  // not abort the retry.
  private async clearStaleWorkflowError(ctx: WorkflowContext): Promise<void> {
    try {
      await this.patchWorkflowCard(ctx, {
        attributes: {
          prCreationError: null,
          failedStep: null,
          lintStatus: 'pending',
          ...NO_LINT_FINDINGS,
        },
      });
    } catch (patchError: any) {
      log.warn('pr-listing-retry: failed to clear stale workflow error', {
        patchError: patchError?.message ?? patchError,
      });
    }
  }

  private async clearWorkflowError(
    ctx: WorkflowContext,
    prCardUrl: string | null,
  ): Promise<void> {
    if (!ctx.workflowCardUrl) return;
    let patch: Record<string, unknown> = {
      attributes: { prCreationError: null, failedStep: null },
    };
    // Re-assert prCard so a stale fetch can't drop the link.
    if (prCardUrl) {
      patch.relationships = { prCard: { links: { self: prCardUrl } } };
    }
    await this.patchWorkflowCard(ctx, patch);
  }

  private async recordWorkflowFailure(
    ctx: WorkflowContext,
    err: unknown,
  ): Promise<void> {
    if (!ctx.workflowCardUrl) return;
    let failedStep = err instanceof StepError ? err.step : null;
    let message = err instanceof Error ? err.message : String(err);
    try {
      await this.patchWorkflowCard(ctx, {
        attributes: {
          prCreationError: `PR creation failed: ${message}`,
          failedStep,
        },
      });
    } catch (patchError: any) {
      log.error(
        'pr-listing-create: failed to patch workflow card after PR creation failure',
        {
          patchError: patchError?.message ?? patchError,
          failedStep,
        },
      );
    }
  }

  private async recordRetryContextFailure(
    runAs: string,
    eventContent: BotTriggerEventContent,
    err: unknown,
  ): Promise<void> {
    let input = eventContent.input as Record<string, unknown> | null;
    let workflowCardUrl =
      typeof input?.workflowCardUrl === 'string' && input.workflowCardUrl.trim()
        ? input.workflowCardUrl.trim()
        : null;
    if (!workflowCardUrl) return;
    let workflowCardRealm =
      (typeof input?.workflowCardRealm === 'string' &&
      input.workflowCardRealm.trim()
        ? input.workflowCardRealm.trim()
        : null) ?? (eventContent.realm as string);
    let message = err instanceof Error ? err.message : String(err);
    try {
      let result = await this.enqueueRunCommand({
        runAs,
        realmURL: workflowCardRealm,
        command: PATCH_CARD_INSTANCE_COMMAND,
        commandInput: {
          cardId: workflowCardUrl,
          patch: {
            attributes: {
              prCreationError: `PR retry failed: ${message}`,
            },
          },
        },
      });
      requireReady(result, 'patch-card-instance (retry pre-context failure)');
    } catch (patchError: any) {
      log.error(
        'pr-listing-retry: failed to patch workflow card after retry context build failed',
        { patchError: patchError?.message ?? patchError },
      );
    }
  }

  // ── Realm helpers ──

  private async patchWorkflowCard(
    ctx: WorkflowContext,
    patch: Record<string, unknown>,
  ): Promise<void> {
    if (!ctx.workflowCardUrl) return;
    let result = await this.enqueueRunCommand({
      runAs: ctx.runAs,
      realmURL: ctx.workflowCardRealm,
      command: PATCH_CARD_INSTANCE_COMMAND,
      commandInput: { cardId: ctx.workflowCardUrl, patch },
    });
    requireReady(result, 'patch-card-instance (workflow card)');
  }

  private async fetchCardDocument(opts: {
    cardId: string;
    runAs: string;
    realmURL: string;
  }): Promise<any> {
    let result = await this.enqueueRunCommand({
      runAs: opts.runAs,
      realmURL: opts.realmURL,
      command: FETCH_CARD_JSON_COMMAND,
      commandInput: { cardIdentifier: opts.cardId },
    });
    requireReady(result, 'fetch-card-json');
    return extractFetchedDocument(result.cardResultString);
  }
}

// ── Module helpers ──

async function runStep<T>(step: FailedStep, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw err instanceof StepError ? err : new StepError(step, err);
  }
}

function requireString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`pr-listing trigger missing required field: ${fieldName}`);
  }
  return value.trim();
}

// A card id in either RRI form. A relative or malformed id is refused here, so
// a retry fails while its context is built instead of in a later step.
function requireCardId(
  value: unknown,
  fieldName: string,
): RealmResourceIdentifier {
  let id = requireString(value, fieldName);
  if (!isPrefixForm(id) && !URL.canParse(id)) {
    throw new Error(
      `pr-listing trigger field ${fieldName} is not an absolute card id: ${id}`,
    );
  }
  return id as RealmResourceIdentifier;
}

function sameCardId(a: string, b: string): boolean {
  let strip = (id: string) => id.replace(/\.json$/, '');
  return strip(a) === strip(b);
}

// The branch name is also the folder the submission's files land in, and the
// caller supplies it, so it has to be one `toBranchName` could have made.
function requireSubmissionBranchName(branchName: string): string {
  if (!isSubmissionBranchName(branchName)) {
    throw new Error(`'${branchName}' is not a submission branch name`);
  }
  return branchName;
}

// A list of strings, or null for anything else: the realms a trigger names
// are each held to the submitter's own permissions, so a malformed list only
// names fewer.
function optionalStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  let strings = value.filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );
  return strings.length ? strings : null;
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requireReady(
  result: RunCommandResponse,
  label: string,
): asserts result is RunCommandResponse & { status: 'ready' } {
  if (result.status !== 'ready') {
    throw new Error(
      result.error?.trim() || `${label} returned status "${result.status}"`,
    );
  }
}

// Inverse of `Submit ${listingName}` from create-submission-workflow.ts;
// used to recover listingName on retry. Returns null for unrecognised
// shapes so we don't end up emitting "Add Submit X listing".
function stripSubmitPrefix(title: string | null): string | null {
  if (!title) return null;
  let prefix = 'Submit ';
  if (!title.startsWith(prefix)) return null;
  let rest = title.slice(prefix.length).trim();
  return rest || null;
}

function buildPrSummary(ctx: WorkflowContext, fileCount: number): string {
  return [
    '## Summary',
    ...(ctx.listingSummary ? [ctx.listingSummary, '', '---'] : []),
    `- Listing Name: ${ctx.listingName ?? 'Untitled'}`,
    `- Room ID: \`${ctx.roomId}\``,
    `- User ID: \`${ctx.runAs}\``,
    `- Number of Files: ${fileCount}`,
    ...(ctx.workflowCardUrl
      ? [`- Workflow Card: [${ctx.workflowCardUrl}](${ctx.workflowCardUrl})`]
      : []),
  ].join('\n');
}

function getCardUrl(cardResultString?: string | null): string | null {
  if (!cardResultString || !cardResultString.trim()) {
    return null;
  }
  try {
    let parsed = JSON.parse(cardResultString);
    let id = parsed?.data?.id;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

// Unwrap the inner JSON-API document from a fetch-card-json result.
function extractFetchedDocument(cardResultString?: string | null): any | null {
  if (!cardResultString || !cardResultString.trim()) {
    return null;
  }
  try {
    let parsed = JSON.parse(cardResultString);
    return parsed?.data?.attributes?.document ?? null;
  } catch {
    return null;
  }
}

function buildFileManifest(
  textFiles: FileContent[],
  binaryFiles: FileContent[],
): { filename: string; size: number; kind: 'text' | 'binary' }[] {
  return [
    ...textFiles.map((f) => ({
      filename: f.filename,
      size: Buffer.byteLength(f.contents, 'utf8'),
      kind: 'text' as const,
    })),
    ...binaryFiles.map((f) => ({
      filename: f.filename,
      size: base64DecodedLength(f.contents),
      kind: 'binary' as const,
    })),
  ];
}

function base64DecodedLength(base64: string): number {
  let length = base64.length;
  if (length === 0) return 0;
  let padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((length * 3) / 4) - padding;
}

function extractFileContents(cardResultString?: string | null): FileContent[] {
  if (!cardResultString || !cardResultString.trim()) {
    return [];
  }
  try {
    let parsed = JSON.parse(cardResultString);
    let items = parsed?.data?.attributes?.allFileContents;
    if (!Array.isArray(items)) {
      return [];
    }
    return items
      .filter(
        (item: any) =>
          item &&
          typeof item.filename === 'string' &&
          typeof item.contents === 'string',
      )
      .map((item: any) => ({
        filename: item.filename,
        contents: item.contents,
        ...(typeof item.isBinary === 'boolean'
          ? { isBinary: item.isBinary }
          : {}),
      }));
  } catch {
    return [];
  }
}
