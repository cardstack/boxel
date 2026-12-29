import { defineConfig, devices } from '@playwright/test';
import { join } from 'node:path';
import { playwrightChromeLaunchOptions } from '@cardstack/runtime-common/installed-chrome';

import { HOST_URL, RELAX_BROWSER_CERTIFICATE_CHECKS } from './eval-config.ts';

// run-eval.ts points this at a per-session directory; a plain `pnpm eval:models`
// writes to eval-results/.
const RESULTS_DIR =
  process.env.EVAL_RESULTS_DIR ?? join(import.meta.dirname, 'eval-results');

// Model eval runner: drives the REAL local dev stack (host at :4200, realm
// server at :4201, synapse at :8008, the real ai-bot talking to the provider)
// and asks each model to build and show a hello-world card. Not a test suite
// that CI runs: `pnpm eval:models`. See README.md.
export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: /assistant-eval\.spec\.ts/,
  // One test per model; models run in parallel, `EVAL_WORKERS` at a time
  // (default 5). Headed runs use one worker: `eval:models:headed` sets it.
  fullyParallel: true,
  workers: Number(process.env.EVAL_WORKERS ?? 5),
  retries: 0,
  // One model can legitimately take several minutes (reads, writes, the
  // correctness check). The spec bounds a run itself with EVAL_MAX_MINUTES;
  // this is the backstop, so it stays above that bound.
  timeout:
    Math.max(20, Number(process.env.EVAL_MAX_MINUTES ?? 15) + 10) * 60_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    // A status block for every model every EVAL_PROGRESS_SECONDS (default 15).
    [join(import.meta.dirname, 'progress-reporter.ts')],
    [
      'json',
      {
        outputFile: join(RESULTS_DIR, 'playwright.json'),
      },
    ],
  ],
  outputDir: join(RESULTS_DIR, 'artifacts'),
  use: {
    baseURL: HOST_URL,
    ignoreHTTPSErrors: RELAX_BROWSER_CERTIFICATE_CHECKS,
    trace: 'retain-on-failure',
    screenshot: 'off',
    video: 'off',
    actionTimeout: 30_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1600, height: 1000 },
        launchOptions: {
          // The browser runs model-written card code, so it is the installed
          // Chrome when there is one, with the sandbox off only on Linux, for
          // the reasons `chromeSandboxEnabled` gives.
          ...playwrightChromeLaunchOptions(),
          // Chrome ignores `--ignore-certificate-errors` for localhost unless
          // `--allow-insecure-localhost` comes with it.
          args: RELAX_BROWSER_CERTIFICATE_CHECKS
            ? ['--ignore-certificate-errors', '--allow-insecure-localhost']
            : [],
        },
      },
    },
  ],
});
