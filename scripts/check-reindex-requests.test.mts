import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'check-reindex-requests.mts');
const EXISTING = 'reindex-requests/2026-01-01-existing.md';
const DELETED = 'reindex-requests/2026-01-02-deleted.md';

let repo: string;

function git(...args: string[]) {
  execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: repo, stdio: 'pipe' },
  );
}

function add(file: string) {
  let path = join(repo, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${file}\n`);
  git('add', '--', file);
}

function commit(message: string) {
  git('commit', '--quiet', '--allow-empty', '-m', message);
}

// Marks the current commit as the one origin/main is at.
function publishMain() {
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
}

function check() {
  let { status, stderr } = spawnSync(process.execPath, [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
  });
  return { status, stderr };
}

function assertPasses() {
  let { status, stderr } = check();
  assert.equal(status, 0, stderr);
}

function assertFails(file: string, rule: RegExp) {
  let { status, stderr } = check();
  assert.equal(status, 1, stderr);
  let line = stderr.split('\n').find((l) => l.trim().startsWith(`${file}:`));
  assert.ok(line, `expected a problem for ${file} in:\n${stderr}`);
  assert.match(line, rule);
}

// main holds one request, and had another that it deleted.
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'check-reindex-requests-'));
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'commit.gpgsign', 'false');
  // Otherwise a commit can start a background repack that is still writing to
  // the repo when afterEach deletes it.
  git('config', 'maintenance.auto', 'false');
  add('reindex-requests/README.md');
  add(EXISTING);
  add(DELETED);
  commit('add requests');
  git('rm', '--quiet', DELETED);
  commit('delete a request');
  publishMain();
  git('checkout', '--quiet', '-b', 'feature');
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

test('a new, correctly named request passes', () => {
  add('reindex-requests/2026-01-03-new-request.md');
  commit('request a reindex');
  assertPasses();
});

for (let name of [
  '2026-01-03-request.txt',
  '2026-01-03-request',
  'nested/2026-01-03-request.md',
  'nested/README.md',
  'request.md',
  '2026-01-03.md',
  '2026-1-3-request.md',
  '2026-13-03-request.md',
  '2026-01-03-Some_Request.md',
  '2026-01-03-café.md',
]) {
  test(`${name} fails`, () => {
    let file = `reindex-requests/${name}`;
    add(file);
    commit('request a reindex');
    assertFails(file, /YYYY-MM-DD-<short-slug>\.md/);
  });
}

test('a name main had and deleted fails', () => {
  add(DELETED);
  commit('request a reindex');
  assertFails(DELETED, /already had a request with this name/);
});

test('a name main had until a rename fails', () => {
  git('checkout', '--quiet', 'main');
  git('mv', EXISTING, 'reindex-requests/2026-01-04-renamed.md');
  commit('rename a request');
  publishMain();
  git('checkout', '--quiet', '-B', 'feature');
  add(EXISTING);
  commit('request a reindex');
  assertFails(EXISTING, /already had a request with this name/);
});

test('a name main got from a rename and deleted fails', () => {
  let renamed = 'reindex-requests/2026-01-04-renamed.md';
  git('checkout', '--quiet', 'main');
  git('mv', EXISTING, renamed);
  commit('rename a request');
  git('rm', '--quiet', renamed);
  commit('delete a request');
  publishMain();
  git('checkout', '--quiet', '-B', 'feature');
  add(renamed);
  commit('request a reindex');
  assertFails(renamed, /already had a request with this name/);
});

test('a name that reached main in a merged pull request fails', () => {
  let file = 'reindex-requests/2026-01-05-merged.md';
  add(file);
  commit('request a reindex');
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '-m', 'merge', 'feature');
  git('rm', '--quiet', file);
  commit('delete a request');
  publishMain();
  git('checkout', '--quiet', '-b', 'later');
  add(file);
  commit('request a reindex');
  assertFails(file, /already had a request with this name/);
});

test('a name a merge commit added and main deleted fails', () => {
  let file = 'reindex-requests/2026-01-10-merge-commit.md';
  add('other.txt');
  commit('change something else');
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '--no-commit', 'feature');
  add(file);
  commit('merge');
  git('rm', '--quiet', file);
  commit('delete a request');
  publishMain();
  git('checkout', '--quiet', '-b', 'later');
  add(file);
  commit('request a reindex');
  assertFails(file, /already had a request with this name/);
});

test('a shallow clone fails instead of missing a reused name', () => {
  let clone = join(repo, 'clone');
  git('clone', '--quiet', '--depth=1', `file://${repo}`, clone);
  let { status, stderr } = spawnSync(process.execPath, [SCRIPT], {
    cwd: clone,
    encoding: 'utf8',
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /this clone is shallow/);
});

test('a name main had and deleted while another pull request was open fails', () => {
  let file = 'reindex-requests/2026-01-08-short-lived.md';
  add('reindex-requests/2026-01-09-other.md');
  commit('request a reindex');
  git('checkout', '--quiet', 'main');
  add(file);
  commit('request a reindex');
  git('rm', '--quiet', file);
  commit('delete a request');
  git('merge', '--quiet', '--no-ff', '-m', 'merge', 'feature');
  publishMain();
  git('checkout', '--quiet', '-b', 'later');
  add(file);
  commit('request a reindex');
  assertFails(file, /already had a request with this name/);
});

test('a request main deleted after the branch left it passes', () => {
  git('checkout', '--quiet', 'main');
  git('rm', '--quiet', EXISTING);
  commit('delete a request');
  publishMain();
  git('checkout', '--quiet', 'feature');
  assertPasses();
});

test('a request main got separately from the branch passes', () => {
  let file = 'reindex-requests/2026-01-07-separate.md';
  add(file);
  commit('request a reindex');
  git('checkout', '--quiet', 'main');
  add(file);
  commit('request a reindex, squash-merged');
  publishMain();
  git('checkout', '--quiet', 'feature');
  assertPasses();
});

test('a name a pull request dropped before it merged fails', () => {
  let file = 'reindex-requests/2026-01-06-dropped.md';
  add(file);
  commit('request a reindex');
  git('rm', '--quiet', file);
  commit('drop the request');
  git('checkout', '--quiet', 'main');
  git('merge', '--quiet', '--no-ff', '-m', 'merge', 'feature');
  publishMain();
  git('checkout', '--quiet', '-b', 'later');
  add(file);
  commit('request a reindex');
  assertFails(file, /already had a request with this name/);
});
