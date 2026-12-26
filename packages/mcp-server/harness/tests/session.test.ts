// A session run end to end with a stub in place of `claude` and `codex`:
// how each client is started, what its config holds, and how its output
// becomes a transcript. No model and no stack.

import { strict as assert } from 'node:assert';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseClaudeTranscript } from '../clients/claude.ts';
import { runSession } from '../session.ts';

const STUB = fileURLToPath(
  new URL('./fixtures/stub-model.ts', import.meta.url),
);
chmodSync(STUB, 0o755);

const MCP_URL = 'http://127.0.0.1:5999/mcp';

function setup(extra: NodeJS.ProcessEnv = {}) {
  let dir = mkdtempSync(join(tmpdir(), 'harness-session-'));
  let record = join(dir, 'record.jsonl');
  let env = {
    ...process.env,
    HARNESS_CLAUDE_BIN: STUB,
    HARNESS_CODEX_BIN: STUB,
    STUB_RECORD: record,
    ...extra,
  };
  let invocations = () =>
    readFileSync(record, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            cwd: string;
            codexHome?: string;
          },
      );
  return { dir, env, invocations };
}

test('a Claude session loads only the arm’s plugins and reaches /mcp through the proxy URL', async () => {
  let { dir, env, invocations } = setup();
  let pluginDir = mkdtempSync(join(tmpdir(), 'harness-plugin-'));
  let { transcript, timedOut } = await runSession({
    client: 'claude',
    prompt: 'What workspaces do I have?',
    model: 'claude-haiku-5-5',
    plugins: [{ name: 'boxel-skills', dir: pluginDir }],
    mcpUrl: MCP_URL,
    dir,
    timeoutMs: 30_000,
    env,
  });
  assert.equal(timedOut, false);
  assert.deepEqual(
    transcript.toolCalls.map((call) => call.tool),
    ['boxel_list_workspaces'],
  );
  assert.equal(transcript.finalAnswer, 'You have no workspaces.');
  assert.deepEqual(transcript.plugins, []);

  let [{ args, cwd }] = invocations();
  assert.ok(
    !cwd.startsWith(dir),
    'runs outside the run folder, which sits inside the repository',
  );
  assert.ok(!existsSync(cwd), 'its folder is removed after the run');
  let after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after('--setting-sources'), '', 'no user settings');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(after('--plugin-dir'), pluginDir);
  assert.equal(args.filter((arg) => arg === '--plugin-dir').length, 1);
  assert.deepEqual(
    JSON.parse(readFileSync(after('--mcp-config'), 'utf8')),
    { mcpServers: { boxel: { type: 'http', url: MCP_URL } } },
    'the config names only the proxy, with no credential',
  );
  assert.ok(existsSync(join(dir, 'transcript.jsonl')));
});

test('a Codex session gets a home of its own with the arm’s plugins installed from a local marketplace', async () => {
  let { dir, env, invocations } = setup();
  let pluginDir = mkdtempSync(join(tmpdir(), 'harness-plugin-'));
  let { transcript } = await runSession({
    client: 'codex',
    prompt: 'What workspaces do I have?',
    model: 'gpt-6-luna',
    plugins: [{ name: 'boxel-skills', dir: pluginDir }],
    mcpUrl: MCP_URL,
    dir,
    timeoutMs: 30_000,
    env,
  });
  assert.deepEqual(
    transcript.toolCalls.map((call) => call.tool),
    ['boxel_list_workspaces'],
  );
  assert.equal(transcript.inputTokens, 100);

  let home = join(dir, 'codex-home');
  let steps = invocations();
  assert.ok(steps.every((step) => step.codexHome === home));
  let marketplace = join(dir, 'codex-marketplace');
  assert.deepEqual(
    steps.map((step) => step.args.slice(0, 3)),
    [
      ['plugin', 'marketplace', 'add'],
      ['plugin', 'add', 'boxel-skills@harness'],
      ['exec', '--json', '--skip-git-repo-check'],
    ],
  );
  assert.equal(steps[0].args[3], marketplace);
  assert.deepEqual(readdirSync(marketplace).sort(), [
    '.agents',
    'boxel-skills',
  ]);
  let config = readFileSync(join(home, 'config.toml'), 'utf8');
  assert.match(
    config,
    /\[mcp_servers\.boxel\]\nurl = "http:\/\/127\.0\.0\.1:5999\/mcp"/,
  );
  assert.doesNotMatch(config, /token|authorization/i);
});

test('a Codex session’s commands can’t read its sign-in file, and the link to it doesn’t outlast the session', async () => {
  let { dir, env } = setup();
  let signIn = mkdtempSync(join(tmpdir(), 'harness-codex-auth-'));
  let authFile = join(signIn, 'auth.json');
  writeFileSync(authFile, '{}');
  await runSession({
    client: 'codex',
    prompt: 'hi',
    model: 'gpt-6-luna',
    plugins: [],
    mcpUrl: MCP_URL,
    dir,
    timeoutMs: 30_000,
    codexAuthFile: authFile,
    env,
  });
  let home = join(dir, 'codex-home');
  let config = readFileSync(join(home, 'config.toml'), 'utf8');
  assert.ok(
    config.includes(`${JSON.stringify(realpathSync(authFile))} = "deny"`),
  );
  assert.match(config, /inherit = "core"/);
  assert.doesNotMatch(config, /sandbox_mode/, 'it would turn the profile off');
  assert.equal(existsSync(join(home, 'auth.json')), false);
  assert.ok(existsSync(authFile), 'the user’s own file stays');
});

test('a bare Codex arm installs no plugin', async () => {
  let { dir, env, invocations } = setup();
  await runSession({
    client: 'codex',
    prompt: 'hi',
    model: 'gpt-6-luna',
    plugins: [],
    mcpUrl: MCP_URL,
    dir,
    timeoutMs: 30_000,
    env,
  });
  assert.deepEqual(
    invocations().map((step) => step.args[0]),
    ['exec'],
  );
});

test('a session past its time limit is stopped and says so', async () => {
  let { dir, env } = setup({ STUB_SLEEP: '10000' });
  let started = Date.now();
  let { timedOut, transcript } = await runSession({
    client: 'claude',
    prompt: 'hi',
    model: 'claude-haiku-5-5',
    plugins: [],
    mcpUrl: MCP_URL,
    dir,
    timeoutMs: 500,
    env,
  });
  assert.equal(timedOut, true);
  assert.ok(Date.now() - started < 8_000);
  assert.ok(transcript.error, 'a session cut short has no result');
});

test('a Claude call to a tool the session doesn’t offer is not counted, since it never reaches /mcp', () => {
  let line = (event: unknown) => JSON.stringify(event);
  let toolUse = (id: string, name: string) =>
    line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name, input: {} }] },
    });
  let transcript = parseClaudeTranscript(
    [
      line({
        type: 'system',
        subtype: 'init',
        tools: ['ToolSearch', 'mcp__boxel__fetch'],
        mcp_servers: [{ name: 'boxel', status: 'connected' }],
      }),
      toolUse('a', 'mcp__boxel__mcp__boxel__fetch'),
      toolUse('b', 'mcp__boxel__fetch'),
      line({ type: 'result', result: 'done', num_turns: 2 }),
    ].join('\n'),
  );
  assert.deepEqual(
    transcript.toolCalls.map((call) => call.tool),
    ['fetch'],
  );
});
