// Runs the UI lens gate hook as Claude Code does. Its decisions are tested in
// scripts/ui-lens-gate/gate.test.mjs; these cases cover what only the hook
// does: Claude Code blocks any call it fails on, so it must exit cleanly with
// no decision for every call that posts no review of a covered repository.
//   node --test .claude/hooks/ui-lens-gate.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, 'ui-lens-gate.mjs');
// This checkout, a repository the gate covers.
const CHECKOUT = join(HERE, '..', '..');

function invoke(input, cwd = CHECKOUT) {
  let result = spawnSync(process.execPath, [HOOK], {
    input:
      typeof input === 'string'
        ? input
        : JSON.stringify({ hook_event_name: 'PreToolUse', cwd, ...input }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  let output = result.stdout.trim()
    ? JSON.parse(result.stdout).hookSpecificOutput
    : undefined;
  return {
    decision: output?.permissionDecision ?? 'allow',
    reason: output?.permissionDecisionReason ?? '',
  };
}

function bash(command, cwd) {
  return invoke({ tool_name: 'Bash', tool_input: { command } }, cwd);
}

test('a call that posts no review gets no decision', () => {
  for (let command of [
    'git push -u origin HEAD',
    'gh pr create --draft --fill',
    'gh pr ready 12',
    'gh pr comment 12 --body "rebased"',
    'echo "gh pr review 12 --approve"',
  ]) {
    assert.equal(bash(command).decision, 'allow', command);
  }
  assert.equal(
    invoke({ tool_name: 'Edit', tool_input: { file_path: 'a.gts' } }).decision,
    'allow',
  );
  assert.equal(invoke('not json').decision, 'allow');
});

test('a review the hook cannot read is refused only in a covered repository', () => {
  let review = 'gh pr review "$PR" --comment --body-file review.md';
  let refused = bash(review);
  assert.equal(refused.decision, 'deny');
  assert.match(refused.reason, /gh pr review 123 --repo cardstack\/boxel/);
  let elsewhere = mkdtempSync(join(tmpdir(), 'ui-lens-gate-'));
  assert.equal(bash(review, elsewhere).decision, 'allow');
});
