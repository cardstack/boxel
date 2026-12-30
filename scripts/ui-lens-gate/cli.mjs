#!/usr/bin/env node
// Runs the UI lens from a shell, for Claude Code, which has no `ui_lens` tool:
//   node scripts/ui-lens-gate/cli.mjs --directory <checkout> [--pull-request <n>] [--repository <owner/name>] [--retry]
// It starts a run on the change, or waits for the one in progress, and prints
// the findings. Runs go on in a process of their own, so they outlive this
// command and the hook that starts them.

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { lensRun } from './lens.mjs';
import { CACHE } from './rules.mjs';
import { isRunning, startRun } from './state.mjs';

// Under Claude Code's default limit for one shell command.
const WAIT = 100 * 1000;

async function savedSince(key, time) {
  try {
    return (await stat(join(CACHE, 'runs', `${key}.json`))).mtimeMs >= time;
  } catch {
    return false;
  }
}

// Starts a run on `diff` in a detached process, and returns once that process
// holds the run.
export async function startDetached(diff) {
  if (await isRunning(diff.key)) {
    return;
  }
  // Claude Code refuses to start inside another session that sets this.
  let { CLAUDECODE: _, ...env } = process.env;
  let child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), '--run'],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...env, UI_LENS_DIFF: JSON.stringify(diff) },
    },
  );
  child.unref();
  let spawned = Date.now();
  for (let i = 0; i < 100; i++) {
    // A run that fails at once can save its result between two looks.
    if ((await isRunning(diff.key)) || (await savedSince(diff.key, spawned))) {
      return;
    }
    await setTimeout(100);
  }
  throw new Error('the lens run did not start');
}

async function main() {
  let { values } = parseArgs({
    options: {
      run: { type: 'boolean' },
      directory: { type: 'string' },
      'pull-request': { type: 'string' },
      repository: { type: 'string' },
      retry: { type: 'boolean' },
    },
  });
  if (values.run) {
    // The process stays up until the run it starts ends.
    await startRun(JSON.parse(process.env.UI_LENS_DIFF));
    return;
  }
  if (!values.directory) {
    process.stderr.write(
      'Usage: cli.mjs --directory <checkout> [--pull-request <n>] [--repository <owner/name>] [--retry]\n',
    );
    process.exitCode = 2;
    return;
  }
  let pullRequest = values['pull-request'];
  process.stdout.write(
    (await lensRun(
      {
        directory: values.directory,
        pull_request: pullRequest ? Number(pullRequest) : undefined,
        repository: values.repository,
        retry: values.retry,
      },
      { startRun: startDetached, timeout: WAIT },
    )) + '\n',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
