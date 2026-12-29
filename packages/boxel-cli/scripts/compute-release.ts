#!/usr/bin/env node
/**
 * Computes the next unstable npm version and plugin version for boxel-cli
 * based on the merged PR's title (conventional-commit prefix) and which
 * surfaces were touched (npm vs plugin). Emits JSON on stdout for the
 * GitHub Actions workflow to consume.
 *
 * Pure logic lives in `computeRelease()`. The I/O wrapper at the bottom
 * reads from env/git/disk so tests can exercise the pure function directly.
 */

import { readFileSync, writeFileSync } from 'fs';
import { execFileSync, execSync } from 'child_process';
import { resolve } from 'path';

import semver from 'semver';

import bumpByPrefixJson from './release-prefixes.json' with { type: 'json' };
import { lastStableTag } from './lib/tags.ts';

export type BumpLevel = 'major' | 'minor' | 'patch' | 'none';

export interface ComputeReleaseInput {
  prTitle: string;
  prBody: string;
  changedFiles: string[];
  currentNpm: string;
  currentPlugin: string;
  prereleaseN: number;
  lastStableNpmBase: string;
}

export interface ComputeReleaseOutput {
  npmBump: BumpLevel;
  pluginBump: BumpLevel;
  nextNpm: string | null;
  nextPlugin: string | null;
  prereleaseN: number;
}

const CONVENTIONAL_PREFIX_RE = /^([a-z]+)(?:\([^)]+\))?(!?):\s*/;

const BUMP_BY_PREFIX = bumpByPrefixJson as Record<string, BumpLevel>;

// Monorepo source that `scripts/build-types.ts` copies into `bundled-types/`,
// the type surface `boxel parse` checks cards against. A change here ships
// only in a new boxel-cli release, so it is npm surface like `src/`.
//
// Only bundled packages whose PRs must carry a conventional-commit title (a
// `*-pr-title.yml` check) belong here: the bump comes from that title, so a
// package whose PRs take plain titles would compute no bump even if listed.
// The other bundled sources (base, runtime-common, host, boxel-ui,
// local-types) reach the published CLI with the next release cut for any
// other reason. The publish workflow's `paths:` filter lists the same
// directories, and `tests/scripts/compute-release.test.ts` holds the three
// in step.
export const BUNDLED_SOURCE_DIRS = [
  'packages/bxl/src/',
  'packages/glimmer-motion/src/',
  'packages/choreo/src/',
  'packages/choreo-player/src/',
];

const NPM_SURFACE_PATTERNS: RegExp[] = [
  /^packages\/boxel-cli\/src\//,
  /^packages\/boxel-cli\/api\.ts$/,
  /^packages\/boxel-cli\/scripts\/build\.ts$/,
];

const PLUGIN_SURFACE_PATTERNS: RegExp[] = [
  /^packages\/boxel-cli\/plugin\//,
  /^packages\/boxel-cli\/scripts\/build-plugin\.ts$/,
  /^packages\/boxel-cli\/scripts\/runner-map\.ts$/,
];

const PACKAGE_JSON_PATH = 'packages/boxel-cli/package.json';

export function classifyBumpFromTitle(
  prTitle: string,
  prBody: string,
): BumpLevel {
  const match = prTitle.match(CONVENTIONAL_PREFIX_RE);
  if (!match) {
    return 'none';
  }
  const prefix = match[1];
  const bang = match[2];
  const breakingFooter = /^BREAKING CHANGE:/m.test(prBody);
  if (bang === '!' || breakingFooter) {
    return 'major';
  }
  return BUMP_BY_PREFIX[prefix] ?? 'none';
}

function matchesAny(file: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(file));
}

export function detectSurfaces(changedFiles: string[]): {
  npmTouched: boolean;
  pluginTouched: boolean;
} {
  let npmTouched = false;
  let pluginTouched = false;
  for (const file of changedFiles) {
    if (
      matchesAny(file, NPM_SURFACE_PATTERNS) ||
      BUNDLED_SOURCE_DIRS.some((dir) => file.startsWith(dir))
    ) {
      npmTouched = true;
    } else if (file === PACKAGE_JSON_PATH) {
      // package.json bumps the npm surface, but only if dependencies (or
      // anything other than "version") changed. Surface detection here is
      // approximate — without a diff we can't know which key moved. The
      // workflow guards the feedback loop separately via `[skip ci]` +
      // `if: github.actor != 'github-actions[bot]'`, so a false positive
      // here only matters if a human edits package.json with bumpable
      // changes (e.g. new dependency). That's the right behavior.
      npmTouched = true;
    }
    if (matchesAny(file, PLUGIN_SURFACE_PATTERNS)) {
      pluginTouched = true;
    }
  }
  return { npmTouched, pluginTouched };
}

function parse(version: string): semver.SemVer {
  const parsed = semver.parse(version);
  if (!parsed) {
    throw new Error(`Invalid semver: ${version}`);
  }
  return parsed;
}

// Apply a release bump to the stable `major.minor.patch` of `baseVersion`,
// discarding any prerelease suffix. `none` returns that clean base unchanged.
// A breaking change on a 0.x base bumps the minor, as semver allows for 0.x:
// leaving 0.x is a deliberate decision, never a side effect of a PR title.
function applyBump(baseVersion: string, bump: BumpLevel): string {
  const { major, minor, patch } = parse(baseVersion);
  const base = `${major}.${minor}.${patch}`;
  if (bump === 'none') {
    return base;
  }
  return semver.inc(base, bump === 'major' && major === 0 ? 'minor' : bump)!;
}

const BUMP_RANK: Record<BumpLevel, number> = {
  none: 0,
  patch: 1,
  minor: 2,
  major: 3,
};

function maxBump(a: BumpLevel, b: BumpLevel): BumpLevel {
  return BUMP_RANK[a] >= BUMP_RANK[b] ? a : b;
}

function impliedBumpBetween(stable: string, prereleaseBase: string): BumpLevel {
  // Both arguments are clean `major.minor.patch` strings, so semver.diff only
  // ever yields 'major' | 'minor' | 'patch' | null (equal → no bump).
  const d = semver.diff(stable, prereleaseBase);
  return d === 'major' || d === 'minor' || d === 'patch' ? d : 'none';
}

function nextUnstableVersion(
  currentNpm: string,
  lastStableNpmBase: string,
  bump: BumpLevel,
  prereleaseN: number,
): string {
  const current = parse(currentNpm);
  if (current.prerelease.length > 0) {
    // Already on a prerelease base. Decide whether this commit's bump
    // escalates the base or stays.
    const currentBase = `${current.major}.${current.minor}.${current.patch}`;
    const implied = impliedBumpBetween(lastStableNpmBase, currentBase);
    const effective = maxBump(implied, bump);
    const newBase = applyBump(lastStableNpmBase, effective);
    return `${newBase}-unstable.${prereleaseN}`;
  }
  // Not on a prerelease — first unstable on top of stable.
  const newBase = applyBump(currentNpm, bump);
  return `${newBase}-unstable.${prereleaseN}`;
}

export function computeRelease(
  input: ComputeReleaseInput,
): ComputeReleaseOutput {
  const bumpFromCommit = classifyBumpFromTitle(input.prTitle, input.prBody);
  const { npmTouched, pluginTouched } = detectSurfaces(input.changedFiles);

  const npmBump: BumpLevel = npmTouched ? bumpFromCommit : 'none';
  const pluginBump: BumpLevel = pluginTouched ? bumpFromCommit : 'none';

  const nextNpm =
    npmBump === 'none'
      ? null
      : nextUnstableVersion(
          input.currentNpm,
          input.lastStableNpmBase,
          npmBump,
          input.prereleaseN,
        );

  const nextPlugin =
    pluginBump === 'none' ? null : applyBump(input.currentPlugin, pluginBump);

  return {
    npmBump,
    pluginBump,
    nextNpm,
    nextPlugin,
    prereleaseN: input.prereleaseN,
  };
}

// --- I/O wrapper ---

function repoRoot(): string {
  return execSync('git rev-parse --show-toplevel').toString().trim();
}

/**
 * The commit range this run's push introduced. The checkout is of `main`,
 * whose tip may already have moved past this push — a run that waited its
 * turn in the concurrency group, or one that started while another merge or
 * release commit was landing, sees the newer commits. Diffing from `HEAD`
 * would then describe someone else's commit and conclude boxel-cli was
 * untouched, silently skipping a release. `PUSH_BEFORE` (the branch tip
 * before the push) and `PUSH_SHA` (after) pin the range to this run's own
 * event, whatever main has done since.
 *
 * `PUSH_BEFORE` is absent when a branch is created and can name a commit that
 * a force-push has since orphaned, so it is used only once resolved; the
 * pushed commit's first parent stands in otherwise. With neither — a local
 * run — the checkout's own last commit is the best available guess.
 */
function pushedRange(root: string): [string, string] {
  const before = process.env.PUSH_BEFORE ?? '';
  const sha = process.env.PUSH_SHA ?? '';
  if (!sha) {
    return ['HEAD^', 'HEAD'];
  }
  if (before && !/^0+$/.test(before) && resolvesToCommit(root, before)) {
    return [before, sha];
  }
  return [`${sha}^`, sha];
}

function resolvesToCommit(root: string, ref: string): boolean {
  try {
    // Silenced: an absent object is this function's answer, not a failure
    // worth printing into the workflow log as though something went wrong.
    execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function changedFilesInPush(root: string): string[] {
  // Union the pushed commits' files with working-tree changes. The on-main
  // workflow regenerates plugin/skills/ before invoking this script, and that
  // regen lives in the working tree — invisible to the pushed range. Without
  // the union, a `feat:` PR adding a new command in src/ would bump npm but
  // not plugin.json, leaving the marketplace cache key stale.
  //
  // We force cwd to the repo root because Git resolves pathspec relatively
  // and the workflow invokes this script from `packages/boxel-cli/`, where
  // the literal `packages/boxel-cli/` pathspec resolves to a non-existent
  // nested directory and matches nothing.
  const opts = { cwd: root };
  const pathspecs = ['packages/boxel-cli/', ...BUNDLED_SOURCE_DIRS];
  const [from, to] = pushedRange(root);
  const committed = execFileSync(
    'git',
    ['diff', '--name-only', from, to, '--', ...pathspecs],
    opts,
  ).toString();
  const workingTree = execFileSync(
    'git',
    ['diff', '--name-only', '--', ...pathspecs],
    opts,
  ).toString();
  const set = new Set(
    [...committed.split('\n'), ...workingTree.split('\n')].filter(Boolean),
  );
  return [...set];
}

function readJsonVersion(path: string): string {
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return json.version;
}

// Pure: the `-unstable.<n>` counters already published for `base`. Tolerates
// any npm output shape — non-string / unparseable entries are dropped rather
// than throwing, and semver's own parsing keeps the `0.3.20` vs `0.3.2` bases
// distinct (patch 20 ≠ 2) where a naive prefix match would conflate them.
export function unstableCounters(base: string, versions: unknown[]): number[] {
  const b = parse(base);
  const counters: number[] = [];
  for (const v of versions) {
    if (typeof v !== 'string') continue;
    const p = semver.parse(v);
    if (
      !p ||
      p.major !== b.major ||
      p.minor !== b.minor ||
      p.patch !== b.patch
    ) {
      continue;
    }
    // semver coerces a numeric prerelease identifier to a number, so a
    // `<base>-unstable.<n>` version parses to prerelease `['unstable', <n>]`.
    const [tag, n] = p.prerelease;
    if (tag === 'unstable' && typeof n === 'number') {
      counters.push(n);
    }
  }
  return counters;
}

function fetchNpmVersions(): unknown[] {
  // Every version npm has ever accepted, including unpublished ones, which
  // npm still refuses to publish over. `versions` lists only the live ones,
  // so the keys of `time` are read instead (minus its `created` and
  // `modified` entries, which aren't versions and `unstableCounters` drops).
  // We deliberately don't swallow a non-zero exit (npm outage / registry
  // error): treating it as "nothing published" would pick `-unstable.0` and
  // re-create the version collision this whole change exists to prevent. The
  // package already exists on npm, so the first-publish E404 case isn't
  // reachable.
  const raw = execSync('npm view @cardstack/boxel-cli time --json', {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();
  return raw ? Object.keys(JSON.parse(raw)) : [];
}

// Pure: `<base>-unstable.<n>` with the first counter npm hasn't used for `base`.
export function nextFreeUnstable(base: string, versions: unknown[]): string {
  const counters = unstableCounters(base, versions);
  return `${base}-unstable.${counters.length ? Math.max(...counters) + 1 : 0}`;
}

// The manual publish path (`--manual`): publish the current base again under
// the next free counter. It doesn't commit the bump back to main, so the repo
// can't track the counter and npm stays the source of truth.
function bumpManual(): void {
  const path = resolve(repoRoot(), PACKAGE_JSON_PATH);
  const pkg = JSON.parse(readFileSync(path, 'utf8'));
  const { major, minor, patch } = parse(pkg.version);
  pkg.version = nextFreeUnstable(
    `${major}.${minor}.${patch}`,
    fetchNpmVersions(),
  );
  writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
  process.stdout.write(`next unstable version → ${pkg.version}\n`);
}

function main(): void {
  if (process.argv.includes('--manual')) {
    bumpManual();
    return;
  }
  const prTitle = process.env.PR_TITLE ?? '';
  const prBody = process.env.PR_BODY ?? '';
  if (!prTitle) {
    // Direct push to main (no associated PR), or workflow misuse.
    // Emit a no-op result so the workflow can short-circuit cleanly.
    const noop: ComputeReleaseOutput = {
      npmBump: 'none',
      pluginBump: 'none',
      nextNpm: null,
      nextPlugin: null,
      prereleaseN: 0,
    };
    process.stdout.write(JSON.stringify(noop) + '\n');
    return;
  }

  const root = repoRoot();
  const currentNpm = readJsonVersion(resolve(root, PACKAGE_JSON_PATH));
  const currentPlugin = readJsonVersion(
    resolve(root, 'packages/boxel-cli/plugin/.claude-plugin/plugin.json'),
  );
  const stableBase = lastStableTag();
  const changedFiles = changedFilesInPush(root);

  // Resolve the bumped base with a placeholder counter, then pick the next
  // counter free for that base on npm. npm is the source of truth: the manual
  // publish path publishes counters this run's git history never sees, so a
  // git-commit count could collide with one of them.
  const result = computeRelease({
    prTitle,
    prBody,
    changedFiles,
    currentNpm,
    currentPlugin,
    prereleaseN: 0,
    lastStableNpmBase: stableBase,
  });
  if (result.nextNpm) {
    const base = result.nextNpm.replace(/-unstable\.\d+$/, '');
    result.nextNpm = nextFreeUnstable(base, fetchNpmVersions());
    result.prereleaseN = parse(result.nextNpm).prerelease[1] as number;
  }

  process.stdout.write(JSON.stringify(result) + '\n');
}

// CJS guard: only run main() when invoked as a script, not when imported
// by the vitest test file. `import.meta.main` is the standard idiom.
if (import.meta.main) {
  main();
}
