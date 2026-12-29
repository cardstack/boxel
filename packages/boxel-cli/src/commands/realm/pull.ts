import type { Command } from 'commander';
import { RealmSyncBase, type SyncOptions } from '../../lib/realm-sync-base.ts';
import {
  CheckpointManager,
  type CheckpointChange,
} from '../../lib/checkpoint-manager.ts';
import type { ProfileManager } from '../../lib/profile-manager.ts';
import type { RealmAuthenticator } from '../../lib/realm-authenticator.ts';
import { resolveRealmAuthenticator } from '../../lib/auth-resolver.ts';
import { resolveRealmIdentifier } from '../../lib/resolve-realm-identifier.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import { reconcileSkillsMirror } from '../../lib/claude-skills-mirror.ts';
import {
  type SyncManifest,
  computeFileHash,
  loadManifest,
  pathExists,
  saveManifest,
} from '../../lib/sync-manifest.ts';
import * as fs from 'fs/promises';
import * as path from 'path';

/**
 * What a pull does with a local file it would overwrite that changed since
 * the last sync: refuse the whole pull (the default), keep the local file and
 * pull the rest, or overwrite it.
 */
type LocalEditPolicy = 'refuse' | 'prefer-local' | 'prefer-remote';

interface PullOptions extends SyncOptions {
  deleteLocal?: boolean;
  /** Mirror the realm's `skills/` into `.claude/skills/`. On by default. */
  claudeSkills?: boolean;
  localEditPolicy?: LocalEditPolicy;
}

class RealmPuller extends RealmSyncBase {
  hasError = false;
  downloadedFiles: string[] = [];
  private pullOptions: PullOptions;

  constructor(pullOptions: PullOptions, authenticator: RealmAuthenticator) {
    super(pullOptions, authenticator);
    this.pullOptions = pullOptions;
  }

  async sync(): Promise<void> {
    console.log(
      `Starting pull from ${this.options.realmUrl} to ${this.options.localDir}`,
    );

    console.log('Testing realm access...');
    try {
      await this.getRemoteFileList('');
    } catch (error) {
      console.error('Failed to access realm:', error);
      throw new Error(
        'Cannot proceed with pull: Authentication or access failed. ' +
          'Please check your credentials and realm permissions.',
        { cause: error },
      );
    }
    console.log('Realm access verified');

    // The realm's mtimes are read before anything downloads, so a file that
    // changes on the realm mid-pull is recorded with its older mtime and the
    // next push sees it as changed there.
    const [remoteFiles, localFiles, remoteMtimes, previousManifest] =
      await Promise.all([
        this.getRemoteFileList(),
        this.getLocalFileList(),
        this.getRemoteMtimes(),
        loadManifest(this.options.localDir),
      ]);
    console.log(`Found ${remoteFiles.size} files in remote realm`);
    console.log(`Found ${localFiles.size} files in local directory`);

    if (this.options.dryRun) {
      try {
        await fs.access(this.options.localDir);
      } catch {
        console.log(
          `[DRY RUN] Would create directory: ${this.options.localDir}`,
        );
      }
    } else {
      await fs.mkdir(this.options.localDir, { recursive: true });
    }

    const filesToDelete = new Set<string>();
    if (this.pullOptions.deleteLocal) {
      for (const relativePath of localFiles.keys()) {
        if (!remoteFiles.has(relativePath)) {
          filesToDelete.add(relativePath);
        }
      }
    }

    const checkpointManager = new CheckpointManager(this.options.localDir);

    const localEdits = await this.findLocalEdits(
      remoteFiles.keys(),
      filesToDelete,
      localFiles,
      previousManifest,
    );
    const policy = this.pullOptions.localEditPolicy ?? 'refuse';
    if (localEdits.length > 0) {
      if (policy === 'refuse') {
        if (this.options.dryRun) {
          console.log(`[DRY RUN] ${describeLocalEdits(localEdits)}`);
          return;
        }
        throw new Error(describeLocalEdits(localEdits));
      }
      if (policy === 'prefer-local') {
        console.log(
          `\nKeeping ${localEdits.length} local file(s) that changed since the last sync:`,
        );
      } else {
        console.log(
          `\nOverwriting ${localEdits.length} local file(s) that changed since the last sync:`,
        );
      }
      for (const file of localEdits) console.log(`  ${file}`);
      // Commit the local files to .boxel-history before any download writes,
      // under either policy, so the state before the pull can be restored.
      // When the history already matches them, nothing new is committed and
      // its latest checkpoint holds them.
      if (!this.options.dryRun) {
        const preCheckpoint =
          (await checkpointManager.createCheckpoint(
            'local',
            localEdits.map((file) => ({ file, status: 'modified' as const })),
            `Pre-pull checkpoint: ${localEdits.length} local file(s) not pushed`,
          )) ?? (await checkpointManager.getCheckpoints(1))[0];
        if (preCheckpoint) {
          console.log(
            `Checkpoint created before pull: ${preCheckpoint.shortHash} ` +
              `(restore with: git -C ${path.join(this.options.localDir, '.boxel-history')} show ${preCheckpoint.shortHash}:<path>)`,
          );
        }
      }
    }
    const skipped = new Set(policy === 'prefer-local' ? localEdits : []);
    for (const file of skipped) filesToDelete.delete(file);

    if (filesToDelete.size > 0 && !this.options.dryRun) {
      const deleteChanges: CheckpointChange[] = Array.from(filesToDelete).map(
        (f) => ({
          file: f,
          status: 'deleted' as const,
        }),
      );
      const preDeleteCheckpoint = await checkpointManager.createCheckpoint(
        'remote',
        deleteChanges,
        `Pre-delete checkpoint: ${filesToDelete.size} files not on server`,
      );
      if (preDeleteCheckpoint) {
        console.log(
          `\nCheckpoint created before deletion: ${preDeleteCheckpoint.shortHash}`,
        );
      }
    }

    const downloadResults = await Promise.all(
      Array.from(remoteFiles.keys())
        .filter((relativePath) => !skipped.has(relativePath))
        .map((relativePath) =>
          this.remoteLimit(async () => {
            try {
              const localPath = path.join(this.options.localDir, relativePath);
              await this.downloadFile(relativePath, localPath);
              return relativePath;
            } catch (error) {
              this.hasError = true;
              console.error(`Error downloading ${relativePath}:`, error);
              return null;
            }
          }),
        ),
    );
    this.downloadedFiles = downloadResults.filter(
      (f): f is string => f !== null,
    );

    let deletedFiles: string[] = [];
    if (filesToDelete.size > 0) {
      console.log(
        `\nDeleting ${filesToDelete.size} local files that don't exist in realm...`,
      );

      const deleteResults = await Promise.all(
        Array.from(filesToDelete).map(async (relativePath) => {
          try {
            const localPath = localFiles.get(relativePath);
            if (localPath) {
              await this.deleteLocalFile(localPath);
              console.log(`  Deleted: ${relativePath}`);
              return relativePath;
            }
            return null;
          } catch (error) {
            this.hasError = true;
            console.error(`Error deleting local file ${relativePath}:`, error);
            return null;
          }
        }),
      );
      deletedFiles = deleteResults.filter((f): f is string => f !== null);
    }

    if (!this.options.dryRun) {
      await this.writeManifest(
        previousManifest,
        remoteMtimes,
        localFiles,
        new Set(deletedFiles),
      );
    }

    if (
      !this.options.dryRun &&
      this.downloadedFiles.length + deletedFiles.length > 0
    ) {
      const pullChanges: CheckpointChange[] = [
        ...this.downloadedFiles.map((f) => ({
          file: f,
          status: 'modified' as const,
        })),
        ...deletedFiles.map((f) => ({
          file: f,
          status: 'deleted' as const,
        })),
      ];
      const checkpoint = await checkpointManager.createCheckpoint(
        'remote',
        pullChanges,
      );
      if (checkpoint) {
        const tag = checkpoint.isMajor ? '[MAJOR]' : '[minor]';
        console.log(
          `\nCheckpoint created: ${checkpoint.shortHash} ${tag} ${checkpoint.message}`,
        );
      }
    }

    await reconcileSkillsMirror({
      realmUrl: this.normalizedRealmUrl,
      localDir: this.options.localDir,
      dryRun: this.options.dryRun,
      enabled: this.pullOptions.claudeSkills,
    });

    console.log('Pull completed');
  }

  // The local files this pull would overwrite or delete that differ from
  // what the last sync recorded: their bytes changed since, they can't be
  // read, or the last sync never saw them. Only a file the realm has and the
  // local listing includes can be unseen: push and sync record no file the
  // listing ignores, so a missing entry for one says nothing about edits,
  // and removing local files the realm never had is what --delete is for. A
  // directory with no manifest for this realm has no record to compare
  // against, so nothing in it counts as an edit.
  private async findLocalEdits(
    remotePaths: Iterable<string>,
    deletions: Set<string>,
    localFiles: Map<string, string>,
    manifest: SyncManifest | null,
  ): Promise<string[]> {
    if (manifest?.realmUrl !== this.normalizedRealmUrl) return [];
    const edits = await Promise.all(
      [...remotePaths, ...deletions].map(async (relativePath) => {
        const localPath = path.join(this.options.localDir, relativePath);
        if (!(await pathExists(localPath))) return null;
        const recorded = manifest.files[relativePath];
        if (recorded === undefined) {
          return localFiles.has(relativePath) && !deletions.has(relativePath)
            ? relativePath
            : null;
        }
        let hash: string;
        try {
          hash = await computeFileHash(localPath);
        } catch {
          return relativePath;
        }
        return hash !== recorded ? relativePath : null;
      }),
    );
    return edits.filter((f): f is string => f !== null);
  }

  // Record what the realm held, so a later push can tell a file changed on
  // the realm since this pull from one changed only locally. The previous
  // manifest's entry carries over for a local file this pull didn't download:
  // one whose download failed keeps the last sync's record of it, and one the
  // realm no longer has keeps an entry so push sees the realm deleted it.
  private async writeManifest(
    previousManifest: SyncManifest | null,
    remoteMtimes: Map<string, number>,
    localFilesBefore: Map<string, string>,
    deletedFiles: Set<string>,
  ): Promise<void> {
    const manifest: SyncManifest = {
      realmUrl: this.normalizedRealmUrl,
      files: {},
      remoteMtimes: {},
    };

    if (previousManifest?.realmUrl === this.normalizedRealmUrl) {
      for (const [rel, hash] of Object.entries(previousManifest.files)) {
        if (!localFilesBefore.has(rel) || deletedFiles.has(rel)) continue;
        manifest.files[rel] = hash;
        const mtime = previousManifest.remoteMtimes?.[rel];
        if (mtime !== undefined) {
          manifest.remoteMtimes![rel] = mtime;
        }
      }
    }

    await Promise.all(
      this.downloadedFiles.map(async (rel) => {
        manifest.files[rel] = await computeFileHash(
          path.join(this.options.localDir, rel),
        );
        const mtime = remoteMtimes.get(rel);
        if (mtime !== undefined) {
          manifest.remoteMtimes![rel] = mtime;
        } else {
          delete manifest.remoteMtimes![rel];
        }
      }),
    );

    if (Object.keys(manifest.remoteMtimes!).length === 0) {
      delete manifest.remoteMtimes;
    }
    await saveManifest(this.options.localDir, manifest);
  }
}

function describeLocalEdits(edits: string[]): string {
  const limit = 20;
  const lines = edits
    .sort()
    .slice(0, limit)
    .map((f) => `  ${f}`);
  if (edits.length > limit) {
    lines.push(`  … and ${edits.length - limit} more`);
  }
  return [
    `${edits.length} local file(s) changed since the last sync and would be overwritten or deleted:`,
    ...lines,
    'Reconcile them with `boxel realm sync` (or push them, if the realm has not changed them),',
    'or rerun with --prefer-local to keep them and pull the rest,',
    'or --prefer-remote to overwrite them (a .boxel-history checkpoint keeps their current content).',
  ].join('\n');
}

export interface PullCommandOptions {
  delete?: boolean;
  dryRun?: boolean;
  /** Keep local files that changed since the last sync; pull the rest. */
  preferLocal?: boolean;
  /** Overwrite local files that changed since the last sync. */
  preferRemote?: boolean;
  /**
   * Mirror the realm's `skills/` directory into the surrounding checkout's
   * `.claude/skills/` so realm-authored skills are available to Claude Code.
   * On by default; `--no-claude-skills` (or `BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1`) opts
   * out.
   */
  claudeSkills?: boolean;
  profileManager?: ProfileManager;
  /**
   * Pre-resolved realm secret seed for administrative access. When set, the
   * CLI mints a JWT locally and skips Matrix login + /_server-session +
   * /_realm-auth. The `--realm-secret-seed` CLI flag is resolved via
   * `resolveRealmSecretSeed` (env var or interactive prompt) before being
   * passed here.
   */
  realmSecretSeed?: string;
  /**
   * @internal Test hook: supply an already-constructed authenticator,
   * bypassing both seed resolution and the profile flow.
   */
  authenticator?: RealmAuthenticator;
}

export function registerPullCommand(realm: Command): void {
  realm
    .command('pull')
    .description('Pull files from a Boxel realm to a local directory')
    .argument(
      '<realm-url>',
      'The URL of the source realm (e.g., https://app.boxel.ai/demo/)',
    )
    .argument('<local-dir>', 'The local directory to sync files to')
    .option('--delete', 'Delete local files that do not exist in the realm')
    .option('--dry-run', 'Show what would be done without making changes')
    .option(
      '--prefer-local',
      'Keep local files that changed since the last sync and pull the rest',
    )
    .option(
      '--prefer-remote',
      'Overwrite local files that changed since the last sync (checkpointed in .boxel-history first)',
    )
    .option(
      '--no-claude-skills',
      "Skip mirroring the realm's skills/ directory into the checkout's .claude/skills/ (env: BOXEL_DISABLE_CLAUDE_SKILLS_SYNC=1)",
    )
    .option(
      '--realm-secret-seed',
      'Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)',
    )
    .action(
      async (
        realmUrl: string,
        localDir: string,
        options: {
          delete?: boolean;
          dryRun?: boolean;
          preferLocal?: boolean;
          preferRemote?: boolean;
          claudeSkills?: boolean;
          realmSecretSeed?: boolean;
        },
      ) => {
        const realmSecretSeed = await resolveRealmSecretSeed(
          options.realmSecretSeed === true,
        );
        const result = await pull(realmUrl, localDir, {
          delete: options.delete,
          dryRun: options.dryRun,
          preferLocal: options.preferLocal,
          preferRemote: options.preferRemote,
          claudeSkills: options.claudeSkills,
          realmSecretSeed,
        });
        if (result.error) {
          console.error(`Error: ${result.error}`);
          process.exit(result.files.length > 0 ? 2 : 1);
        }
        console.log('Pull completed successfully');
      },
    );
}

export async function pull(
  realmUrl: string,
  localDir: string,
  options: PullCommandOptions,
): Promise<{ files: string[]; error?: string }> {
  const resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: options.profileManager,
  });
  if (!resolvedRealm.ok) {
    return { files: [], error: resolvedRealm.error };
  }
  realmUrl = resolvedRealm.url;
  if (options.preferLocal && options.preferRemote) {
    return {
      files: [],
      error: 'Only one of --prefer-local and --prefer-remote can be specified.',
    };
  }
  const resolution = resolveRealmAuthenticator({
    realmUrl,
    realmSecretSeed: options.realmSecretSeed,
    profileManager: options.profileManager,
    authenticator: options.authenticator,
  });
  if (!resolution.ok) {
    return { files: [], error: resolution.error };
  }
  const authenticator = resolution.authenticator;

  try {
    const puller = new RealmPuller(
      {
        realmUrl,
        localDir,
        deleteLocal: options.delete,
        dryRun: options.dryRun,
        claudeSkills: options.claudeSkills,
        localEditPolicy: options.preferLocal
          ? 'prefer-local'
          : options.preferRemote
            ? 'prefer-remote'
            : 'refuse',
      },
      authenticator,
    );

    await puller.sync();

    if (puller.hasError) {
      return {
        files: puller.downloadedFiles.sort(),
        error:
          'Pull completed with errors. Some files may not have been downloaded.',
      };
    }

    return { files: puller.downloadedFiles.sort() };
  } catch (error) {
    return {
      files: [],
      error: `Pull failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
