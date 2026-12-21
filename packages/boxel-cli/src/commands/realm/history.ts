import * as fs from 'fs';
import type { Command } from 'commander';
import type { RealmIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import {
  CheckpointManager,
  type Checkpoint,
} from '../../lib/checkpoint-manager.ts';
import { findCheckpoint } from '../../lib/find-checkpoint.ts';
import { prompt } from '../../lib/prompt.ts';
import { isPrefixForm } from '@cardstack/runtime-common/realm-identifiers';
import { cliLog } from '../../lib/cli-log.ts';
import { warnLocalCheckpointsDeprecated } from '../../lib/local-checkpoints-deprecation.ts';
import {
  groupPushes,
  readRealmHistory,
  type HistoryEntry,
  type HistoryPage,
  type PendingWrite,
  type RevisionSummary,
} from '../../lib/realm-history.ts';
import { resolveRealmNetwork } from '../../lib/resolve-realm-identifier.ts';
import {
  BOLD,
  DIM,
  FG_CYAN,
  FG_GREEN,
  FG_MAGENTA,
  FG_RED,
  FG_YELLOW,
  RESET,
} from '../../lib/colors.ts';

const DEFAULT_LIMIT = 100;

export interface HistoryOptions {
  /** A 1-based index, short hash, or full hash to restore. */
  restore?: string;
  /** Create a manual checkpoint with this commit message. */
  message?: string;
  /** Max checkpoints to list or consider for restore. Defaults to 100. */
  limit?: number;
}

export interface HistoryResult {
  ok: boolean;
  /** Populated in view mode. */
  checkpoints?: Checkpoint[];
  /** True when the listing was capped by `limit` (view mode only). */
  truncated?: boolean;
  /** Populated when `--message` created a checkpoint. */
  created?: Checkpoint;
  /** Populated when `--restore` restored a checkpoint. */
  restored?: Checkpoint;
  error?: string;
}

type StepResult<T> = ({ ok: true } & T) | { ok: false; error: string };

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function listCheckpointsStep(
  workspaceDir: string,
  limit: number,
): Promise<StepResult<{ checkpoints: Checkpoint[]; truncated: boolean }>> {
  if (!fs.existsSync(workspaceDir)) {
    return { ok: false, error: `Directory not found: ${workspaceDir}` };
  }
  try {
    const manager = new CheckpointManager(workspaceDir);
    if (!(await manager.isInitialized())) {
      return { ok: true, checkpoints: [], truncated: false };
    }
    // Fetch one extra so we can detect truncation without a separate count query.
    const fetched = await manager.getCheckpoints(limit + 1);
    const truncated = fetched.length > limit;
    const checkpoints = truncated ? fetched.slice(0, limit) : fetched;
    return { ok: true, checkpoints, truncated };
  } catch (e) {
    return {
      ok: false,
      error: `Failed to read checkpoint history: ${errorMessage(e)}`,
    };
  }
}

async function createManualCheckpointStep(
  workspaceDir: string,
  rawMessage: string,
): Promise<StepResult<{ created: Checkpoint }>> {
  if (!fs.existsSync(workspaceDir)) {
    return { ok: false, error: `Directory not found: ${workspaceDir}` };
  }
  const message = rawMessage.trim();
  if (!message) {
    return { ok: false, error: '--message must not be empty.' };
  }
  try {
    const manager = new CheckpointManager(workspaceDir);
    if (!(await manager.isInitialized())) {
      await manager.init();
    }
    const changes = await manager.detectCurrentChanges();
    const created = await manager.createCheckpoint('manual', changes, message);
    if (!created) {
      return { ok: false, error: 'No changes to checkpoint.' };
    }
    return { ok: true, created };
  } catch (e) {
    return {
      ok: false,
      error: `Failed to create checkpoint: ${errorMessage(e)}`,
    };
  }
}

async function resolveCheckpointRefStep(
  workspaceDir: string,
  ref: string,
  limit: number,
): Promise<StepResult<{ target: Checkpoint }>> {
  if (!fs.existsSync(workspaceDir)) {
    return { ok: false, error: `Directory not found: ${workspaceDir}` };
  }
  try {
    const manager = new CheckpointManager(workspaceDir);
    if (!(await manager.isInitialized())) {
      return {
        ok: false,
        error:
          'No checkpoint history found for this workspace. ' +
          'Checkpoints are created automatically during sync operations.',
      };
    }
    const checkpoints = await manager.getCheckpoints(limit);
    const found = findCheckpoint(ref, checkpoints);
    if (found.kind === 'none') {
      return {
        ok: false,
        error: `Checkpoint not found: ${ref}. Use a number (1-${checkpoints.length}) or a commit hash.`,
      };
    }
    if (found.kind === 'ambiguous') {
      const sample = found.matches
        .slice(0, 5)
        .map((cp) => cp.shortHash)
        .join(', ');
      const more = found.matches.length > 5 ? ', …' : '';
      return {
        ok: false,
        error: `Ambiguous reference: ${ref} matches ${found.matches.length} checkpoints (${sample}${more}). Use a longer prefix or full hash.`,
      };
    }
    return { ok: true, target: found.target };
  } catch (e) {
    return {
      ok: false,
      error: `Failed to read checkpoint history: ${errorMessage(e)}`,
    };
  }
}

async function restoreCheckpointStep(
  workspaceDir: string,
  hash: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!fs.existsSync(workspaceDir)) {
    return { ok: false, error: `Directory not found: ${workspaceDir}` };
  }
  try {
    const manager = new CheckpointManager(workspaceDir);
    if (!(await manager.isInitialized())) {
      return {
        ok: false,
        error: 'No checkpoint history found for this workspace.',
      };
    }
    await manager.restore(hash);
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: `Failed to restore checkpoint: ${errorMessage(e)}`,
    };
  }
}

/**
 * View, restore, or create checkpoints in a workspace's local
 * `.boxel-history/` git repo. Pure local — does not touch the realm server.
 *
 * Programmatic API. Restores immediately without prompting; the CLI wraps
 * this with a TTY confirmation step (see `registerHistoryCommand`).
 */
export async function realmHistory(
  workspaceDir: string,
  options: HistoryOptions = {},
): Promise<HistoryResult> {
  if (options.restore !== undefined && options.message !== undefined) {
    return {
      ok: false,
      error: 'Only one of --restore or --message may be specified.',
    };
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit <= 0)
  ) {
    return { ok: false, error: 'limit must be a positive integer.' };
  }
  const limit = options.limit ?? DEFAULT_LIMIT;

  if (options.message !== undefined) {
    const r = await createManualCheckpointStep(workspaceDir, options.message);
    return r.ok
      ? { ok: true, created: r.created }
      : { ok: false, error: r.error };
  }

  if (options.restore !== undefined) {
    const resolved = await resolveCheckpointRefStep(
      workspaceDir,
      options.restore,
      limit,
    );
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const restored = await restoreCheckpointStep(
      workspaceDir,
      resolved.target.hash,
    );
    if (!restored.ok) return { ok: false, error: restored.error };
    return { ok: true, restored: resolved.target };
  }

  const r = await listCheckpointsStep(workspaceDir, limit);
  return r.ok
    ? { ok: true, checkpoints: r.checkpoints, truncated: r.truncated }
    : { ok: false, error: r.error };
}

function formatSourceTag(source: 'local' | 'remote' | 'manual'): string {
  if (source === 'local') return `${FG_GREEN}LOCAL${RESET}`;
  if (source === 'remote') return `${FG_CYAN}SERVER${RESET}`;
  return `${FG_MAGENTA}MANUAL${RESET}`;
}

export function formatRelativeDate(date: Date): string {
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 7)
    return `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
  if (days > 0) return `${days} day${days === 1 ? '' : 's'} ago`;
  if (hours > 0) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  if (minutes > 0) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  return 'just now';
}

function printCheckpoints(
  checkpoints: Checkpoint[],
  truncated: boolean,
  limit: number,
): void {
  if (checkpoints.length === 0) {
    console.log('No checkpoints found.');
    return;
  }
  console.log(`\n${BOLD}Checkpoint History${RESET}\n`);
  const width = String(checkpoints.length).length;
  checkpoints.forEach((cp, i) => {
    const num = i + 1;
    const numLabel = `${DIM}${String(num).padStart(width, ' ')}${RESET}`;
    const majorTag = cp.isMajor
      ? `${FG_YELLOW}[MAJOR]${RESET}`
      : `${DIM}[minor]${RESET}`;
    const milestoneTag = cp.isMilestone
      ? `${FG_YELLOW}⭐${RESET} ${FG_MAGENTA}[${cp.milestoneName}]${RESET} `
      : '';
    console.log(
      `${numLabel} ${FG_YELLOW}${cp.shortHash}${RESET} ${milestoneTag}${formatSourceTag(cp.source)} ${majorTag} ${cp.message} ${DIM}(${cp.filesChanged} files)${RESET}`,
    );
    console.log(`   ${DIM}${formatRelativeDate(cp.date)}${RESET}\n`);
  });
  if (truncated) {
    console.log(
      `${DIM}Showing first ${limit} checkpoints. Pass --limit <n> to see more.${RESET}`,
    );
  }
  console.log(
    `${DIM}Restore: boxel realm history <local-dir> -r <ref>${RESET}`,
  );
}

function parseLimit(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const n = parseInt(raw, 10);
  return n > 0 ? n : null;
}

function bailout(msg: string): never {
  console.error(`${FG_RED}Error:${RESET} ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// The realm's own history: every revision realm-historian recorded, read
// from the realm server.
// ---------------------------------------------------------------------------

// How many revisions `boxel realm history --realm` lists by default.
const DEFAULT_SERVER_LIMIT = 20;
const MAX_SERVER_LIMIT = 500;

export function authorLabel(
  author: string,
  authors: Record<string, string>,
): string {
  let name = authors[author];
  return name ? `${name} <${author}>` : author;
}

export function revisionMeta(
  revision: RevisionSummary,
  authors: Record<string, string>,
): string {
  let channel = revision.trailers?.['Boxel-Channel']?.[0];
  return [
    authorLabel(revision.author, authors),
    channel,
    formatRelativeDate(new Date(revision.timestamp)),
  ]
    .filter(Boolean)
    .join(' · ');
}

const DIFF_OMITTED: Record<string, string> = {
  binary: 'binary file',
  'too-large': 'diff too large to show',
  budget:
    "past this answer's diff budget; `boxel realm show <revision>` shows it",
  'content-not-kept': 'content not kept',
};

export function colorDiffLine(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---'))
    return `${BOLD}${line}${RESET}`;
  if (line.startsWith('+')) return `${FG_GREEN}${line}${RESET}`;
  if (line.startsWith('-')) return `${FG_RED}${line}${RESET}`;
  if (line.startsWith('@@')) return `${FG_CYAN}${line}${RESET}`;
  return line;
}

/**
 * A revision as `boxel realm history` and `boxel realm show` print it: its id
 * and subject, who made it, how and when, and the paths it changed, with each
 * change's diff when `diff` is set and the revision carries them.
 */
export function revisionLines(
  revision: RevisionSummary,
  authors: Record<string, string>,
  opts: { diff?: boolean; fullId?: boolean } = {},
): string[] {
  let [subject, ...body] = revision.message.trimEnd().split('\n');
  let id = opts.fullId ? revision.id : revision.id.slice(0, 10);
  let lines = [
    `${FG_YELLOW}${id}${RESET} ${subject}${revision.gap ? ` ${DIM}[recorded after the fact]${RESET}` : ''}`,
    `    ${DIM}${revisionMeta(revision, authors)}${RESET}`,
  ];
  for (let line of body) {
    if (line.trim()) lines.push(`    ${DIM}${line}${RESET}`);
  }
  for (let change of revision.changes) {
    lines.push(`    ${change.status} ${change.path}`);
  }
  // A write a later write replaced before it was recorded: realm-historian
  // records that it happened, by whom, but not what it held.
  let superseded = revision.trailers?.['Boxel-Superseded'] ?? [];
  if (revision.changes.length === 0 && superseded.length > 0) {
    for (let path of superseded) {
      lines.push(
        `    ${DIM}~ ${path} (replaced by a later write; content not kept)${RESET}`,
      );
    }
  }
  if (opts.diff) {
    for (let change of revision.changes) {
      if (change.diff) {
        lines.push('');
        for (let line of change.diff.trimEnd().split('\n')) {
          lines.push(colorDiffLine(line));
        }
      } else if (change.diffOmitted) {
        lines.push(
          `    ${DIM}${change.path}: no diff (${DIFF_OMITTED[change.diffOmitted] ?? change.diffOmitted})${RESET}`,
        );
      }
    }
  }
  return lines;
}

// How many writes not yet recorded the text output lists; `--json` has all
// the realm answered.
const PENDING_SHOWN = 20;

function pendingLines(
  pending: PendingWrite[],
  authors: Record<string, string>,
  truncated: boolean,
): string[] {
  // The realm answers the oldest writes first, so when it cuts the list
  // short, the newest writes are the ones left out.
  let lines = [
    `${FG_MAGENTA}Not yet recorded${RESET} ${DIM}(${
      truncated
        ? `more than ${pending.length} writes; the newest are not listed, and the ones below are the latest of the oldest ${pending.length}`
        : `${pending.length} write${pending.length === 1 ? '' : 's'}, newest first`
    })${RESET}`,
  ];
  let shown = [...pending].reverse().slice(0, PENDING_SHOWN);
  for (let write of shown) {
    lines.push(
      `  ${FG_MAGENTA}•${RESET} ${DIM}${[authorLabel(write.author, authors), write.channel, formatRelativeDate(new Date(write.occurredAt))].join(' · ')}${RESET}`,
    );
    let shown = write.paths.slice(0, 5);
    for (let path of shown) {
      lines.push(`      ${path}`);
    }
    if (write.paths.length > shown.length) {
      lines.push(
        `      ${DIM}and ${write.paths.length - shown.length} more${RESET}`,
      );
    }
    if (write.paths.length === 0) {
      lines.push(`      ${DIM}(the whole realm)${RESET}`);
    }
  }
  if (pending.length > shown.length) {
    lines.push(
      `  ${DIM}and ${pending.length - shown.length} more; \`--json\` lists them${RESET}`,
    );
  }
  return lines;
}

function pushLines(
  entry: Extract<HistoryEntry, { kind: 'push' }>,
  authors: Record<string, string>,
  opts: { diff?: boolean },
): string[] {
  let members = entry.revisions.filter(({ inPush }) => inPush);
  let newest = members[0].revision;
  let changes = members.reduce(
    (sum, { revision }) => sum + revision.changes.length,
    0,
  );
  let lines = [
    `${BOLD}Push ${entry.pushId.slice(0, 8)}${RESET} ${DIM}${[
      authorLabel(newest.author, authors),
      `${members.length} revision${members.length === 1 ? '' : 's'}${entry.continued || entry.continues ? ' here' : ''}`,
      `${changes} change${changes === 1 ? '' : 's'}`,
      formatRelativeDate(new Date(newest.timestamp)),
    ].join(' · ')}${RESET}`,
  ];
  if (entry.continued) {
    lines.push(`  ${DIM}(continued: its newer revisions are above)${RESET}`);
  }
  for (let { revision, inPush } of entry.revisions) {
    let [first, ...rest] = revisionLines(revision, authors, opts);
    let bar = inPush ? '│' : `${DIM}┆${RESET}`;
    lines.push(
      `  ${bar} ${first}${inPush ? '' : ` ${DIM}(another write, made during the push)${RESET}`}`,
    );
    for (let line of rest) {
      lines.push(`  ${bar} ${line}`);
    }
  }
  if (entry.continues) {
    lines.push(
      `  ${DIM}(${entry.continues === 'below' ? 'continues below, after the revisions of another push' : 'may continue on the next page'})${RESET}`,
    );
  }
  return lines;
}

export function historyPageLines(
  page: HistoryPage,
  opts: { diff?: boolean; nextCommand?: (before: string) => string } = {},
): string[] {
  let lines: string[] = [];
  if (page.pending.length > 0) {
    lines.push(
      ...pendingLines(
        page.pending,
        page.authors,
        Boolean(page.pendingTruncated),
      ),
      '',
    );
  }
  if (page.revisions.length === 0) {
    lines.push(
      page.pending.length > 0
        ? `${DIM}No revisions recorded for ${page.path} yet.${RESET}`
        : `No revisions recorded for ${page.path}.`,
    );
  }
  for (let entry of groupPushes(page.revisions, { hasMore: page.hasMore })) {
    lines.push(
      ...(entry.kind === 'push'
        ? pushLines(entry, page.authors, opts)
        : revisionLines(entry.revision, page.authors, opts)),
      '',
    );
  }
  lines.push(
    `${DIM}Recorded through journal entry ${page.recordedThrough}.${RESET}`,
  );
  if (page.diffsTruncated) {
    lines.push(
      `${DIM}Some diffs were left out to keep this answer small; \`boxel realm show <revision>\` shows one revision's.${RESET}`,
    );
  }
  let last = page.revisions[page.revisions.length - 1];
  let before = page.nextBefore ?? last?.id;
  if (page.hasMore && before && opts.nextCommand) {
    lines.push(`${DIM}More: ${opts.nextCommand(before)}${RESET}`);
  }
  return lines;
}

/**
 * Where a history command reads: the realm, and the path in it (`/` for the
 * whole realm). A full @cardstack/ identifier carries its own realm, placed
 * by the realm server's network; otherwise `--realm` names the realm and the
 * path is relative to it.
 */
export async function resolveHistoryTarget(
  path: string | undefined,
  realm: string | undefined,
): Promise<
  | { ok: true; realm: RealmIdentifier; path: string }
  | { ok: false; error: string }
> {
  if (path && isPrefixForm(path)) {
    if (realm) {
      return {
        ok: false,
        error:
          'Pass either a full @cardstack/ identifier as [path] or --realm with a realm-relative path, not both',
      };
    }
    let resolved = await resolveRealmNetwork();
    if (!resolved.ok) {
      return resolved;
    }
    let ownRealm = resolved.network.realmForReference(path);
    if (!ownRealm) {
      return {
        ok: false,
        error: `cannot resolve ${JSON.stringify(path)}: no registered realm prefix matches it (registered: ${resolved.network.knownRealms().join(', ')})`,
      };
    }
    return {
      ok: true,
      realm: ownRealm as RealmIdentifier,
      path: resolved.network.pathBelowNamespace(path) || '/',
    };
  }
  if (!realm) {
    return {
      ok: false,
      error:
        '--realm is required unless [path] is a full @cardstack/ identifier',
    };
  }
  return { ok: true, realm: realm as RealmIdentifier, path: path || '/' };
}

function quoteArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

interface HistoryCliOptions {
  realm?: string;
  before?: string;
  diff?: boolean;
  json?: boolean;
  restore?: string;
  message?: string;
  yes?: boolean;
  limit?: string;
}

export function registerHistoryCommand(realm: Command): void {
  realm
    .command('history')
    .alias('hist')
    .description(
      "List a realm's revisions, newest first: every change made in the app, by the AI assistant, or with the CLI, with who made it, how and when. Writes not yet recorded are listed above them. Without --realm, lists the local checkpoints of a workspace directory (deprecated)",
    )
    .argument(
      '[path]',
      'A file, a directory ending in /, or a full @cardstack/ identifier (default: the whole realm). Without --realm, the local workspace directory whose checkpoints to list (deprecated)',
    )
    .option(
      '--realm <realm-url>',
      'The realm URL or @cardstack/<realm>/ identifier whose history to read (required unless [path] is a full @cardstack/ identifier)',
    )
    .option(
      '--limit <n>',
      `Maximum number of revisions to list (default: ${DEFAULT_SERVER_LIMIT}, at most ${MAX_SERVER_LIMIT}), or of local checkpoints to list or consider for --restore (default: ${DEFAULT_LIMIT})`,
    )
    .option(
      '--before <revision>',
      'List the revisions older than this one, to read the next page',
    )
    .option('--diff', "Include each change's diff")
    .option('--json', "Output the realm's answer as JSON")
    .option(
      '-r, --restore <ref>',
      'Deprecated. Restore the local workspace directory to a checkpoint (1-based index, short hash, or full hash)',
    )
    .option(
      '-m, --message <message>',
      'Deprecated. Create a manual checkpoint in the local workspace directory with the given message',
    )
    .option(
      '-y, --yes',
      'Skip the interactive confirmation prompt before --restore',
    )
    .action(async (pathArg: string | undefined, opts: HistoryCliOptions) => {
      let local =
        opts.restore !== undefined ||
        opts.message !== undefined ||
        (!opts.realm && pathArg !== undefined && !isPrefixForm(pathArg));
      if (local) {
        await localCheckpointsAction(pathArg, opts);
        return;
      }
      await serverHistoryAction(pathArg, opts);
    });
}

async function serverHistoryAction(
  pathArg: string | undefined,
  opts: HistoryCliOptions,
): Promise<void> {
  let limit = parseLimit(opts.limit, DEFAULT_SERVER_LIMIT);
  if (limit === null || limit > MAX_SERVER_LIMIT) {
    bailout(`--limit must be a whole number from 1 to ${MAX_SERVER_LIMIT}.`);
  }
  let target = await resolveHistoryTarget(pathArg, opts.realm);
  if (!target.ok) bailout(target.error);
  let result = await readRealmHistory(target.realm, target.path, {
    limit,
    includeDiffs: opts.diff === true,
    // realm-historian reads only lower-case revision ids.
    ...(opts.before ? { before: opts.before.toLowerCase() } : {}),
  });
  if (!result.ok) bailout(result.error);
  let answer = result.answer;
  if (opts.json) {
    cliLog.output(JSON.stringify(answer, null, 2));
    if (answer.kind !== 'history') process.exitCode = 1;
    return;
  }
  if (answer.kind === 'history-unavailable') {
    bailout(`${target.realm} does not record revision history.`);
  }
  if (answer.kind === 'revision-not-found') {
    bailout(
      `--before ${opts.before} names no revision in the realm's history.`,
    );
  }
  let realmArg = target.realm;
  let pathPart = target.path === '/' ? '' : ` ${quoteArg(target.path)}`;
  let nextCommand = (before: string) =>
    `boxel realm history${pathPart} --realm ${quoteArg(realmArg)}${opts.limit ? ` --limit ${limit}` : ''}${opts.diff ? ' --diff' : ''} --before ${before}`;
  cliLog.output(
    historyPageLines(answer, { diff: opts.diff, nextCommand }).join('\n'),
  );
}

async function localCheckpointsAction(
  localDir: string | undefined,
  opts: HistoryCliOptions,
): Promise<void> {
  if (opts.restore !== undefined && opts.message !== undefined) {
    bailout('Only one of --restore or --message may be specified.');
  }
  if (opts.realm) {
    bailout(
      '--restore and --message act on local checkpoints, and take the local workspace directory as [path], not --realm.',
    );
  }
  if (!localDir) {
    bailout(
      '--restore and --message need the local workspace directory as [path].',
    );
  }
  if (/^https?:\/\//.test(localDir)) {
    bailout(
      `${localDir} is not a local directory. To read a realm's history, pass it as --realm: boxel realm history --realm ${localDir}`,
    );
  }
  for (let flag of ['before', 'diff', 'json'] as const) {
    if (opts[flag]) {
      bailout(`--${flag} reads the realm's history: pass --realm <realm-url>.`);
    }
  }
  warnLocalCheckpointsDeprecated();

  const limit = parseLimit(opts.limit, DEFAULT_LIMIT);
  if (limit === null) {
    bailout('--limit must be a positive integer.');
  }

  if (opts.message !== undefined) {
    const r = await createManualCheckpointStep(localDir, opts.message);
    if (!r.ok) bailout(r.error);
    console.log(
      `${FG_GREEN}✓${RESET} Checkpoint created: ${FG_YELLOW}${r.created.shortHash}${RESET} ${r.created.message}`,
    );
    return;
  }

  if (opts.restore !== undefined) {
    const resolved = await resolveCheckpointRefStep(
      localDir,
      opts.restore,
      limit,
    );
    if (!resolved.ok) bailout(resolved.error);
    const target = resolved.target;

    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        bailout(
          '--restore overwrites local files. Pass --yes to confirm in non-interactive mode.',
        );
      }
      console.log(
        `\n${BOLD}Restoring to:${RESET} ${FG_YELLOW}${target.shortHash}${RESET} - ${target.message}`,
      );
      console.log(`${DIM}${formatRelativeDate(target.date)}${RESET}\n`);
      const answer = await prompt(
        `${FG_YELLOW}This will overwrite current files. Continue? (y/N) ${RESET}`,
      );
      if (!/^y/i.test(answer)) {
        console.log(`${DIM}Restore cancelled.${RESET}`);
        return;
      }
    }

    const restored = await restoreCheckpointStep(localDir, target.hash);
    if (!restored.ok) bailout(restored.error);
    console.log(
      `${FG_GREEN}✓${RESET} Restored to ${FG_YELLOW}${target.shortHash}${RESET} ${target.message}`,
    );
    console.log(
      `${DIM}Run 'boxel realm sync <local-dir> <realm-url> --prefer-local' to push the restored state to the realm.${RESET}`,
    );
    return;
  }

  const r = await listCheckpointsStep(localDir, limit);
  if (!r.ok) bailout(r.error);
  printCheckpoints(r.checkpoints, r.truncated, limit);
}
