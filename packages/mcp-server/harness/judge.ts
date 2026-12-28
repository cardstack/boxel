// The one model call grading makes: a yes/no question to a small Claude
// model, with no tools and none of the user's settings, through the same
// Claude Code sign-in the sessions use.

import { tmpdir } from 'node:os';
import type { Judge } from './grade.ts';
import { runCommand } from './session.ts';

export function claudeJudge(model: string): Judge {
  return async (question) => {
    let result = await runCommand(
      process.env.HARNESS_CLAUDE_BIN ?? 'claude',
      [
        '-p',
        question,
        '--model',
        model,
        '--tools',
        '',
        '--strict-mcp-config',
        '--setting-sources',
        '',
        '--no-session-persistence',
        '--output-format',
        'json',
      ],
      { cwd: tmpdir(), env: process.env, timeoutMs: 120_000 },
    );
    return yesOrNo(result.stdout);
  };
}

// Reads the judge's one-word answer out of `--output-format json`.
export function yesOrNo(stdout: string): boolean | undefined {
  let answer: string;
  try {
    answer = String((JSON.parse(stdout) as { result?: unknown }).result ?? '');
  } catch {
    return undefined;
  }
  if (/^\W*yes\b/i.test(answer)) {
    return true;
  }
  if (/^\W*no\b/i.test(answer)) {
    return false;
  }
  return undefined;
}
