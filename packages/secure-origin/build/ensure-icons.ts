// The secure origin's build reads boxel-icons from boxel-icons' own build,
// the only thing its package exports, so boxel-icons is built first wherever
// the origin is (ADR 019 §1.1). `pnpm build`, `pnpm lint` and
// `pnpm test:components` run this first.
//
// It builds boxel-icons in full (`build`: its JavaScript, which the origin
// ships, and its type declarations, which the package's type check reads)
// when there is no build, and writes a stamp into `dist/` holding a hash of
// what that build was made from: boxel-icons' own inputs and what decides
// the versions of the tools that build it (the lockfile and the dependency
// fetch's other inputs), the inputs boxel-icons' `bin/build-inputs.mjs`
// names, which CI's cache of its build is keyed on too
// (`.github/actions/restore-icons-cache`). It builds again
// when the stamp no longer matches. A build with no stamp was made by
// something else: CI's cache or test-assets artifact, the realm-server image's
// boxel-icons stage, or boxel-icons' own `pnpm build`. That build is kept, as
// each of those already decides when to build. boxel-ui isn't built: the
// origin compiles it from its source.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEPENDENCY_INPUTS,
  ICON_INPUTS,
  iconsInputsHash,
} from '../../boxel-icons/bin/build-inputs.mjs';
import { PACKAGE_ROOT } from './module-package.ts';

export { DEPENDENCY_INPUTS, ICON_INPUTS, iconsInputsHash };

export const ICONS_ROOT = join(PACKAGE_ROOT, '..', 'boxel-icons');
export const REPO_ROOT = join(PACKAGE_ROOT, '..', '..');

export const STAMP = join('dist', '.secure-origin-inputs');

// A file boxel-icons' build always writes, standing for its JavaScript, and
// the directory its declarations go to.
const BUILT = join(
  'dist',
  '@cardstack',
  'boxel-icons',
  'v1',
  'boxel-icons-meta.js',
);
const DECLARATIONS = 'declarations';

// Why boxel-icons needs building, or undefined when its build is kept.
export function iconsStale(
  root: string = ICONS_ROOT,
  repo: string = REPO_ROOT,
): string | undefined {
  if (!existsSync(join(root, BUILT))) {
    return 'boxel-icons has no build';
  }
  let stamp = join(root, STAMP);
  if (!existsSync(stamp)) {
    return undefined;
  }
  if (readFileSync(stamp, 'utf8').trim() !== iconsInputsHash(root, repo)) {
    return 'its sources or the tools that build it have changed since this build';
  }
  if (!existsSync(join(root, DECLARATIONS))) {
    return 'its build has no type declarations';
  }
  return undefined;
}

if (import.meta.main) {
  let reason = iconsStale();
  if (reason === undefined) {
    process.exit(0);
  }
  console.log(`secure origin: building boxel-icons, because ${reason}`);
  let inputs = iconsInputsHash();
  // Through the cache of boxel-icons' build that checkouts on this machine
  // share, which builds only when no checkout has built these inputs.
  let { status, error } = spawnSync('pnpm', ['build-cached'], {
    cwd: ICONS_ROOT,
    stdio: 'inherit',
  });
  if (error) {
    console.error(error);
  }
  if (status === 0) {
    writeFileSync(join(ICONS_ROOT, STAMP), `${inputs}\n`);
  }
  process.exit(status ?? 1);
}
