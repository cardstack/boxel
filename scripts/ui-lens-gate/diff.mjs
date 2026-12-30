// Works out the UI diff of a pull request or a checkout, and a key that changes
// only when that diff does.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import { NODE_PULL_REQUEST, TEST_FILE, UI_FILE } from './commands.mjs';

const execFileAsync = promisify(execFile);

export const REPOS = new Set([
  'cardstack/boxel',
  'cardstack/boxel-catalog',
  'cardstack/boxel-home',
  'cardstack/boxel-skills',
]);

export async function run(command, args, cwd) {
  let { stdout } = await execFileAsync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
  });
  return stdout.trimEnd();
}

// A repository as gh accepts it: `owner/name`, with or without a host.
function repoName(repo) {
  return repo
    ?.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/(?:\.git)?\/?$/, '')
    .toLowerCase();
}

// The repository an action names, in a flag or in a pull request's URL.
export function namedRepo({ repo, selector }) {
  let url = /github\.com\/([^/]+\/[^/]+)\/pull\//i.exec(selector ?? '')?.[1];
  return repoName(url ?? repo);
}

function gatedRepo(url) {
  let name = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url)?.[1];
  return name && REPOS.has(name.toLowerCase()) ? name.toLowerCase() : undefined;
}

// The gated repository a checkout belongs to. A fork counts through the
// remote that names the original.
export async function checkoutRepo(cwd) {
  let remotes;
  try {
    remotes = await run('git', ['remote', '-v'], cwd);
  } catch {
    return undefined;
  }
  for (let line of remotes.split('\n')) {
    let repo = gatedRepo(line.split(/\s+/)[1] ?? '');
    if (repo) {
      return repo;
    }
  }
  return undefined;
}

async function pullRequest({ cwd, repo, selector, nodeId }) {
  if (nodeId) {
    let found = await run(
      'gh',
      [
        'api',
        'graphql',
        '-f',
        `query=${NODE_PULL_REQUEST}`,
        '-f',
        `id=${nodeId}`,
        '--jq',
        '.data.node | (.pullRequest // .) | "\\(.repository.nameWithOwner) \\(.number)"',
      ],
      cwd,
    );
    [repo, selector] = found.split(' ');
  }
  let args = ['pr', 'view'];
  if (selector) {
    args.push(selector);
  }
  if (repo) {
    args.push('--repo', repo);
  }
  args.push('--json', 'number,url,baseRefName');
  let pr = JSON.parse(await run('gh', args, cwd));
  let name = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(pr.url)?.[1];
  return { ...pr, repo: name?.toLowerCase() };
}

async function hasCommit(cwd, commit) {
  try {
    await run('git', ['cat-file', '-e', `${commit}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

// The sign-in gh already has, so a private repository can be read by someone
// whose own git uses SSH.
const GH_LOGIN = [
  '-c',
  'credential.helper=',
  '-c',
  'credential.helper=!gh auth git-credential',
];

// Fetches by URL, so no ref or remote of the person's checkout changes.
async function fetchRef(cwd, repo, ref) {
  let url = `https://github.com/${repo}.git`;
  let listed = await run('git', [...GH_LOGIN, 'ls-remote', url, ref], cwd);
  let commit = listed.split(/\s/)[0];
  if (!commit) {
    throw new Error(`${repo} has no ${ref}`);
  }
  if (!(await hasCommit(cwd, commit))) {
    await run(
      'git',
      [
        ...GH_LOGIN,
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-write-fetch-head',
        url,
        commit,
      ],
      cwd,
    );
  }
  return commit;
}

// The UI part of `base...head`. A deleted file has nothing left to review.
export async function uiDiff({ cwd: dir, repo, base, head }) {
  // Git lists changed files from the top of the checkout and reads paths from
  // the current directory.
  let cwd = await run('git', ['rev-parse', '--show-toplevel'], dir);
  let mergeBase = await run('git', ['merge-base', base, head], cwd);
  let names = await run(
    'git',
    [
      'diff',
      '--name-only',
      '--no-relative',
      '--no-renames',
      '--diff-filter=d',
      '-z',
      mergeBase,
      head,
    ],
    cwd,
  );
  let files = names
    .split('\0')
    .filter((file) => UI_FILE.test(file) && !TEST_FILE.test(file));
  if (!files.length) {
    return { cwd, repo, base: mergeBase, head, files, key: undefined };
  }
  let patch = await run(
    'git',
    [
      '--literal-pathspecs',
      '-c',
      'core.quotePath=true',
      '-c',
      'diff.suppressBlankEmpty=false',
      'diff',
      // A reviewer's machine has to get the same key, whatever its git config.
      '--unified=3',
      '--inter-hunk-context=0',
      '--diff-algorithm=myers',
      '--indent-heuristic',
      '-O/dev/null',
      '--no-textconv',
      '--no-ext-diff',
      '--no-color',
      '--no-renames',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      mergeBase,
      head,
      '--',
      ...files,
    ],
    cwd,
  );
  if (!patch) {
    throw new Error(`git shows no changes in ${files.join(', ')}`);
  }
  // Blob IDs and line positions move when the base does; the change doesn't.
  let content = patch
    .replace(/^index .*$/gm, '')
    .replace(/^@@ .*? @@.*$/gm, '@@');
  let key = createHash('sha256').update(`${repo}\n${content}`).digest('hex');
  return { cwd, repo, base: mergeBase, head, files, key };
}

// The UI diff of the pull request a review is on, or undefined outside the
// gated repositories.
export async function reviewDiff(action) {
  let { cwd, nodeId } = action;
  let named = namedRepo(action);
  if (named && !REPOS.has(named)) {
    return undefined;
  }
  if (!existsSync(cwd)) {
    throw new Error(`there is no directory ${cwd}`);
  }
  if (!named && !nodeId && !(await checkoutRepo(cwd))) {
    return undefined;
  }
  let pr = await pullRequest(action);
  if (!REPOS.has(pr.repo)) {
    return undefined;
  }
  let base = await fetchRef(cwd, pr.repo, `refs/heads/${pr.baseRefName}`);
  let head = await fetchRef(cwd, pr.repo, `refs/pull/${pr.number}/head`);
  return {
    ...(await uiDiff({ cwd, repo: pr.repo, base, head })),
    pr: pr.number,
  };
}

// The UI diff of the checked-out commit, against its pull request's base or
// main, or undefined outside the gated repositories.
export async function localDiff(cwd) {
  let repo = await checkoutRepo(cwd);
  if (!repo) {
    return undefined;
  }
  let head = await run('git', ['rev-parse', 'HEAD'], cwd);
  let selector = await run('git', ['branch', '--show-current'], cwd);
  let baseRef = 'main';
  try {
    baseRef = (await pullRequest({ cwd, repo, selector })).baseRefName;
  } catch {
    // No pull request yet.
  }
  let base = await fetchRef(cwd, repo, `refs/heads/${baseRef}`);
  return uiDiff({ cwd, repo, base, head });
}
