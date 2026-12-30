// Runs the hook as Claude Code does: a child process fed the PreToolUse input
// on stdin, with a transcript on disk. Most cases are a command and the
// decision it should get.
//   node --test .claude/hooks/require-skill.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'require-skill.mjs');

// Transcript lines, as Claude Code writes them.
function loadedSkill(skill) {
  let name = skill.split(':').pop();
  return {
    type: 'user',
    message: {
      content: [
        {
          type: 'text',
          text: `Base directory for this skill: /plugins/skills/${name}\n# ${name}`,
        },
      ],
    },
  };
}
function writeTranscript(path, entries) {
  writeFileSync(
    path,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
}

// A directory with a transcript.
function fixture(transcript) {
  let dir = mkdtempSync(join(tmpdir(), 'require-skill-'));
  if (transcript) {
    writeTranscript(join(dir, 'session.jsonl'), transcript);
  }
  return dir;
}

// The hook's decision on `input` (an object, or raw stdin), run in `dir`.
function invoke(dir, input) {
  let result = spawnSync(process.execPath, [HOOK], {
    input:
      typeof input === 'string'
        ? input
        : JSON.stringify({
            hook_event_name: 'PreToolUse',
            session_id: 'session',
            transcript_path: join(dir, 'session.jsonl'),
            cwd: dir,
            ...input,
          }),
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

function run(toolInput, { toolName = 'Bash', transcript = [] } = {}) {
  return invoke(fixture(transcript), {
    tool_name: toolName,
    tool_input: toolInput,
  });
}

function bash(command, options) {
  return run({ command }, options);
}

test('the hook fails open', () => {
  let dir = fixture();
  assert.equal(
    invoke(dir, {
      tool_name: 'Bash',
      tool_input: {
        command: 'pnpm --dir packages/catalog catalog:test-subset --bump',
      },
    }).decision,
    'allow',
    'no transcript',
  );
  assert.equal(invoke(dir, 'not json').decision, 'allow', 'bad stdin');
});

test('a subagent loads the skills itself; a fork inherits them', () => {
  let dir = fixture([loadedSkill('catalog-test-subset')]);
  let agents = join(dir, 'session', 'subagents');
  mkdirSync(agents, { recursive: true });
  writeTranscript(join(agents, 'agent-a1.jsonl'), [
    { type: 'user', message: { content: 'hi' } },
  ]);
  for (let [agentType, expected] of [
    ['general-purpose', 'deny'],
    ['fork', 'allow'],
  ]) {
    let { decision } = invoke(dir, {
      agent_id: 'a1',
      agent_type: agentType,
      tool_name: 'Bash',
      tool_input: {
        command: 'pnpm --dir packages/catalog catalog:test-subset --bump',
      },
    });
    assert.equal(decision, expected, agentType);
  }
});

test('the catalog rules refuse without their skills', () => {
  let manifest = '/repo/packages/catalog/test-subset.json';
  let cases = [
    [
      'Bash',
      { command: 'pnpm --dir packages/catalog catalog:test-subset --bump' },
      /catalog-test-subset/,
    ],
    [
      'Edit',
      { file_path: manifest, old_string: 'a', new_string: 'b' },
      /catalog-test-subset/,
    ],
    [
      'Bash',
      {
        command:
          'gh pr create --body "Merges before: cardstack/boxel-catalog#1"',
      },
      /catalog-pairing/,
    ],
    [
      'Bash',
      { command: 'gh pr edit 5 -R cardstack/boxel-catalog --title x' },
      /catalog-pairing/,
    ],
  ];
  for (let [toolName, toolInput, skill] of cases) {
    let { decision, reason } = run(toolInput, { toolName });
    assert.equal(decision, 'deny', JSON.stringify(toolInput));
    assert.match(reason, skill);
  }
  assert.equal(bash('gh pr create --title x --body y').decision, 'allow');
});

test('a host test module that builds a realm needs host-test-setup', () => {
  let dir = fixture([]);
  let tests = join(dir, 'packages', 'host', 'tests', 'acceptance');
  mkdirSync(tests, { recursive: true });
  let builds = join(tests, 'builds-test.gts');
  writeFileSync(
    builds,
    'hooks.beforeEach(async () => {\n  await setupAcceptanceTestRealm({ contents });\n});\n',
  );
  let plain = join(tests, 'plain-test.gts');
  writeFileSync(plain, "test('x', () => {});\n");
  let helper = join(dir, 'packages', 'host', 'tests', 'helpers', 'index.gts');
  mkdirSync(dirname(helper), { recursive: true });
  writeFileSync(
    helper,
    'export async function setupIntegrationTestRealm({ contents }) {}\n',
  );
  let outside = join(dir, 'packages', 'host', 'app', 'foo.ts');

  let cases = [
    // The file already builds a realm.
    ['Edit', { file_path: builds, old_string: 'x', new_string: 'y' }, 'deny'],
    // The edit adds one.
    [
      'Edit',
      {
        file_path: plain,
        old_string: 'x',
        new_string: 'await setupIntegrationTestRealm({ contents });',
      },
      'deny',
    ],
    [
      'Write',
      {
        file_path: join(tests, 'new-test.gts'),
        content: 'await setupIntegrationTestRealm ({ contents });',
      },
      'deny',
    ],
    [
      'MultiEdit',
      {
        file_path: plain,
        edits: [{ old_string: 'x', new_string: 'setupAcceptanceTestRealm(' }],
      },
      'deny',
    ],
    // No realm, a definition rather than a call, or not a host test.
    ['Edit', { file_path: plain, old_string: 'x', new_string: 'y' }, 'allow'],
    ['Edit', { file_path: helper, old_string: 'x', new_string: 'y' }, 'allow'],
    [
      'Write',
      { file_path: outside, content: 'setupAcceptanceTestRealm({})' },
      'allow',
    ],
  ];
  for (let [toolName, toolInput, expected] of cases) {
    let { decision, reason } = invoke(dir, {
      tool_name: toolName,
      tool_input: toolInput,
    });
    assert.equal(decision, expected, JSON.stringify(toolInput));
    if (expected === 'deny') {
      assert.match(reason, /skill: "host-test-setup"/);
    }
  }

  writeTranscript(join(dir, 'session.jsonl'), [loadedSkill('host-test-setup')]);
  let { decision } = invoke(dir, {
    tool_name: 'Edit',
    tool_input: { file_path: builds, old_string: 'x', new_string: 'y' },
  });
  assert.equal(decision, 'allow');
});
