// Prerequisite detection for `pnpm factory:go`.
//
// A fresh `pnpm install`-only checkout is missing several build artifacts and
// tool binaries that the factory needs, and historically each surfaced as a
// separate opaque crash from deep inside a run. This module detects all of them
// up front so the entrypoint can fail once with a single actionable message, and
// so `pnpm factory:setup` can provision them.
//
// It deliberately imports nothing from `@cardstack/boxel-cli` — one of the
// prerequisites it checks for is boxel-cli's own `dist/api.js`, so importing it
// here would defeat the purpose (the import would crash before the check runs).
//
// That constraint is load-bearing for more than this file: `factory:setup` is
// what *builds* `dist/api.js`, and it reaches this module through
// `scripts/factory-setup.ts` → `setup-logger.ts` → `logger.ts`. Every link in
// that chain has to stay boxel-cli-free. If one of them grows a runtime import
// of `@cardstack/boxel-cli/api`, `factory:setup` starts crashing on exactly the
// fresh checkout it exists to fix, and the failure won't look related to
// whatever change caused it.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Node builtins only, like the boxel-skills script below: safe to import on a
// checkout where nothing has been built.
import { installedChromePath } from '@cardstack/runtime-common/installed-chrome';

// A plain script on Node builtins, not the boxel-cli bundle: safe to import on
// a checkout where nothing has been built.
import {
  boxelSkillsPin,
  boxelSkillsPresent,
} from '../../boxel-cli/scripts/boxel-skills.mts';

export { boxelSkillsPresent };

export const MIN_NODE_MAJOR = 24;
// Matches `.nvmrc` and root package.json `devEngines.runtime`.
export const PINNED_NODE = '24.22.1';

// Whether argv is asking for usage. Lives here, apart from the usage text it
// guards, because the CLI has to answer this question *before* importing the
// entrypoint module — that import pulls in boxel-cli, which is one of the
// prerequisites that may be missing. This module is the one both sides can
// import, so both read the same rule instead of keeping their own copy.
export function wantsFactoryEntrypointHelp(argv: string[]): boolean {
  let normalized = argv[0] === '--' ? argv.slice(1) : argv;
  return normalized.includes('--help');
}

export interface Prerequisite {
  id:
    | 'node'
    | 'boxel-cli-api'
    | 'boxel-skills'
    | 'host-dist'
    | 'playwright-chromium';
  label: string;
  satisfied: boolean;
  /** The single command that provisions this prerequisite on its own. */
  fix: string;
}

// This file lives at packages/software-factory/src/preflight.ts.
export function packageRoot(): string {
  return join(import.meta.dirname, '..');
}

function packagesDir(): string {
  return join(packageRoot(), '..');
}

export function repoRoot(): string {
  return join(packagesDir(), '..');
}

/** boxel-cli's bundled `@cardstack/boxel-cli/api` entry (built by `build:api`). */
export function boxelCliApiJsPath(): string {
  return join(packagesDir(), 'boxel-cli', 'dist', 'api.js');
}

/**
 * The host test-harness entry `boxel test` loads. Only a dev-mode host build
 * (`pnpm --filter @cardstack/host build`, i.e. `vite build --mode=development`)
 * emits it; a production build does not.
 */
export function hostTestHarnessPath(): string {
  return join(packagesDir(), 'host', 'dist', 'tests', 'index.html');
}

export function nodeMajorVersion(): number {
  return Number.parseInt(process.versions.node.split('.')[0]!, 10);
}

export function isNodeVersionOk(): boolean {
  return nodeMajorVersion() >= MIN_NODE_MAJOR;
}

export function boxelCliApiJsExists(): boolean {
  return existsSync(boxelCliApiJsPath());
}

export function hostTestHarnessExists(): boolean {
  return existsSync(hostTestHarnessPath());
}

export function playwrightBrowsersRoot(): string | undefined {
  let configured = process.env.PLAYWRIGHT_BROWSERS_PATH;
  // '0' stores browsers inside node_modules rather than a shared cache; locating
  // them reliably there is not worth the complexity, so don't block on it.
  if (configured === '0') return undefined;
  if (configured) return configured;

  let home = homedir();
  switch (process.platform) {
    case 'darwin':
      return join(home, 'Library', 'Caches', 'ms-playwright');
    case 'win32':
      return join(
        process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
        'ms-playwright',
      );
    default:
      return join(home, '.cache', 'ms-playwright');
  }
}

interface PlaywrightBrowserEntry {
  name: string;
  revision: string;
  revisionOverrides?: Record<string, string>;
}

/**
 * The browser-cache directory of the headless shell that a playwright-core
 * `browsers.json` names, such as `chromium_headless_shell-1254`. Each
 * Playwright release names one revision there, and the launch looks only for
 * that revision, so a build left in the cache by another Playwright release
 * doesn't count.
 *
 * An entry may also carry `revisionOverrides`, keyed by Playwright's host
 * platform (such as `mac14-arm64`). On a host it names, Playwright launches
 * the override's build from `chromium_headless_shell_<platform>_special-<rev>`.
 * Telling which key this host matches would mean repeating Playwright's
 * platform detection, so an entry with overrides gives undefined, and the
 * check falls back to accepting any headless-shell build.
 */
export function headlessShellDirNameFrom(
  browsers: PlaywrightBrowserEntry[],
): string | undefined {
  let shell = browsers.find((b) => b.name === 'chromium-headless-shell');
  if (!shell || shell.revisionOverrides) return undefined;
  return `chromium_headless_shell-${shell.revision}`;
}

/**
 * `headlessShellDirNameFrom` applied to the `browsers.json` of the Playwright
 * this package installs. Undefined when the file can't be read.
 */
export function playwrightHeadlessShellDirName(): string | undefined {
  try {
    // @playwright/test reaches playwright-core through playwright, and pnpm
    // links each package only where its dependent can resolve it.
    let testPackageJson = createRequire(import.meta.url).resolve(
      '@playwright/test/package.json',
    );
    let playwrightPackageJson = createRequire(testPackageJson).resolve(
      'playwright/package.json',
    );
    let corePackageJson = createRequire(playwrightPackageJson).resolve(
      'playwright-core/package.json',
    );
    let { browsers } = JSON.parse(
      readFileSync(join(dirname(corePackageJson), 'browsers.json'), 'utf8'),
    ) as { browsers: PlaywrightBrowserEntry[] };
    return headlessShellDirNameFrom(browsers);
  } catch {
    return undefined;
  }
}

/**
 * On a machine with no installed Chrome, `boxel test` and the screenshot tool
 * fall back to `chromium.launch({ headless: true })` with no channel, which
 * uses Playwright's `chromium-headless-shell` binary. This is a cheap check — the
 * presence of the installed Playwright's headless-shell revision in the browser
 * cache — rather than an actual browser launch. `npx playwright install
 * chromium` also downloads the headless shell, so this covers both install
 * commands. `expected` is the directory `playwrightHeadlessShellDirName()`
 * returns; when it is undefined, any downloaded headless-shell build counts,
 * including a platform override's `_special` one. When the browser path can't
 * be determined (PLAYWRIGHT_BROWSERS_PATH set to '0'), assume present so we
 * don't block on a false negative.
 */
export function playwrightHeadlessShellPresent(
  expected: string | undefined,
): boolean {
  let root = playwrightBrowsersRoot();
  if (!root) return true;
  if (!existsSync(root)) return false;
  if (expected) {
    return existsSync(join(root, expected));
  }
  try {
    return readdirSync(root).some((name) =>
      /^chromium_headless_shell(_.+_special)?-/.test(name),
    );
  } catch {
    return false;
  }
}

/**
 * Whether `boxel test` and the screenshot tool have a browser to launch: the
 * installed Chrome, which they prefer, or Playwright's headless shell, their
 * fallback on a machine without one.
 */
export function boxelTestBrowserPresent(expected: string | undefined): boolean {
  return (
    installedChromePath() !== undefined ||
    playwrightHeadlessShellPresent(expected)
  );
}

export function checkPrerequisites(): Prerequisite[] {
  let headlessShellDirName = playwrightHeadlessShellDirName();
  return [
    {
      id: 'node',
      label: `Node >= ${MIN_NODE_MAJOR} (found ${process.versions.node})`,
      satisfied: isNodeVersionOk(),
      fix: `Install Node >= ${MIN_NODE_MAJOR} (repo pins ${PINNED_NODE} via .nvmrc); e.g. \`nvm use\` or \`volta install node@${MIN_NODE_MAJOR}\``,
    },
    {
      id: 'boxel-cli-api',
      label: 'boxel-cli API bundle (packages/boxel-cli/dist/api.js)',
      satisfied: boxelCliApiJsExists(),
      fix: 'pnpm --filter @cardstack/boxel-cli build:api',
    },
    {
      id: 'boxel-skills',
      label: `boxel-skills ${boxelSkillsPin()} clone (packages/boxel-cli/.boxel-skills-cache/)`,
      satisfied: boxelSkillsPresent(),
      fix: 'pnpm --filter @cardstack/boxel-cli fetch:skills',
    },
    {
      id: 'host-dist',
      label:
        'host dev build with test entries (packages/host/dist/tests/index.html)',
      satisfied: hostTestHarnessExists(),
      fix: 'pnpm --filter @cardstack/host build',
    },
    {
      id: 'playwright-chromium',
      label: `Google Chrome, or Playwright's Chromium headless-shell binary (${
        headlessShellDirName ?? 'chromium_headless_shell-*'
      })`,
      satisfied: boxelTestBrowserPresent(headlessShellDirName),
      // This package's own Playwright, so the install fetches the revision
      // the check looks for.
      fix: 'pnpm --filter @cardstack/software-factory exec playwright install chromium-headless-shell',
    },
  ];
}

export function missingPrerequisites(): Prerequisite[] {
  return checkPrerequisites().filter((p) => !p.satisfied);
}

export function formatMissingPrerequisites(missing: Prerequisite[]): string {
  let lines = [
    `Cannot run the factory: ${missing.length} prerequisite${
      missing.length === 1 ? ' is' : 's are'
    } missing.`,
    '',
    'Provision everything at once:',
    '  pnpm factory:setup',
    '',
    'Or fix each individually:',
  ];
  for (let p of missing) {
    lines.push(`  • ${p.label}`);
    lines.push(`      ${p.fix}`);
  }
  return lines.join('\n');
}
