// Lint before save (W7): what a write tool does to the code files it writes
// before the write core sends them. Each `.gts`, `.ts`, `.js` and `.gjs`
// file goes through `RealmAccess.lint`, which autofixes it (ESLint's fixes,
// then Prettier, then ESLint again), and the file is written as autofix left
// it. An error autofix can't repair refuses the whole write, naming the file,
// line and message, so nothing is saved. Warnings don't refuse it.
//
// The files are linted at once, within one deadline: a lint job's own time
// limit counts from when a worker claims it, not from when it was queued, so
// a write that waited on the queue could otherwise run past the call's time
// limit. Past the deadline the write is refused with nothing saved, and the
// lints still running are left to finish, since a lint writes nothing.

import type { McpCaller } from './types.ts';
import {
  isRealmRefusal,
  type LintMessage,
  type RealmAccess,
  type RealmRefusal,
} from './realm-access.ts';

// The files that are linted, by extension.
export const LINTED_EXTENSIONS = ['.gts', '.ts', '.js', '.gjs'];

// How long the lints of one write may take together.
export const LINT_DEADLINE_MS = 20_000;

export interface LintedFile {
  path: string;
  content: string;
}

export interface Linted {
  // Every file, in the order given, a linted one as autofix left it.
  files: LintedFile[];
  // The paths whose content autofix changed.
  fixed: string[];
}

export async function lintBeforeSave<C extends McpCaller>(
  realmAccess: RealmAccess<C>,
  caller: C,
  workspace: string,
  files: readonly LintedFile[],
  { deadlineMs = LINT_DEADLINE_MS }: { deadlineMs?: number } = {},
): Promise<Linted | RealmRefusal> {
  let lints = Promise.all(
    files.map(async (file) =>
      // The lint refuses an empty source; such a file has nothing to fix.
      isLinted(file.path) && file.content.trim() !== ''
        ? {
            file,
            report: await realmAccess.lint(
              { realm: workspace, filename: file.path, source: file.content },
              caller,
            ),
          }
        : { file, report: undefined },
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), deadlineMs);
  });
  let done = await Promise.race([lints, deadline]).finally(() =>
    clearTimeout(timer),
  );
  if (done === 'timed-out') {
    return {
      refused: 'unavailable',
      message: `Linting didn't finish within ${deadlineMs / 1000} seconds.`,
      // The lints keep running on the realm's queue, so an immediate retry
      // queues behind them.
      next: 'Nothing was saved. Wait a minute, then call the tool again.',
    };
  }
  let linted: LintedFile[] = [];
  let fixed: string[] = [];
  let errors: string[] = [];
  for (let { file, report } of done) {
    if (report === undefined) {
      linted.push(file);
      continue;
    }
    if (isRealmRefusal(report)) {
      return { ...report, message: `${file.path}: ${report.message}` };
    }
    errors.push(
      ...report.messages
        .filter((message) => message.severity === 2)
        .map((message) => describe(file.path, message)),
    );
    linted.push({ path: file.path, content: report.output });
    if (report.output !== file.content) {
      fixed.push(file.path);
    }
  }
  if (errors.length > 0) {
    return {
      refused: 'invalid-input',
      message: `Lint found errors autofix can't repair, so nothing was saved:\n${errors.join('\n')}`,
      next: 'Fix every error listed, then send all the files again.',
    };
  }
  return { files: linted, fixed };
}

function isLinted(path: string): boolean {
  let name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return LINTED_EXTENSIONS.some((extension) => name.endsWith(extension));
}

function describe(path: string, message: LintMessage): string {
  let rule = message.ruleId ? ` (${message.ruleId})` : '';
  return `${path}:${message.line}:${message.column} ${message.message}${rule}`;
}
