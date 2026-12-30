// What the gate remembers: runs in progress, and the diffs a person chose to
// have reviewed without one.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout } from 'node:timers';

import { runLens, savedRun } from './run.mjs';
import { CACHE } from './rules.mjs';

const RUNS = join(CACHE, 'runs');

// Two runs of at most ten minutes for each of two CLIs, and some slack.
const LONGEST_RUN = 45 * 60 * 1000;

// Runs this process started.
const running = new Set();

async function readJSON(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return error.code === 'EPERM';
  }
}

const lockPath = (key) => join(RUNS, `${key}.lock`);
const skipPath = (key) => join(RUNS, `${key}.skip.json`);

async function isLocked(key) {
  let lock = await readJSON(lockPath(key));
  return Boolean(
    lock && alive(lock.pid) && Date.now() - lock.started < LONGEST_RUN,
  );
}

// Another thread's plugin can be running the same diff.
export async function isRunning(key) {
  return running.has(key) || isLocked(key);
}

// Takes the lock, unless another process holds it.
async function lock(key) {
  await mkdir(RUNS, { recursive: true });
  if (!(await isLocked(key))) {
    await rm(lockPath(key), { force: true });
  }
  try {
    await writeFile(
      lockPath(key),
      JSON.stringify({ pid: process.pid, started: Date.now() }),
      { flag: 'wx' },
    );
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

// Starts a run and returns without waiting for it to end.
export async function startRun(diff) {
  let { key } = diff;
  if (running.has(key)) {
    return;
  }
  running.add(key);
  let locked = false;
  try {
    locked = await lock(key);
  } finally {
    if (!locked) {
      running.delete(key);
    }
  }
  if (locked) {
    runLens(diff)
      .catch(() => {})
      .finally(async () => {
        await rm(lockPath(key), { force: true });
        running.delete(key);
      });
  }
}

// The saved run once it ends, or undefined when it outlasts the wait.
export async function waitForRun(key, timeout) {
  let deadline = Date.now() + timeout;
  while ((await isRunning(key)) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return (await isRunning(key)) ? undefined : savedRun(key);
}

export async function savedSkip(key) {
  return Boolean(await readJSON(skipPath(key)));
}

export async function saveSkip(diff, person) {
  await mkdir(RUNS, { recursive: true });
  await writeFile(
    skipPath(diff.key),
    JSON.stringify({ person, at: new Date().toISOString() }),
  );
}
