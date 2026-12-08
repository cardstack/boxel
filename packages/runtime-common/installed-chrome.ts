// Which Chrome a Playwright launch starts (ADR 020 §1.3). Chrome installed on
// the machine receives Chrome's security releases; Playwright's bundled
// Chromium is frozen at the build its release shipped, so it is only the
// fallback for a machine with no installed Chrome. Node-only: it reads the
// filesystem and `process.platform`.

import { accessSync, constants } from 'node:fs';
import { win32 } from 'node:path';

import { chromeSandboxEnabled } from './chrome-sandbox.ts';

// Where Chrome's stable channel installs. Playwright's `channel: 'chrome'`
// launches from these same paths, so the path found here is the binary that
// launch starts.
const CHROME_PATHS: Partial<Record<NodeJS.Platform, () => string[]>> = {
  linux: () => ['/opt/google/chrome/chrome'],
  darwin: () => [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ],
  // A per-user install lands under LOCALAPPDATA, a machine-wide one under
  // Program Files.
  win32: () =>
    [
      process.env.LOCALAPPDATA,
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.HOMEDRIVE && `${process.env.HOMEDRIVE}\\Program Files`,
      process.env.HOMEDRIVE && `${process.env.HOMEDRIVE}\\Program Files (x86)`,
    ]
      .filter((prefix): prefix is string => Boolean(prefix))
      .map((prefix) =>
        win32.join(prefix, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ),
};

/**
 * The installed stable-channel Chrome binary, or `undefined` when the machine
 * has none.
 */
export function installedChromePath(): string | undefined {
  for (let candidate of CHROME_PATHS[process.platform]?.() ?? []) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not installed here; try the next location.
    }
  }
  return undefined;
}

/**
 * Options for a Playwright `chromium.launch` that runs realm content: the
 * installed Chrome when there is one, Playwright's bundled Chromium
 * otherwise, with the sandbox as `chromeSandboxEnabled` decides.
 */
export function playwrightChromeLaunchOptions(): {
  channel?: 'chrome';
  chromiumSandbox: boolean;
} {
  return {
    ...(installedChromePath() ? { channel: 'chrome' as const } : {}),
    chromiumSandbox: chromeSandboxEnabled(),
  };
}
