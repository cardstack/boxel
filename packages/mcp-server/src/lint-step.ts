// The lint step a write tool runs on a code file before saving it (W7):
// the realm's lint with autofix, through `RealmAccess.lint` (ADR 057 §1.1).
// It answers the text to save, as autofix left it, or the tool's refusal,
// in which case nothing is saved: errors autofix can't fix, named by file,
// line and message; a lint that didn't answer within its own deadline or at
// all; or a caller the realm won't lint for, as it lints only for its ACL's
// members, not callers its policy admits. A lint the realm rate-limited is
// passed on as the realm's refusal, with when to try again. What the lint says
// of a card definition's syntax never refuses the save: it comes back with the
// text, for the tool to answer beside what it saved (`syntaxAnswer`).

import type { Limits, McpCallReport, McpCaller, ToolContext } from './types.ts';
import {
  isRealmRefusal,
  type LintMessage,
  type RealmRefusal,
} from './realm-access.ts';
import { longestFitting } from './limits.ts';
import type { ToolRefusal } from './tool-results.ts';
import type { SaveAnswer } from './write-core.ts';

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

// The most definition-syntax findings a saved write's answer lists. More than
// the files one call writes, so each file with a finding has one listed.
export const MAX_SYNTAX_FINDINGS = 25;

// The most characters of a finding's source line an answer quotes.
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
  // Where the text uses card definition syntax outside the supported subset.
  syntax: LintFinding[];
}

// One of a lint's messages, as a tool answers it. The line is that of the text
// autofix left, which the model may not have seen, so the finding quotes it
// for the model to find it by.
export interface LintFinding extends Record<string, unknown> {
  path: string;
  line: number;
  column: number;
  severity?: 'warning' | 'error';
  message: string;
  rule?: string;
  source?: string;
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
    return { content, fixed: false, syntax: [] };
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
  let lines = report.output.split('\n');
  let finding = (
    { line, column, message, ruleId }: LintMessage,
    severity?: LintFinding['severity'],
  ): LintFinding => {
    let source = lines[line - 1];
    return {
      path,
      line,
      column,
      ...(severity ? { severity } : {}),
      message,
      ...(ruleId ? { rule: ruleId } : {}),
      ...(source !== undefined
        ? { source: source.slice(0, MAX_SOURCE_LINE) }
        : {}),
    };
  };
  let errors = report.messages.filter(
    ({ severity, ruleId }) =>
      severity === 2 && ruleId !== DEFINITION_SYNTAX_RULE,
  );
  if (errors.length > 0) {
    let named = errors.slice(0, MAX_LINT_ERRORS);
    return {
      refused: 'lint-errors',
      message: `${path} wasn't saved: its lint found ${errors.length} error${errors.length === 1 ? '' : 's'} autofix can't fix${named.length < errors.length ? `; the first ${named.length} are listed` : ''}.`,
      next: 'Find each error by its `source` line in your text and fix it, then call the tool again. Nothing was saved.',
      errors: named.map((error) => finding(error)),
    };
  }
  return {
    content: report.output,
    fixed: report.output !== content,
    syntax: report.messages
      .filter(({ ruleId }) => ruleId === DEFINITION_SYNTAX_RULE)
      .map((message) =>
        finding(message, message.severity === 2 ? 'error' : 'warning'),
      ),
  };
}

// What a saved write's answer says of the definition syntax in the files it
// saved, given each file's findings: nothing when there are none, and otherwise
// `definitionSyntax`, with what to do about it in `next`. The list is held to a
// quarter of the result's size limit, which leaves room for what was saved and
// how it checked (ADR 057 §1.5). One cut short takes each file's first findings
// before any file's later ones, and gives how many there are in all.
export function syntaxAnswer(
  files: readonly Pick<Linted, 'syntax'>[],
  { resultBytes }: Pick<Limits, 'resultBytes'>,
  report: McpCallReport,
): Pick<SaveAnswer, 'next' | 'more'> {
  let all = files.flatMap(({ syntax }) => syntax);
  if (all.length === 0) {
    return {};
  }
  let room = Math.floor(resultBytes / 4);
  let byRank = files
    .flatMap(({ syntax }) => syntax.map((found, rank) => ({ found, rank })))
    .sort((a, b) => a.rank - b.rank)
    .map(({ found }) => found);
  let count = longestFitting(
    Math.min(all.length, MAX_SYNTAX_FINDINGS),
    (count) =>
      Buffer.byteLength(JSON.stringify(byRank.slice(0, count)), 'utf8') <= room,
  );
  let cut = count < all.length;
  if (cut) {
    report.truncated = true;
  }
  let effect = all.some(({ severity }) => severity === 'error')
    ? "Cards of those definitions may not index until it's fixed."
    : "Cards of those definitions still work, but may index more slowly until it's fixed.";
  return {
    next:
      'Saved, but lint found card definition syntax outside what Boxel supports ' +
      `(\`definitionSyntax\`${cut ? `, ${count} of ${all.length} listed` : ''}). ${effect} ` +
      'Once the check is done, fix what you wrote as each `message` says, ' +
      'finding it by its `path` and `source` line, and tell the user about ' +
      'the rest.',
    more: {
      definitionSyntax: cut ? byRank.slice(0, count) : all,
      ...(cut ? { definitionSyntaxCount: all.length } : {}),
    },
  };
}
