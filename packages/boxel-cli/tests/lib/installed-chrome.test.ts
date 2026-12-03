import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { chromium } from '@playwright/test';

import {
  installedChromePath,
  playwrightChromeLaunchOptions,
} from '@cardstack/runtime-common/installed-chrome';

// `boxel test` and the factory's screenshots launch through these options, so
// the browser they start is the one asserted here.
describe('playwrightChromeLaunchOptions', () => {
  let installed = installedChromePath();

  // CI's runners ship Chrome and its jobs download no Playwright browser, so a
  // run there without Chrome has lost the browser `boxel test` launches.
  it.runIf(process.env.CI)('finds the installed Chrome on CI', () => {
    expect(installed, 'no installed Chrome on this CI runner').toBeTruthy();
  });

  // `chrome.exe --version` prints nothing on Windows, so there is no version
  // to compare against.
  it.runIf(installed && process.platform !== 'win32')(
    'launches the installed Chrome when the machine has one',
    async () => {
      let printed = spawnSync(installed!, ['--version'], { encoding: 'utf8' });
      let installedVersion = printed.stdout.match(/\d+(\.\d+){3}/)?.[0];
      expect(installedVersion, printed.stdout + printed.stderr).toBeTruthy();

      let browser = await chromium.launch(playwrightChromeLaunchOptions());
      try {
        expect(browser.version()).toBe(installedVersion);
      } finally {
        await browser.close();
      }
    },
    60_000,
  );

  it.runIf(!installed)(
    "launches Playwright's bundled Chromium when the machine has no Chrome",
    async () => {
      let options = playwrightChromeLaunchOptions();
      expect(options.channel).toBeUndefined();
      let browser = await chromium.launch(options);
      try {
        expect(browser.version()).toMatch(/^\d+(\.\d+){3}$/);
      } finally {
        await browser.close();
      }
    },
    60_000,
  );
});
