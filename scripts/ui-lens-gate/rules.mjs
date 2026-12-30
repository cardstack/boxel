// Downloads the rule files a lens run reads: the lens and token files from
// boxel's main, boxel-skills at the version boxel pins, and better-interface
// at a fixed commit. Uses git alone, so it needs no installed plugin.

import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { run } from './diff.mjs';

export const CACHE = join(homedir(), '.cache', 'boxel', 'ui-lens-gate');

// jakubkrehel/skills has no version tags.
const INTERFACES_COMMIT = '2c72762dbc0c87b787ee4ec3e8c9de2579e57c5a';

const BOXEL_PATHS = [
  '/.claude-plugin/marketplace.json',
  '/.claude/skills/pr-review/references/ui-lens.md',
  '/.claude/skills/gts-component-conventions/',
  '/packages/boxel-ui/src/styles/theme.css',
  '/packages/boxel-ui/src/styles/variables.css',
];

const DOMAINS = [
  'better-accessibility',
  'better-layout',
  'better-writing',
  'better-typography',
  'better-colors',
  'better-ui',
];

// A checkout of one commit, kept under its own ID and moved into place whole,
// so a download that stops halfway is never used.
async function checkout(name, repo, commit, paths) {
  let dir = join(CACHE, 'rules', `${name}-${commit}`);
  if (existsSync(dir)) {
    return dir;
  }
  await mkdir(join(CACHE, 'rules'), { recursive: true });
  let partial = await mkdtemp(`${dir}.partial-`);
  try {
    await run('git', ['init', '--quiet'], partial);
    if (paths) {
      await run(
        'git',
        ['sparse-checkout', 'set', '--no-cone', ...paths],
        partial,
      );
    }
    let url = `https://github.com/${repo}.git`;
    await run('git', ['remote', 'add', 'origin', url], partial);
    await run(
      'git',
      ['fetch', '--quiet', '--depth=1', '--filter=blob:none', 'origin', commit],
      partial,
    );
    await run('git', ['checkout', '--quiet', 'FETCH_HEAD'], partial);
    try {
      await rename(partial, dir);
    } catch (error) {
      // Another run finished the same download first.
      if (!existsSync(dir)) {
        throw error;
      }
    }
  } finally {
    await rm(partial, { recursive: true, force: true });
  }
  await prune(name, dir);
  return dir;
}

// Removes the downloads of older commits, once no run can still be reading one.
async function prune(name, current) {
  let commit = new RegExp(`^${name}-[0-9a-f]{40}$`);
  let rules = join(CACHE, 'rules');
  for (let entry of await readdir(rules)) {
    let path = join(rules, entry);
    if (path === current || !commit.test(entry)) {
      continue;
    }
    let { mtimeMs } = await stat(path);
    if (Date.now() - mtimeMs > 7 * 24 * 60 * 60 * 1000) {
      await rm(path, { recursive: true, force: true });
    }
  }
}

async function remoteCommit(repo, ref) {
  let out = await run('git', [
    'ls-remote',
    `https://github.com/${repo}.git`,
    ref,
    `${ref}^{}`,
  ]);
  // An annotated tag lists its commit on the `^{}` line, after its own.
  let commit = out.trim().split('\n').at(-1)?.split(/\s/)[0];
  if (!commit) {
    throw new Error(`${repo} has no ${ref}`);
  }
  return commit;
}

// The rule files, by the name a run's check reports them under.
export async function loadRules() {
  let boxelCommit = await remoteCommit('cardstack/boxel', 'refs/heads/main');
  let boxel = await checkout(
    'boxel',
    'cardstack/boxel',
    boxelCommit,
    BOXEL_PATHS,
  );
  let marketplace = JSON.parse(
    await readFile(join(boxel, '.claude-plugin/marketplace.json'), 'utf8'),
  );
  let pin = marketplace.plugins.find(({ name }) => name === 'boxel-skills')
    ?.source?.ref;
  if (!pin) {
    throw new Error('boxel pins no boxel-skills version');
  }
  let skillsCommit = await remoteCommit(
    'cardstack/boxel-skills',
    `refs/tags/${pin}`,
  );
  let skills = await checkout(
    'boxel-skills',
    'cardstack/boxel-skills',
    skillsCommit,
  );
  let interfaces = await checkout(
    'interfaces',
    'jakubkrehel/skills',
    INTERFACES_COMMIT,
  );

  let guidelines = join(skills, 'skills/boxel-ui-guidelines/references');
  let review = join(interfaces, 'skills/interface-review');
  let files = {
    'ui-lens': join(boxel, '.claude/skills/pr-review/references/ui-lens.md'),
    'gts-component-conventions': join(
      boxel,
      '.claude/skills/gts-component-conventions/SKILL.md',
    ),
    'ui-review-procedure': join(guidelines, 'ui-review-procedure.md'),
    checklist: join(guidelines, 'checklist.md'),
    'theme-token-contract': join(guidelines, 'theme-token-contract.md'),
    'better-interface': join(interfaces, 'skills/better-interface/SKILL.md'),
    ...Object.fromEntries(
      DOMAINS.map((domain) => [
        domain,
        join(interfaces, 'skills', domain, 'SKILL.md'),
      ]),
    ),
    'interface-review': join(review, 'SKILL.md'),
    'scope-resolution': join(review, 'scope-resolution.md'),
    'removed-signals': join(review, 'removed-signals.md'),
    'theme.css': join(boxel, 'packages/boxel-ui/src/styles/theme.css'),
    'variables.css': join(boxel, 'packages/boxel-ui/src/styles/variables.css'),
  };
  let missing = Object.keys(files).filter((name) => !existsSync(files[name]));
  if (missing.length) {
    throw new Error(`rule files are missing: ${missing.join(', ')}`);
  }
  return {
    files,
    versions: {
      boxel: boxelCommit,
      'boxel-skills': pin,
      interfaces: INTERFACES_COMMIT,
    },
  };
}

export { DOMAINS };
