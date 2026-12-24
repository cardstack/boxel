import {
  RealmPaths,
  ri,
  rri,
  type LintResult,
} from '@cardstack/runtime-common';

// The name to lint a realm's file under: its path in the realm, which is what
// lint resolves the file's relative imports against.
export function lintFilenameOf(url: string, realm: string): string {
  let paths = new RealmPaths(ri(realm));
  let id = rri(url);
  return paths.inRealm(id)
    ? paths.local(id)
    : new URL(url).pathname.split('/').pop() || 'input.gts';
}

export function formatLintIssue(
  message: LintResult['messages'][number],
): string {
  if (!message || typeof message.message !== 'string') {
    return '';
  }
  let trimmedMessage = message.message.trim();
  if (!trimmedMessage) {
    return '';
  }

  let location = '';
  if (typeof message.line === 'number') {
    if (typeof message.column === 'number') {
      location = `line ${message.line}:${message.column}`;
    } else {
      location = `line ${message.line}`;
    }
  }

  let ruleId = message.ruleId ? ` (${message.ruleId})` : '';
  if (location) {
    return `${location} ${trimmedMessage}${ruleId}`.trim();
  }
  return `${trimmedMessage}${ruleId}`.trim();
}

// Whether a formatted issue comes from the rule that checks card definitions
// against the supported syntax. The realm accepts a module whatever syntax it
// uses (ADR 066 §1.11), so these never stop a save.
export function isDefinitionSyntaxIssue(issue: string): boolean {
  return issue.endsWith('(@cardstack/boxel/definition-syntax)');
}

const ISSUE_LINE = /^line (\d+)(?::\d+)? /;

// Formatted issues with each distinct message named once, after the lines it
// is reported on, in the order the messages first appear.
export function groupLintIssues(issues: string[]): string[] {
  let linesOf = new Map<string, Set<string>>();
  for (let issue of issues) {
    let message = issue.replace(ISSUE_LINE, '');
    let lines = linesOf.get(message) ?? new Set();
    linesOf.set(message, lines);
    let line = issue.match(ISSUE_LINE)?.[1];
    if (line) {
      lines.add(line);
    }
  }
  return [...linesOf].map(([message, lines]) =>
    lines.size
      ? `${lines.size > 1 ? 'lines' : 'line'} ${[...lines].join(', ')} ${message}`
      : message,
  );
}

export function formatLintIssues(
  messages: LintResult['messages'] | undefined,
): string[] {
  if (!Array.isArray(messages)) {
    return [];
  }
  return messages.map((message) => formatLintIssue(message)).filter(Boolean);
}

export function formatLintIssuesBySeverity(
  messages: LintResult['messages'] | undefined,
): { errors: string[]; warnings: string[] } {
  if (!Array.isArray(messages)) {
    return { errors: [], warnings: [] };
  }
  let errors: string[] = [];
  let warnings: string[] = [];
  for (let message of messages) {
    let formatted = formatLintIssue(message);
    if (!formatted) continue;
    if (message.severity === 2) {
      errors.push(formatted);
    } else {
      warnings.push(formatted);
    }
  }
  return { errors, warnings };
}
