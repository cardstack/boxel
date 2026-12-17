// What boxel-icons' build is made from, and a hash of it.
//
// The inputs are boxel-icons' own sources and build configuration, and what
// decides the versions of the tools that build it: the root manifest, the
// lockfile and the dependency fetch's other inputs. CI's cache of the build
// (`.github/actions/restore-icons-cache`) is keyed on the same inputs, the
// secure origin stamps its build of boxel-icons with this hash
// (`packages/secure-origin/build/ensure-icons.ts`), and the local build
// cache (`bin/build-cached.mjs`) keys its entries on it. A test in the
// secure origin's suite checks that CI's key names these inputs.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ICONS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_ROOT = join(ICONS_ROOT, '..', '..');

// Relative to boxel-icons.
export const ICON_INPUTS = [
  'src',
  'unpublished-development-types',
  'package.json',
  'rollup.config.mjs',
  'tsconfig.json',
  'babel.config.json',
];

// Relative to the repository.
export const DEPENDENCY_INPUTS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  'patches',
];

/**
 * @param {string} path
 * @returns {string[]}
 */
function filesIn(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return [];
  }
  if (stat.isFile()) {
    return [path];
  }
  if (!stat.isDirectory()) {
    return [];
  }
  return readdirSync(path)
    .sort()
    .flatMap((name) => filesIn(join(path, name)));
}

/**
 * A hash of every input, each named by its path, so a file that moves counts
 * as a change too.
 *
 * @param {string} [root] boxel-icons' directory
 * @param {string} [repo] the repository's root
 * @returns {string}
 */
export function iconsInputsHash(root = ICONS_ROOT, repo = REPO_ROOT) {
  let hash = createHash('sha256');
  for (let [base, inputs] of /** @type {const} */ ([
    [root, ICON_INPUTS],
    [repo, DEPENDENCY_INPUTS],
  ])) {
    for (let input of inputs) {
      for (let file of filesIn(join(base, input))) {
        hash.update(`${relative(repo, file)}\0`);
        hash.update(readFileSync(file));
        hash.update('\0');
      }
    }
  }
  return hash.digest('hex');
}
