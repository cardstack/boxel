// The lint step a write tool runs on a code file before saving it (W7):
// the realm's lint with autofix, through `RealmAccess.lint` (ADR 057 §1.1).
// It answers the text to save, as autofix left it, or the tool's refusal,
// in which case nothing is saved: errors autofix can't fix, named by file,
// line and message; a lint that didn't answer within its own deadline or at
// all; or a caller the realm won't lint for, as it lints only for its ACL's
// members, not callers its policy admits. A lint the realm rate-limited is
// passed on as the realm's refusal, with when to try again.

import type { McpCaller, ToolContext } from './types.ts';
import { isRealmRefusal, type RealmRefusal } from './realm-access.ts';
import type { ToolRefusal } from './tool-results.ts';

// The files a write lints: modules, by their extension.
const LINTED_EXTENSIONS = ['gts', 'gjs', 'ts', 'js'];

// How long a write waits for its lint before refusing as
// `lint-unavailable`, at most; a tool gives less when its call has less time
// left. The lint isn't stopped, but it writes nothing.
export const LINT_DEADLINE_MS = 20_000;

export function isLinted(path: string): boolean {
  let name = path.slice(path.lastIndexOf('/') + 1);
  let dot = name.lastIndexOf('.');
  return (
    dot > 0 && LINTED_EXTENSIONS.includes(name.slice(dot + 1).toLowerCase())
  );
}

export interface Linted {
  // The text to save: as autofix left it.
  content: string;
  // Whether autofix changed the text the model sent.
  fixed: boolean;
}

export async function lintStep<C extends McpCaller>(
  { realmAccess }: Pick<ToolContext<C>, 'realmAccess'>,
  caller: C,
  {
    workspace,
    path,
    content,
  }: { workspace: string; path: string; content: string },
  deadlineMs = LINT_DEADLINE_MS,
): Promise<Linted | ToolRefusal | RealmRefusal> {
  if (!isLinted(path) || content.trim() === '') {
    // Not a module, or one with nothing in it to lint.
    return { content, fixed: false };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = new Promise<'timed-out'>((resolve) => {
    timer = setTimeout(() => resolve('timed-out'), Math.max(0, deadlineMs));
  });
  let report;
  try {
    report = await Promise.race([
      realmAccess.lint(
        { realm: workspace, filename: path, source: content },
        caller,
      ),
      timedOut,
    ]);
  } catch {
    report = undefined;
  } finally {
    clearTimeout(timer);
  }
  if (isRealmRefusal(report) && report.refused === 'forbidden') {
    return {
      refused: 'lint-unavailable-for-access',
      message: `${path} wasn't saved: the workspace lints code only for its direct members, and your access comes from its policy.`,
      next: 'Ask a direct member of the workspace to make this change, or edit a file that is not code (.json, .md).',
    };
  }
  if (isRealmRefusal(report) && report.refused === 'rate-limited') {
    // When it may be tried again is the realm's to say.
    return report;
  }
  if (
    report === undefined ||
    report === 'timed-out' ||
    isRealmRefusal(report)
  ) {
    return {
      refused: 'lint-unavailable',
      message: `${path} wasn't saved: its lint ${report === 'timed-out' ? "didn't finish in time" : 'failed'}.`,
      next: 'Nothing was saved. Call the tool again in a moment.',
    };
  }
  let errors = report.messages.filter(({ severity }) => severity === 2);
  if (errors.length > 0) {
    return {
      refused: 'lint-errors',
      message: `${path} wasn't saved: its lint found ${errors.length} error${errors.length === 1 ? '' : 's'} autofix can't fix.`,
      next: 'Fix each error at its line, then call the tool again. Nothing was saved.',
      errors: errors.map(({ line, column, message, ruleId }) => ({
        path,
        line,
        column,
        message,
        ...(ruleId ? { rule: ruleId } : {}),
      })),
    };
  }
  return { content: report.output, fixed: report.output !== content };
}
