// Starts one model session headless and reads its transcript: writes the
// client's config into the run's folder, installs the arm's plugins where the
// client needs that, runs the model command with a time limit, and parses
// what it printed. The session reaches `/mcp` only through `mcpUrl`, the
// harness proxy, so nothing here holds the token.
//
// `HARNESS_CLAUDE_BIN` and `HARNESS_CODEX_BIN` replace the model commands,
// which is how the harness's own tests run it with a stub.

import { spawn, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArmPlugin } from './arms.ts';
import {
  claudeArgs,
  claudeMcpConfig,
  parseClaudeTranscript,
} from './clients/claude.ts';
import {
  codexArgs,
  codexConfig,
  codexMarketplace,
  parseCodexTranscript,
} from './clients/codex.ts';
import type { ClientName, Transcript } from './types.ts';

export interface SessionOptions {
  client: ClientName;
  prompt: string;
  model: string;
  plugins: readonly ArmPlugin[];
  mcpUrl: string;
  // The run's folder; the session's files go in it.
  dir: string;
  timeoutMs: number;
  // For Codex: the sign-in file to link into its home, if any.
  codexAuthFile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface SessionResult {
  transcript: Transcript;
  timedOut: boolean;
  durationMs: number;
}

export async function runSession(
  options: SessionOptions,
): Promise<SessionResult> {
  let env = { ...(options.env ?? process.env) };
  let command: string;
  let args: string[];
  if (options.client === 'claude') {
    let mcpConfigPath = join(options.dir, 'mcp.json');
    writeFileSync(mcpConfigPath, claudeMcpConfig(options.mcpUrl));
    command = env.HARNESS_CLAUDE_BIN ?? 'claude';
    args = claudeArgs({
      prompt: options.prompt,
      model: options.model,
      mcpConfigPath,
      pluginDirs: options.plugins.map((plugin) => plugin.dir),
    });
  } else {
    let home = join(options.dir, 'codex-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'config.toml'),
      codexConfig(options.mcpUrl, options.codexAuthFile),
    );
    if (options.codexAuthFile) {
      symlinkSync(options.codexAuthFile, join(home, 'auth.json'));
    }
    env.CODEX_HOME = home;
    command = env.HARNESS_CODEX_BIN ?? 'codex';
    if (options.plugins.length) {
      await installCodexPlugins(command, options.plugins, options.dir, env);
    }
    args = codexArgs({ prompt: options.prompt, model: options.model });
  }
  // The model works in an empty folder outside any repository: the run's
  // folder sits inside this checkout, where Codex would load the repo's
  // AGENTS.md into every session.
  let work = mkdtempSync(join(tmpdir(), 'boxel-harness-'));
  let started = Date.now();
  let { stdout, stderr, timedOut } = await runCommand(command, args, {
    cwd: work,
    env,
    timeoutMs: options.timeoutMs,
  }).finally(() => {
    rmSync(work, { recursive: true, force: true });
    // The link to the sign-in file doesn't stay in the results, where a
    // copy that follows links would carry the refresh token.
    if (options.client === 'codex') {
      rmSync(join(options.dir, 'codex-home', 'auth.json'), { force: true });
    }
  });
  writeFileSync(join(options.dir, 'transcript.jsonl'), stdout);
  writeFileSync(join(options.dir, 'stderr.txt'), stderr);
  let transcript =
    options.client === 'claude'
      ? parseClaudeTranscript(stdout)
      : parseCodexTranscript(stdout);
  return { transcript, timedOut, durationMs: Date.now() - started };
}

// Codex loads a plugin only once it is installed in its home, from a
// marketplace, so the arm's plugins become a local marketplace of links.
async function installCodexPlugins(
  command: string,
  plugins: readonly ArmPlugin[],
  dir: string,
  env: NodeJS.ProcessEnv,
) {
  let marketplace = join(dir, 'codex-marketplace');
  mkdirSync(join(marketplace, '.agents/plugins'), { recursive: true });
  for (let plugin of plugins) {
    symlinkSync(plugin.dir, join(marketplace, plugin.name));
  }
  writeFileSync(
    join(marketplace, '.agents/plugins/marketplace.json'),
    codexMarketplace(plugins.map((plugin) => plugin.name)),
  );
  let steps = [
    ['plugin', 'marketplace', 'add', marketplace],
    ...plugins.map((plugin) => ['plugin', 'add', `${plugin.name}@harness`]),
  ];
  for (let step of steps) {
    let result = await runCommand(command, step, {
      cwd: dir,
      env,
      timeoutMs: 60_000,
    });
    if (result.code !== 0) {
      throw new Error(
        `codex ${step.join(' ')} failed: ${result.stderr.slice(0, 300)}`,
      );
    }
  }
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}

const running = new Set<ChildProcess>();

// Stops every command `runCommand` started that is still running, so the run
// that started it ends and cleans up.
export function stopRunningCommands(): void {
  for (let child of running) {
    child.kill('SIGTERM');
  }
}

// Runs a command to completion, or stops it once `timeoutMs` passes.
export function runCommand(
  command: string,
  args: readonly string[],
  {
    cwd,
    env,
    timeoutMs,
  }: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    let timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      running.delete(child);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ stdout, stderr, code, timedOut });
    });
  });
}
