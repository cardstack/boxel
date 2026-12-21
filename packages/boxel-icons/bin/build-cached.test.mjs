import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import { buildCached, cacheKey, prune } from './build-cached.mjs';

const MODULE = new URL('./build-cached.mjs', import.meta.url).href;

let tmp;
let repo;
let root;
let cacheDir;
let env;

function write(base, path, content = '') {
  let file = join(base, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function git(...args) {
  let { status, stderr } = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(status, 0, stderr);
}

function commit() {
  git('add', '-A');
  git('commit', '--quiet', '--allow-empty', '-m', 'inputs');
}

// A build that writes outputs naming the source it was made from, and
// records each time it runs.
function stubBuild(buildRoot = root) {
  return () => {
    appendFileSync(join(tmp, 'builds'), 'build\n');
    let source = readFileSync(join(buildRoot, 'src/icon.gts'), 'utf8');
    write(buildRoot, 'dist/icon.js', `built from ${source}`);
    write(buildRoot, 'declarations/icon.d.ts', `declared from ${source}`);
    return 0;
  };
}

function builds() {
  return existsSync(join(tmp, 'builds'))
    ? readFileSync(join(tmp, 'builds'), 'utf8').split('\n').filter(Boolean)
        .length
    : 0;
}

function run(options = {}) {
  return buildCached({
    root,
    repo,
    cacheDir,
    env,
    build: stubBuild(options.root ?? root),
    log: () => {},
    pollMs: 10,
    ...options,
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'boxel-icons-cache-'));
  repo = join(tmp, 'repo');
  root = join(repo, 'packages', 'boxel-icons');
  cacheDir = join(tmp, 'cache');
  env = {};
  mkdirSync(repo);
  git('init', '--quiet');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  write(repo, '.gitignore', 'dist/\ndeclarations/\n');
  write(repo, 'pnpm-lock.yaml', 'lock one');
  write(root, 'src/icon.gts', 'one');
  commit();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('a second checkout with the same inputs copies the build without running it', () => {
  assert.equal(run().outcome, 'saved');
  assert.equal(builds(), 1);

  // A second worktree of the same commit.
  let second = join(tmp, 'second');
  git('worktree', 'add', '--quiet', second);
  let secondRoot = join(second, 'packages', 'boxel-icons');
  let result = run({ repo: second, root: secondRoot });
  assert.equal(result.outcome, 'hit');
  assert.equal(builds(), 1);
  assert.equal(
    readFileSync(join(secondRoot, 'dist/icon.js'), 'utf8'),
    'built from one',
  );
  assert.equal(
    readFileSync(join(secondRoot, 'declarations/icon.d.ts'), 'utf8'),
    'declared from one',
  );
});

test('a hit replaces the output that was there', () => {
  run();
  write(root, 'dist/left-over.js', 'stale');
  assert.equal(run().outcome, 'hit');
  assert.equal(existsSync(join(root, 'dist/left-over.js')), false);
  assert.equal(
    readFileSync(join(root, 'dist/icon.js'), 'utf8'),
    'built from one',
  );
});

test('a change to an icon source, or only to the lockfile, misses', () => {
  run();
  write(root, 'src/icon.gts', 'two');
  commit();
  assert.equal(run().outcome, 'saved');
  assert.equal(
    readFileSync(join(root, 'dist/icon.js'), 'utf8'),
    'built from two',
  );

  write(repo, 'pnpm-lock.yaml', 'lock two');
  commit();
  assert.equal(run().outcome, 'saved');
  assert.equal(builds(), 3);
});

test('uncommitted changes in boxel-icons build without the cache', () => {
  write(root, 'src/icon.gts', 'edited');
  assert.equal(run().outcome, 'uncached');
  assert.equal(existsSync(cacheDir), false);

  // An untracked file counts too.
  write(root, 'src/icon.gts', 'one');
  write(root, 'src/new-icon.gts', 'new');
  assert.equal(run().outcome, 'uncached');
  assert.equal(builds(), 2);
});

test('CI, or BOXEL_ICONS_CACHE=off, builds without the cache', () => {
  env = { CI: 'true' };
  assert.equal(run().outcome, 'uncached');
  env = { BOXEL_ICONS_CACHE: 'off' };
  assert.equal(run().outcome, 'uncached');
  assert.equal(existsSync(cacheDir), false);
  assert.equal(builds(), 2);
});

test('a failed build saves nothing and releases its lock', () => {
  let result = run({ build: () => 2 });
  assert.deepEqual(result, { status: 2, outcome: 'failed' });
  assert.deepEqual(readdirSync(cacheDir), []);
  assert.equal(run().outcome, 'saved');
});

test('a lock whose process is gone is taken over', () => {
  let lock = join(cacheDir, `${cacheKey(root, repo)}.lock`);
  mkdirSync(lock, { recursive: true });
  let { pid } = spawnSync(process.execPath, ['-e', '']);
  writeFileSync(
    join(lock, 'owner.json'),
    JSON.stringify({ pid, host: hostname(), startedAt: '' }),
  );
  assert.equal(run().outcome, 'saved');
  assert.equal(existsSync(lock), false);
});

test('two checkouts that build together build once', async () => {
  let second = join(tmp, 'second');
  git('worktree', 'add', '--quiet', second);

  // Each checkout runs in its own process, with a build slow enough that the
  // other starts while it runs.
  let start = (checkout) =>
    new Promise((resolve, reject) => {
      let checkoutRoot = join(checkout, 'packages', 'boxel-icons');
      let script = `
        import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { buildCached } from ${JSON.stringify(MODULE)};
        let root = ${JSON.stringify(checkoutRoot)};
        let result = buildCached({
          root,
          repo: ${JSON.stringify(checkout)},
          cacheDir: ${JSON.stringify(cacheDir)},
          env: {},
          pollMs: 10,
          log: () => {},
          build: () => {
            appendFileSync(${JSON.stringify(join(tmp, 'builds'))}, 'build\\n');
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            for (let dir of ['dist', 'declarations']) {
              mkdirSync(join(root, dir), { recursive: true });
              writeFileSync(join(root, dir, 'out'), 'built');
            }
            return 0;
          },
        });
        process.stdout.write(result.outcome);
      `;
      let child = spawn(process.execPath, [
        '--input-type=module',
        '-e',
        script,
      ]);
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => process.stderr.write(chunk));
      child.on('error', reject);
      child.on('exit', (code) =>
        code === 0 ? resolve(out) : reject(new Error(`exited ${code}`)),
      );
    });

  let outcomes = await Promise.all([start(repo), start(second)]);
  assert.deepEqual(outcomes.sort(), ['hit', 'saved']);
  assert.equal(builds(), 1);
});

test('pruning removes entries unused for too long, and the least recently used past the limit', () => {
  let limits = { maxAgeMs: 10 * 1000, maxEntries: 2, lockStaleMs: 1000 };
  let entry = (name, ageMs) => {
    write(cacheDir, `${name}/last-used`);
    let time = (Date.now() - ageMs) / 1000;
    utimesSync(join(cacheDir, name, 'last-used'), time, time);
  };
  entry('current', 60 * 1000);
  entry('newest', 0);
  entry('newer', 1000);
  entry('older', 2000);
  entry('old', 60 * 1000);
  mkdirSync(join(cacheDir, 'busy.lock'));
  write(cacheDir, 'crashed.tmp-123/dist/x');
  let crashed = (Date.now() - 5000) / 1000;
  utimesSync(join(cacheDir, 'crashed.tmp-123'), crashed, crashed);
  write(cacheDir, 'running.tmp-456/dist/x');

  let removed = prune(cacheDir, 'current', limits);
  assert.deepEqual(removed.sort(), [
    'crashed.tmp-123',
    'newer',
    'old',
    'older',
  ]);
  assert.deepEqual(readdirSync(cacheDir).sort(), [
    'busy.lock',
    'current',
    'newest',
    'running.tmp-456',
  ]);
});

test('a build prunes the cache', () => {
  write(cacheDir, 'ancient/last-used');
  let time = (Date.now() - 365 * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(join(cacheDir, 'ancient/last-used'), time, time);
  run();
  assert.deepEqual(readdirSync(cacheDir), [cacheKey(root, repo)]);
});
