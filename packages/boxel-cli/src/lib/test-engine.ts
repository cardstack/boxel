import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join, normalize, resolve } from 'node:path';

import {
  installedChromePath,
  playwrightChromeLaunchOptions,
} from '@cardstack/runtime-common/installed-chrome';
import { ensureTrailingSlash } from '@cardstack/runtime-common/paths';

import {
  getProfileManager,
  NO_ACTIVE_PROFILE_ERROR,
  type ProfileManager,
} from './profile-manager.ts';
import { OAuthConnectionEndedError } from './oauth-login.ts';
import { resolveRealmIdentifier } from './resolve-realm-identifier.ts';
import { findBoxelCliRoot } from './find-package-root.ts';
import { listFiles } from '../commands/file/list.ts';
import { readdirSync } from 'node:fs';
import { sep } from 'node:path';
import { transpileJS } from '@cardstack/runtime-common/transpile';
import { trimExecutableExtension } from '@cardstack/runtime-common/executable-extensions';

// The host rewrites every bare `@cardstack/boxel-icons/<name>` import to
// a module fetch against `iconsURL`, which the bundled host config points
// at the monorepo's boxel-icons dev server (localhost:4206) — not running
// in a self-contained `boxel test`. We intercept those fetches in the
// browser (see `page.route` in `runQunitInBrowser`) and answer every one
// with this single stub: every real icon module is structurally the same,
// a template-only component rendering an SVG as its default export.
//
// This is a deliberate tradeoff, not a shortcut to revisit later. The real
// icons dist is ~6,300 modules; we intentionally do not ship it purely so
// headless tests can run. The cost is that `boxel test` can't see real
// glyphs — every icon renders as this one placeholder, so a test can't
// meaningfully assert on a specific icon, and a card with a wrong or
// missing icon still passes locally. That's acceptable here: the suite
// exercises card logic and templates, not glyphs, and base modules only
// need the icon import to *resolve* so they load (card-api's field icons,
// the card-info `NameIcon`, the `link-off` a `linksTo` field pulls in).
// Same "stub, don't bundle" tack `scripts/build-types.ts` takes for the
// `parse` side's `@cardstack/boxel-icons/*` ambient `any` shim. The SVG
// mirrors boxel-icons' `error-404` glyph.
const ICON_STUB_GTS = `const IconComponent = <template>
  <svg
    xmlns='http://www.w3.org/2000/svg'
    width='24'
    height='24'
    fill='none'
    stroke='currentColor'
    stroke-linecap='round'
    stroke-linejoin='round'
    stroke-width='2'
    viewBox='0 0 24 24'
    ...attributes
  ><path stroke='none' d='M0 0h24v24H0z' /><path
      d='M3 8v3a1 1 0 0 0 1 1h3M7 8v8M17 8v3a1 1 0 0 0 1 1h3M21 8v8M10 10v4a2 2 0 1 0 4 0v-4a2 2 0 1 0-4 0'
    /></svg>
</template>;
export default IconComponent;
`;

let iconStubModule: Promise<string> | undefined;

// Compiled once and reused for every icon request; the output is
// identical regardless of which icon name was requested.
export function getIconStubModule(): Promise<string> {
  if (!iconStubModule) {
    iconStubModule = transpileJS(
      ICON_STUB_GTS,
      '/@cardstack/boxel-icons/v1/icons/icon-stub.gts',
    );
  }
  return iconStubModule;
}

// `@playwright/test` ships as a runtime dependency (it has to, since
// `boxel test` drives chromium) but it's marked external in our
// esbuild config — it bundles native binaries that esbuild can't
// inline. Lazy-importing it here keeps `boxel --help` and the other
// commands fast for users who never run `boxel test`, and keeps the
// top-level import graph free of the playwright dependency surface.
type ChromiumApi = (typeof import('@playwright/test'))['chromium'];

async function loadChromium(): Promise<ChromiumApi> {
  try {
    let mod = (await import('@playwright/test')) as {
      chromium: ChromiumApi;
    };
    return mod.chromium;
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not load @playwright/test (${message}). Reinstall ` +
        '`@cardstack/boxel-cli` (Playwright ships as a runtime ' +
        'dependency) and run `npx playwright install chromium` once ' +
        'to fetch the browser binary.',
      { cause: err },
    );
  }
}

/**
 * `boxel test` runs the realm's QUnit test suite by driving a
 * headless Chromium instance against the host app's compiled test
 * bundle. Lifted from
 * `packages/software-factory/src/test-run-execution.ts` (the
 * `runTestsInMemory` path) during CS-11149 so the same engine is
 * reachable from a subscription-billed Claude Code session via Bash.
 *
 * The host's compiled `dist/` (test page + bundles + assets) comes
 * from one of three places, resolved by `resolveHostDistDir` below:
 *
 *   1. `TEST_HARNESS_HOST_DIST_PACKAGE_DIR` env override.
 *   2. `bundled-test-harness/` shipped with the CLI, populated at
 *      release time by `scripts/build-test-harness.ts` from
 *      `packages/host/dist/`. This is what makes `boxel test` work
 *      outside the monorepo on a published install (CS-11164).
 *   3. Sibling `packages/host/dist/` for in-monorepo dev when
 *      `bundled-test-harness/` hasn't been built.
 *
 * Unlike the factory's `executeTestRunFromRealm`, this command does
 * NOT create or update a TestRun card — it returns in-memory results
 * only. Card persistence is the agent's job in the new Phase 1 flow.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface QunitTestResult {
  name: string;
  module: string;
  status: 'passed' | 'failed' | 'skipped' | 'todo';
  runtime: number;
  errors: { message: string; stack?: string }[];
}

export interface QunitRunSummary {
  status: 'passed' | 'failed';
  testCounts: {
    passed: number;
    failed: number;
    skipped: number;
    todo: number;
    total: number;
  };
  runtime: number;
}

export interface QunitResults {
  tests: QunitTestResult[];
  runEnd: QunitRunSummary | null;
}

export interface TestFailure {
  testName: string;
  module: string;
  message: string;
  stackTrace?: string;
}

export interface RunTestsResult {
  status: 'passed' | 'failed' | 'error';
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number;
  /** Realm-relative `.test.gts` paths discovered before the run. */
  testFiles: string[];
  failures: TestFailure[];
  /** Set only when `status === 'error'`. */
  errorMessage?: string;
}

export interface RunTestsOptions {
  /**
   * URL of the host app served by the realm-server compat proxy.
   * Defaults to the realm server URL from the active profile, which
   * is what the dev `mise run dev-all` stack exposes.
   */
  hostAppUrl?: string;
  /** Path to the host app's dist directory; auto-discovered otherwise. */
  hostDistDir?: string;
  /** Stream browser console output to stderr for debugging. */
  debug?: boolean;
  profileManager?: ProfileManager;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function runTestsForRealm(
  realmUrl: string,
  options?: RunTestsOptions,
): Promise<RunTestsResult> {
  let pm = options?.profileManager ?? getProfileManager();
  let active = pm.getActiveProfile();
  if (!active) {
    return emptyErrorResult(NO_ACTIVE_PROFILE_ERROR);
  }

  let resolvedRealm = await resolveRealmIdentifier(realmUrl, {
    profileManager: pm,
  });
  if (!resolvedRealm.ok) {
    return emptyErrorResult(resolvedRealm.error);
  }
  realmUrl = resolvedRealm.url;

  let normalizedRealmUrl = ensureTrailingSlash(realmUrl);
  let hostAppUrl = ensureTrailingSlash(
    options?.hostAppUrl ?? active.profile.realmServerUrl,
  );

  let testFiles: string[];
  try {
    let listing = await listFiles(normalizedRealmUrl, { profileManager: pm });
    if (listing.error) {
      return emptyErrorResult(
        `Failed to discover test files: ${listing.error}`,
      );
    }
    testFiles = listing.filenames.filter((f) => f.endsWith('.test.gts'));
  } catch (err) {
    return emptyErrorResult(
      `Failed to discover test files: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (testFiles.length === 0) {
    // A realm with no `*.test.gts` files is treated as a validator
    // failure: factory Issues are supposed to ship with tests, and a
    // silent "passed" would let an agent mark an Issue done without
    // ever writing one.
    return {
      status: 'failed',
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 0,
      testFiles: [],
      failures: [],
      errorMessage:
        'No `*.test.gts` files found in the realm. ' +
        'Every implementation Issue must ship with at least one test file.',
    };
  }

  try {
    let { qunitResults, durationMs, refusedForOAuth } = await runQunitInBrowser(
      {
        pm,
        targetRealm: normalizedRealmUrl,
        hostAppUrl,
        hostDistDir: options?.hostDistDir,
        debug: options?.debug,
      },
    );

    let summary = summarizeQunitResults(qunitResults);
    return {
      ...summary,
      durationMs,
      testFiles,
      ...(summary.status !== 'passed' && refusedForOAuth.length > 0
        ? { errorMessage: describeRefusedForOAuth(refusedForOAuth) }
        : {}),
    };
  } catch (err) {
    let errorMessage = err instanceof Error ? err.message : String(err);
    return {
      status: 'error',
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 0,
      testFiles,
      failures: [],
      errorMessage,
    };
  }
}

// The parts of a Playwright route and response the OAuth handlers use.
interface RealmRoute {
  request(): { headers(): Record<string, string> };
  continue(options: { headers: Record<string, string> }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}
interface RealmResponse {
  url(): string;
  status(): number;
  request(): { method(): string };
}

// How a run on an OAuth profile authorizes the page's requests to the realm's
// origin. An OAuth access token lasts minutes, less than a run can take, so
// it is read on each request, renewed as it nears its end. When the
// connection has ended, the request is aborted and the reason handed to
// `onAuthorizationError`: nothing the suite does next can succeed. A renewal
// that fails for a passing reason (the token endpoint's limit, an outage, a
// timeout, the profiles lock) leaves the token held, which is sent while it
// is still valid; past that, only the one request fails. Responses refused
// with a 401 are collected in `refused` as `METHOD /path`.
export function oauthRealmRequestHandlers(
  pm: Pick<ProfileManager, 'getOAuthAccessToken' | 'getActiveProfile'>,
  realmOrigin: string,
  { onAuthorizationError }: { onAuthorizationError: (e: unknown) => void },
) {
  let refused = new Set<string>();
  return {
    refused,
    async route(route: RealmRoute): Promise<void> {
      let token: string;
      try {
        token = await pm.getOAuthAccessToken();
      } catch (e) {
        let held = pm.getActiveProfile()?.profile.oauth;
        if (
          !(e instanceof OAuthConnectionEndedError) &&
          held &&
          Date.parse(held.accessExpiresAt) > Date.now()
        ) {
          token = held.accessToken;
        } else {
          await route.abort('failed').catch(() => {});
          if (e instanceof OAuthConnectionEndedError) {
            onAuthorizationError(e);
          }
          return;
        }
      }
      await route.continue({
        headers: {
          ...route.request().headers(),
          Authorization: `Bearer ${token}`,
        },
      });
    },
    response(response: RealmResponse): void {
      let url = new URL(response.url());
      if (url.origin === realmOrigin && response.status() === 401) {
        refused.add(`${response.request().method()} ${url.pathname}`);
      }
    },
  };
}

// Why a run on an OAuth profile may have failed: the realm server refused
// these requests the OAuth access token, which it does on a route the Boxel
// API doesn't offer.
export function describeRefusedForOAuth(refused: string[]): string {
  return (
    `The realm server refused this profile's OAuth token on ${refused.join(', ')}. ` +
    "An OAuth token doesn't reach every route the app uses; run this suite with a profile signed in with a password (`BOXEL_PASSWORD=... boxel profile add -u <your Matrix ID>`)."
  );
}

// ---------------------------------------------------------------------------
// Local-mode entry point (default; no realm-server required)
// ---------------------------------------------------------------------------

export interface RunTestsLocallyOptions {
  workspaceDir: string;
  hostDistDir?: string;
  debug?: boolean;
  /** Override the bundled-realms root for tests; defaults to the CLI's vendored copy. */
  bundledRealmsDir?: string;
}

export async function runTestsLocally(
  options: RunTestsLocallyOptions,
): Promise<RunTestsResult> {
  let workspaceDir = resolve(options.workspaceDir);
  let testFiles = walkTestFiles(workspaceDir);

  if (testFiles.length === 0) {
    return {
      status: 'failed',
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 0,
      testFiles: [],
      failures: [],
      errorMessage:
        `No \`*.test.gts\` files found in ${workspaceDir}. ` +
        'Every implementation Issue must ship with at least one test file.',
    };
  }

  let { baseDir, skillsDir, pretuiDir } = resolveBundledRealms(
    options.bundledRealmsDir,
  );

  try {
    let { qunitResults, durationMs } = await runQunitInBrowser({
      pm: getProfileManager(),
      // Placeholder URLs — the runner replaces these with the real
      // origin/realm once the merged test-page server is listening,
      // because targetRealm and hostAppUrl have to share that origin
      // for the workspace mount to be reachable from the test page.
      targetRealm: '__local__:workspace',
      hostAppUrl: '__local__:',
      hostDistDir: options.hostDistDir,
      debug: options.debug,
      realmMounts: [
        { prefix: 'workspace', root: workspaceDir },
        { prefix: 'base', root: baseDir },
        { prefix: 'skills', root: skillsDir },
        { prefix: 'pretui', root: pretuiDir },
      ],
    });

    let summary = summarizeQunitResults(qunitResults);
    return {
      ...summary,
      durationMs,
      testFiles,
    };
  } catch (err) {
    return {
      status: 'error',
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 0,
      testFiles,
      failures: [],
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

function walkTestFiles(workspaceDir: string): string[] {
  let results: string[] = [];
  let walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (let entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      let full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.test.gts')) {
        results.push(full.slice(workspaceDir.length + 1));
      }
    }
  };
  walk(workspaceDir);
  return results.sort();
}

function resolveBundledRealms(override: string | undefined): {
  baseDir: string;
  skillsDir: string;
  pretuiDir: string;
} {
  // Explicit override (tests): expect a directory containing `base/`,
  // `skills/` and `pretui/` subdirs.
  if (override) {
    return {
      baseDir: join(override, 'base'),
      skillsDir: join(override, 'skills'),
      pretuiDir: join(override, 'pretui'),
    };
  }
  // Use `__dirname` (not `import.meta.dirname`) here: this module is re-exported
  // through `@cardstack/boxel-cli/api` and type-checked by CommonJS consumers
  // (e.g. the software factory), where `import.meta` is a TS1470 error. esbuild
  // provides `__dirname` in the CJS bundle (the `dist/` dir); these calls run
  // inside functions, never at import time, so ESM-source importers are fine.
  // eslint-disable-next-line no-restricted-globals -- bundle-only; see comment above
  let cliRoot = findBoxelCliRoot(__dirname);
  let bundled = join(cliRoot, 'bundled-realms');
  if (dirExists(join(bundled, 'base'))) {
    return {
      baseDir: join(bundled, 'base'),
      skillsDir: join(bundled, 'skills'),
      pretuiDir: join(bundled, 'pretui'),
    };
  }
  // Monorepo dev fallback: read from sibling packages directly so
  // local-mode `boxel test` works before `pnpm build` populates
  // `bundled-realms/`.
  let packagesDir = resolve(cliRoot, '..');
  let baseDir = join(packagesDir, 'base');
  let skillsDir = join(packagesDir, 'skills-realm', 'contents', 'skills');
  let pretuiDir = join(packagesDir, 'pretui');
  if (!dirExists(baseDir)) {
    throw new Error(
      `Could not locate base realm: ${bundled}/base does not exist ` +
        `and sibling ${baseDir} is also missing. Run \`pnpm build\` ` +
        'in packages/boxel-cli to populate the bundled realms.',
    );
  }
  return { baseDir, skillsDir, pretuiDir };
}

function dirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// QUnit Runner
// ---------------------------------------------------------------------------

interface QunitRunnerOptions {
  pm: ProfileManager;
  /**
   * Remote-mode realm URL. Set this OR `realmMounts`, not both. In
   * remote mode the host's loader fetches modules from `targetRealm`
   * over the network.
   */
  targetRealm?: string;
  /**
   * Remote-mode host-app URL (a realm-server compat proxy). Only used
   * when `targetRealm` is set; ignored in local mode (where the test
   * page is served from the same origin as the realm mounts).
   */
  hostAppUrl?: string;
  /**
   * Local-mode realm mounts. The unified test-page server serves
   * `<origin>/<prefix>/...` from each `root`, transpiling `.gts`/`.ts`
   * on demand. Set this OR `targetRealm`, not both.
   */
  realmMounts?: RealmMount[];
  hostDistDir?: string;
  debug?: boolean;
  /**
   * Value for the HTTP `Authorization` header to send on requests to the
   * target realm's origin (remote mode) — sent verbatim, so it must be the
   * full header value (typically `Bearer <jwt>`), not a bare token. Takes
   * precedence over `pm.getRealmToken`, letting callers that hold a token
   * directly (e.g. the software factory, which owns its own BoxelCLIClient)
   * authenticate without an active CLI profile for the realm.
   */
  authorization?: string;
  /**
   * How long to wait for the suite to reach `runEnd`, in ms. Defaults to
   * 300_000. A numeric knob only — callers that want a tighter bound (and
   * their own diagnostics) set it; the runner adds no logging of its own.
   */
  timeoutMs?: number;
}

async function runQunitInBrowser(options: QunitRunnerOptions): Promise<{
  qunitResults: QunitResults;
  durationMs: number;
  // Requests to the realm's origin refused with a 401 while the run sent an
  // OAuth access token, as `METHOD /path`: routes the Boxel API doesn't offer.
  refusedForOAuth: string[];
}> {
  let start = Date.now();
  let refusedForOAuth = new Set<string>();
  // Set when the OAuth access token couldn't be had for a request (the
  // connection ended, say); the run then reports that rather than the
  // failures it causes.
  let authorizationError: unknown;
  let browser;
  let testPageServer: Server | undefined;

  try {
    let hostDistDir = options.hostDistDir ?? resolveHostDistDir();

    if (!fileExists(join(hostDistDir, 'tests', 'index.html'))) {
      throw new Error(
        `Host app dist not found at ${hostDistDir}. Build the host app (e.g., \`pnpm --filter @cardstack/host build\`) or set TEST_HARNESS_HOST_DIST_PACKAGE_DIR.`,
      );
    }

    let {
      url: testPageUrl,
      server,
      setHtml,
      realmURL,
    } = await startTestPageServer({
      hostDistDir,
      ...(options.realmMounts ? { realmMounts: options.realmMounts } : {}),
    });
    testPageServer = server;

    // In local mode, both the realm URL and the host-app proxy URL
    // originate from this same server. In remote mode, fall back to
    // the caller-provided values.
    let resolvedTargetRealm = options.realmMounts
      ? realmURL('workspace')
      : options.targetRealm!;
    let resolvedHostAppUrl = options.realmMounts
      ? testPageUrl + '/'
      : options.hostAppUrl!;

    let html = buildQunitTestPageHtml({
      assetServerUrl: testPageUrl,
      hostDistDir,
      realmProxyUrl: resolvedHostAppUrl,
    });
    setHtml(html);

    let chromium = await loadChromium();
    // The QUnit page runs card code from a realm, so it runs in the installed
    // Chrome when there is one, with the sandbox off only on Linux, for the
    // reasons `chromeSandboxEnabled` gives.
    let launchOptions = playwrightChromeLaunchOptions();
    browser = await chromium.launch({ headless: true, ...launchOptions });
    let page = await browser.newPage();

    if (options.debug) {
      process.stderr.write(
        `[boxel test] browser: ${
          launchOptions.channel === 'chrome'
            ? `Chrome ${browser.version()} at ${installedChromePath()}`
            : `Playwright's bundled Chromium ${browser.version()}`
        }\n`,
      );
      page.on('console', (msg) => {
        process.stderr.write(`[browser ${msg.type()}] ${msg.text()}\n`);
      });
      page.on('pageerror', (err) => {
        process.stderr.write(`[browser pageerror] ${err.message}\n`);
      });
    }

    // Fulfill every boxel-icons module fetch with the stub, regardless of
    // where the baked `iconsURL` points (it's the never-running monorepo
    // dev server). Intercepting here covers both local and `--realm` mode
    // without touching the host config or the asset server.
    //
    // `iconsURL` is a different origin from the QUnit page (localhost:4206
    // vs the 127.0.0.1 asset server), so the loader's cross-origin module
    // fetch needs CORS — match the asset server's own responses, which all
    // send `Access-Control-Allow-Origin: *`.
    let iconStub = await getIconStubModule();
    await page.route('**/@cardstack/boxel-icons/v1/icons/*.js', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: iconStub,
      }),
    );

    // Realm-server auth only applies in remote mode — the local module
    // mounts on this same server don't gate on tokens.
    if (!options.realmMounts) {
      let realmOrigin = new URL(resolvedTargetRealm).origin;
      // The OAuth token goes only to the profile's own realm server.
      let oauth =
        !options.authorization &&
        Boolean(options.pm.getActiveProfile()?.profile.oauth) &&
        options.pm.isRealmServerOrigin(resolvedTargetRealm);
      if (oauth) {
        let handlers = oauthRealmRequestHandlers(options.pm, realmOrigin, {
          onAuthorizationError: (e) => {
            // The connection has ended: stop the run.
            authorizationError ??= e;
            void page.close().catch(() => {});
          },
        });
        await page.route(`${realmOrigin}/**`, handlers.route);
        page.on('response', handlers.response);
        refusedForOAuth = handlers.refused;
      } else {
        let realmToken =
          options.authorization ??
          options.pm.getRealmToken(resolvedTargetRealm);
        if (realmToken) {
          await page.route(`${realmOrigin}/**`, (route) => {
            let headers = {
              ...route.request().headers(),
              Authorization: realmToken!,
            };
            route.continue({ headers });
          });
        }
      }
    }

    let realmParam = encodeURIComponent(resolvedTargetRealm);
    let pageUrl = `${testPageUrl}?liveTest=true&realmURL=${realmParam}&hidepassed`;

    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    let runEndTimeout = options.timeoutMs ?? 300_000;
    try {
      await page.waitForFunction(
        () =>
          (window as unknown as { __qunitResults?: { runEnd: unknown } })
            .__qunitResults?.runEnd !== null,
        null,
        { timeout: runEndTimeout },
      );
    } catch (err) {
      if (authorizationError) {
        throw authorizationError;
      }
      // Label only the run-end wait timeout so callers can distinguish it from
      // other Playwright timeouts (navigation, asset fetch) and translate it
      // into their own diagnostic. The original error is kept as `cause`.
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new Error(
          `QUnit suite did not reach runEnd within ${runEndTimeout}ms`,
          { cause: err },
        );
      }
      throw err;
    }

    // The page may have been closed for an ended connection between the
    // run-end wait and here; that, not the closed page, is the reason.
    let qunitResults: QunitResults;
    try {
      if (authorizationError) {
        throw authorizationError;
      }
      qunitResults = (await page.evaluate(
        () =>
          (window as unknown as { __qunitResults: QunitResults })
            .__qunitResults,
      )) as QunitResults;
    } catch (e) {
      throw authorizationError ?? e;
    }
    if (authorizationError) {
      throw authorizationError;
    }
    return {
      qunitResults,
      durationMs: Date.now() - start,
      refusedForOAuth: [...refusedForOAuth],
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (testPageServer) {
      testPageServer.close();
    }
  }
}

export interface RunRealmQunitOptions {
  /** Host-app URL (realm-server compat proxy) the browser can reach. */
  hostAppUrl: string;
  /** Override the host dist dir; defaults to the CLI's bundled test harness. */
  hostDistDir?: string;
  debug?: boolean;
  /**
   * Value for the HTTP `Authorization` header, sent verbatim (typically
   * `Bearer <jwt>`, not a bare token); lets callers authenticate without a CLI
   * profile.
   */
  authorization?: string;
  /** Wait-for-runEnd timeout in ms; defaults to 300_000. */
  timeoutMs?: number;
  profileManager?: ProfileManager;
}

/**
 * Run a realm's QUnit suite in a headless browser and return the raw per-test
 * results plus duration. This is the engine the software factory delegates to
 * so it no longer maintains its own host-dist-bound QUnit runner (CS-11579):
 * the test harness lives here, in boxel-cli, alongside the bundled copy.
 *
 * Unlike `runTestsForRealm` this returns the unsummarized `QunitResults` (so
 * callers can build their own TestRun artifacts) and does not require an
 * active CLI profile — pass `authorization` to inject the realm token.
 */
export async function runRealmQunit(
  realmUrl: string,
  options: RunRealmQunitOptions,
): Promise<{ qunitResults: QunitResults; durationMs: number }> {
  return runQunitInBrowser({
    pm: options.profileManager ?? getProfileManager(),
    targetRealm: ensureTrailingSlash(realmUrl),
    hostAppUrl: ensureTrailingSlash(options.hostAppUrl),
    hostDistDir: options.hostDistDir,
    debug: options.debug,
    authorization: options.authorization,
    timeoutMs: options.timeoutMs,
  });
}

// ---------------------------------------------------------------------------
// Test page HTML + asset server
// ---------------------------------------------------------------------------

function buildQunitTestPageHtml(opts: {
  assetServerUrl: string;
  hostDistDir: string;
  realmProxyUrl: string;
}): string {
  let host = opts.assetServerUrl.replace(/\/$/, '');
  let browserOrigin = opts.realmProxyUrl.replace(/\/$/, '');

  let testIndexPath = resolve(opts.hostDistDir, 'tests', 'index.html');
  let testIndexHtml: string;
  try {
    testIndexHtml = readFileSync(testIndexPath, 'utf8');
  } catch {
    throw new Error(
      `Could not read host test page at ${testIndexPath}. Build the host app with test support.`,
    );
  }

  let metaTags = (testIndexHtml.match(/<meta[^>]+>/g) ?? [])
    .filter((tag) => !tag.includes('charset') && !tag.includes('viewport'))
    .map((tag) => {
      if (!tag.includes('config/environment')) return tag;
      let match = tag.match(/content="([^"]+)"/);
      if (!match) return tag;
      try {
        let config = JSON.parse(decodeURIComponent(match[1]));
        if (config.resolvedBaseRealmURL) {
          config.resolvedBaseRealmURL = `${browserOrigin}/base/`;
        }
        if (config.resolvedSkillsRealmURL) {
          config.resolvedSkillsRealmURL = `${browserOrigin}/skills/`;
        }
        if (config.resolvedPretuiRealmURL) {
          config.resolvedPretuiRealmURL = `${browserOrigin}/pretui/`;
        }
        if (config.resolvedOpenRouterRealmURL) {
          config.resolvedOpenRouterRealmURL = `${browserOrigin}/openrouter/`;
        }
        if (config.realmServerURL) {
          config.realmServerURL = `${browserOrigin}/`;
        }
        let encoded = encodeURIComponent(JSON.stringify(config));
        return tag.replace(/content="[^"]+"/, `content="${encoded}"`);
      } catch {
        return tag;
      }
    });

  let scriptTags = (
    testIndexHtml.match(/<script[^>]*src="[^"]*"[^>]*><\/script>/g) ?? []
  )
    .filter(
      (tag) =>
        !tag.includes('testem.js') && !tag.includes('ember-cli-live-reload'),
    )
    .map((tag) => tag.replace(/src="\/([^"]*)"/g, `src="${host}/$1"`));

  let linkTags = (
    testIndexHtml.match(/<link[^>]*rel="stylesheet"[^>]*>/g) ?? []
  ).map((tag) => tag.replace(/href="\/([^"]*)"/g, `href="${host}/$1"`));

  let moduleScripts = (
    testIndexHtml.match(/<script type="module">[^]*?<\/script>/g) ?? []
  ).map((tag) => tag.replace(/from '\/([^']*)'/g, `from '${host}/$1'`));

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  ${metaTags.join('\n  ')}
  <title>Boxel realm tests</title>
  ${linkTags.join('\n  ')}
</head>
<body>
  <div id="qunit"></div>
  <div id="qunit-fixture">
    <div id="ember-testing-container">
      <div id="ember-testing"></div>
    </div>
  </div>

  <script>
    globalThis.process = { env: {}, version: '', cwd() { return '/'; } };
    globalThis.global = globalThis;

    window.__qunitResults = { tests: [], runEnd: null };
    (function attachQUnitHooks() {
      if (typeof QUnit !== 'undefined') {
        QUnit.on('testEnd', function(d) {
          window.__qunitResults.tests.push({
            name: d.name, module: d.module, status: d.status,
            runtime: d.runtime,
            errors: (d.errors || []).map(function(e) {
              return { message: e.message, stack: e.stack };
            }),
          });
        });
        QUnit.on('runEnd', function(d) {
          window.__qunitResults.runEnd = d;
        });
      } else {
        setTimeout(attachQUnitHooks, 10);
      }
    })();
  </script>

  ${moduleScripts.join('\n  ')}
  ${scriptTags.join('\n  ')}
</body>
</html>`;
}

export interface RealmMount {
  /** URL path segment (no slashes), e.g. "workspace" or "base". */
  prefix: string;
  /** Absolute path to the directory served at that prefix. */
  root: string;
}

export interface TestPageServerOptions {
  hostDistDir: string;
  /** Realm mounts served from this same server (local-mode only). */
  realmMounts?: RealmMount[];
}

/**
 * Single HTTP server for the test page.
 *
 * - `GET /` returns the QUnit test-page HTML (set via `setHtml`).
 * - `GET /<prefix>/...` where `prefix` matches a realm mount: read the file
 *   from the mount's root, transpile `.gts` / `.ts` via
 *   `runtime-common.transpileJS`, serve the result. Implements the
 *   `_mtimes` JSON:API endpoint so the host's `live-test` bundle can
 *   discover test modules. This is what makes local-mode `boxel test`
 *   work without a realm-server.
 * - Everything else: served as a static file from `hostDistDir`
 *   (the host's compiled test bundle).
 *
 * The two responsibilities live in one server so chromium issues every
 * request against the same origin; that sidesteps CORS preflights and
 * the loader's URL-mapping edge cases.
 *
 * Every mount response identifies the realm it serves — see `realmHeaders`
 * for what depends on that.
 *
 * @internal Exported for tests, which drive the mounts without a browser.
 * `api.ts` names its exports explicitly, so this stays inside the package.
 */
export async function startTestPageServer(
  opts: TestPageServerOptions,
): Promise<{
  url: string;
  server: Server;
  setHtml: (h: string) => void;
  /** URL for a configured realm mount; throws if unknown. */
  realmURL: (prefix: string) => string;
}> {
  let mimeTypes: Record<string, string> = {
    '.js': 'application/javascript',
    '.css': 'text/css',
    '.map': 'application/json',
    '.html': 'text/html',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
  };
  let hostDistRoot = resolve(opts.hostDistDir);

  // Module-fallback extensions match the realm-server loader: prefer the
  // bare path, then synthesize the extensions the host-app loader strips.
  let FALLBACK_EXTS = ['', '.gts', '.ts', '.json'];

  let mountByPrefix = new Map<string, RealmMount>();
  for (let mount of opts.realmMounts ?? []) {
    mountByPrefix.set(mount.prefix, {
      prefix: mount.prefix,
      root: resolve(mount.root),
    });
  }

  // Headers every mount response carries. The realm-identity pair —
  // `X-Boxel-Realm-Url` and `X-Boxel-Realm-Public-Readable` — is what a
  // realm-server stamps via `createResponse`; the blanket allow-origin is
  // this server's own, carried by every response it serves. A mount serves a
  // realm's modules without being a realm, so that pair is the only thing
  // that can name the realm a mounted module belongs to — whoever needs that
  // owner asks the module URL for it.
  //
  // `CachingDefinitionLookup.buildLookupContext` is the consequential asker:
  // for a module outside every realm registered with it, it HEADs the module
  // URL and reads `x-boxel-realm-url`. With no owner to name it throws
  // `FilterRefersToNonexistentTypeError`, which aborts the field-tree walk
  // behind every card GET and turns it into a 500 — and that walk reaches a
  // mounted module for every card there is, because `CardDef.cardInfo` holds
  // a `CardInfoField` served from the base mount.
  //
  // Public-readable is the truth here rather than a convenience: the mounts
  // are unauthenticated static file serving. Expose-Headers pairs with the
  // blanket `Access-Control-Allow-Origin` these responses already carry;
  // without it a cross-origin reader gets the body but not the identity.
  function realmHeaders(realmUrl: string): Record<string, string> {
    return {
      'Access-Control-Allow-Origin': '*',
      'X-Boxel-Realm-Url': realmUrl,
      'X-Boxel-Realm-Public-Readable': 'true',
      // Just the identity pair, which is all a mount adds — a realm-server
      // names a longer list. `Last-Modified` is absent because it is on the
      // CORS response safelist and reaches a cross-origin reader regardless.
      'Access-Control-Expose-Headers':
        'X-Boxel-Realm-Url,X-Boxel-Realm-Public-Readable',
    };
  }
  let transpileCache = new Map<string, { mtimeMs: number; body: string }>();

  let html = '';
  let setHtml = (h: string) => {
    html = h;
  };

  function resolveExisting(mountRoot: string, relPath: string): string | null {
    for (let ext of FALLBACK_EXTS) {
      let candidate = resolve(mountRoot, relPath + ext);
      if (candidate !== mountRoot && !candidate.startsWith(mountRoot + sep)) {
        continue;
      }
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // ignore
      }
    }
    return null;
  }

  function walkRealm(
    root: string,
    current: string,
    realmUrl: string,
    out: Record<string, number>,
  ): void {
    let entries;
    try {
      entries = readdirSync(join(root, current), { withFileTypes: true });
    } catch {
      return;
    }
    for (let entry of entries) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      let relPath = current ? `${current}/${entry.name}` : entry.name;
      let abs = join(root, relPath);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walkRealm(root, relPath, realmUrl, out);
      } else if (st.isFile()) {
        out[`${realmUrl}${relPath}`] = Math.floor(st.mtimeMs);
      }
    }
  }

  return new Promise((res, rej) => {
    let server = createServer(async (req, reply) => {
      let url = (req.url ?? '/').split('?')[0];

      // Preflight — chromium issues these when the realmURL is on the same
      // origin via a different path. Bare `*` is fine; nothing on this
      // server reads credentials.
      if (req.method === 'OPTIONS') {
        reply.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        });
        reply.end();
        return;
      }

      if (url === '/') {
        reply.writeHead(200, {
          'Content-Type': 'text/html',
          'Access-Control-Allow-Origin': '*',
        });
        reply.end(html);
        return;
      }

      let parts = url.replace(/^\/+/, '').split('/');
      let firstSegment = parts[0] ?? '';
      let mount = mountByPrefix.get(firstSegment);

      if (mount) {
        let rest = parts.slice(1).join('/');
        let realmUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/${mount.prefix}/`;

        // `_mtimes` discovery: synthesize the JSON:API document the host's
        // live-test bundle expects from a realm-server.
        if (rest === '_mtimes') {
          let mtimes: Record<string, number> = {};
          walkRealm(mount.root, '', realmUrl, mtimes);
          reply.writeHead(200, {
            'Content-Type': 'application/vnd.api+json',
            ...realmHeaders(realmUrl),
          });
          reply.end(
            JSON.stringify({
              data: {
                id: realmUrl,
                type: 'mtimes',
                attributes: { mtimes },
              },
            }),
          );
          return;
        }

        let normalized = normalize(rest).split(sep).join('/');
        if (normalized.startsWith('..') || normalized.startsWith('/')) {
          reply.writeHead(403, realmHeaders(realmUrl));
          reply.end('Forbidden');
          return;
        }
        let filePath = resolveExisting(mount.root, normalized);
        if (!filePath) {
          reply.writeHead(404, realmHeaders(realmUrl));
          reply.end('Not found');
          return;
        }
        let stat = statSync(filePath);
        let ext = filePath.match(/\.[^.]+$/)?.[0] ?? '';
        let needsTranspile = ext === '.gts' || ext === '.ts';
        // A realm-server stamps this on every file serve, and the module
        // prerender requires it: `buildModuleModel` HEADs the module with
        // `Accept: card-source` and treats only a 404 as a shimmed module, so
        // for a served module it reads `last-modified` and fails the render
        // outright without one. That failure is not a 404, so the definition
        // lookup persists it as a module error and `lookupDefinition` throws
        // `FilterRefersToNonexistentTypeError` — the same 500 an unidentified
        // mount produces, one step further along. `x-created` is the optional
        // half of the pair: absent, the module's created time falls back to
        // this, which is the best a file mount can honestly report anyway.
        //
        // `toUTCString` is RFC 7231 IMF-fixdate, the format `formatRFC7231`
        // writes and the host's reader parses.
        let lastModified = new Date(stat.mtimeMs).toUTCString();

        if (needsTranspile) {
          let cached = transpileCache.get(filePath);
          if (!cached || cached.mtimeMs !== stat.mtimeMs) {
            let source = readFileSync(filePath, 'utf8');
            try {
              cached = {
                mtimeMs: stat.mtimeMs,
                // The module's URL without its extension is the identifier
                // its exported classes are tagged with, as a realm-server
                // tags the modules it serves.
                body: await transpileJS(source, '/' + normalized, {
                  moduleIdentifier: trimExecutableExtension(
                    `${realmUrl}${normalized}`,
                  ),
                }),
              };
            } catch (err) {
              let message = err instanceof Error ? err.message : String(err);
              reply.writeHead(500, {
                'Content-Type': 'text/plain',
                ...realmHeaders(realmUrl),
              });
              reply.end(`transpile failed: ${message}`);
              return;
            }
            transpileCache.set(filePath, cached);
          }
          reply.writeHead(200, {
            'Content-Type': 'application/javascript',
            'Last-Modified': lastModified,
            'X-Boxel-Cli-Transpiled': '1',
            ...realmHeaders(realmUrl),
          });
          reply.end(cached.body);
          return;
        }

        try {
          reply.writeHead(200, {
            'Content-Type': mimeTypes[ext] ?? 'application/octet-stream',
            'Last-Modified': lastModified,
            ...realmHeaders(realmUrl),
          });
          reply.end(readFileSync(filePath));
        } catch {
          reply.writeHead(404, realmHeaders(realmUrl));
          reply.end('Not found');
        }
        return;
      }

      // Fall-through: static asset from the host's bundled dist.
      let normalized = normalize(url.slice(1));
      if (normalized.startsWith('..') || normalized.startsWith('/')) {
        reply.writeHead(403);
        reply.end('Forbidden');
        return;
      }
      let filePath = resolve(hostDistRoot, normalized);
      if (!filePath.startsWith(hostDistRoot)) {
        reply.writeHead(403);
        reply.end('Forbidden');
        return;
      }
      try {
        let content = readFileSync(filePath);
        let ext = filePath.match(/\.[^.]+$/)?.[0] ?? '';
        let contentType = mimeTypes[ext] ?? 'application/octet-stream';
        reply.writeHead(200, {
          'Content-Type': contentType,
          'Access-Control-Allow-Origin': '*',
        });
        reply.end(content);
      } catch {
        reply.writeHead(404);
        reply.end('Not found');
      }
    });
    server.on('error', rej);
    server.listen(0, '127.0.0.1', () => {
      let addr = server.address();
      if (!addr || typeof addr === 'string') {
        rej(new Error('Failed to start test page server'));
        return;
      }
      let baseUrl = `http://127.0.0.1:${addr.port}`;
      res({
        url: baseUrl,
        server,
        setHtml,
        realmURL: (prefix: string) => {
          if (!mountByPrefix.has(prefix)) {
            throw new Error(`Unknown realm mount prefix: ${prefix}`);
          }
          return `${baseUrl}/${prefix}/`;
        },
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Host dist discovery — inlined from @cardstack/realm-test-harness
// ---------------------------------------------------------------------------

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the host's compiled `dist/` that QUnit + the test page run
 * against. Three sources, tried in this order (CS-11164):
 *
 *   1. `TEST_HARNESS_HOST_DIST_PACKAGE_DIR` env override (lets devs
 *      point at any dist on disk — historically used for testing).
 *   2. `bundled-test-harness/` shipped alongside the CLI by
 *      `scripts/build-test-harness.ts` at release time. This is what
 *      a published `@cardstack/boxel-cli` install has; it makes
 *      `boxel test` work outside the monorepo.
 *   3. Sibling `packages/host/dist/` (in-monorepo dev, when
 *      `bundled-test-harness/` hasn't been built — e.g. running
 *      `pnpm start` on boxel-cli before any release-mode build).
 */
function resolveHostDistDir(): string {
  if (process.env.TEST_HARNESS_HOST_DIST_PACKAGE_DIR) {
    return join(
      resolve(process.env.TEST_HARNESS_HOST_DIST_PACKAGE_DIR),
      'dist',
    );
  }
  // eslint-disable-next-line no-restricted-globals -- bundle-only `__dirname`; see `resolveBundledRealms` above
  let cliRoot = findBoxelCliRoot(__dirname);
  let bundled = join(cliRoot, 'bundled-test-harness');
  if (fileExists(join(bundled, 'tests', 'index.html'))) {
    return bundled;
  }
  let monorepoFallback = findHostDistPackageDir();
  if (monorepoFallback) {
    return join(monorepoFallback, 'dist');
  }
  // Last resort: the sibling `packages/host/dist/` even if its
  // `tests/index.html` is missing (the caller will surface the
  // "host dist not found" error with this path in the message).
  return join(resolve(cliRoot, '..'), 'host', 'dist');
}

function findHostDistPackageDir(): string | undefined {
  // eslint-disable-next-line no-restricted-globals -- bundle-only `__dirname`; see `resolveBundledRealms` above
  let packageRoot = findBoxelCliRoot(__dirname);
  let packagesDir = resolve(packageRoot, '..');
  let workspaceRoot = resolve(packagesDir, '..');
  let hostDir = join(packagesDir, 'host');

  let rootRepoCheckoutDir = findRootRepoCheckoutDir(workspaceRoot);
  let rootRepoHostDir =
    rootRepoCheckoutDir && rootRepoCheckoutDir !== workspaceRoot
      ? resolve(rootRepoCheckoutDir, 'packages', 'host')
      : undefined;

  let candidates = [
    process.env.TEST_HARNESS_HOST_DIST_PACKAGE_DIR,
    hostDir,
    rootRepoHostDir,
  ]
    .filter((value): value is string => Boolean(value))
    .map((value) => resolve(value));

  let seen = new Set<string>();
  for (let candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (fileExists(join(candidate, 'dist', 'index.html'))) {
      return candidate;
    }
  }
  return undefined;
}

function findRootRepoCheckoutDir(workspaceRoot: string): string | undefined {
  let result = spawnSync(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    {
      cwd: workspaceRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  if (result.status !== 0) return undefined;
  let commonDir = result.stdout.trim();
  if (!commonDir.endsWith(`${join('.git')}`)) return undefined;
  return dirname(commonDir);
}

// ---------------------------------------------------------------------------
// QUnit result summarization
// ---------------------------------------------------------------------------

interface QunitSummary {
  status: 'passed' | 'failed' | 'error';
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  failures: TestFailure[];
  errorMessage?: string;
}

function summarizeQunitResults(results: QunitResults): QunitSummary {
  if (!results.runEnd) {
    return {
      status: 'error',
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      failures: [],
      errorMessage: 'QUnit did not complete — runEnd event was not received',
    };
  }

  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let failures: TestFailure[] = [];

  for (let test of results.tests) {
    if (test.status === 'failed') {
      failedCount += 1;
      let firstError = test.errors[0];
      failures.push({
        testName: test.name,
        module: test.module || 'default',
        message: firstError?.message ?? 'Test failed',
        ...(firstError?.stack
          ? { stackTrace: firstError.stack.slice(0, 500) }
          : {}),
      });
    } else if (test.status === 'skipped' || test.status === 'todo') {
      skippedCount += 1;
    } else {
      passedCount += 1;
    }
  }

  let status: QunitSummary['status'];
  if (results.tests.length === 0) {
    status = 'error';
  } else if (failedCount > 0) {
    status = 'failed';
  } else if (passedCount === 0 && skippedCount > 0) {
    status = 'failed';
  } else {
    status = 'passed';
  }

  return { status, passedCount, failedCount, skippedCount, failures };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyErrorResult(message: string): RunTestsResult {
  return {
    status: 'error',
    passedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    durationMs: 0,
    testFiles: [],
    failures: [],
    errorMessage: message,
  };
}
