import * as fs from 'fs';
import * as path from 'path';
import type { Command } from 'commander';
import {
  dryRunRealmRevert,
  revertRealmPath,
  type RevertAnswer,
  type RevertPlanAnswer,
} from '../../lib/realm-history.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { prompt } from '../../lib/prompt.ts';
import {
  loadManifest,
  saveManifest,
  computeFileHash,
  pathExists,
} from '../../lib/sync-manifest.ts';
import {
  BOLD,
  DIM,
  FG_GREEN,
  FG_RED,
  FG_YELLOW,
  RESET,
} from '../../lib/colors.ts';
import { colorDiffLine, resolveHistoryTarget } from './history.ts';
import { pull } from './pull.ts';

// `boxel realm revert <revision> [path]`: restores a file, a directory or the
// whole realm to how it was at a revision, as one new revision. History moves
// forward; nothing is rewound. The realm previews the revert first
// (`dryRunRevert`), the user confirms, and the revert is applied with the
// preview's token, so a change made between the preview and the confirmation
// is never overwritten unless `--force` says to. Not to be confused with
// `boxel realm restore`, which brings back an archived realm.

const REVISION_PATTERN = /^[0-9a-f]{4,40}$/i;

const ACTION_MARK = {
  create: `${FG_GREEN}A${RESET}`,
  write: `${FG_YELLOW}M${RESET}`,
  delete: `${FG_RED}D${RESET}`,
} as const;

const NOT_RESTORABLE = {
  'content-not-kept': 'history kept only its size',
  'too-large': 'larger than the realm stores',
  reserved: 'under a path the realm reserves',
} as const;

const DIFF_OMITTED = {
  binary: 'binary file',
  'too-large': 'diff too large to show',
  budget: 'past the diff budget',
} as const;

export function revertPlanLines(
  answer: Extract<RevertPlanAnswer, { kind: 'revert-plan' }>,
  opts: { diff?: boolean } = {},
): string[] {
  let lines: string[] = [];
  if (answer.plan.length === 0) {
    lines.push(
      `${answer.path} already matches ${answer.revision}: nothing to revert.`,
    );
  } else {
    lines.push(
      `${BOLD}Reverting ${answer.path} to ${answer.revision}${RESET} would change ${answer.plan.length} file${answer.plan.length === 1 ? '' : 's'}:`,
    );
    for (let entry of answer.plan) {
      lines.push(`  ${ACTION_MARK[entry.action]} ${entry.path}`);
    }
  }
  if (opts.diff) {
    for (let entry of answer.plan) {
      if (entry.diff) {
        lines.push('');
        for (let line of entry.diff.trimEnd().split('\n')) {
          lines.push(colorDiffLine(line));
        }
      } else if (entry.diffOmitted) {
        lines.push(
          `  ${DIM}${entry.path}: no diff (${DIFF_OMITTED[entry.diffOmitted] ?? entry.diffOmitted})${RESET}`,
        );
      }
    }
  }
  let { notRestorable, brokenLinks, incomplete } = answer.warnings;
  if (notRestorable.length > 0) {
    lines.push(
      '',
      `${FG_YELLOW}Left as they are, since history can't restore them:${RESET}`,
    );
    for (let file of notRestorable) {
      lines.push(
        `  ${file.path} (${file.size} bytes: ${NOT_RESTORABLE[file.reason] ?? file.reason})`,
      );
    }
  }
  if (brokenLinks.length > 0) {
    lines.push('', `${FG_YELLOW}Links the revert would leave broken:${RESET}`);
    for (let link of brokenLinks) {
      lines.push(`  ${link.from} → ${link.to}`);
    }
  }
  if (incomplete) {
    lines.push(
      '',
      `${DIM}The realm is still indexing, so links to removed cards may be missing from this list.${RESET}`,
    );
  }
  if (answer.pending.length > 0) {
    lines.push(
      '',
      `${DIM}${answer.pending.length} recent write${answer.pending.length === 1 ? ' is' : 's are'} not recorded in history yet; the plan already accounts for ${answer.pending.length === 1 ? 'it' : 'them'}.${RESET}`,
    );
  }
  return lines;
}

/**
 * The local edits a pull after this revert would overwrite: files in a synced
 * checkout whose content differs from what it last pulled or pushed, and
 * files the checkout never synced at a path the revert writes.
 */
async function localEditsAtRisk(
  localDir: string,
  reverted: string[],
): Promise<string[]> {
  let manifest = await loadManifest(localDir);
  let files = manifest?.files ?? {};
  let atRisk: string[] = [];
  for (let [relative, hash] of Object.entries(files)) {
    let file = path.join(localDir, relative);
    if ((await pathExists(file)) && (await computeFileHash(file)) !== hash) {
      atRisk.push(relative);
    }
  }
  for (let relative of reverted) {
    if (
      !(relative in files) &&
      (await pathExists(path.join(localDir, relative)))
    ) {
      atRisk.push(relative);
    }
  }
  return atRisk;
}

// Removes the files the revert deleted from the checkout, as a pull without
// `--delete` leaves them, and only where the checkout holds them as it last
// synced them. A pull with `--delete` would also remove local files never
// pushed.
async function removeReverted(
  localDir: string,
  deleted: string[],
): Promise<string[]> {
  let manifest = await loadManifest(localDir);
  if (!manifest) {
    return [];
  }
  let removed: string[] = [];
  for (let relative of deleted) {
    let file = path.join(localDir, relative);
    let hash = manifest.files[relative];
    if (
      hash &&
      (await pathExists(file)) &&
      (await computeFileHash(file)) === hash
    ) {
      fs.rmSync(file);
      delete manifest.files[relative];
      delete manifest.remoteMtimes?.[relative];
      removed.push(relative);
    }
  }
  if (removed.length > 0) {
    await saveManifest(localDir, manifest);
  }
  return removed;
}

// The checkout to offer a pull into: `--local-dir`, or the current directory
// when it is a checkout of this realm.
async function checkoutFor(
  realm: string,
  localDir: string | undefined,
): Promise<string | undefined> {
  let dir = localDir ?? process.cwd();
  let manifest = await loadManifest(dir).catch(() => null);
  let normalize = (url: string) => (url.endsWith('/') ? url : `${url}/`);
  if (!manifest || normalize(manifest.realmUrl) !== normalize(realm)) {
    return localDir;
  }
  return dir;
}

interface RevertCliOptions {
  realm?: string;
  dryRun?: boolean;
  yes?: boolean;
  force?: boolean;
  diff?: boolean;
  json?: boolean;
  localDir?: string;
  pull?: boolean;
}

function bailout(msg: string): never {
  console.error(`${FG_RED}Error:${RESET} ${msg}`);
  process.exit(1);
}

export function registerRevertCommand(realm: Command): void {
  realm
    .command('revert')
    .description(
      'Revert a file, a directory or the whole realm to how it was at a revision, as one new revision. Previews the files it would write, create and delete, with warnings, asks to confirm, then applies exactly that preview: if anything under the path changed since, it reverts nothing unless --force. Deleted files come back. Afterwards, offers to pull the reverted files into the local checkout. (To bring back an archived realm, use `boxel realm restore`.)',
    )
    .argument(
      '<revision>',
      'The revision to revert to, from `boxel realm history`, or an abbreviation of at least 4 characters',
    )
    .argument(
      '[path]',
      'A file, a directory ending in /, or a full @cardstack/ identifier (default: the whole realm)',
    )
    .option(
      '--realm <realm-url>',
      'The realm URL or @cardstack/<realm>/ identifier (required unless [path] is a full @cardstack/ identifier)',
    )
    .option('--dry-run', 'Show what the revert would change, and stop')
    .option('--diff', "Show each file's diff in the preview")
    .option('-y, --yes', 'Revert without asking to confirm')
    .option(
      '--force',
      'Revert even if something under the path changed since the preview, overwriting that change',
    )
    .option(
      '--local-dir <dir>',
      'The local checkout to pull the reverted files into (default: the current directory, when it is a checkout of the realm)',
    )
    .option('--no-pull', "Don't offer to pull the reverted files")
    .option(
      '--json',
      "Output the realm's answers as JSON. Needs --dry-run or --yes, and never pulls",
    )
    .action(
      async (
        revision: string,
        pathArg: string | undefined,
        opts: RevertCliOptions,
      ) => {
        if (!REVISION_PATTERN.test(revision)) {
          bailout(
            `${revision} is not a revision id: use one from \`boxel realm history\`, or 4 or more of its first characters.`,
          );
        }
        if (opts.json && !opts.dryRun && !opts.yes) {
          bailout('--json needs --dry-run or --yes: it never asks to confirm.');
        }
        let target = await resolveHistoryTarget(pathArg, opts.realm);
        if (!target.ok) bailout(target.error);
        await revertAction(target.realm, revision, target.path, opts);
      },
    );
}

async function revertAction(
  realmUrl: string,
  revision: string,
  targetPath: string,
  opts: RevertCliOptions,
): Promise<void> {
  let preview = await dryRunRealmRevert(realmUrl, revision, targetPath);
  if (!preview.ok) bailout(preview.error);
  let plan = preview.answer;
  if (plan.kind === 'history-unavailable') {
    bailout(`${realmUrl} does not record revision history.`);
  }
  if (plan.kind === 'revision-not-found') {
    bailout(`No revision ${revision} in the realm's history.`);
  }
  let json: { preview: RevertPlanAnswer; revert?: RevertAnswer } = {
    preview: plan,
  };
  if (!opts.json) {
    console.log(revertPlanLines(plan, { diff: opts.diff }).join('\n'));
  }
  if (opts.dryRun || plan.plan.length === 0) {
    if (opts.json) {
      cliLog.output(JSON.stringify(json, null, 2));
    } else if (opts.dryRun && plan.plan.length > 0) {
      console.log(`\n${DIM}Dry run: nothing was changed.${RESET}`);
    }
    return;
  }

  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      bailout(
        'A revert changes files in the realm. Pass --yes to confirm in non-interactive mode, or --dry-run to only preview it.',
      );
    }
    let answer = await prompt(
      `\n${FG_YELLOW}Apply this revert? (y/N) ${RESET}`,
    );
    if (!/^y/i.test(answer)) {
      console.log(`${DIM}Revert cancelled.${RESET}`);
      return;
    }
  }

  let applied = await revertRealmPath(
    realmUrl,
    revision,
    targetPath,
    opts.force ? { force: true } : { previewToken: plan.previewToken },
  );
  if (!applied.ok) bailout(applied.error);
  let result = applied.answer;
  if (result.kind !== 'reverted') {
    bailout(
      result.kind === 'revision-not-found'
        ? `No revision ${revision} in the realm's history.`
        : `${realmUrl} does not record revision history.`,
    );
  }
  json.revert = result;
  if (opts.json) {
    cliLog.output(JSON.stringify(json, null, 2));
    return;
  }
  console.log(
    `\n${FG_GREEN}✓${RESET} Reverted ${result.path} to ${result.revision}: ${result.changes.length} file${result.changes.length === 1 ? '' : 's'} changed${result.forced ? ` ${FG_YELLOW}(forced: any change made since the preview was overwritten)${RESET}` : ''}.`,
  );
  console.log(
    `${DIM}The revert is a new revision; \`boxel realm history --realm ${realmUrl}\` lists it once recorded.${RESET}`,
  );

  if (opts.pull === false) {
    return;
  }
  let checkout = await checkoutFor(realmUrl, opts.localDir);
  if (!checkout) {
    return;
  }
  if (!fs.existsSync(checkout)) {
    bailout(`--local-dir ${checkout} does not exist.`);
  }
  let reverted = result.changes.map(({ path }) => path);
  let modified = await localEditsAtRisk(checkout, reverted);
  if (modified.length > 0) {
    cliLog.warn(
      `${FG_YELLOW}Warning:${RESET} ${checkout} has ${modified.length} file${modified.length === 1 ? '' : 's'} edited since its last pull or push (${modified.slice(0, 5).join(', ')}${modified.length > 5 ? ', …' : ''}). Pulling would overwrite ${modified.length === 1 ? 'it' : 'them'}.`,
    );
  }
  let shouldPull: boolean;
  if (opts.yes) {
    // Unattended, a pull never overwrites local edits.
    shouldPull = modified.length === 0;
    if (!shouldPull) {
      console.log(
        `${DIM}Not pulling, to keep those edits. Run \`boxel realm pull ${realmUrl} ${checkout}\` when ready.${RESET}`,
      );
    }
  } else {
    let answer = await prompt(
      `${FG_YELLOW}Pull the reverted files into ${checkout}? (y/N) ${RESET}`,
    );
    shouldPull = /^y/i.test(answer);
  }
  if (!shouldPull) {
    return;
  }
  let pulled = await pull(realmUrl, checkout, {});
  if (pulled.error) {
    bailout(`The revert was applied, but the pull failed: ${pulled.error}`);
  }
  let removed = await removeReverted(
    checkout,
    result.changes
      .filter(({ action }) => action === 'delete')
      .map(({ path }) => path),
  );
  console.log(
    `${FG_GREEN}✓${RESET} Pulled into ${checkout}${removed.length > 0 ? `, and removed the ${removed.length} file${removed.length === 1 ? '' : 's'} the revert deleted` : ''}.`,
  );
}
