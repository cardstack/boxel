#!/usr/bin/env node
// Guard: every file in reindex-requests/ other than its README is a request the
// post-deployment hook will act on. It fails when a tracked file there:
//
//   - isn't directly in the folder, or isn't named YYYY-MM-DD-<short-slug>.md
//     (the hook ignores subfolders and files that aren't .md), or
//   - is new to main but has a name from main's history, even if that file was
//     deleted since. An environment that recorded the name never reindexes for
//     it again.
//
// Reads the git index and origin/main of the repository it runs in, which needs
// its full history: a shallow one can lack the commits that held a deleted name.
//
//   node scripts/check-reindex-requests.mts

import { spawnSync } from 'node:child_process';

const FOLDER = 'reindex-requests/';
const README = `${FOLDER}README.md`;
const REQUEST_NAME =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

function git(...args: string[]): string {
  let { status, stdout, stderr, error } = spawnSync('git', args, {
    encoding: 'utf8',
  });
  if (error) {
    throw error;
  }
  if (status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
  return stdout;
}

// Runs a git command that lists NUL-separated paths under the folder.
function paths(...args: string[]): string[] {
  return git(...args, '-z', '--', `:/${FOLDER}`)
    .split('\0')
    .filter(Boolean);
}

function filesAt(commit: string): string[] {
  return paths('ls-tree', '-r', '--name-only', '--full-tree', commit);
}

if (git('rev-parse', '--is-shallow-repository').trim() === 'true') {
  throw new Error(
    'check-reindex-requests needs the full history to find reused names, and this clone is shallow. Run `git fetch --unshallow`.',
  );
}

let requests = paths('ls-files', '--full-name').filter(
  (file) => file !== README,
);

// A request the branch got from main isn't new, even when main has deleted it
// since the branch last merged main.
let mergeBase = git('merge-base', 'HEAD', 'origin/main').trim();
let alreadyOnMain = new Set([...filesAt('origin/main'), ...filesAt(mergeBase)]);
// Every commit in main's history counts, including those a pull request
// brought in: a branch can be deployed by hand before it merges, so a name it
// dropped may be recorded too. `--full-history` keeps git from skipping a side
// of a merge that added a name and deleted it again, `--diff-merges` lists a
// name a merge commit itself added, and `--no-renames` lists a renamed file's
// new name as an addition.
let everOnMain = new Set(
  paths(
    'log',
    'origin/main',
    '--full-history',
    '--diff-merges=first-parent',
    '--no-renames',
    '--diff-filter=A',
    '--format=',
    '--name-only',
  ),
);

let problems: string[] = [];
for (let file of requests) {
  if (!REQUEST_NAME.test(file.slice(FOLDER.length))) {
    problems.push(
      `${file}: a request must be directly in ${FOLDER} and named YYYY-MM-DD-<short-slug>.md, with a lowercase slug.`,
    );
  } else if (everOnMain.has(file) && !alreadyOnMain.has(file)) {
    problems.push(
      `${file}: main's history already had a request with this name, so environments that recorded it won't reindex for it again. Use a new name.`,
    );
  }
}

if (problems.length > 0) {
  process.stderr.write(
    [
      'check-reindex-requests: these files would not work as reindex requests.',
      ...problems.map((problem) => `  ${problem}`),
      `See ${README}.`,
      '',
    ].join('\n'),
  );
  process.exit(1);
}
