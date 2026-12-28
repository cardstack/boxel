// Builds boxel-icons through a cache on this machine that every checkout of
// the repository shares: `pnpm build:cached`, which the root
// `build-common-deps` runs.
//
// Every worktree with the same inputs (`bin/build-inputs.mjs`) makes the same
// `dist` and `declarations`, and the build uses a lot of memory (rollup and
// glint together use more than 1.5 GB). So the first worktree to build a set
// of inputs saves its output in the cache, and the others copy it from there.
// On macOS the copy makes APFS clones, which are instant and take no space.
//
// - The cache is `~/.cache/boxel/boxel-icons/` (or under `$XDG_CACHE_HOME`).
//   `BOXEL_ICONS_CACHE_DIR` puts it somewhere else.
// - An entry's key is the inputs' hash, the platform and the Node version.
// - On a miss the build holds a lock on its key, so when worktrees start
//   together one builds and the others wait for it, then copy.
// - Nothing is read from or saved to the cache in CI (`CI` is set), which
//   caches the build itself, or when `BOXEL_ICONS_CACHE=off`, or when
//   boxel-icons has changes git doesn't have, as those are often still being
//   edited.
// - Each run removes the entries no build has used for 30 days, and the
//   least recently used ones past the 10 most recent.
//
// To clear the cache, delete its directory.
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, relative } from 'node:path';

import { ICONS_ROOT, iconsInputsHash, REPO_ROOT } from './build-inputs.mjs';

// What the build writes, relative to boxel-icons.
export const OUTPUTS = ['dist', 'declarations'];

const LAST_USED = 'last-used';
const OWNER = 'owner.json';

const DAY = 24 * 60 * 60 * 1000;

export const DEFAULTS = {
  // How long an entry is kept after a build last used it.
  maxAgeMs: 30 * DAY,
  // How many entries are kept at most.
  maxEntries: 10,
  // A lock older than this is taken over even when its process is alive, as
  // no build takes this long.
  lockStaleMs: 30 * 60 * 1000,
  pollMs: 1000,
};

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
export function defaultCacheDir(env = process.env) {
  if (env.BOXEL_ICONS_CACHE_DIR) {
    return env.BOXEL_ICONS_CACHE_DIR;
  }
  return join(
    env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'boxel',
    'boxel-icons',
  );
}

/**
 * @param {string} root
 * @param {string} repo
 * @returns {string}
 */
export function cacheKey(root = ICONS_ROOT, repo = REPO_ROOT) {
  return `${process.platform}-${process.arch}-node${process.versions.node}-${iconsInputsHash(root, repo)}`;
}

/**
 * Why the build doesn't use the cache, or undefined when it does.
 *
 * @param {string} root
 * @param {string} repo
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | undefined}
 */
export function skipReason(root, repo, env = process.env) {
  if (env.CI) {
    return 'CI caches the build itself';
  }
  if (env.BOXEL_ICONS_CACHE === 'off') {
    return 'BOXEL_ICONS_CACHE is off';
  }
  let { status, stdout } = spawnSync(
    'git',
    [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      relative(repo, root) || '.',
    ],
    { cwd: repo, encoding: 'utf8' },
  );
  if (status !== 0) {
    return "git can't say whether boxel-icons has changes";
  }
  if (stdout.trim() !== '') {
    return 'boxel-icons has uncommitted changes';
  }
  return undefined;
}

/**
 * Copies a directory, as APFS clones on macOS.
 *
 * @param {string} from
 * @param {string} to
 */
function copyDir(from, to) {
  if (process.platform === 'darwin') {
    let { status } = spawnSync('cp', ['-cR', from, to], { stdio: 'ignore' });
    if (status === 0) {
      return;
    }
    rmSync(to, { recursive: true, force: true });
  }
  cpSync(from, to, { recursive: true });
}

/**
 * @param {string} entry
 * @param {string} root
 */
function restore(entry, root) {
  for (let output of OUTPUTS) {
    rmSync(join(root, output), { recursive: true, force: true });
    copyDir(join(entry, output), join(root, output));
  }
  writeFileSync(join(entry, LAST_USED), `${new Date().toISOString()}\n`);
}

/**
 * Saves the build's output as the entry. Another build of the same key may
 * have saved it first, when a lock was taken over; its output is the same.
 *
 * @param {string} entry
 * @param {string} root
 */
function save(entry, root) {
  let tmp = `${entry}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    for (let output of OUTPUTS) {
      copyDir(join(root, output), join(tmp, output));
    }
    writeFileSync(join(tmp, LAST_USED), `${new Date().toISOString()}\n`);
    if (!existsSync(entry)) {
      renameSync(tmp, entry);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {NodeJS.ErrnoException} */ (e).code === 'EPERM';
  }
}

/**
 * Who holds the lock, or undefined when nobody does or its holder is gone.
 *
 * @param {string} lock
 * @param {number} lockStaleMs
 * @returns {{ pid: number } | undefined}
 */
function lockHolder(lock, lockStaleMs) {
  let stat;
  try {
    stat = statSync(lock);
  } catch {
    return undefined;
  }
  let age = Date.now() - stat.mtimeMs;
  let owner;
  try {
    owner = JSON.parse(readFileSync(join(lock, OWNER), 'utf8'));
  } catch {
    // A lock that is still being taken has no owner yet.
    return age < 60 * 1000 ? { pid: -1 } : undefined;
  }
  if (age > lockStaleMs) {
    return undefined;
  }
  if (owner.host === hostname() && !isAlive(owner.pid)) {
    return undefined;
  }
  return owner;
}

/**
 * Takes the lock, or returns false when someone else holds it.
 *
 * @param {string} lock
 * @param {number} lockStaleMs
 * @returns {boolean}
 */
function tryLock(lock, lockStaleMs) {
  try {
    mkdirSync(lock);
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') {
      throw e;
    }
    if (lockHolder(lock, lockStaleMs)) {
      return false;
    }
    // Its holder is gone. Move the lock aside, so that of two builds that
    // both find it abandoned, only one takes it over.
    let aside = `${lock}.abandoned-${process.pid}`;
    try {
      renameSync(lock, aside);
    } catch {
      return false;
    }
    rmSync(aside, { recursive: true, force: true });
    try {
      mkdirSync(lock);
    } catch {
      return false;
    }
  }
  writeFileSync(
    join(lock, OWNER),
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      startedAt: new Date().toISOString(),
    }),
  );
  return true;
}

/**
 * @param {string} lock
 */
function unlock(lock) {
  try {
    let owner = JSON.parse(readFileSync(join(lock, OWNER), 'utf8'));
    if (owner.pid !== process.pid || owner.host !== hostname()) {
      return;
    }
  } catch {
    return;
  }
  rmSync(lock, { recursive: true, force: true });
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Removes entries no build has used for `maxAgeMs`, then the least recently
 * used ones past `maxEntries`, and what crashed builds left behind. The
 * entry `keep` stays.
 *
 * @param {string} cacheDir
 * @param {string} keep
 * @param {{ maxAgeMs: number, maxEntries: number, lockStaleMs: number }} limits
 * @returns {string[]} the names removed
 */
export function prune(cacheDir, keep, limits) {
  let names;
  try {
    names = readdirSync(cacheDir);
  } catch {
    return [];
  }
  let now = Date.now();
  let removed = [];
  let entries = [];
  for (let name of names) {
    let path = join(cacheDir, name);
    if (name.endsWith('.lock')) {
      continue;
    }
    try {
      if (/\.(tmp|lock\.abandoned)-\d+$/.test(name)) {
        if (now - statSync(path).mtimeMs > limits.lockStaleMs) {
          rmSync(path, { recursive: true, force: true });
          removed.push(name);
        }
        continue;
      }
      let used;
      try {
        used = statSync(join(path, LAST_USED)).mtimeMs;
      } catch {
        used = statSync(path).mtimeMs;
      }
      entries.push({ name, path, used });
    } catch {
      // Another build removed it first.
    }
  }
  entries.sort((a, b) => b.used - a.used);
  // The entry being used counts toward the limit wherever it sorts.
  let kept = entries.some((entry) => entry.name === keep) ? 1 : 0;
  for (let entry of entries) {
    if (entry.name === keep) {
      continue;
    }
    if (now - entry.used > limits.maxAgeMs || kept >= limits.maxEntries) {
      rmSync(entry.path, { recursive: true, force: true });
      removed.push(entry.name);
    } else {
      kept++;
    }
  }
  return removed;
}

/**
 * @typedef {object} Options
 * @property {string} [root] boxel-icons' directory
 * @property {string} [repo] the repository's root
 * @property {string} [cacheDir]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {() => number} [build] runs the build, returning its exit status
 * @property {(line: string) => void} [log]
 * @property {number} [maxAgeMs]
 * @property {number} [maxEntries]
 * @property {number} [lockStaleMs]
 * @property {number} [pollMs]
 */

/**
 * Builds boxel-icons, or copies its build from the cache.
 *
 * @param {Options} options
 * @returns {{ status: number, outcome: 'hit' | 'saved' | 'uncached' | 'failed' }}
 */
export function buildCached(options = {}) {
  let {
    root = ICONS_ROOT,
    repo = REPO_ROOT,
    env = process.env,
    cacheDir = defaultCacheDir(env),
    build = () =>
      spawnSync('pnpm', ['build'], { cwd: root, stdio: 'inherit' }).status ?? 1,
    log = (line) => console.log(`boxel-icons: ${line}`),
  } = options;
  let limits = {
    maxAgeMs: options.maxAgeMs ?? DEFAULTS.maxAgeMs,
    maxEntries: options.maxEntries ?? DEFAULTS.maxEntries,
    lockStaleMs: options.lockStaleMs ?? DEFAULTS.lockStaleMs,
  };
  let pollMs = options.pollMs ?? DEFAULTS.pollMs;

  let reason = skipReason(root, repo, env);
  if (reason) {
    log(`building without the local cache, because ${reason}`);
    let status = build();
    return { status, outcome: status === 0 ? 'uncached' : 'failed' };
  }

  let key = cacheKey(root, repo);
  let entry = join(cacheDir, key);
  let lock = `${entry}.lock`;
  mkdirSync(cacheDir, { recursive: true });

  let tryRestore = () => {
    if (!existsSync(entry)) {
      return false;
    }
    try {
      restore(entry, root);
      return true;
    } catch (e) {
      log(`couldn't copy the cached build, so building it: ${e}`);
      return false;
    }
  };

  let waiting = false;
  try {
    for (;;) {
      if (tryRestore()) {
        log(`copied the build from ${entry}`);
        return { status: 0, outcome: 'hit' };
      }
      if (tryLock(lock, limits.lockStaleMs)) {
        break;
      }
      if (!waiting) {
        log('waiting for another checkout that is building the same inputs');
        waiting = true;
      }
      sleep(pollMs);
    }
    try {
      // Another build may have saved the entry before this one took the lock.
      if (tryRestore()) {
        log(`copied the build from ${entry}`);
        return { status: 0, outcome: 'hit' };
      }
      log('no cached build of these inputs, so building it');
      let status = build();
      if (status !== 0) {
        return { status, outcome: 'failed' };
      }
      save(entry, root);
      log(`saved the build to ${entry}`);
      return { status: 0, outcome: 'saved' };
    } finally {
      unlock(lock);
    }
  } finally {
    for (let name of prune(cacheDir, key, limits)) {
      log(`removed the cached build ${name}`);
    }
  }
}

if (import.meta.main) {
  process.exit(buildCached().status);
}
