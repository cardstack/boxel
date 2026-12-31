import { deleteFile, type DeleteResult } from '../commands/file/delete.ts';
import { read as fileRead, type ReadResult } from '../commands/file/read.ts';
import {
  lint as coreLint,
  type LintResult,
  type LintMessage,
} from '../commands/file/lint.ts';
import {
  listFiles as coreListFiles,
  type ListFilesResult,
} from '../commands/file/list.ts';
import {
  search as fileSearch,
  type SearchResult,
  type SearchCommandOptions,
} from '../commands/search.ts';
import {
  readTranspiledModule,
  type ReadTranspiledResult,
} from '../commands/read-transpiled.ts';
import {
  touchFiles as coreTouchFiles,
  type TouchResult,
  type TouchCommandOptions,
} from '../commands/file/touch.ts';
import {
  write as coreWrite,
  type WriteResult,
} from '../commands/file/write.ts';
import {
  cancelIndexing as coreCancelIndexing,
  type CancelIndexingResult,
} from '../commands/realm/cancel-indexing.ts';
import { createRealm as coreCreateRealm } from '../commands/realm/create.ts';
import { pull as realmPull } from '../commands/realm/pull.ts';
import { sync as realmSync, type SyncResult } from '../commands/realm/sync.ts';
import {
  indexingErrors as coreIndexingErrors,
  type IndexingErrorsResult,
  type IndexingErrorsDocument,
  type IndexingErrorsEntry,
  type IndexingErrorEntry,
  type BrokenLinkEntry,
  type BrokenLinkLike,
  type WriteReportLike,
  type WriteOutcomeLike,
} from '../commands/realm/indexing-errors.ts';
import { waitForReady as coreWaitForReady } from '../commands/realm/wait-for-ready.ts';
import { getProfileManager, type ProfileManager } from './profile-manager.ts';
import { endDroppedSignIns, signInEnders } from '../commands/profile.ts';
import { resolveRealmNetwork } from './resolve-realm-identifier.ts';
import { describeFetchError } from './describe-fetch-error.ts';
import { describeInsufficientScope } from './oauth-refusals.ts';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';
import type { RealmIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import {
  dryRunRealmRevert,
  findRealmRevision,
  readRealmHistory,
  revertRealmPath,
  type RevertAnswer,
  type RevertPlanAnswer,
  type AtRevisionAnswer,
  type HistoryAnswer,
  type HistoryCallResult,
  type ReadHistoryOptions,
} from './realm-history.ts';
import { readAtRevision as coreReadAtRevision } from '../commands/realm/show.ts';

export type {
  RevertAnswer,
  RevertPlanAnswer,
  AtRevisionAnswer,
  HistoryAnswer,
  HistoryCallResult,
  ReadHistoryOptions,
  ReadResult,
  ListFilesResult,
  ReadTranspiledResult,
  SyncResult,
  SearchResult,
  SearchCommandOptions,
  TouchResult,
};

const MIME = {
  CardSource: 'application/vnd.card+source',
  CardJson: 'application/vnd.card+json',
  JSON: 'application/json',
  JSONAPI: 'application/vnd.api+json',
} as const;

export interface CreateRealmOptions {
  /** URL slug for the realm (lowercase, numbers, hyphens). */
  realmName: string;
  /** Human-readable display name. */
  displayName: string;
  backgroundURL?: string;
  iconURL?: string;
  /** Wait for the realm to pass its readiness check (default: true). */
  waitForReady?: boolean;
}

export interface CreateRealmResult {
  realmUrl: string;
  created: boolean;
}

export interface PullOptions {
  /** Delete local files that don't exist in the realm (default: false). */
  delete?: boolean;
  /** Report what the pull would do without writing anything. */
  dryRun?: boolean;
  /**
   * Keep local files that changed since the last sync and pull the rest.
   * Without this or `preferRemote`, a pull refuses when any local file it
   * would overwrite changed since the last sync.
   */
  preferLocal?: boolean;
  /** Overwrite local files that changed since the last sync. */
  preferRemote?: boolean;
  /**
   * Mirror the realm's `skills/` directory into the surrounding checkout's
   * `.claude/skills/` so realm-authored skills are available to Claude Code
   * (default: true; `BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1` also disables it).
   */
  claudeSkills?: boolean;
}

export interface PullResult {
  /** Relative file paths that were downloaded. */
  files: string[];
  error?: string;
}

export interface SyncOptions {
  /** Resolve conflicts by keeping the local version. */
  preferLocal?: boolean;
  /** Resolve conflicts by keeping the remote version. */
  preferRemote?: boolean;
  /** Resolve conflicts by keeping the newest version. */
  preferNewest?: boolean;
  /** Propagate deletions in both directions. */
  delete?: boolean;
  /** Preview without making changes. */
  dryRun?: boolean;
  /**
   * Mirror the realm's `skills/` directory into the surrounding checkout's
   * `.claude/skills/` so realm-authored skills are available to Claude Code
   * (default: true; `BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1` also disables it).
   */
  claudeSkills?: boolean;
  /**
   * Block on the realm-server until uploaded cards have been indexed,
   * not just durably written. Appends `?waitForIndex=true` to the
   * `_atomic` POST. Trades upload latency for read-after-write
   * consistency — useful when the next step queries the realm's index
   * (search / list) and can't tolerate the indexer lag introduced by
   * CS-11003 PR 2's deferred `+source` POST. Off by default; flip on
   * for hand-off boundaries like the factory's post-seed sync.
   */
  waitForIndex?: boolean;
}

export type { DeleteResult };
export type { WriteResult };

export interface RunCommandResult {
  status: 'ready' | 'error' | 'unusable';
  /** Serialized command result (JSON string), or null. */
  result?: string | null;
  error?: string | null;
}

export type { LintMessage, LintResult };

export interface WaitForReadyResult {
  ready: boolean;
  error?: string;
}

export interface WaitForFileOptions {
  timeoutMs?: number;
  pollMs?: number;
}

export interface AtomicResult {
  ok: boolean;
  response?: unknown;
  error?: string;
}

export type { CancelIndexingResult };
export type {
  IndexingErrorsResult,
  IndexingErrorsDocument,
  IndexingErrorsEntry,
  IndexingErrorEntry,
  BrokenLinkEntry,
  BrokenLinkLike,
  WriteReportLike,
  WriteOutcomeLike,
};

export class BoxelCLIClient {
  private pm: ProfileManager;

  constructor(pm?: ProfileManager) {
    this.pm = pm ?? getProfileManager();
  }

  /**
   * Ensure a boxel profile exists, migrating from env vars if needed.
   * Call once at process startup (e.g. factory entrypoint) before any
   * BoxelCLIClient operations.
   */
  static async ensureProfile(opts?: {
    realmServerUrl?: string;
  }): Promise<void> {
    if (opts?.realmServerUrl && !process.env.REALM_SERVER_URL) {
      process.env.REALM_SERVER_URL = opts.realmServerUrl;
    }
    let pm = getProfileManager();
    let result = await pm.migrateFromEnv();
    if (result?.profileId) {
      // The profile it saved over may have held an OAuth connection or a
      // Matrix token, which the profiles file no longer names: end them.
      await endDroppedSignIns(
        result.replaced,
        pm.getProfile(result.profileId),
        signInEnders(),
      );
      pm.switchProfile(result.profileId);
    }
  }

  /**
   * Returns the active profile's identifying info, or null if no profile
   * is active. Intended for callers that need to validate profile state.
   */
  getActiveProfile(): { matrixId: string; realmServerUrl: string } | null {
    let active = this.pm.getActiveProfile();
    if (!active) return null;
    return {
      matrixId: active.id,
      realmServerUrl: active.profile.realmServerUrl,
    };
  }

  /**
   * The prefix map of the active profile's realm server: each registered
   * `@cardstack/<realm>/` prefix and the URL that realm is served at, read
   * off the network built from the server's `/_prefix-realms`. Throws when
   * there is no realm server to ask or its map cannot be read.
   */
  async prefixRealmURLs(): Promise<Record<string, string>> {
    let resolved = await resolveRealmNetwork({ profileManager: this.pm });
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }
    return resolved.network.prefixRealmURLs();
  }

  /**
   * Read a file from a realm. Always returns raw text content.
   * Callers should parse the content themselves if needed (e.g. JSON).
   *
   * Delegates to the standalone `read()` in `commands/file/read.ts`
   * so the CLI and programmatic API share one implementation.
   */
  async read(realmUrl: string, path: string): Promise<ReadResult> {
    return fileRead(realmUrl, path, { profileManager: this.pm });
  }

  /**
   * Fetch the TRANSPILED JavaScript output for a realm module. Thin
   * wrapper around the `read-transpiled` CLI command — delegates to
   * `readTranspiledModule()` in `commands/read-transpiled.ts` so the
   * CLI and programmatic API share one implementation.
   */
  async readTranspiled(
    realmUrl: string,
    path: string,
  ): Promise<ReadTranspiledResult> {
    return readTranspiledModule(realmUrl, path, { profileManager: this.pm });
  }

  /**
   * Write a file to a realm. Content is sent as-is with card+source MIME type.
   * Path should include the file extension.
   *
   * Delegates to `write()` in `commands/file/write.ts` so the CLI and
   * programmatic API share one implementation.
   */
  async write(
    realmUrl: string,
    path: string,
    content: string,
  ): Promise<WriteResult> {
    return coreWrite(realmUrl, path, content, { profileManager: this.pm });
  }

  /**
   * Delete a file from a realm. Delegates to the standalone
   * `deleteFile()` command in `commands/file/delete.ts` so the CLI
   * and programmatic API share one implementation.
   */
  async delete(realmUrl: string, path: string): Promise<DeleteResult> {
    return deleteFile(realmUrl, path, {
      profileManager: this.pm,
    });
  }

  /**
   * Touch one or more files in a realm to force re-indexing. Delegates to
   * `touchFiles()` in `commands/file/touch.ts`.
   */
  async touch(
    realmUrl: string,
    paths: string[],
    options?: Pick<TouchCommandOptions, 'all' | 'dryRun'>,
  ): Promise<TouchResult> {
    return coreTouchFiles(realmUrl, paths, {
      ...options,
      profileManager: this.pm,
    });
  }

  /**
   * Federated search across one or more realms via `_federated-search`.
   * Delegates to the standalone `search()` in `commands/search.ts`, which
   * returns the `item` serializations (the `card`/`file-meta` resources).
   */
  async search(
    realmUrls: string | string[],
    query: Record<string, unknown>,
  ): Promise<SearchResult> {
    return fileSearch(realmUrls, query, { profileManager: this.pm });
  }

  /**
   * List all file paths in a realm via the `_mtimes` endpoint.
   * Returns relative paths (e.g., `hello.gts`, `Cards/my-card.json`).
   */
  async listFiles(realmUrl: string): Promise<ListFilesResult> {
    return coreListFiles(realmUrl, { profileManager: this.pm });
  }

  /**
   * Execute a Boxel host command on the realm server via the `_run-command`
   * endpoint, with the profile's realm-server token: a session on a profile
   * signed in with Matrix, the access token on one signed in with OAuth.
   * The command's tab holds a session for `realmUrl` and for each realm in
   * `options.realms`, and for no other realm the user can reach.
   */
  async runCommand(
    realmServerUrl: string,
    realmUrl: string,
    command: string,
    commandInput?: Record<string, unknown>,
    options?: {
      // Realms besides `realmUrl` the command holds a session for, each held
      // to the profile user's permissions there.
      realms?: string[];
    },
  ): Promise<RunCommandResult> {
    let url = `${ensureTrailingSlash(realmServerUrl)}_run-command`;
    let realms = options?.realms ?? [];
    let body = {
      data: {
        type: 'run-command',
        attributes: {
          realmURL: realmUrl,
          command,
          commandInput: commandInput ?? null,
          ...(realms.length > 0 ? { realms } : {}),
        },
      },
    };

    let response: Response;
    try {
      response = await this.pm.authedRealmServerFetch(url, {
        method: 'POST',
        headers: {
          Accept: MIME.JSONAPI,
          'Content-Type': MIME.JSONAPI,
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return {
        status: 'error',
        error: `run-command fetch failed: ${describeFetchError(err)}`,
      };
    }

    if (!response.ok) {
      let insufficientScope = describeInsufficientScope(
        response,
        'Running a command',
        this.pm.signInAgainCommand(),
        this.pm.oauthScope(),
      );
      if (insufficientScope) {
        return { status: 'error', error: insufficientScope };
      }
      return {
        status: 'error',
        error: `run-command HTTP ${response.status}: ${await response.text().catch(() => '(no body)')}`,
      };
    }

    let json = (await response.json()) as {
      data?: {
        attributes?: {
          status?: string;
          cardResultString?: string | null;
          error?: string | null;
        };
      };
    };
    let attrs = json.data?.attributes;
    return {
      status: (attrs?.status as RunCommandResult['status']) ?? 'error',
      result: attrs?.cardResultString ?? null,
      error: attrs?.error ?? null,
    };
  }

  /**
   * Lint a single file's source code via the realm's `_lint` endpoint.
   * Delegates to the standalone `lint()` in `commands/file/lint.ts`.
   */
  async lint(
    realmUrl: string,
    source: string,
    filename: string,
  ): Promise<LintResult> {
    return coreLint(realmUrl, source, filename, { profileManager: this.pm });
  }

  /**
   * Poll `_readiness-check` until the realm is ready or the timeout is reached.
   */
  async waitForReady(
    realmUrl: string,
    timeoutMs = 30_000,
  ): Promise<WaitForReadyResult> {
    return coreWaitForReady(realmUrl, {
      timeoutMs,
      profileManager: this.pm,
    });
  }

  /**
   * Poll a specific realm file path until it exists (non-404) or the timeout
   * is reached. Useful after writing a file to wait for the realm to finish
   * processing it before reading it back.
   */
  async waitForFile(
    realmUrl: string,
    path: string,
    options?: WaitForFileOptions,
  ): Promise<boolean> {
    let timeoutMs = options?.timeoutMs ?? 30_000;
    let pollMs = options?.pollMs ?? 300;
    let startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      let result = await this.read(realmUrl, path);
      if (result.ok) {
        return true;
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }

    return false;
  }

  /**
   * Execute a batch of operations atomically against a realm.
   * Operations is a JSON string of the `atomic:operations` array.
   */
  async atomicOperation(
    realmUrl: string,
    operations: string,
  ): Promise<AtomicResult> {
    let atomicUrl = `${ensureTrailingSlash(realmUrl)}_atomic`;

    try {
      let response = await this.pm.authedRealmFetch(atomicUrl, {
        method: 'POST',
        headers: {
          Accept: MIME.JSONAPI,
          'Content-Type': MIME.JSONAPI,
        },
        body: JSON.stringify({ 'atomic:operations': JSON.parse(operations) }),
      });

      if (!response.ok) {
        let body = await response.text();
        return {
          ok: false,
          error: `HTTP ${response.status}: ${body.slice(0, 300)}`,
        };
      }

      let result = await response.json();
      return { ok: true, response: result };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * List the revisions that changed `path` in a realm (a file, a directory
   * ending in `/`, or `/` for the whole realm), newest first, with the writes
   * not yet recorded. Needs write access to the realm, or a policy grant.
   */
  async readHistory(
    realmUrl: RealmIdentifier,
    path = '/',
    options: Omit<ReadHistoryOptions, 'profileManager'> = {},
  ): Promise<HistoryCallResult<HistoryAnswer>> {
    return readRealmHistory(realmUrl, path, {
      ...options,
      profileManager: this.pm,
    });
  }

  /**
   * A file's content (UTF-8 text, or base64 when `binary`), or a directory's
   * listing, as it was at `revision`.
   */
  async readAtRevision(
    realmUrl: RealmIdentifier,
    revision: string,
    path: string,
  ): Promise<HistoryCallResult<AtRevisionAnswer>> {
    return coreReadAtRevision(realmUrl, revision, path, {
      profileManager: this.pm,
    });
  }

  /**
   * One revision of a realm, with its diffs, by its id or an abbreviation.
   */
  async findRevision(realmUrl: RealmIdentifier, revision: string) {
    return findRealmRevision(realmUrl, revision, { profileManager: this.pm });
  }

  /**
   * Preview reverting `path` to `revision`: the files it would write, create
   * and delete, with diffs and warnings, and the `previewToken` that applies
   * exactly this plan. Writes nothing.
   */
  async dryRunRevert(
    realmUrl: RealmIdentifier,
    revision: string,
    path = '/',
  ): Promise<HistoryCallResult<RevertPlanAnswer>> {
    return dryRunRealmRevert(realmUrl, revision, path, {
      profileManager: this.pm,
    });
  }

  /**
   * Revert `path` to `revision` as one new revision, with the `previewToken`
   * of a dry run, or `force` to revert over changes made since.
   */
  async revert(
    realmUrl: RealmIdentifier,
    revision: string,
    path: string,
    options: { previewToken: string; force?: false } | { force: true },
  ): Promise<HistoryCallResult<RevertAnswer>> {
    return revertRealmPath(realmUrl, revision, path, {
      ...options,
      profileManager: this.pm,
    });
  }

  /**
   * Cancel all indexing jobs (running + pending) for a realm.
   */
  async cancelAllIndexingJobs(realmUrl: string): Promise<CancelIndexingResult> {
    return coreCancelIndexing(realmUrl, {
      profileManager: this.pm,
      cancelPending: true,
    });
  }

  /**
   * List every card or module in a realm whose latest indexing attempt
   * errored. Returns the raw JSON-API document along with an `ok` flag for
   * transport-level failures.
   *
   * With `touchedBy`, the client request id `write()` returned, the report
   * covers only that write's indexing, its dependents included, and
   * `document.meta.write` says how it went. `waitMs` (0 to 50 000) is how
   * long the realm waits for that indexing to finish.
   */
  async realmIndexingErrors(
    realmUrl: string,
    options: { touchedBy?: string; waitMs?: number } = {},
  ): Promise<IndexingErrorsResult> {
    return coreIndexingErrors(realmUrl, {
      ...options,
      profileManager: this.pm,
    });
  }

  /**
   * Return the cached per-realm JWT for a realm URL, acquiring it via the
   * realm server if necessary. Intended for scenarios like Playwright's
   * `page.route()` that need a raw token to inject into browser-side fetches.
   * Prefer `read`/`write`/`search` in normal code paths.
   */
  async getRealmToken(realmUrl: string): Promise<string | undefined> {
    return this.pm.getRealmTokenForUrl(realmUrl);
  }

  /**
   * Perform an arbitrary fetch against a realm URL with the per-realm JWT
   * injected automatically. Prefer the typed `read`/`write`/`search`
   * helpers. Use this only for endpoints the typed helpers don't cover
   * (e.g., loading a brief card from a source realm with custom headers).
   */
  async authedFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    return this.pm.authedRealmFetch(input, init);
  }

  /**
   * Perform an arbitrary fetch against a realm server URL with the server
   * JWT injected. Use for server-level endpoints not exposed as typed
   * helpers (e.g., `_request-forward` for the OpenRouter proxy).
   *
   * On a profile signed in with OAuth, a call to a route that spends AI
   * credits throws `AiCreditsNotAllowedError` when the connection lacks
   * `boxel:spend-credit`, before the request or in place of the realm
   * server's refusal.
   */
  async authedServerFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    return this.pm.authedRealmServerFetch(input, init);
  }

  /**
   * Whether the active profile may spend AI credits: a profile signed in with
   * Matrix always may, and one signed in with OAuth when it was signed in
   * with `--allow-ai-credits`. Undefined when an OAuth connection's scopes
   * aren't known, which leaves the realm server to decide on each call.
   */
  canSpendAiCredits(): boolean | undefined {
    return this.pm.canSpendAiCredits();
  }

  /**
   * Whether the active profile is signed in with OAuth.
   */
  isOAuthProfile(): boolean {
    return Boolean(this.pm.getActiveProfile()?.profile.oauth);
  }

  /**
   * Mint a long-lived realm-server JWT. Use only when you need to hand the bare
   * token to a downstream client that can't go through `authedServerFetch`
   * (e.g. opencode's static-Authorization provider config): such a client
   * cannot notice a 401 and re-mint, so it gets a lifetime long enough to
   * outlast a working session rather than the shorter one interactive callers
   * take.
   *
   * Prefer `authedServerFetch` for server endpoints called from JS — it handles
   * the per-request 401 retries this getter cannot, and so keeps the shorter
   * lifetime.
   *
   * On a profile signed in with OAuth the realm server mints it for the
   * profile's user, which needs the profile's connection to hold
   * `boxel:sign-in-as-you`, and it lasts a day rather than the long lifetime.
   * It outlives the OAuth connection: disconnecting the CLI doesn't end it.
   */
  async getServerToken(): Promise<string> {
    return this.pm.mintExtendedServerToken();
  }

  async pull(
    realmUrl: string,
    localDir: string,
    options?: PullOptions,
  ): Promise<PullResult> {
    return realmPull(realmUrl, localDir, {
      delete: options?.delete,
      dryRun: options?.dryRun,
      preferLocal: options?.preferLocal,
      preferRemote: options?.preferRemote,
      claudeSkills: options?.claudeSkills,
      profileManager: this.pm,
    });
  }

  /**
   * Bidirectional sync between a local workspace and a realm. Thin wrapper
   * around the `realm sync` command's programmatic `sync()` function so the
   * CLI and programmatic API share one implementation.
   */
  async sync(
    realmUrl: string,
    localDir: string,
    options?: SyncOptions,
  ): Promise<SyncResult> {
    return realmSync(localDir, realmUrl, {
      preferLocal: options?.preferLocal,
      preferRemote: options?.preferRemote,
      preferNewest: options?.preferNewest,
      delete: options?.delete,
      dryRun: options?.dryRun,
      claudeSkills: options?.claudeSkills,
      waitForIndex: options?.waitForIndex,
      profileManager: this.pm,
    });
  }

  async createRealm(options: CreateRealmOptions): Promise<CreateRealmResult> {
    let result = await coreCreateRealm(options.realmName, options.displayName, {
      background: options.backgroundURL,
      icon: options.iconURL,
      profileManager: this.pm,
      waitForReady: options.waitForReady !== false,
    });

    return {
      realmUrl: result.realmUrl,
      created: result.created,
    };
  }
}
