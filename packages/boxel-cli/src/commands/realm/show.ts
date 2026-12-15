import * as fs from 'fs';
import { isUtf8 } from 'buffer';
import type { Command } from 'commander';
import type { RealmIdentifier } from '@cardstack/runtime-common/realm-identifiers';
import {
  findRealmRevision,
  readRealmAtRevision,
  readRealmFileBytesAtRevision,
  type AtRevisionAnswer,
  type HistoryCallResult,
  type HistoryRequestOptions,
} from '../../lib/realm-history.ts';
import { cliLog } from '../../lib/cli-log.ts';
import { BOLD, DIM, FG_RED, FG_YELLOW, RESET } from '../../lib/colors.ts';
import { resolveHistoryTarget, revisionLines } from './history.ts';

const REVISION_PATTERN = /^[0-9a-f]{4,40}$/i;

/**
 * A path as it was at a revision. A path without a trailing `/` names a file,
 * and is read again as a directory when it held one then, so `Cards` and
 * `Cards/` both list the directory.
 */
export async function readAtRevision(
  realmUrl: RealmIdentifier,
  revision: string,
  path: string,
  options: HistoryRequestOptions = {},
): Promise<HistoryCallResult<AtRevisionAnswer>> {
  // realm-historian matches revision ids in lower case only.
  revision = revision.toLowerCase();
  let result = await readRealmAtRevision(realmUrl, revision, path, options);
  if (
    result.ok &&
    result.answer.kind === 'path-not-found-at-revision' &&
    path !== '/' &&
    !path.endsWith('/')
  ) {
    let asDirectory = await readRealmAtRevision(
      realmUrl,
      revision,
      `${path}/`,
      options,
    );
    if (asDirectory.ok && asDirectory.answer.kind === 'directory') {
      return asDirectory;
    }
  }
  return result;
}

const REFUSALS: Record<string, (revision: string, path: string) => string> = {
  'revision-not-found': (revision) =>
    `No revision ${revision} in the realm's history, or more than one starts with it.`,
  'path-not-found-at-revision': (revision, path) =>
    `${path} did not exist at ${revision}.`,
  'path-deleted-at-revision': (revision, path) =>
    `${path} was deleted by ${revision}. \`boxel realm history ${path}\` lists the revisions that changed it, including the one before the delete.`,
  'history-unavailable': () => 'This realm does not record revision history.',
};

interface ShowCliOptions {
  realm?: string;
  output?: string;
  json?: boolean;
}

function bailout(msg: string): never {
  console.error(`${FG_RED}Error:${RESET} ${msg}`);
  process.exit(1);
}

export function registerShowCommand(realm: Command): void {
  realm
    .command('show')
    .description(
      "Show one revision of a realm: with no path, who made it, how and when, and its diff; with a file, the file's content at that revision; with a directory, its listing then. Deleted files can be read at the revisions before their delete",
    )
    .argument(
      '<revision>',
      'A revision id from `boxel realm history`, or an abbreviation of at least 4 characters',
    )
    .argument(
      '[path]',
      "A file, a directory (/ for the realm's root), or a full @cardstack/ identifier. Omit to show the revision's diff",
    )
    .option(
      '--realm <realm-url>',
      'The realm URL or @cardstack/<realm>/ identifier (required unless [path] is a full @cardstack/ identifier)',
    )
    .option(
      '-o, --output <file>',
      "Write the file's content to <file> instead of stdout",
    )
    .option('--json', "Output the realm's answer as JSON")
    .action(
      async (
        revision: string,
        pathArg: string | undefined,
        opts: ShowCliOptions,
      ) => {
        revision = revision.toLowerCase();
        if (!REVISION_PATTERN.test(revision)) {
          bailout(
            `${revision} is not a revision id: use one from \`boxel realm history\`, or 4 or more of its first characters.`,
          );
        }
        let target = await resolveHistoryTarget(pathArg, opts.realm);
        if (!target.ok) bailout(target.error);
        if (pathArg === undefined || (target.path === '/' && !opts.realm)) {
          await showRevision(target.realm, revision, opts);
        } else {
          await showPath(target.realm, revision, target.path, opts);
        }
      },
    );
}

async function showRevision(
  realmUrl: RealmIdentifier,
  revision: string,
  opts: ShowCliOptions,
): Promise<void> {
  let result = await findRealmRevision(realmUrl, revision);
  if (!result.ok) bailout(result.error);
  let answer = result.answer;
  if (opts.json) {
    cliLog.output(JSON.stringify(answer, null, 2));
    if (answer.kind !== 'revision') process.exitCode = 1;
    return;
  }
  if (answer.kind === 'ambiguous') {
    bailout(
      answer.matches.length > 1
        ? `${revision} matches more than one revision (${answer.matches.map((id) => id.slice(0, 10)).join(', ')}). Use more of its characters.`
        : `${revision} matches more than one object in the realm's history. Use more of its characters.`,
    );
  }
  if (answer.kind !== 'revision') {
    bailout(REFUSALS[answer.kind](revision, '/'));
  }
  let lines = revisionLines(answer.revision, answer.authors, {
    diff: true,
    fullId: true,
  });
  if (answer.revision.parent) {
    lines.splice(1, 0, `    ${DIM}parent ${answer.revision.parent}${RESET}`);
  }
  let trailers = Object.entries(answer.revision.trailers ?? {});
  if (trailers.length > 0) {
    lines.push('', `${DIM}${BOLD}Trailers${RESET}`);
    for (let [key, values] of trailers) {
      for (let value of values) {
        lines.push(`    ${DIM}${key}: ${value}${RESET}`);
      }
    }
  }
  if (answer.diffsTruncated) {
    lines.push(
      '',
      `${DIM}Some diffs were left out of this answer; \`boxel realm show ${revision} <path>\` prints a file at this revision.${RESET}`,
    );
  }
  cliLog.output(lines.join('\n'));
}

async function showPath(
  realmUrl: RealmIdentifier,
  revision: string,
  path: string,
  opts: ShowCliOptions,
): Promise<void> {
  let result = await readAtRevision(realmUrl, revision, path);
  if (!result.ok) bailout(result.error);
  let answer = result.answer;
  if (opts.json) {
    cliLog.output(JSON.stringify(answer, null, 2));
    if (answer.kind !== 'file' && answer.kind !== 'directory') {
      process.exitCode = 1;
    }
    return;
  }
  switch (answer.kind) {
    case 'file': {
      let bytes = answer.binary
        ? Buffer.from(answer.content, 'base64')
        : Buffer.from(answer.content, 'utf8');
      writeContent(bytes, answer.binary, path, opts);
      return;
    }
    case 'directory': {
      let lines = answer.entries.map(
        ({ name, kind }) => `${name}${kind === 'directory' ? '/' : ''}`,
      );
      cliLog.output(lines.join('\n'));
      return;
    }
    case 'too-large': {
      cliLog.info(
        `${DIM}${path} was ${answer.size} bytes at ${revision}, too large for one answer; reading it in parts.${RESET}`,
      );
      let bytes = await readRealmFileBytesAtRevision(
        realmUrl,
        revision,
        path,
        answer.size,
      );
      if (!bytes.ok) bailout(bytes.error);
      // Parts always come as base64, whatever the file holds.
      writeContent(
        bytes.answer,
        !isUtf8(bytes.answer) || bytes.answer.includes(0),
        path,
        opts,
      );
      return;
    }
    case 'content-not-kept':
      return bailout(
        `History did not keep the content of ${path} at ${revision}, only its size: ${answer.size} bytes.`,
      );
    default:
      return bailout(REFUSALS[answer.kind](revision, path));
  }
}

function writeContent(
  bytes: Buffer,
  binary: boolean,
  path: string,
  opts: ShowCliOptions,
): void {
  if (opts.output) {
    fs.writeFileSync(opts.output, bytes);
    cliLog.info(`Wrote ${bytes.byteLength} bytes to ${opts.output}`);
    return;
  }
  if (binary) {
    cliLog.warn(
      `${FG_YELLOW}Warning:${RESET} ${path} is binary; writing its bytes to stdout. Pass -o <file> to save it instead.`,
    );
  }
  process.stdout.write(bytes);
}
