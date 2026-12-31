import type { Command } from 'commander';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import {
  fetchSettledPublishabilityReport,
  publishRealm as publishRealmOperation,
  PublishedCopyEditedError,
  type PublishProgress,
  type PublishRealmOutput,
  RealmOperationError,
  waitForReady,
} from '@cardstack/runtime-common/realm-operations';
import type {
  PublishabilityViolation,
  PublishabilityWarningType,
} from '@cardstack/runtime-common/publishability';
import { buildCliRealmClient } from '../../lib/realm-client.ts';
import {
  getProfileManager,
  type ProfileManager,
} from '../../lib/profile-manager.ts';
import {
  deriveOwnerUserId,
  resolveMatrixServerName,
  deriveRealmServerUrl,
} from '../../lib/seed-auth.ts';
import { prompt, resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { HOST_URLS_REPLACE_PUBLISH, unpublishRealm } from './unpublish.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { createPublishProgressReporter } from '../../lib/publish-progress-reporter.ts';
import {
  FG_CYAN,
  FG_GREEN,
  FG_RED,
  FG_YELLOW,
  RESET,
} from '../../lib/colors.ts';

const DEFAULT_TIMEOUT_MS = 300_000;

export interface PublishOptions {
  /** Wait for the published realm to pass readiness check (default: true). */
  waitForReady?: boolean;
  /**
   * Total time the readiness wait may take, in milliseconds (default: an
   * hour). Either way the wait gives up after 300_000ms without progress.
   */
  timeoutMs?: number;
  /**
   * When the server returns 400/409 (e.g. an existing publication conflicts),
   * unpublish the target URL first and retry once. Default: true.
   */
  republish?: boolean;
  /**
   * Skip the publishability gate (private-dependency / error-document check).
   * Default: false — the gate runs and blocks publishing on violations.
   */
  force?: boolean;
  /**
   * Replace edits made to the published copy since it was last published.
   * Default: false — a publish that would replace them asks
   * `confirmOverwriteEdits`, and is refused with `PublishedCopyEditedError`
   * when that is absent or declines.
   */
  overwriteEdits?: boolean;
  confirmOverwriteEdits?: (error: PublishedCopyEditedError) => Promise<boolean>;
  profileManager?: ProfileManager;
  /**
   * Called with each fresh indexing/prerendering reading while waiting for
   * readiness. Defaults to a terminal renderer writing to stderr — an
   * in-place line when stderr is a TTY, throttled lines otherwise. Pass a
   * no-op to suppress it.
   */
  onProgress?: (progress: PublishProgress) => void;
  /** Seed-mode admin auth — mints a realm-server token for `asUser`. */
  realmSecretSeed?: string;
  /**
   * Matrix id for the seed-minted server token, a user who administers the
   * source realm. Defaults to the user the source realm URL's path names, on
   * the paired Matrix server (`@<user>:<matrix server name>`).
   */
  asUser?: string;
  /**
   * The name of the Matrix server paired with the realm server, for seed
   * mode. Read from `MATRIX_SERVER_NAME` when absent.
   */
  matrixServerName?: string;
}

export interface PublishRealmResult {
  publishedRealmURL: string;
  publishedRealmId: string;
  lastPublishedAt: string;
  status: string;
}

/**
 * Publish a source realm to a published-realm URL.
 *
 * Before publishing, runs the publishability gate (private-dependency /
 * error-document check) and refuses to publish on violations unless `force`
 * is set. Then speaks the contract documented at
 * `packages/realm-server/handlers/handle-publish-realm.ts`: the server
 * accepts the publish, returns `202 Accepted` with `status: "pending"`,
 * and the client polls `/<publishedRealmURL>/_readiness-check` until
 * the realm is mounted and indexed. 200/201 are accepted too so this
 * function survives any future move back to a synchronous handler.
 */
export async function publishRealm(
  sourceRealmURL: string,
  publishedRealmURL: string,
  options: PublishOptions = {},
): Promise<PublishRealmResult> {
  let normalizedSource = ensureTrailingSlash(sourceRealmURL);
  let normalizedPublished = ensureTrailingSlash(publishedRealmURL);

  // Seed mode mints a realm-server token for `asUser`, who defaults to the
  // user derived from the source realm URL. `pm` stays defined for the
  // profile path (and threads into the conflict-retry unpublish below).
  let realmServerURL = deriveRealmServerUrl(normalizedSource);
  let asUser =
    options.asUser ??
    (options.realmSecretSeed
      ? deriveOwnerUserId(
          normalizedSource,
          resolveMatrixServerName(options.matrixServerName),
        )
      : undefined);
  let pm = options.realmSecretSeed
    ? undefined
    : (options.profileManager ?? getProfileManager());
  let client = options.realmSecretSeed
    ? buildCliRealmClient({
        realmSecretSeed: options.realmSecretSeed,
        realmServerURL,
        asUser: asUser!,
        matrixServerName: options.matrixServerName,
      })
    : buildCliRealmClient(pm!);

  // Pre-publish gate: refuse to publish a realm with private-dependency or
  // error-document violations (which would break the published site) unless
  // the caller forces it. A realm still indexing, such as one just pushed to,
  // is waited for within the same time budget as the readiness wait.
  if (!options.force) {
    let report = await fetchSettledPublishabilityReport(client, {
      realmURL: normalizedSource,
      timeoutMs: Math.min(
        DEFAULT_TIMEOUT_MS,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      ),
    });
    if (!report.publishable) {
      throw new Error(
        describeViolations(report.violations, report.warningTypes),
      );
    }
  }

  let publish = (refuseIfEdited: boolean) =>
    publishRealmOperation(client, {
      sourceRealmURL: normalizedSource,
      publishedRealmURL: normalizedPublished,
      refuseIfEdited,
    });
  let output: PublishRealmOutput;
  try {
    try {
      output = await publish(!options.overwriteEdits);
    } catch (err) {
      if (
        !(err instanceof PublishedCopyEditedError) ||
        !(await options.confirmOverwriteEdits?.(err))
      ) {
        throw err;
      }
      output = await publish(false);
    }
  } catch (err) {
    // The server returns 409 when an existing publication conflicts; unpublish
    // the target and retry once before giving up. A copy with edits is a 409
    // too, but unpublishing it would delete them. Any other refusal is about
    // the request, which removing the copy doesn't change, so the copy stays.
    if (
      err instanceof RealmOperationError &&
      !(err instanceof PublishedCopyEditedError) &&
      err.status === 409 &&
      options.republish !== false
    ) {
      // Progress, not payload: route to stderr via cliLog.info so it never
      // corrupts stdout when the caller passed --json (stdout is JSON-only).
      cliLog.info(
        `Publish returned ${err.status} (${(err.body ?? '').slice(0, 200)}). Unpublishing and retrying.`,
      );
      let unpublishResult = await unpublishRealm(normalizedPublished, {
        profileManager: pm,
        tolerateMissing: true,
        realmSecretSeed: options.realmSecretSeed,
        realmServerURL,
        asUser,
        matrixServerName: options.matrixServerName,
      });
      if (!unpublishResult.unpublished && !unpublishResult.notFound) {
        throw new Error(
          `Conflict on publish; unpublish-then-retry also failed: ${
            unpublishResult.error ?? 'unknown'
          }`,
          { cause: err },
        );
      }
      output = await publishRealmOperation(client, {
        sourceRealmURL: normalizedSource,
        publishedRealmURL: normalizedPublished,
      });
    } else {
      throw err;
    }
  }

  let result: PublishRealmResult = {
    publishedRealmURL: output.publishedRealmURL,
    publishedRealmId: output.publishedRealmId,
    lastPublishedAt: output.lastPublishedAt,
    status: output.status,
  };

  if (options.waitForReady !== false) {
    // Indexing and prerendering a large realm take minutes; report progress so
    // the wait is legible rather than an unexplained pause.
    let reporter = createPublishProgressReporter();
    try {
      await waitForReady(client, {
        publishedRealmURL: result.publishedRealmURL,
        timeoutMs: Math.min(
          DEFAULT_TIMEOUT_MS,
          options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ),
        maxWaitMs: options.timeoutMs,
        // A published realm's rendered HTML is its deliverable, so wait until it
        // is live (not just indexed) before reporting the publish complete.
        awaitPrerenderHtml: true,
        onProgress: options.onProgress ?? reporter.onProgress,
      });
    } finally {
      reporter.finish();
    }
  }

  return result;
}

export interface PublishCliOptions {
  // Commander exposes `--no-wait` / `--no-republish` on the positive
  // keys (`wait` / `republish`), defaulting to `true` and flipping to
  // `false` when the negated flag is passed.
  wait?: boolean;
  timeout?: number;
  republish?: boolean;
  force?: boolean;
  overwriteEdits?: boolean;
  json?: boolean;
  realmSecretSeed?: boolean;
  asUser?: string;
}

export function publishCliOptsToOptions(
  opts: PublishCliOptions,
): PublishOptions {
  return {
    waitForReady: opts.wait !== false,
    timeoutMs: opts.timeout,
    republish: opts.republish !== false,
    force: opts.force === true,
    overwriteEdits: opts.overwriteEdits === true,
  };
}

// How the command confirms replacing a published copy's edits: a terminal is
// asked, and anything else is refused with a pointer to `--overwrite-edits`,
// which skips the question. Everything goes to stderr, so `--json` output
// stays JSON.
export function confirmOverwriteEditsFor({
  print = (line) => process.stderr.write(`${line}\n`),
  isTTY = Boolean(process.stdin.isTTY),
  ask = (question) => prompt(question, { output: process.stderr }),
}: {
  print?: (line: string) => void;
  isTTY?: boolean;
  ask?: (question: string) => Promise<string>;
} = {}): NonNullable<PublishOptions['confirmOverwriteEdits']> {
  return async (error) => {
    print(`${FG_YELLOW}${error.message}.${RESET}`);
    if (!isTTY) {
      print(
        'Not published: stdin is not a TTY. Pass --overwrite-edits to replace the edits.',
      );
      return false;
    }
    return /^y(es)?$/i.test(
      (await ask('Publish and replace the edits? [y/N] ')).trim(),
    );
  };
}

export function registerPublishCommand(realm: Command): void {
  realm
    .command('publish')
    .description(
      'Publish a source realm to a published-realm URL: runs the publishability gate (use --force to skip), then polls readiness until ready',
    )
    .argument('<source-realm-url>', 'URL of the source realm to publish')
    .argument(
      '<published-realm-url>',
      'Public-facing URL the published copy will serve at',
    )
    .option('--no-wait', 'Return as soon as the server accepts the publish')
    .option(
      '--timeout <ms>',
      `Total time to wait for readiness, in milliseconds (default: an hour). Gives up sooner after ${DEFAULT_TIMEOUT_MS} without progress`,
      parseTimeoutOption,
    )
    .option(
      '--no-republish',
      'Do not auto-unpublish + retry when the server returns 400/409',
    )
    .option(
      '--force',
      'Publish even if the realm has publishability violations (skips the gate)',
    )
    .option(
      '--overwrite-edits',
      'Replace edits made to the published copy since it was last published, without asking',
    )
    .option(
      '--realm-secret-seed',
      'Administrative auth: prompt for a realm secret seed and mint a JWT for --as-user locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)',
    )
    .option(
      '--as-user <matrix-id>',
      'Matrix id of a source-realm administrator to authorize as in seed mode (defaults to the user derived from the source realm URL)',
    )
    .option('--json', 'Output the result as JSON')
    .addHelpText('after', `\n${HOST_URLS_REPLACE_PUBLISH}`)
    .action(
      async (
        sourceRealmURL: string,
        publishedRealmURL: string,
        opts: PublishCliOptions,
      ) => {
        try {
          let realmSecretSeed = await resolveRealmSecretSeed(
            opts.realmSecretSeed === true,
          );
          let result = await publishRealm(sourceRealmURL, publishedRealmURL, {
            ...publishCliOptsToOptions(opts),
            confirmOverwriteEdits: confirmOverwriteEditsFor(),
            realmSecretSeed,
            asUser: opts.asUser,
          });
          if (opts.json) {
            cliLog.output(JSON.stringify(result, null, 2));
          } else {
            console.log(
              `${FG_GREEN}Published:${RESET} ${FG_CYAN}${result.publishedRealmURL}${RESET}`,
            );
          }
        } catch (err) {
          let message = err instanceof Error ? err.message : String(err);
          if (opts.json) {
            cliLog.output(JSON.stringify({ error: message }, null, 2));
          } else {
            console.error(`${FG_RED}Error:${RESET} ${message}`);
            // Node's fetch surfaces the actual transport error (ECONNRESET,
            // TLS failure, undici socket error, etc.) on `error.cause`. Print
            // it so opaque "fetch failed" messages don't strand the caller.
            // `!= null` rather than a truthy check so we don't drop
            // falsy-but-defined causes (`''`, `0`, `false`, `NaN`).
            if (err instanceof Error && err.cause != null) {
              console.error(`${FG_RED}Caused by:${RESET}`, err.cause);
            }
          }
          process.exit(1);
        }
      },
    );
}

// Summarizes publishability violations into a single actionable error message.
// Mirrors the host PublishRealmCommand's gate messaging.
export function describeViolations(
  violations: PublishabilityViolation[],
  warningTypes: PublishabilityWarningType[] = [],
): string {
  if (violations.length === 0 && warningTypes.includes('index-pending')) {
    return `The realm was still indexing when the wait timed out, so whether it can be published isn't known yet. Try again once indexing finishes.`;
  }
  let privateCount = violations.filter(
    (v) => v.kind === 'private-dependency',
  ).length;
  let errorCount = violations.filter((v) => v.kind === 'error-document').length;

  let parts: string[] = [];
  if (privateCount) {
    parts.push(`${privateCount} private-dependency violation(s)`);
  }
  if (errorCount) {
    parts.push(`${errorCount} error-document violation(s)`);
  }
  let summary = parts.length
    ? parts.join(', ')
    : `${violations.length} violation(s)`;

  let resources = violations
    .map((v) => v.resource)
    .filter(Boolean)
    .slice(0, 5)
    .join(', ');

  return `Realm is not publishable (${summary}). Resolve them or pass --force to override.${
    resources ? ` Affected: ${resources}` : ''
  }`;
}

function parseTimeoutOption(value: string): number {
  let n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 0 || String(n) !== value.trim()) {
    throw new Error('--timeout must be a non-negative integer (milliseconds).');
  }
  return n;
}
