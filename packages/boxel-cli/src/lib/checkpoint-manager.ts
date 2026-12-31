import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { isProtectedFile } from './realm-sync-base.ts';
import { warnLocalCheckpointsDeprecated } from './local-checkpoints-deprecation.ts';

export interface Checkpoint {
  hash: string;
  shortHash: string;
  message: string;
  description: string;
  date: Date;
  isMajor: boolean;
  filesChanged: number;
  insertions: number;
  deletions: number;
  source: 'local' | 'remote' | 'manual';
  isMilestone: boolean;
  milestoneName?: string;
}

export interface CheckpointChange {
  file: string;
  status: 'added' | 'modified' | 'deleted';
}

// Prefix of the directory `init()` builds a history repo in before
// publishing it. A dot-name, so workspace scans skip it.
const INIT_STAGING_PREFIX = '.boxel-history-init-';
// A staging directory older than this belongs to an init() that will never
// finish: a build is four git commands, seconds at worst.
const STALE_STAGING_MS = 10 * 60 * 1000;
const PUBLISH_ATTEMPTS = 5;

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export class CheckpointManager {
  private workspaceDir: string;
  private gitDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.gitDir = path.join(this.workspaceDir, '.boxel-history');
  }

  /**
   * Creates the history repo, publishing its `.git` in one step.
   *
   * Readers take `.git` existing to mean there is a history to read
   * (`isInitialized`), and a `realm watch` flush initializes the history
   * while `boxel realm history` or a test may be reading it. `git init`
   * creates `.git` before it writes HEAD, and the bootstrap commit takes
   * three more git commands, so a repo built in place is visible to readers
   * half-written — "not a git repository" before HEAD exists, an unborn HEAD
   * after. The repo is built in a staging directory instead, and its
   * finished `.git` renamed into place. The staging directory sits in the
   * workspace, so the rename stays on one filesystem; its name starts with a
   * dot, so workspace scans skip it.
   *
   * Concurrent callers each build their own and the first rename wins; the
   * others find `.git` taken and discard theirs.
   *
   * A process killed mid-build leaves its staging directory behind, holding
   * a complete repo that an enclosing git repo would stage as an embedded
   * one. Every call removes staging directories older than any build takes
   * (`STALE_STAGING_MS`), including when the history already exists.
   */
  async init(): Promise<void> {
    await this.removeStaleStagingDirs();
    const gitPath = path.join(this.gitDir, '.git');
    if (await pathExists(gitPath)) {
      return;
    }
    await fs.mkdir(this.gitDir, { recursive: true });

    const stagingDir = await fs.mkdtemp(
      path.join(this.workspaceDir, INIT_STAGING_PREFIX),
    );
    try {
      const git = (...args: string[]) =>
        this.spawnGit(args, () => false, undefined, stagingDir);
      await git('init');
      await git('config', 'user.email', 'boxel-cli@local');
      await git('config', 'user.name', 'Boxel CLI');
      await git(
        'commit',
        '--allow-empty',
        '-m',
        '[init] Initialize checkpoint history',
      );
      await this.publishGitDir(path.join(stagingDir, '.git'), gitPath);
    } finally {
      // Best-effort: a staging directory that can't be removed is swept by a
      // later init(), and must not replace the outcome of the build — a
      // published history, or the git error that explains a failed one.
      await fs
        .rm(stagingDir, { recursive: true, force: true, maxRetries: 3 })
        .catch(() => {});
    }
  }

  // Renames the finished `.git` into place. Renaming a directory onto a
  // non-empty one fails (ENOTEMPTY on Linux, EEXIST or EPERM elsewhere), which
  // is how a concurrent init() that published first shows up: whatever the
  // code, the history is in place exactly when `.git` now exists. On Windows a
  // rename can also fail transiently (EPERM, EACCES, EBUSY) while a scanner or
  // indexer holds a handle inside the directory, so those are retried while
  // `.git` is still absent.
  private async publishGitDir(from: string, to: string): Promise<void> {
    const transient = new Set(['EPERM', 'EACCES', 'EBUSY']);
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(from, to);
        return;
      } catch (err: any) {
        if (await pathExists(to)) {
          return;
        }
        if (attempt >= PUBLISH_ATTEMPTS || !transient.has(err?.code)) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }

  private async removeStaleStagingDirs(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.workspaceDir);
    } catch {
      return;
    }
    const now = Date.now();
    await Promise.all(
      entries
        .filter((name) => name.startsWith(INIT_STAGING_PREFIX))
        .map(async (name) => {
          const dir = path.join(this.workspaceDir, name);
          try {
            const { mtimeMs } = await fs.stat(dir);
            if (now - mtimeMs > STALE_STAGING_MS) {
              await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
            }
          } catch {
            // Gone already, or unremovable for now; a later call retries.
          }
        }),
    );
  }

  async isInitialized(): Promise<boolean> {
    return pathExists(path.join(this.gitDir, '.git'));
  }

  /**
   * True once the history repo holds a commit to read.
   *
   * `.git` existing is not enough on its own. `init()` never publishes one
   * without its bootstrap commit, but a history repo created another way —
   * `git init` by hand, or another boxel-cli version — can have an unborn
   * HEAD, a state `git log` refuses outright ("your current branch 'master'
   * does not have any commits yet") rather than reporting an empty history.
   */
  private async hasCommits(): Promise<boolean> {
    // `rev-parse --verify --quiet` exits 1 with no output when the revision
    // does not resolve, which is the unborn-HEAD answer. Only that code is
    // tolerated: a repository git cannot read at all exits 128, and must
    // surface rather than read as "no history".
    const head = await this.spawnGit(
      ['rev-parse', '--verify', '--quiet', 'HEAD'],
      (code) => code === 1,
    );
    return head.trim().length > 0;
  }

  private async syncFilesToHistory(): Promise<void> {
    const files = await this.getWorkspaceFiles();
    const fileSet = new Set(files);

    const historyFiles = await this.getHistoryFiles();
    await Promise.all(
      historyFiles.map(async (file) => {
        if (!fileSet.has(file)) {
          const historyPath = path.join(this.gitDir, file);
          try {
            await fs.unlink(historyPath);
          } catch (err: any) {
            if (err.code !== 'ENOENT') throw err;
          }
        }
      }),
    );

    await Promise.all(
      files.map(async (file) => {
        const srcPath = path.join(this.workspaceDir, file);
        const destPath = path.join(this.gitDir, file);

        const destDir = path.dirname(destPath);
        await fs.mkdir(destDir, { recursive: true });

        await fs.copyFile(srcPath, destPath);
      }),
    );
  }

  private async getWorkspaceFiles(): Promise<string[]> {
    const files: string[] = [];

    const scan = async (dir: string, prefix = ''): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err: any) {
        if (err.code === 'ENOENT') return;
        throw err;
      }

      await Promise.all(
        entries.map(async (entry) => {
          if (
            entry.name === '.boxel-history' ||
            entry.name === '.boxel-sync.json' ||
            entry.name === 'node_modules'
          ) {
            return;
          }
          if (entry.name.startsWith('.')) {
            return;
          }

          const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

          if (entry.isDirectory()) {
            await scan(path.join(dir, entry.name), relPath);
          } else {
            files.push(relPath);
          }
        }),
      );
    };

    await scan(this.workspaceDir);
    return files;
  }

  private async getHistoryFiles(): Promise<string[]> {
    const files: string[] = [];

    const scan = async (dir: string, prefix = ''): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err: any) {
        if (err.code === 'ENOENT') return;
        throw err;
      }

      await Promise.all(
        entries.map(async (entry) => {
          if (entry.name === '.git') return;

          const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

          if (entry.isDirectory()) {
            await scan(path.join(dir, entry.name), relPath);
          } else {
            files.push(relPath);
          }
        }),
      );
    };

    await scan(this.gitDir);
    return files;
  }

  async detectCurrentChanges(): Promise<CheckpointChange[]> {
    if (!(await this.isInitialized())) {
      const files = await this.getWorkspaceFiles();
      return files.map((file) => ({ file, status: 'added' as const }));
    }

    await this.syncFilesToHistory();

    // Do not trim leading whitespace: porcelain lines look like " M file"
    // for unstaged modifications, and the leading space is part of the
    // two-char status code.
    const statusOutput = (await this.git('status', '--porcelain')).replace(
      /\n+$/,
      '',
    );
    if (!statusOutput) {
      return [];
    }

    const changes: CheckpointChange[] = [];
    for (const line of statusOutput.split('\n')) {
      if (!line) continue;

      const statusCode = line.substring(0, 2);
      const file = line.substring(3);

      if (statusCode.includes('R')) {
        const arrowIndex = file.indexOf(' -> ');
        if (arrowIndex !== -1) {
          const oldFile = file.substring(0, arrowIndex);
          const newFile = file.substring(arrowIndex + 4);
          changes.push({ file: oldFile, status: 'deleted' });
          changes.push({ file: newFile, status: 'added' });
          continue;
        }
      }

      if (statusCode.includes('D')) {
        changes.push({ file, status: 'deleted' });
      } else if (
        statusCode.includes('A') ||
        statusCode.includes('C') ||
        statusCode === '??'
      ) {
        changes.push({ file, status: 'added' });
      } else if (
        statusCode.includes('M') ||
        statusCode.includes('U') ||
        statusCode.includes('T')
      ) {
        changes.push({ file, status: 'modified' });
      }
    }

    return changes;
  }

  async createCheckpoint(
    source: 'local' | 'remote' | 'manual',
    changes: CheckpointChange[],
    customMessage?: string,
  ): Promise<Checkpoint | null> {
    // Unconditional: init() returns early on an existing history, after
    // sweeping staging directories an interrupted init() left behind.
    await this.init();

    await this.syncFilesToHistory();

    await this.git('add', '-A');

    const statusOutput = await this.git('status', '--porcelain');
    if (!statusOutput.trim()) {
      return null;
    }

    const isMajor = this.classifyChanges(changes);

    const { message, description } = customMessage
      ? { message: customMessage, description: '' }
      : this.generateCommitMessage(source, changes, isMajor);

    const prefix = isMajor ? '[MAJOR]' : '[minor]';
    const sourceTag = `[${source}]`;
    const fullMessage = `${prefix} ${sourceTag} ${message}${description ? '\n\n' + description : ''}`;

    // The message goes on stdin: a push of a few thousand files lists every
    // one, which outgrows the 128 KB Linux allows a single argument (E2BIG).
    await this.spawnGit(['commit', '-F', '-'], () => false, fullMessage);

    // Every command that writes a checkpoint, implicitly or not, says once
    // that local checkpoints are going away.
    warnLocalCheckpointsDeprecated();

    const hash = (await this.git('rev-parse', 'HEAD')).trim();
    const shortHash = hash.substring(0, 7);

    return {
      hash,
      shortHash,
      message,
      description,
      date: new Date(),
      isMajor,
      filesChanged: changes.length,
      insertions: 0,
      deletions: 0,
      source,
      isMilestone: false,
    };
  }

  private classifyChanges(changes: CheckpointChange[]): boolean {
    if (changes.length > 3) return true;

    for (const change of changes) {
      if (change.status === 'added' || change.status === 'deleted') return true;
      if (change.file.endsWith('.gts')) return true;
    }

    return false;
  }

  private generateCommitMessage(
    source: 'local' | 'remote' | 'manual',
    changes: CheckpointChange[],
    _isMajor: boolean,
  ): { message: string; description: string } {
    const sourceLabel =
      source === 'local' ? 'Push' : source === 'remote' ? 'Pull' : 'Manual';

    if (changes.length === 0) {
      return {
        message: `${sourceLabel}: No changes detected`,
        description: '',
      };
    }

    if (changes.length === 1) {
      const change = changes[0];
      const action =
        change.status === 'added'
          ? 'Add'
          : change.status === 'deleted'
            ? 'Delete'
            : 'Update';
      return {
        message: `${sourceLabel}: ${action} ${change.file}`,
        description: '',
      };
    }

    const added = changes.filter((c) => c.status === 'added');
    const modified = changes.filter((c) => c.status === 'modified');
    const deleted = changes.filter((c) => c.status === 'deleted');

    const parts: string[] = [];
    if (added.length > 0) parts.push(`+${added.length}`);
    if (modified.length > 0) parts.push(`~${modified.length}`);
    if (deleted.length > 0) parts.push(`-${deleted.length}`);

    const message = `${sourceLabel}: ${changes.length} files (${parts.join(', ')})`;

    const lines: string[] = [];
    if (added.length > 0) {
      lines.push('Added:');
      added.forEach((c) => lines.push(`  + ${c.file}`));
    }
    if (modified.length > 0) {
      lines.push('Modified:');
      modified.forEach((c) => lines.push(`  ~ ${c.file}`));
    }
    if (deleted.length > 0) {
      lines.push('Deleted:');
      deleted.forEach((c) => lines.push(`  - ${c.file}`));
    }

    return { message, description: lines.join('\n') };
  }

  async getCheckpoints(limit = 50): Promise<Checkpoint[]> {
    if (!(await this.isInitialized()) || !(await this.hasCommits())) {
      return [];
    }

    const format = '%H|%h|%s|%aI|%an';
    const log = await this.git('log', `--format=${format}`, `-${limit}`);

    if (!log.trim()) {
      return [];
    }

    const milestones = await this.getAllMilestones();

    const lines = log
      .trim()
      .split('\n')
      // The `[init]` bootstrap commit created by init() is an internal
      // bookkeeping commit, not a user-visible checkpoint.
      .filter((line) => {
        const subject = line.split('|')[2] ?? '';
        return !subject.startsWith('[init]');
      });

    return Promise.all(
      lines.map((line) => this.parseCheckpointLine(line, milestones)),
    );
  }

  private async parseCheckpointLine(
    line: string,
    milestones: Map<string, string>,
  ): Promise<Checkpoint> {
    const [hash, shortHash, subject, dateStr] = line.split('|');

    const isMajor = subject.includes('[MAJOR]');
    const source = subject.includes('[local]')
      ? ('local' as const)
      : subject.includes('[remote]')
        ? ('remote' as const)
        : ('manual' as const);

    const message = subject
      .replace(/\[(MAJOR|minor)\]\s*/i, '')
      .replace(/\[(local|remote|manual)\]\s*/i, '');

    const stats = await this.getCommitStats(hash);

    const milestoneName = milestones.get(hash);
    const isMilestone = !!milestoneName;

    return {
      hash,
      shortHash,
      message,
      description: '',
      date: new Date(dateStr),
      isMajor,
      source,
      isMilestone,
      milestoneName,
      ...stats,
    };
  }

  private async getCommitStats(hash: string): Promise<{
    filesChanged: number;
    insertions: number;
    deletions: number;
  }> {
    try {
      const stat = await this.git('show', '--stat', '--format=', hash);
      const lines = stat.trim().split('\n');
      const summaryLine = lines[lines.length - 1] || '';

      const filesMatch = summaryLine.match(/(\d+) files? changed/);
      const insertMatch = summaryLine.match(/(\d+) insertions?/);
      const deleteMatch = summaryLine.match(/(\d+) deletions?/);

      return {
        filesChanged: filesMatch ? parseInt(filesMatch[1]) : 0,
        insertions: insertMatch ? parseInt(insertMatch[1]) : 0,
        deletions: deleteMatch ? parseInt(deleteMatch[1]) : 0,
      };
    } catch {
      return { filesChanged: 0, insertions: 0, deletions: 0 };
    }
  }

  async getChangedFiles(hash: string): Promise<string[]> {
    const output = await this.git('show', '--name-only', '--format=', hash);
    return output.trim().split('\n').filter(Boolean);
  }

  async getDiff(hash: string): Promise<string> {
    return this.git('show', '--format=', hash);
  }

  async restore(hash: string): Promise<void> {
    const currentFiles = await this.getHistoryFiles();
    await Promise.all(
      currentFiles.map(async (file) => {
        const filePath = path.join(this.gitDir, file);
        try {
          await fs.unlink(filePath);
        } catch (err: any) {
          if (err.code !== 'ENOENT') throw err;
        }
      }),
    );

    await this.git('checkout', hash, '--', '.');

    const historyFiles = await this.getHistoryFiles();
    const historyFileSet = new Set(historyFiles);
    const workspaceFiles = await this.getWorkspaceFiles();

    await Promise.all(
      workspaceFiles.map(async (file) => {
        if (isProtectedFile(file)) return;
        if (!historyFileSet.has(file)) {
          const filePath = path.join(this.workspaceDir, file);
          try {
            await fs.unlink(filePath);
          } catch (err: any) {
            if (err.code !== 'ENOENT') throw err;
          }
        }
      }),
    );

    await Promise.all(
      historyFiles.map(async (file) => {
        if (isProtectedFile(file)) return;
        const srcPath = path.join(this.gitDir, file);
        const destPath = path.join(this.workspaceDir, file);

        const destDir = path.dirname(destPath);
        await fs.mkdir(destDir, { recursive: true });

        await fs.copyFile(srcPath, destPath);
      }),
    );

    await this.git('checkout', 'HEAD', '--', '.');
  }

  async markMilestone(
    hashOrIndex: string | number,
    name: string,
  ): Promise<{ hash: string; name: string } | null> {
    if (!(await this.isInitialized())) {
      return null;
    }

    let hash: string;
    if (typeof hashOrIndex === 'number') {
      const checkpoints = await this.getCheckpoints(hashOrIndex + 1);
      if (hashOrIndex < 1 || hashOrIndex > checkpoints.length) {
        return null;
      }
      hash = checkpoints[hashOrIndex - 1].hash;
    } else {
      hash = hashOrIndex;
    }

    const tagName = `milestone/${name.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9\-_.]/g, '')}`;

    try {
      await this.git('tag', '-a', tagName, hash, '-m', `Milestone: ${name}`);
      return { hash, name };
    } catch {
      return null;
    }
  }

  async unmarkMilestone(hashOrIndex: string | number): Promise<boolean> {
    if (!(await this.isInitialized())) {
      return false;
    }

    let hash: string;
    if (typeof hashOrIndex === 'number') {
      const checkpoints = await this.getCheckpoints(hashOrIndex + 1);
      if (hashOrIndex < 1 || hashOrIndex > checkpoints.length) {
        return false;
      }
      hash = checkpoints[hashOrIndex - 1].hash;
    } else {
      hash = hashOrIndex;
    }

    const tags = await this.getMilestoneTags(hash);
    if (tags.length === 0) {
      return false;
    }

    for (const tag of tags) {
      try {
        await this.git('tag', '-d', tag);
      } catch {
        // Ignore errors
      }
    }

    return true;
  }

  private async getMilestoneTags(hash: string): Promise<string[]> {
    try {
      const output = await this.git('tag', '--points-at', hash);
      return output
        .trim()
        .split('\n')
        .filter((tag) => tag.startsWith('milestone/'))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  private async getAllMilestones(): Promise<Map<string, string>> {
    const milestones = new Map<string, string>();
    try {
      const tags = await this.git('tag', '-l', 'milestone/*');
      for (const tag of tags.trim().split('\n').filter(Boolean)) {
        try {
          const hash = (await this.git('rev-list', '-1', tag)).trim();
          const name = tag.replace('milestone/', '').replace(/-/g, ' ');
          milestones.set(hash, name);
        } catch {
          // Ignore invalid tags
        }
      }
    } catch {
      // No tags
    }
    return milestones;
  }

  async getMilestones(): Promise<Checkpoint[]> {
    if (!(await this.isInitialized())) {
      return [];
    }
    const milestones = await this.getAllMilestones();
    if (milestones.size === 0) {
      return [];
    }

    // Enumerate from the milestone tags directly so the result is complete
    // regardless of how deep the tagged checkpoints sit in history. `--no-walk`
    // limits `git log` to just the listed commits — no traversal, no implicit
    // cap.
    const format = '%H|%h|%s|%aI|%an';
    const log = await this.git(
      'log',
      '--no-walk',
      `--format=${format}`,
      ...milestones.keys(),
    );

    if (!log.trim()) {
      return [];
    }

    return Promise.all(
      log
        .trim()
        .split('\n')
        .map((line) => this.parseCheckpointLine(line, milestones)),
    );
  }

  // Ephemeral checkpoint repos never benefit from git's background
  // housekeeping. Left enabled, a commit forks a detached
  // `git maintenance run --auto` that races the next command's ref/object
  // reads on the same repo, surfacing intermittently as
  // "fatal: could not parse HEAD" partway through a rapid commit loop. Passing
  // these per invocation (rather than writing them at init) applies them to
  // every repo however it is initialized and overrides any inherited
  // global/system git config.
  private static readonly gitConfigArgs = [
    '-c',
    'gc.auto=0',
    '-c',
    'maintenance.auto=false',
  ];

  private git(...args: string[]): Promise<string> {
    // `status` answers through its exit code rather than through failure — a
    // dirty tree is non-zero — so nothing it returns is an error.
    return this.spawnGit(
      args,
      args.includes('status') ? () => true : () => false,
    );
  }

  /**
   * @param isAnswer decides which non-zero exit codes are part of the
   * command's answer rather than a failure. Everything else still rejects, so
   * a fatal (git uses 128: no repository, dubious ownership, a corrupt object
   * store) is never mistaken for a negative result.
   * @param repoDir the repository's working directory; the history repo
   * unless `init()` is building one in its staging directory.
   */
  private spawnGit(
    args: string[],
    isAnswer: (code: number | null) => boolean,
    input?: string,
    repoDir: string = this.gitDir,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        'git',
        [...CheckpointManager.gitConfigArgs, ...args],
        {
          cwd: repoDir,
          // A terminal sends Ctrl+C to its whole foreground process group. In
          // a group of its own, git isn't interrupted along with the CLI, so a
          // watch that is stopping can finish its checkpoint. On Windows
          // `detached` would open a console window instead.
          detached: process.platform !== 'win32',
        },
      );

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf-8');
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf-8');
      });

      child.on('error', (err) => reject(err));
      // A git that exits before reading its input reports through `close`.
      child.stdin.on('error', () => {});
      child.stdin.end(input);

      child.on('close', (code) => {
        if (code !== 0 && !isAnswer(code)) {
          reject(
            new Error(
              `git ${args.join(' ')} failed: ${stderr.trim()}` +
                this.describeHeadState(repoDir),
            ),
          );
          return;
        }
        resolve(stdout);
      });
    });
  }

  // Best-effort snapshot of what HEAD points to and whether that commit object
  // exists, to make a "could not parse HEAD" recurrence diagnosable from the CI
  // log alone. Only ever runs after a git command has already failed, so it
  // must never throw. `object=absent` means the store does not hold the commit
  // HEAD names — the crux of that failure; `object=present` points at a
  // ref/index problem instead; `object=unknown` if the existence check itself
  // could not run.
  //
  // When HEAD cannot be read at all, it instead lists what `.git` does hold
  // and the init() staging directories present in the workspace. init()
  // never publishes a `.git` without HEAD, so such a `.git` came from
  // something else — `git init` by hand, another boxel-cli version, a copy
  // or a cleanup that stopped partway — and the entries it holds show how far
  // that got. Staging directories show whether this CLI's init() has run in
  // the workspace, and one that stays listed marks an init() that was
  // interrupted.
  private describeHeadState(repoDir: string): string {
    const gitInternalDir = path.join(repoDir, '.git');
    try {
      const head = readFileSync(
        path.join(gitInternalDir, 'HEAD'),
        'utf-8',
      ).trim();
      let oid = head;
      if (head.startsWith('ref:')) {
        const ref = head.slice('ref:'.length).trim();
        oid = this.resolveRef(gitInternalDir, ref) ?? '(unresolved)';
      }
      let object = 'n/a';
      if (/^[0-9a-f]{40}$/.test(oid)) {
        object = this.objectExists(oid, repoDir);
      }
      return ` [head-state: HEAD=${JSON.stringify(head)} oid=${oid} object=${object}]`;
    } catch (err) {
      return (
        ` [head-state unavailable: ${(err as Error).message};` +
        ` .git holds ${this.listEntries(gitInternalDir)};` +
        ` init staging dirs: ${this.listEntries(this.workspaceDir, INIT_STAGING_PREFIX)}]`
      );
    }
  }

  // Sorted entry names of `dir` (optionally only those starting with
  // `prefix`), or why they could not be read. Diagnostic only; never throws.
  private listEntries(dir: string, prefix = ''): string {
    try {
      const names = readdirSync(dir)
        .filter((name) => name.startsWith(prefix))
        .sort();
      return names.length ? `[${names.join(', ')}]` : '[]';
    } catch (err) {
      return `(unreadable: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;
    }
  }

  // `git cat-file -e` is authoritative across both loose and packed storage,
  // unlike a bare loose-object file check — a commit may live in a pack rather
  // than as a loose object. Kept synchronous and bounded so the failure path
  // stays best-effort: a spawn error or timeout reads as "unknown" rather than
  // throwing.
  private objectExists(
    oid: string,
    repoDir: string,
  ): 'present' | 'absent' | 'unknown' {
    try {
      const res = spawnSync(
        'git',
        [...CheckpointManager.gitConfigArgs, 'cat-file', '-e', oid],
        { cwd: repoDir, timeout: 5000 },
      );
      if (res.error) {
        return 'unknown';
      }
      return res.status === 0 ? 'present' : 'absent';
    } catch {
      return 'unknown';
    }
  }

  private resolveRef(gitInternalDir: string, ref: string): string | null {
    try {
      return readFileSync(path.join(gitInternalDir, ref), 'utf-8').trim();
    } catch {
      // Loose ref absent — fall back to packed-refs.
      try {
        const packed = readFileSync(
          path.join(gitInternalDir, 'packed-refs'),
          'utf-8',
        );
        for (const line of packed.split('\n')) {
          if (line.endsWith(` ${ref}`)) {
            return line.slice(0, 40);
          }
        }
      } catch {
        // No packed-refs file; nothing more to try.
      }
      return null;
    }
  }
}
