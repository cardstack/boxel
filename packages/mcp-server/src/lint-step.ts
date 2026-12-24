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

// The realm server never refuses a write for its syntax (ADR 066 §1.11), so an
// error from this rule, which it is once Node alone indexes cards, doesn't stop
// a save. Every edit to a card outside the supported syntax would fail
// otherwise, one that moves it closer included.
const DEFINITION_SYNTAX_RULE = '@cardstack/boxel/definition-syntax';

// How long a write waits for its lint before refusing as
// `lint-unavailable`, at most; a tool gives less when its call has less time
// left. The lint isn't stopped, but it writes nothing.
export const LINT_DEADLINE_MS = 20_000;

// The most lint errors a refusal names, so it stays within the result's size
// limit and still says nothing was saved (ADR 057 §1.5); the message gives
// the count of all of them.
export const MAX_LINT_ERRORS = 50;

// The most characters of an error's source line a refusal quotes.
const MAX_SOURCE_LINE = 200;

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
  let errors = report.messages.filter(
    ({ severity, ruleId }) =>
      severity === 2 && ruleId !== DEFINITION_SYNTAX_RULE,
  );
  if (errors.length > 0) {
    // The lines are those of the text autofix left, which the model never
    // sees, so each error quotes its line for the model to find it by.
    let lines = report.output.split('\n');
    let named = errors.slice(0, MAX_LINT_ERRORS);
    return {
      refused: 'lint-errors',
      message: `${path} wasn't saved: its lint found ${errors.length} error${errors.length === 1 ? '' : 's'} autofix can't fix${named.length < errors.length ? `; the first ${named.length} are listed` : ''}.`,
      next: 'Find each error by its `source` line in your text and fix it, then call the tool again. Nothing was saved.',
      errors: named.map(({ line, column, message, ruleId }) => {
        let source = lines[line - 1];
        return {
          path,
          line,
          column,
          message,
          ...(ruleId ? { rule: ruleId } : {}),
          ...(source !== undefined
            ? { source: source.slice(0, MAX_SOURCE_LINE) }
            : {}),
        };
      }),
    };
  }
  return { content: report.output, fixed: report.output !== content };
}
