import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { namedRepo, reviewDiff, uiDiff } from './diff.mjs';

let dir = mkdtempSync(join(tmpdir(), 'ui-lens-diff-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function git(...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function commit(files) {
  for (let [path, text] of Object.entries(files)) {
    writeFileSync(join(dir, path), text);
  }
  git('add', '-A');
  git('commit', '--quiet', '-m', 'change');
  return git('rev-parse', 'HEAD');
}

let lines = Array.from({ length: 40 }, (_, i) => `.a${i} { gap: 0; }`);
let edited = (line, text) => lines.with(line, text).join('\n');

git('init', '--quiet', '--initial-branch=main');
git('config', 'user.name', 'Test');
git('config', 'user.email', 'test@example.com');
mkdirSync(join(dir, 'pkg/tests'), { recursive: true });
let base = commit({ 'pkg/a.css': lines.join('\n'), 'pkg/a.ts': '1' });
let head = commit({ 'pkg/a.css': edited(20, '.b { gap: 1rem; }') });

async function key(options = {}) {
  return (await uiDiff({ cwd: dir, repo: 'r', base, head, ...options })).key;
}

test('the key is the same from a subdirectory and under any git config', async () => {
  let expected = await key();
  assert.equal(await key({ cwd: join(dir, 'pkg') }), expected);
  for (let [name, value] of [
    ['diff.context', '8'],
    ['diff.noprefix', 'true'],
    ['diff.relative', 'true'],
    ['diff.algorithm', 'histogram'],
  ]) {
    git('config', name, value);
    assert.equal(await key({ cwd: join(dir, 'pkg') }), expected, name);
    git('config', '--unset', name);
  }
});

test('the key changes with the UI change, from a subdirectory too', async () => {
  let cwd = join(dir, 'pkg');
  let other = commit({ 'pkg/a.css': edited(20, '.b { gap: 2rem; }') });
  assert.notEqual(await key({ cwd, head: other }), await key({ cwd }));
  let sameUI = commit({ 'pkg/a.ts': '2' });
  assert.equal(
    await key({ cwd, head: sameUI }),
    await key({ cwd, head: other }),
  );
});

test('a change with no UI file, or only a test or deleted one, has no key', async () => {
  let start = git('rev-parse', 'HEAD');
  let onlyTest = commit({ 'pkg/tests/a.css': '.a {}', 'pkg/a.ts': '3' });
  assert.equal(await key({ base: start, head: onlyTest }), undefined);
  git('rm', '--quiet', 'pkg/a.css');
  git('commit', '--quiet', '-m', 'remove');
  assert.equal(await key({ base: onlyTest, head: 'HEAD' }), undefined);
});

test('a repository is recognized however gh lets it be written', () => {
  for (let action of [
    { repo: 'Cardstack/Boxel' },
    { repo: 'github.com/cardstack/boxel' },
    { repo: 'https://github.com/cardstack/boxel.git' },
    { selector: 'https://github.com/cardstack/boxel/pull/12' },
  ]) {
    assert.equal(namedRepo(action), 'cardstack/boxel');
  }
  assert.equal(namedRepo({ selector: '12' }), undefined);
});

test('a review of another repository, or in one, is not covered', async () => {
  let review = { cwd: dir, selector: '12' };
  assert.equal(await reviewDiff({ ...review, repo: 'me/other' }), undefined);
  // The checkout has no remote that names a covered repository.
  assert.equal(await reviewDiff(review), undefined);
  await assert.rejects(
    reviewDiff({ ...review, cwd: join(dir, 'missing') }),
    /no directory/,
  );
});
