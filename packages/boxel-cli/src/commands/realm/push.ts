import { randomUUID } from 'node:crypto';
import type { Command } from 'commander';
import {
  RealmSyncBase,
  SupportedMimeType,
  formatUploadFailure,
  isProtectedFile,
  type SyncOptions,
} from '../../lib/realm-sync-base.ts';
import {
  CheckpointManager,
  type CheckpointChange,
} from '../../lib/checkpoint-manager.ts';
import type { ProfileManager } from '../../lib/profile-manager.ts';
import type { RealmAuthenticator } from '../../lib/realm-authenticator.ts';
import { resolveRealmAuthenticator } from '../../lib/auth-resolver.ts';
import { resolveRealmIdentifier } from '../../lib/resolve-realm-identifier.ts';
import { resolveRealmSecretSeed } from '../../lib/prompt.ts';
import {
  type SyncManifest,
  computeContentHash,
  computeFileHash,
  loadManifest,
  saveManifest,
  pathExists,
} from '../../lib/sync-manifest.ts';
import { listUnchangedSince } from '../../lib/git-changes.ts';
import {
  confirmPolicyAuditFor,
  type ConfirmPolicyAudit,
} from '../../lib/policy-audit.ts';
import {
  checkUploadedDefinitions,
  isCheckedFile,
  printUploadedDefinitions,
  type UploadedDefinitions,
} from '../../lib/uploaded-definitions.ts';

interface PushOptions extends SyncOptions {
  deleteRemote?: boolean;
  force?: boolean;
  changedSince?: string[];
}

// Fresh realms always include these server-managed cards even when the local
// workspace has never pulled them. Treat them as realm artifacts, not user
// drift, so `push --delete` only removes genuine remote-only user files.
const REMOTE_DELETE_EXCLUSIONS = new Set(['index.json', 'realm.json']);

// How the realm's copy of a file differs from what the sync manifest recorded
// at the last pull or push.
type RealmChange = 'changed' | 'deleted' | 'created';

const REALM_CHANGE_DESCRIPTIONS: Record<RealmChange, string> = {
  changed: 'changed on the realm',
  deleted: 'deleted on the realm',
  created: 'created on the realm',
};

function pathsWith(
  changes: Map<string, RealmChange>,
  change: RealmChange,
): string[] {
  return Array.from(changes)
    .filter(([, c]) => c === change)
    .map(([relativePath]) => relativePath);
}

// The first few paths of a list, for a one-line message.
function previewPaths(paths: string[]): string {
  const preview = paths.slice(0, 5).join(', ');
  return paths.length > 5
    ? `${preview}, and ${paths.length - 5} more`
    : preview;
}

// A file the manifest has no realm mtime for can't be shown to have changed
// on the realm, so it reads as unchanged.
function realmChangeSinceLastSync(
  manifest: SyncManifest,
  relativePath: string,
  remoteFiles: Map<string, boolean>,
  remoteMtimes: Map<string, number>,
): RealmChange | undefined {
  const onRealm = remoteFiles.has(relativePath);
  if (manifest.files[relativePath] === undefined) {
    return onRealm ? 'created' : undefined;
  }
  if (!onRealm) {
    return 'deleted';
  }
  const previousMtime = manifest.remoteMtimes?.[relativePath];
  const currentMtime = remoteMtimes.get(relativePath);
  if (
    previousMtime !== undefined &&
    currentMtime !== undefined &&
    currentMtime !== previousMtime
  ) {
    return 'changed';
  }
  return undefined;
}

// What happened to `paths` on the realm between two reads of its mtimes.
function realmChangesBetween(
  before: Map<string, number>,
  after: Map<string, number>,
  paths: Iterable<string>,
): Map<string, RealmChange> {
  const changes = new Map<string, RealmChange>();
  for (const relativePath of paths) {
    const was = before.get(relativePath);
    const is = after.get(relativePath);
    if (was === is) continue;
    changes.set(
      relativePath,
      was === undefined ? 'created' : is === undefined ? 'deleted' : 'changed',
    );
  }
  return changes;
}

class RealmPusher extends RealmSyncBase {
  hasError = false;
  // Set when the push stopped before writing anything: a file it would upload
  // changed on the realm since the last pull or push, or the realm's mtimes
  // couldn't be read to tell.
  refused = false;
  definitions: UploadedDefinitions = { definitionProblems: [] };
  private pushOptions: PushOptions;

  constructor(pushOptions: PushOptions, authenticator: RealmAuthenticator) {
    super(pushOptions, authenticator);
    this.pushOptions = pushOptions;
  }

  private refuseWithoutMtimes(): void {
    this.refused = true;
    console.error(
      "Push stopped: couldn't read the realm's modification times, so changes made on the realm since your last pull or push can't be detected. Nothing was uploaded or deleted.",
    );
    console.error(
      "Try again, or push with --force to replace the realm's copies with yours.",
    );
  }

  private refuseConflicts(conflicts: Map<string, RealmChange>): void {
    this.refused = true;
    console.error(
      `Push stopped: ${conflicts.size} file(s) you changed also changed on the realm since your last pull or push. Nothing was uploaded or deleted.`,
    );
    for (const [relativePath, change] of conflicts) {
      console.error(`  ${relativePath} (${REALM_CHANGE_DESCRIPTIONS[change]})`);
    }
    console.error(
      `Run \`boxel realm sync ${this.options.localDir} ${this.options.realmUrl}\` to bring the two sides together (it lists these as conflicts; --prefer-local or --prefer-remote picks a side), or push with --force to replace the realm's copies with yours.`,
    );
  }

  // The md5 of the realm's copy of a file, comparable with `computeFileHash`
  // of a local copy, or undefined when the realm doesn't serve it.
  private async realmFileHash(
    relativePath: string,
  ): Promise<string | undefined> {
    try {
      const response = await this.authenticator.authedRealmFetch(
        this.buildFileUrl(relativePath),
        { headers: { Accept: SupportedMimeType.CardSource } },
      );
      if (!response.ok) {
        return undefined;
      }
      return computeContentHash(Buffer.from(await response.arrayBuffer()));
    } catch {
      return undefined;
    }
  }

  // The remote files `--delete` removes, sorted, and the realm-managed ones it
  // leaves.
  private remoteDeletePlan(
    remoteFiles: Map<string, boolean>,
    localFiles: Map<string, string>,
  ): { plan: string[]; skippedArtifacts: string[] } {
    const filesToDelete = new Set(remoteFiles.keys());
    const skippedArtifacts: string[] = [];

    for (const relativePath of filesToDelete) {
      if (isProtectedFile(relativePath)) {
        filesToDelete.delete(relativePath);
        continue;
      }
      if (REMOTE_DELETE_EXCLUSIONS.has(relativePath)) {
        filesToDelete.delete(relativePath);
        skippedArtifacts.push(relativePath);
      }
    }

    for (const relativePath of localFiles.keys()) {
      filesToDelete.delete(relativePath);
    }

    return { plan: Array.from(filesToDelete).sort(), skippedArtifacts };
  }

  async sync(): Promise<void> {
    // One id for every write this push sends, so the realm's history records
    // the push as one revision.
    this.pushId = randomUUID();
    console.log(
      `Starting push from ${this.options.localDir} to ${this.options.realmUrl}`,
    );

    console.log('Testing realm access...');
    let initialRemoteFiles: Map<string, boolean>;
    try {
      initialRemoteFiles = await this.getRemoteFileList('');
    } catch (error) {
      console.error('Failed to access realm:', error);
      throw new Error(
        'Cannot proceed with push: Authentication or access failed. ' +
          'Please check your credentials and realm permissions.',
        { cause: error },
      );
    }
    console.log('Realm access verified');

    const localFiles = await this.getLocalFileList();
    console.log(`Found ${localFiles.size} files in local directory`);

    const manifest = await loadManifest(this.options.localDir);
    const newManifest: SyncManifest = {
      realmUrl: this.normalizedRealmUrl,
      files: {},
      remoteMtimes: {},
    };

    const filesToUpload: Map<string, string> = new Map();
    // The realm's mtimes this push compared against the manifest's, when it did.
    let comparedMtimes: Map<string, number> | undefined;

    const changedSince = this.pushOptions.changedSince;
    const canGoIncremental =
      !this.pushOptions.force &&
      manifest !== null &&
      manifest.realmUrl === this.normalizedRealmUrl;

    if (changedSince !== undefined) {
      // The baseline is git, not a manifest, so a fresh checkout (a CI
      // runner) uploads only what git says changed. Each revision is one the
      // realm's files may hold: the one it was last fully synced to, plus any
      // a later sync wrote part of before it failed. A file is skipped only
      // when git tracks it, reports it unchanged against every one of them,
      // and the realm has it. Everything else goes up, including files git
      // doesn't track or ignores by rules the push doesn't read. Skipped
      // files are recorded in the new manifest as matching the realm.
      const unchangedSets = await Promise.all(
        changedSince.map((revision) =>
          listUnchangedSince(this.options.localDir, revision),
        ),
      );
      const unchanged = new Set(
        [...unchangedSets[0]].filter((p) =>
          unchangedSets.every((set) => set.has(p)),
        ),
      );
      const baseline = changedSince.join(', ');
      let skipped = 0;
      let missingRemote = 0;
      for (const [relativePath, localPath] of localFiles) {
        if (isProtectedFile(relativePath)) continue;
        if (!unchanged.has(relativePath)) {
          filesToUpload.set(relativePath, localPath);
        } else if (!initialRemoteFiles.has(relativePath)) {
          filesToUpload.set(relativePath, localPath);
          missingRemote++;
        } else {
          skipped++;
          newManifest.files[relativePath] = await computeFileHash(localPath);
        }
      }
      console.log(
        `${filesToUpload.size - missingRemote} file(s) changed since ${baseline}`,
      );
      if (missingRemote > 0) {
        console.log(
          `${missingRemote} unchanged file(s) are missing from the realm and will be uploaded`,
        );
      }
      if (skipped > 0) {
        console.log(`Skipping ${skipped} files unchanged since ${baseline}`);
      }
    } else if (!canGoIncremental) {
      // With no manifest for this realm there's no record of what the realm
      // held, so a file changed on the realm can't be told apart from one
      // changed locally and every local copy replaces the realm's.
      if (this.pushOptions.force) {
        console.log(
          "Force mode: uploading all files, replacing the realm's copies",
        );
      } else if (!manifest) {
        console.log(
          "No sync manifest found, will upload all files, replacing the realm's copies",
        );
      } else {
        console.log(
          "Realm URL changed, will upload all files, replacing the realm's copies",
        );
      }
      for (const [relativePath, localPath] of localFiles) {
        if (isProtectedFile(relativePath)) continue;
        filesToUpload.set(relativePath, localPath);
      }
    } else {
      console.log('Checking for changed files...');
      let skipped = 0;

      const [remoteMtimes, hashResults] = await Promise.all([
        this.getRemoteMtimes(),
        Promise.all(
          Array.from(localFiles.entries()).map(
            async ([relativePath, localPath]) => {
              if (isProtectedFile(relativePath)) {
                return {
                  relativePath,
                  localPath,
                  currentHash: '',
                  protected: true,
                };
              }
              const currentHash = await computeFileHash(localPath);
              return {
                relativePath,
                localPath,
                currentHash,
                protected: false,
              };
            },
          ),
        ),
      ]);

      comparedMtimes = remoteMtimes;

      // The realm's mtimes are how push tells a file changed on the realm.
      // When the last pull or push recorded them but none came back, such a
      // change can't be told apart from an unchanged file, so the push stops
      // rather than risk overwriting one.
      if (
        remoteMtimes.size === 0 &&
        initialRemoteFiles.size > 0 &&
        Object.keys(manifest!.remoteMtimes ?? {}).length > 0
      ) {
        this.refuseWithoutMtimes();
        return;
      }

      // A file that changed on the realm since the last pull or push is never
      // overwritten here: when the local copy is unchanged the realm's version
      // stays, and when both changed the push stops. `--force` takes the
      // branch above instead and replaces the realm's copies.
      const realmChangedOnly: Map<string, RealmChange> = new Map();
      const conflicts: Map<string, RealmChange> = new Map();

      for (const entry of hashResults) {
        if (entry.protected) {
          skipped++;
          continue;
        }
        const previousHash = manifest!.files[entry.relativePath];
        const prevMtime = manifest!.remoteMtimes?.[entry.relativePath];

        const localChanged = previousHash !== entry.currentHash;
        const realmChange = realmChangeSinceLastSync(
          manifest!,
          entry.relativePath,
          initialRemoteFiles,
          remoteMtimes,
        );

        if (realmChange !== undefined && localChanged) {
          conflicts.set(entry.relativePath, realmChange);
        } else if (realmChange !== undefined) {
          // Keep the last sync's record of the file, so the next push still
          // sees the realm's change rather than taking it as the baseline.
          realmChangedOnly.set(entry.relativePath, realmChange);
          newManifest.files[entry.relativePath] = previousHash!;
          if (prevMtime !== undefined) {
            newManifest.remoteMtimes![entry.relativePath] = prevMtime;
          }
        } else if (localChanged) {
          filesToUpload.set(entry.relativePath, entry.localPath);
        } else {
          skipped++;
          newManifest.files[entry.relativePath] = entry.currentHash;
          if (prevMtime !== undefined) {
            newManifest.remoteMtimes![entry.relativePath] = prevMtime;
          }
        }
      }

      // A file can read as changed on both sides while holding the same bytes
      // on each: a push that wrote it but never heard back, or the same edit
      // made in both places. Such a file is in sync rather than a conflict,
      // and its record takes the realm's current mtime.
      const localHashes = new Map(
        hashResults.map((entry) => [entry.relativePath, entry.currentHash]),
      );
      await Promise.all(
        Array.from(conflicts)
          .filter(([, change]) => change !== 'deleted')
          .map(([relativePath]) =>
            this.remoteLimit(async () => {
              const realmHash = await this.realmFileHash(relativePath);
              if (
                realmHash === undefined ||
                realmHash !== localHashes.get(relativePath)
              ) {
                return;
              }
              conflicts.delete(relativePath);
              skipped++;
              newManifest.files[relativePath] = realmHash;
              const mtime = remoteMtimes.get(relativePath);
              if (mtime !== undefined) {
                newManifest.remoteMtimes![relativePath] = mtime;
              }
            }),
          ),
      );

      if (conflicts.size > 0) {
        this.refuseConflicts(conflicts);
        return;
      }

      if (skipped > 0) {
        console.log(`Skipping ${skipped} unchanged files`);
      }

      const realmEdited = pathsWith(realmChangedOnly, 'changed');
      if (realmEdited.length > 0) {
        console.warn(
          `Warning: left ${realmEdited.length} file(s) as they are on the realm, which changed them since your last pull or push while your copies stayed the same: ${previewPaths(realmEdited)}. Run \`boxel realm sync ${this.options.localDir} ${this.options.realmUrl}\` to bring those changes here, or push with --force to replace them with your copies.`,
        );
      }
      const realmDeleted = pathsWith(realmChangedOnly, 'deleted');
      if (realmDeleted.length > 0) {
        console.warn(
          `Warning: didn't re-create ${realmDeleted.length} file(s) deleted on the realm since your last pull or push, which you haven't changed: ${previewPaths(realmDeleted)}. Delete your copies to accept the deletions, or push with --force to re-create them.`,
        );
      }
    }

    let uploadFailed = false;
    let uploadUnanswered: string[] = [];
    const remoteDeletes = this.pushOptions.deleteRemote
      ? this.remoteDeletePlan(initialRemoteFiles, localFiles)
      : undefined;

    if (filesToUpload.size === 0) {
      console.log('No files to upload - everything is up to date');
    } else {
      this.definitions = await checkUploadedDefinitions(
        this.authenticator,
        this.normalizedRealmUrl,
        filesToUpload,
      );
      printUploadedDefinitions(this.definitions, {
        realmUrl: this.normalizedRealmUrl,
        localDir: this.options.localDir,
        dryRun: this.options.dryRun,
      });

      // The check can take long enough for someone to edit a file on the realm
      // meanwhile, so the mtimes are compared again before anything is written.
      if (
        !this.options.dryRun &&
        comparedMtimes !== undefined &&
        comparedMtimes.size > 0 &&
        [...filesToUpload.keys()].some(isCheckedFile)
      ) {
        const mtimes = await this.getRemoteMtimes();
        if (mtimes.size === 0) {
          this.refuseWithoutMtimes();
          return;
        }
        const conflicts = realmChangesBetween(
          comparedMtimes,
          mtimes,
          filesToUpload.keys(),
        );
        if (conflicts.size > 0) {
          this.refuseConflicts(conflicts);
          return;
        }
      }

      console.log(`Uploading ${filesToUpload.size} file(s) via /_atomic...`);

      // Choose `op: add` vs `op: update` per file. When we have a
      // manifest, the choice reflects our *intent* so the atomic
      // endpoint can surface a creation (409) or deletion (404) on the
      // realm that lands after the check above:
      //   - File not in our manifest  →  op: add
      //   - File in our manifest      →  op: update
      // With `--force`, `--changed-since`, or when there is no manifest
      // for this realm (first push, or recovery from a malformed
      // manifest), we defer to the actual remote state to avoid spurious
      // 409/404s from intent the user never expressed.
      const addPaths = new Set<string>();
      const deferToRemote = !canGoIncremental || changedSince !== undefined;
      for (const relativePath of filesToUpload.keys()) {
        if (deferToRemote) {
          if (!initialRemoteFiles.has(relativePath)) {
            addPaths.add(relativePath);
          }
        } else if (manifest!.files[relativePath] === undefined) {
          addPaths.add(relativePath);
        }
      }

      // The upload's last request ends the push unless deletes follow it. A
      // batch the realm turns away for now is sent again only while its files
      // are unchanged on the realm since these mtimes; with --force there are
      // none, and the push replaces the realm's copies whatever they hold.
      const result = await this.uploadFilesAtomic(filesToUpload, addPaths, {
        final: !remoteDeletes?.plan.length,
        realmMtimes: comparedMtimes,
      });
      uploadUnanswered = result.unanswered;

      // Record every file the server actually wrote before surfacing
      // errors. uploadFilesAtomic can return both `succeeded` and
      // `error` when the atomic text batch lands but a per-file
      // binary POST fails — dropping the manifest update in that
      // case would force a re-add on the next push (409 cascade).
      if (result.succeeded.length > 0) {
        // Guard the map lookup: `succeeded` should only carry paths from
        // `filesToUpload`, but a server response in an unexpected shape must
        // degrade to a manifest gap (re-upload next push), not a crash.
        const uploaded = await Promise.all(
          result.succeeded
            .filter((rel) => filesToUpload.has(rel))
            .map(async (rel) => ({
              rel,
              hash: await computeFileHash(filesToUpload.get(rel)!),
            })),
        );
        for (const { rel, hash } of uploaded) {
          newManifest.files[rel] = hash;
        }
      }

      if (result.error) {
        uploadFailed = true;
        this.hasError = true;
        console.error(result.error.message);
        for (const entry of result.error.perFile) {
          let hint: string;
          if (entry.status === 409) {
            hint = `${entry.path} was created on the realm concurrently — run with --force to overwrite.`;
          } else if (entry.status === 404) {
            hint = `${entry.path} was removed from the realm concurrently — run with --force to re-create it from your local copy.`;
          } else {
            hint = formatUploadFailure(entry);
          }
          console.error(`  ${hint}`);
        }
      }
    }

    if (this.pushOptions.deleteRemote && uploadFailed) {
      // Deleting after a partial upload would leave the realm matching
      // neither the old local state nor the new one.
      console.error('Skipping --delete because the upload did not complete');
    } else if (remoteDeletes) {
      const { plan: deletePlan, skippedArtifacts: skippedDeleteArtifacts } =
        remoteDeletes;

      if (skippedDeleteArtifacts.length > 0) {
        console.log(
          `Skipping ${skippedDeleteArtifacts.length} realm-managed remote artifact(s): ${skippedDeleteArtifacts.join(', ')}`,
        );
      }

      if (deletePlan.length > 0) {
        console.log(
          `Deleting ${deletePlan.length} remote files that don't exist locally: ${deletePlan.join(', ')}`,
        );

        for (const [index, relativePath] of deletePlan.entries()) {
          try {
            await this.deleteFile(
              relativePath,
              index === deletePlan.length - 1,
            );
          } catch (error) {
            this.hasError = true;
            console.error(`Error deleting ${relativePath}:`, error);
          }
        }
      }
    }

    // Refresh mtimes and save the manifest even on partial failure —
    // newManifest.files holds the files the server wrote (unchanged
    // carry-overs + succeeded uploads) with their hashes, so persisting it
    // avoids re-uploading text files that landed. Files --changed-since
    // skipped have no mtime yet, even when nothing uploads, and a later push
    // needs one to notice a realm-side edit. A file that already has an mtime
    // keeps the one this push compared against: taking a fresh one would
    // hide a realm-side edit made while the push ran.
    if (
      !this.options.dryRun &&
      (filesToUpload.size > 0 || changedSince !== undefined)
    ) {
      let freshMtimes: Map<string, number> | undefined;
      try {
        freshMtimes = await this.getRemoteMtimes();
        for (const rel of Object.keys(newManifest.files)) {
          const mtime = freshMtimes.get(rel);
          if (
            mtime !== undefined &&
            newManifest.remoteMtimes![rel] === undefined
          ) {
            newManifest.remoteMtimes![rel] = mtime;
          }
        }
      } catch (error) {
        console.warn('Could not refresh remote mtimes after upload:', error);
      }
      // A file this push didn't confirm writing keeps what the last manifest
      // knew of it, its realm mtime included, so the next push treats it as
      // this one did. The exception is a file in a request that got no answer
      // and is on the realm now. The realm's copy can't show whether this push
      // wrote it, since a card instance is stored re-serialized rather than as
      // sent, so the file is recorded with a hash no file has and the realm
      // mtime read after the upload. The next push sends it again, as an
      // update, unless the realm changes it after that read.
      const unanswered = new Set(uploadUnanswered);
      for (const rel of filesToUpload.keys()) {
        if (newManifest.files[rel] !== undefined) continue;
        const realmMtime = freshMtimes?.get(rel);
        if (unanswered.has(rel) && realmMtime !== undefined) {
          newManifest.files[rel] = '';
          newManifest.remoteMtimes![rel] = realmMtime;
        } else if (manifest?.files[rel] !== undefined) {
          newManifest.files[rel] = manifest.files[rel];
          const mtime = manifest.remoteMtimes?.[rel];
          if (mtime !== undefined) {
            newManifest.remoteMtimes![rel] = mtime;
          } else {
            delete newManifest.remoteMtimes![rel];
          }
        }
      }
    }

    if (
      newManifest.remoteMtimes &&
      Object.keys(newManifest.remoteMtimes).length === 0
    ) {
      delete newManifest.remoteMtimes;
    }

    if (!this.options.dryRun) {
      await saveManifest(this.options.localDir, newManifest);
    }

    if (!this.options.dryRun && filesToUpload.size > 0 && !uploadFailed) {
      const checkpointManager = new CheckpointManager(this.options.localDir);
      const pushChanges: CheckpointChange[] = Array.from(
        filesToUpload.keys(),
      ).map((f) => ({
        file: f,
        status: 'modified' as const,
      }));
      const checkpoint = await checkpointManager.createCheckpoint(
        'local',
        pushChanges,
      );
      if (checkpoint) {
        const tag = checkpoint.isMajor ? '[MAJOR]' : '[minor]';
        console.log(
          `\nCheckpoint created: ${checkpoint.shortHash} ${tag} ${checkpoint.message}`,
        );
      }
    }

    console.log('Push completed');
  }
}

export interface PushCommandOptions {
  delete?: boolean;
  dryRun?: boolean;
  force?: boolean;
  /**
   * False to push without the realm announcing the changes to its
   * subscribers (see `SyncOptions.realmEvents`).
   */
  realmEvents?: boolean;
  atomicBatchSize?: number;
  /** See `SyncOptions.confirmPolicyAudit`. */
  confirmPolicyAudit?: ConfirmPolicyAudit;
  /**
   * Git revisions the realm's files may hold. Only files that differ from any
   * of them in the local git checkout, files git doesn't track, and files the
   * realm is missing are uploaded.
   */
  changedSince?: string[];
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
   * @internal Test hook: supply an already-constructed authenticator.
   */
  authenticator?: RealmAuthenticator;
}

export function registerPushCommand(realm: Command): void {
  realm
    .command('push')
    .description(
      "Push local files to a Boxel realm. Warns about card definitions in the uploaded .gts and .ts files that Node indexing can't read, then uploads them as usual",
    )
    .argument('<local-dir>', 'The local directory containing files to sync')
    .argument(
      '<realm-url>',
      'The URL of the target realm (e.g., https://app.boxel.ai/demo/)',
    )
    .option('--delete', 'Delete remote files that do not exist locally')
    .option(
      '--dry-run',
      'Show what would be done, definition warnings included, without making changes',
    )
    .option(
      '--force',
      "Upload all files, even if unchanged, replacing files changed on the realm since your last pull or push. Without it, push keeps the realm's version of such a file, and uploads nothing when you changed it too",
    )
    .option(
      '--changed-since <revision>',
      'Upload only files that differ from this git revision (one the realm already holds), plus files git does not track and files missing from the realm, instead of comparing against the sync manifest. Repeat it to name every revision the realm may hold part of, such as one a failed sync stopped partway through; a file is skipped only when it matches all of them. A file edited directly on the realm stays as it is until it changes in git. The local directory must be a git checkout whose history reaches each revision',
      (revision: string, previous: string[] = []) => [...previous, revision],
    )
    .option(
      '--no-realm-events',
      'Index the pushed changes without announcing them to open tabs, which pick them up on their next load (for deploys)',
    )
    .option(
      '--realm-secret-seed',
      'Administrative auth: prompt for a realm secret seed and mint a JWT locally instead of using the active profile (env: BOXEL_REALM_SECRET_SEED; names the paired Matrix server from MATRIX_SERVER_NAME)',
    )
    .option(
      '--confirm-shared-keys',
      "Save a policy change that lets people who aren't signed in use keys shared into a workspace, after listing them, without asking",
    )
    .action(
      async (
        localDir: string,
        realmUrl: string,
        options: {
          delete?: boolean;
          dryRun?: boolean;
          force?: boolean;
          realmEvents?: boolean;
          changedSince?: string[];
          realmSecretSeed?: boolean;
          confirmSharedKeys?: boolean;
        },
      ) => {
        const realmSecretSeed = await resolveRealmSecretSeed(
          options.realmSecretSeed === true,
        );
        await pushCommand(localDir, realmUrl, {
          delete: options.delete,
          dryRun: options.dryRun,
          force: options.force,
          realmEvents: options.realmEvents,
          changedSince: options.changedSince,
          realmSecretSeed,
          confirmPolicyAudit: confirmPolicyAuditFor({
            confirmed: options.confirmSharedKeys,
          }),
        });
      },
    );
}

/**
 * Pushes a local directory to a realm, and returns what it found in the card
 * definitions it uploaded, or with `dryRun` would upload. Exits the process when
 * the push fails or is refused.
 */
export async function pushCommand(
  localDir: string,
  realmUrl: string,
  options: PushCommandOptions,
): Promise<UploadedDefinitions> {
  const resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: options.profileManager,
  });
  if (!resolvedRealm.ok) {
    console.error(`Error: ${resolvedRealm.error}`);
    process.exit(1);
  }
  realmUrl = resolvedRealm.url;
  const resolution = resolveRealmAuthenticator({
    realmUrl,
    realmSecretSeed: options.realmSecretSeed,
    profileManager: options.profileManager,
    authenticator: options.authenticator,
  });
  if (!resolution.ok) {
    console.error(`Error: ${resolution.error}`);
    process.exit(1);
  }
  const authenticator = resolution.authenticator;

  if (!(await pathExists(localDir))) {
    console.error(`Local directory does not exist: ${localDir}`);
    process.exit(1);
  }

  const changedSince = options.changedSince?.length
    ? options.changedSince
    : undefined;
  if (options.force && changedSince !== undefined) {
    console.error(
      'Error: --force uploads every file and --changed-since uploads only changed ones; pass one of them.',
    );
    process.exit(1);
  }

  try {
    const pusher = new RealmPusher(
      {
        realmUrl,
        localDir,
        deleteRemote: options.delete,
        dryRun: options.dryRun,
        force: options.force,
        realmEvents: options.realmEvents,
        atomicBatchSize: options.atomicBatchSize,
        changedSince,
        confirmPolicyAudit: options.confirmPolicyAudit,
      },
      authenticator,
    );

    await pusher.sync();

    if (pusher.refused) {
      process.exit(1);
    } else if (pusher.hasError) {
      console.log('Push did not complete successfully. View logs for details');
      process.exit(2);
    } else {
      console.log('Push completed successfully');
    }
    return pusher.definitions;
  } catch (error) {
    console.error('Push failed:', error);
    process.exit(1);
  }
}
