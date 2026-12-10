import {
  expect,
  test,
  type Browser,
  type Frame,
  type FrameLocator,
  type Page,
  type Request,
} from '@playwright/test';
import type { Credentials } from '../support/synapse/index.ts';
import {
  loginUser,
  getAllRoomEvents,
  getJoinedRooms,
  getUserExternalIds,
  registerUser,
  type SynapseInstance,
  sync,
  updateUser,
  type UpdateUserOptions,
} from '../support/synapse/index.ts';
import { realmPassword } from './realm-credentials.ts';
import type { SQLExecutor } from '../support/isolated-realm-server.ts';
import {
  appURL,
  BasicSQLExecutor,
  secureOriginURL,
} from '../support/isolated-realm-server.ts';
import { APP_BOXEL_MESSAGE_MSGTYPE } from '../support/matrix-constants.ts';
import { randomUUID } from 'crypto';

export const testHost = 'https://localhost:4205/test';
export const mailHost = 'http://localhost:5001';
export const initialRoomName = 'New AI Assistant Chat';
export const REGISTRATION_TOKEN = 'abc123';

const realmSecretSeed = "shhh! it's a secret";

interface ProfileAssertions {
  userId?: string;
  displayName?: string;
  email?: string;
}
interface LoginOptions {
  url?: string;
  showAllCards?: boolean; //default true
  openAiAssistant?: boolean; //default false; opens the AI assistant panel after login
}

// Shared SQL executor is created on demand for tests
interface MatrixTestContext {
  adminAccessToken: string;
  synapse: SynapseInstance;
  realmServerDb: string;
  matrixUrl?: string;
  prerenderUrl?: string;
  realmHistorianUrl?: string;
}

let cachedMatrixTestContext: MatrixTestContext | undefined;
let cachedSQLExecutor: SQLExecutor | undefined;

export function getMatrixTestContext(): MatrixTestContext {
  if (!cachedMatrixTestContext) {
    let raw = process.env.MATRIX_TEST_CONTEXT;
    if (!raw) {
      throw new Error(
        'MATRIX_TEST_CONTEXT environment variable is not defined',
      );
    }
    let parsed = JSON.parse(raw) as Partial<MatrixTestContext>;
    if (
      typeof parsed.adminAccessToken !== 'string' ||
      typeof parsed.realmServerDb !== 'string' ||
      !parsed.synapse
    ) {
      throw new Error(
        'MATRIX_TEST_CONTEXT is missing required properties: adminAccessToken, realmServerDb, synapse',
      );
    }
    cachedMatrixTestContext = {
      adminAccessToken: parsed.adminAccessToken,
      realmServerDb: parsed.realmServerDb,
      synapse: parsed.synapse as SynapseInstance,
      matrixUrl:
        typeof parsed.matrixUrl === 'string' ? parsed.matrixUrl : undefined,
      prerenderUrl:
        typeof parsed.prerenderUrl === 'string'
          ? parsed.prerenderUrl
          : undefined,
      realmHistorianUrl:
        typeof parsed.realmHistorianUrl === 'string'
          ? parsed.realmHistorianUrl
          : undefined,
    };
  }
  return cachedMatrixTestContext;
}

export function getSharedSQLExecutor(): SQLExecutor {
  if (!cachedSQLExecutor) {
    let { realmServerDb } = getMatrixTestContext();
    cachedSQLExecutor = new BasicSQLExecutor(realmServerDb);
  }
  return cachedSQLExecutor;
}

export async function updateSynapseUser(
  userId: string,
  options: UpdateUserOptions,
) {
  let { adminAccessToken } = getMatrixTestContext();
  await updateUser(adminAccessToken, userId, options);
}

// The SSO identities linked to an account, narrowed to one IdP. Returns the
// bare external ids, which for an OIDC provider are the values its mapping
// provider derived from the `sub` claim.
export async function getExternalIdsForIdp(
  userId: string,
  authProvider: string,
): Promise<string[]> {
  let { adminAccessToken } = getMatrixTestContext();
  let externalIds = await getUserExternalIds(adminAccessToken, userId);
  // Sorted: the admin API reports rows in database order, so an account with
  // more than one linked identity would make assertions order-dependent.
  return externalIds
    .filter((entry) => entry.auth_provider === authProvider)
    .map((entry) => entry.external_id)
    .sort();
}

// The subject claim to present to the mock identity provider. One Synapse
// instance serves the whole run, so a subject reused across attempts matches the
// `user_external_ids` row an earlier attempt left behind and signs the retry
// into that account. Deriving it from the UUID-suffixed username keeps every
// attempt a fresh identity.
export function subjectFor(username: string): string {
  return `google-oauth2|${username}`;
}

// The OAuth error response an identity provider sends back for the
// authorization request the browser is on: the request's `redirect_uri`, with
// `error` and the request's `state`. It's how Google answers a sign-in the user
// cancels (`access_denied`). The mock identity provider's form has no Cancel
// control, so tests navigate to this instead.
export function oauthErrorResponseURL(
  authorizeRequestURL: string,
  error: string,
  errorDescription?: string,
): string {
  let request = new URL(authorizeRequestURL);
  let response = new URL(request.searchParams.get('redirect_uri')!);
  response.searchParams.set('error', error);
  if (errorDescription) {
    response.searchParams.set('error_description', errorDescription);
  }
  response.searchParams.set('state', request.searchParams.get('state')!);
  return response.href;
}

async function registerRealmRedirect(
  page: Page,
  fromPrefix: string,
  toPrefix: string,
) {
  await page.route(`${fromPrefix}**`, async (route) => {
    const url = route.request().url();
    const suffix = url.slice(fromPrefix.length);
    const newUrl = `${toPrefix}${suffix}`;
    await route.continue({ url: newUrl });
  });
}

export async function setRealmRedirects(page: Page) {
  await registerRealmRedirect(
    page,
    'http://localhost:4201/skills/',
    'https://localhost:4205/skills/',
  );
  await registerRealmRedirect(
    page,
    'http://localhost:4201/base/',
    'https://localhost:4205/base/',
  );
}

// The rejection Playwright raises for a second `tracing.start` on a context
// that already has one. It is the signal that the runner owns that context's
// trace, so it is matched rather than inferred from failure in general.
const TRACE_ALREADY_STARTED = 'Tracing has been already started';

// Runs `body` against a page in a context built by hand, rather than the one the
// `page` fixture provides. Two situations need that: a second browser identity
// inside one test, and `beforeAll`, which only sees worker-scoped fixtures.
//
// Playwright attaches traces, video and screenshots in its own `context`
// fixture, so on the attempts the runner does not trace, a context from
// `browser.newContext()` carries no artifact of its own — a failure in one is
// reported with nothing to open. This fills that gap: it starts a trace and
// keeps it when there is something to explain, so the failing run carries the
// same evidence a fixture-backed page would.
//
// The trace is kept in two cases. When `body` throws, obviously. And on any
// retry, whatever `body` does — because the context has to close when `body`
// returns, so a failure *after* that point (an assertion about what the session
// persisted, say) can no longer be traced from here. Keeping the trace for the
// whole of a retried attempt covers that.
//
// Ownership is decided by whether the start succeeds, never by the attempt
// number. The runner starts tracing on the contexts it hands out whenever the
// attempt's trace mode calls for it, and it stops and attaches that trace
// itself; a second `start` on such a context throws with
// `TRACE_ALREADY_STARTED`, and that one rejection is what cedes ownership —
// stopping the runner's trace here would take its artifact away. The suite's
// `retry-with-trace` normalizes to `on-first-retry`, so that is the second
// attempt and no other, which makes the collision invisible on a first run and
// certain on the retry that a flake depends on. Any other rejection leaves the
// attempt with no trace from either side and is reported rather than absorbed.
//
// Closing is best-effort on every path: a context that has wedged can fail or
// hang on close, and that must not replace the real error, nor turn a completed
// body into a failure.
export async function withTracedContext<T>(
  browser: Browser,
  name: string,
  body: (page: Page) => Promise<T>,
): Promise<T> {
  let context = await browser.newContext();
  let ownsTrace = await context.tracing
    .start({ screenshots: true, snapshots: true })
    .then(
      () => true,
      (e: unknown) => {
        // Only an already-started trace means the runner owns this one.
        // `start` awaits several calls, and a rejection from a later one
        // arrives after the recording has taken — leaving a trace nobody
        // stops and no artifact on either side. Say so rather than letting it
        // read as a clean attempt.
        let message = e instanceof Error ? e.message : String(e);
        if (!message.includes(TRACE_ALREADY_STARTED)) {
          console.log(
            `[withTracedContext] ${name}: no trace for this attempt — tracing.start failed with: ${message}`,
          );
        }
        return false;
      },
    );
  let keepTrace = test.info().retry > 0;
  try {
    let page = await context.newPage();
    await setRealmRedirects(page);
    return await body(page);
  } catch (e) {
    keepTrace = true;
    throw e;
  } finally {
    if (ownsTrace && keepTrace) {
      let tracePath = test.info().outputPath(`${name}-trace.zip`);
      await context.tracing.stop({ path: tracePath }).catch(() => {});
      await test
        .info()
        .attach(`${name}-trace`, { path: tracePath })
        .catch(() => {});
    } else if (ownsTrace) {
      await context.tracing.stop().catch(() => {});
    }
    await context.close().catch(() => {});
  }
}

export async function registerRealmUsers(synapse: SynapseInstance) {
  await registerUser(
    synapse,
    'node-test_realm',
    await realmPassword('node-test_realm', realmSecretSeed),
  );
  await registerUser(
    synapse,
    'realm_server',
    await realmPassword('realm_server', realmSecretSeed),
  );
  await registerUser(
    synapse,
    'submission_realm',
    await realmPassword('submission_realm', realmSecretSeed),
  );
  await registerUser(
    synapse,
    'software_factory_realm',
    await realmPassword('software_factory_realm', realmSecretSeed),
  );
}

export async function reloadAndOpenAiAssistant(page: Page) {
  const currentUrl = new URL(page.url());
  const searchParams = new URLSearchParams(currentUrl.search);
  const operatorModeState = JSON.parse(
    decodeURIComponent(searchParams.get('operatorModeState')!),
  );

  await page.reload();
  if (!operatorModeState.aiAssistantOpen) {
    await openAiAssistant(page);
  }
}

export async function openAiAssistant(page: Page) {
  // The AI assistant panel is closed by default; the toggle button both opens
  // and closes it. Wait for the toggle to render (operator mode's open/closed
  // state is restored synchronously before first paint, so once the button is
  // present the panel's presence already reflects that state) and only click
  // when the panel is actually closed — otherwise a call made when it is
  // already open (restored from URL/localStorage state) would toggle it back
  // closed.
  let openButton = page.locator('[data-test-open-ai-assistant]');
  await openButton.waitFor();
  let panel = page.locator('[data-test-ai-assistant-panel]');
  if (await panel.isVisible()) {
    return;
  }
  await openButton.click();
  await panel.waitFor();
}

export async function createRealm(
  page: Page,
  endpoint: string,
  name = endpoint,
) {
  // Creating a workspace provisions a matrix room + personal realm and blocks
  // until that realm is indexed. While the task runs the modal shows a spinner
  // (the submit button is replaced); on failure it surfaces an error
  // (`data-test-error-message`) and stays open instead of closing and rendering
  // the workspace tile. Wait for whichever terminal outcome happens first and,
  // on a surfaced error, retry the whole form from a clean modal (cancel
  // re-opens with error cleared). If neither outcome appears in time, report
  // whether the modal was still spinning (provisioning genuinely in flight) vs.
  // gone (a different failure) so the next CI failure is diagnosable.
  let workspaceTile = page.locator(`[data-test-workspace="${name}"]`);
  let errorMessage = page.locator('[data-test-error-message]');
  let modal = page.locator('[data-test-create-workspace-modal]');
  let submitButton = page.locator('[data-test-create-workspace-submit]');
  let maxAttempts = 3;
  // How long the modal is given to settle (tile or error) per attempt. The
  // dominant cost is the newly-created realm's from-scratch-index waiting in
  // the worker queue behind other realms' index + prerender-html jobs. Also
  // used as the "near budget" yardstick below.
  let settleTimeoutMs = 30_000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // A previous attempt's provisioning may have landed late — if the tile is
    // already present, don't try to create a duplicate endpoint.
    if ((await workspaceTile.count()) > 0) {
      return;
    }

    await page.locator('[data-test-add-workspace]').click();
    await page.locator('[data-test-display-name-field]').fill(name);
    await page.locator('[data-test-endpoint-field]').fill(endpoint);
    await page.locator('[data-test-create-workspace-submit]').click();

    let startedAt = Date.now();
    try {
      await expect(workspaceTile.or(errorMessage).first()).toBeVisible({
        timeout: settleTimeoutMs,
      });
    } catch (cause) {
      // Neither the tile nor an error surfaced. Distinguish "still creating"
      // (modal open, submit button replaced by the spinner) from "modal gone,
      // no tile" so the failure carries a cause, not just a bare timeout.
      // Fold the original Playwright expectation error into the message so its
      // locator/call-log context is preserved alongside the classification.
      let modalOpen = (await modal.count()) > 0;
      let stillCreating = modalOpen && (await submitButton.count()) === 0;
      let state = stillCreating
        ? 'still creating (spinner shown) — realm provisioning did not finish in time'
        : modalOpen
          ? 'modal open but neither the workspace tile nor an error appeared'
          : 'modal closed without the workspace tile appearing';
      let detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `createRealm("${endpoint}") did not settle within ${
          settleTimeoutMs / 1000
        }s: ${state}\n` + `underlying expectation failure: ${detail}`,
      );
    }
    // Log how long provisioning took. Because the failure mode is the settle
    // wait creeping up under worker-queue load, surfacing the elapsed time on
    // every run (and flagging a near-budget "close call" even when the tile
    // did appear) turns a future regression into a visible warning before it
    // crosses the timeout and starts failing.
    let elapsedMs = Date.now() - startedAt;
    let elapsedS = (elapsedMs / 1000).toFixed(1);
    let warnFraction = 0.6;
    if (elapsedMs >= settleTimeoutMs * warnFraction) {
      console.log(
        `[createRealm] "${endpoint}" settled in ${elapsedS}s — past ${
          warnFraction * 100
        }% of the ${settleTimeoutMs / 1000}s budget (worker-queue pressure)`,
      );
    } else {
      console.log(`[createRealm] "${endpoint}" settled in ${elapsedS}s`);
    }
    if ((await workspaceTile.count()) > 0) {
      return;
    }

    let message = (await errorMessage.textContent())?.trim() ?? '(no message)';
    if (attempt === maxAttempts) {
      throw new Error(
        `createRealm("${endpoint}") failed after ${maxAttempts} attempts: ${message}`,
      );
    }
    console.log(
      `[createRealm] "${endpoint}" attempt ${attempt}/${maxAttempts} errored, retrying: ${message}`,
    );
    // Dismiss the errored modal so the retry opens a fresh one (which clears
    // the error and resets the fields).
    await page.locator('[data-test-cancel-create-workspace]').click();
    await expect(errorMessage).toBeHidden();
  }
}

// The page being left can still start a navigation of its own while the
// `goto` is pending (a signed-out app sends itself to the secure origin's
// sign-in after it boots, for example), and Chromium then aborts the `goto`
// with `net::ERR_ABORTED`. The competing navigation can commit only after the
// `goto` has failed, so on a failure this waits for the page to settle, then
// adds to the error the page the `goto` started from, the main-frame
// navigation requests and commits seen from the start of the `goto` until
// then, and the page it settled on.
export async function openRoot(page: Page, url = testHost) {
  let startedAt = Date.now();
  let from = page.url();
  let events: string[] = [];
  let onRequest = (request: Request) => {
    try {
      if (
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame()
      ) {
        events.push(`+${Date.now() - startedAt}ms request ${request.url()}`);
      }
    } catch {
      // A service worker's request has no frame.
    }
  };
  let onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) {
      events.push(`+${Date.now() - startedAt}ms commit ${frame.url()}`);
    }
  };
  page.on('request', onRequest);
  page.on('framenavigated', onNavigated);
  try {
    await page.goto(url);
  } catch (e) {
    let failedAfter = Date.now() - startedAt;
    await page.waitForLoadState('load', { timeout: 5_000 }).catch(() => {});
    if (e instanceof Error) {
      e.message +=
        `\n[openRoot] started from ${from}; failed after ${failedAfter}ms; ` +
        `settled on ${page.url()}. Main-frame navigations: ` +
        `${events.join(' → ') || '(none)'}`;
    }
    throw e;
  } finally {
    page.off('request', onRequest);
    page.off('framenavigated', onNavigated);
  }
}

// The model shown in the editor. An older model can still be in the list
// until it is disposed, so the first one is not necessarily this one.
export async function getMonacoContent(page: Page): Promise<string> {
  return await page.evaluate(() =>
    (window as any).monaco?.editor
      ?.getModels()
      ?.find((model: any) => model.isAttachedToEditor())
      ?.getValue(),
  );
}

export async function describeMonacoModels(page: Page) {
  return await page.evaluate(() =>
    ((window as any).monaco?.editor?.getModels() ?? []).map((model: any) => ({
      uri: model.uri?.toString(),
      attached: model.isAttachedToEditor?.(),
      length: model.getValueLength?.(),
      start: model.getValue?.().slice(0, 300),
    })),
  );
}

// Logged before a test looks at the email, so that if the email pane is
// still blank the output shows whether the email's document, stylesheets,
// images and fonts had loaded.
async function logEmailFrameState(emailPage: Page) {
  try {
    let frame = await (
      await emailPage.locator('.messageview iframe').elementHandle()
    )?.contentFrame();
    let state = await frame?.evaluate(() => ({
      readyState: document.readyState,
      fonts: document.fonts.status,
      stylesheets: [
        ...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
      ].map((link) => `${link.href} ${link.sheet ? 'loaded' : 'pending'}`),
      images: [...document.images].map(
        (image) => `${image.src} ${image.complete ? 'complete' : 'pending'}`,
      ),
    }));
    console.log(`email frame state: ${JSON.stringify(state ?? 'no frame')}`);
  } catch (e) {
    console.log(`email frame state unavailable: ${e}`);
  }
}

export async function validateEmail(
  appPage: Page,
  email: string,
  opts?: {
    onEmailPage?: (page: Page) => Promise<void>;
    onValidationPage?: (page: Page) => Promise<void>;
    sendAttempts?: number;
    isLoggedInWhenValidated?: true;
    onAppTrigger?: (page: Page) => Promise<void>;
  },
) {
  let sendAttempts = opts?.sendAttempts ?? 1;
  if (opts?.onAppTrigger) {
    await opts.onAppTrigger(appPage);
  } else {
    await expect(appPage.locator('[data-test-email-validation]')).toContainText(
      'Please check your email to complete registration',
    );
  }

  for (let i = 0; i < sendAttempts - 1; i++) {
    await appPage.waitForTimeout(500);
    await appPage.locator('[data-test-resend-validation]').click();
  }

  let context = appPage.context();
  let emailPage = await context.newPage();
  await emailPage.goto(mailHost);
  await expect(
    emailPage.locator('.messagelist .unread').filter({ hasText: email }),
  ).toHaveCount(sendAttempts);
  await emailPage
    .locator('.messagelist .unread')
    .filter({ hasText: email })
    .first()
    .click();
  await expect(
    emailPage.frameLocator('.messageview iframe').locator('body'),
  ).toContainText('Verify Email');
  await expect(
    emailPage.locator('.messageview .messageviewheader'),
  ).toContainText(`To:${email}`);
  await logEmailFrameState(emailPage);

  if (opts?.onEmailPage) {
    await opts.onEmailPage(emailPage);
  }

  const validationPagePromise = context.waitForEvent('page');
  let textBtn = emailPage
    .frameLocator('.messageview iframe')
    .getByText('Verify Email');
  // We have to delay before going to validation window
  // to avoid the validation window won't open
  await emailPage.waitForTimeout(500);
  await textBtn.click();

  const validationPage = await validationPagePromise;
  await validationPage.waitForLoadState();
  if (opts?.onValidationPage) {
    await opts.onValidationPage(validationPage);
  }
}

export async function login(
  page: Page,
  username: string,
  password: string,
  opts: LoginOptions = {
    url: undefined,
  },
) {
  let credentials = await loginUser(username, password);
  if (opts.showAllCards) {
    await showAllCards(page);
  }
  let localStorageAuth = {
    access_token: credentials.accessToken,
    user_id: credentials.userId,
    device_id: credentials.deviceId,
    home_server: credentials.homeServer,
  };

  await page.context().addInitScript((authData) => {
    window.localStorage.setItem('auth', JSON.stringify(authData));
  }, localStorageAuth);

  await openRoot(page, opts?.url);

  if (opts?.openAiAssistant) {
    await openAiAssistant(page);
  }
}

export async function enterWorkspace(
  page: Page,
  workspace = 'Test Workspace A',
) {
  await page.locator(`[data-test-workspace-button="${workspace}"]`).click();
}

export async function showAllCards(page: Page) {
  // A realm's index is either the legacy CardsGrid — whose "All Cards" filter
  // lists every card — or the default Workspace, whose Library tab renders the
  // same live card grid. `.count()` is point-in-time, so wait for the index to
  // render one of its browse affordances before deciding; checking right after
  // a `goto` would otherwise miss both and silently no-op. A bespoke index has
  // neither — leave it be.
  let allCardsFilter = page.locator(
    `[data-test-boxel-filter-list-button="All Cards"]`,
  );
  let libraryTab = page.locator(`[data-test-workspace-tab="library"]`);
  try {
    await allCardsFilter.or(libraryTab).first().waitFor({ timeout: 30_000 });
  } catch {
    return;
  }
  if ((await allCardsFilter.count()) > 0) {
    await allCardsFilter.click();
    return;
  }
  if ((await libraryTab.count()) > 0) {
    await libraryTab.click();
    // The Library opens on "Everything", which lists a card instance twice —
    // once as the instance and once as the file-meta row for its `.json` — and
    // both rows carry the same extension-stripped `data-test-cards-grid-item`.
    // Selecting "Cards" narrows to instances only, so a locator keyed on a card
    // id resolves to exactly one element, matching CardsGrid's "All Cards".
    await page.locator(`[data-test-library-filter="Cards"]`).click();
  }
}

// The secure origin's sign-in page, where every sign-out ends up.
export function isSecureSignInURL(url: URL): boolean {
  return (
    url.origin === new URL(secureOriginURL).origin &&
    url.pathname.endsWith('/sign-in')
  );
}

export async function logout(page: Page) {
  await page
    .locator('[data-test-room-settled]')
    .waitFor({ state: 'attached', timeout: 5000 })
    .catch(() => undefined);
  await expect(
    page.locator('[data-test-ai-assistant-message-pending]'),
  ).toHaveCount(0);
  await page.locator('[data-test-profile-icon-button]').click();

  // Signing out is not finished when the click returns. The app first ends
  // its own session, then replaces the page with the secure origin's
  // sign-out, which goes on to the secure origin's sign-in. A navigation the
  // test starts before then is interrupted by that late sign-out navigation
  // ("page.goto: … is interrupted by another navigation", or
  // net::ERR_ABORTED). So wait here until the round trip has landed.
  let startedAt = Date.now();
  let navigations: string[] = [];
  let onNavigated = (frame: Frame) => {
    if (frame === page.mainFrame()) {
      navigations.push(`+${Date.now() - startedAt}ms ${frame.url()}`);
    }
  };
  page.on('framenavigated', onNavigated);
  try {
    await page.locator('[data-test-signout-button]').click();
    await page.waitForURL(isSecureSignInURL, { timeout: 30_000 });
  } catch (e) {
    throw new Error(
      `logout: the sign-out did not reach the secure origin's sign-in page ` +
        `after ${Date.now() - startedAt}ms. Page is at ${page.url()}. ` +
        `Main-frame navigations since the click: ` +
        `${navigations.join(' → ') || '(none)'}. ` +
        `Cause: ${e instanceof Error ? e.message : String(e)}`,
    );
  } finally {
    page.off('framenavigated', onNavigated);
  }
  console.log(
    `[logout] reached the secure sign-in page in ${Date.now() - startedAt}ms ` +
      `(${navigations.length} main-frame navigations)`,
  );
}

export async function createRoom(page: Page) {
  let existingRoomId = await getRoomId(page);
  await page.locator('[data-test-create-room-btn]').click();
  let roomId;
  await expect(async () => {
    roomId = await getRoomId(page);
    expect(roomId).toBeTruthy();
    expect(roomId).not.toEqual(existingRoomId);
  }).toPass();
  // insist that the room id exists
  roomId = roomId!;
  await isInRoom(page, roomId);
  return roomId;
}

export async function createRoomWithMessage(page: Page, message?: string) {
  let roomId = await createRoom(page);
  await sendMessage(page, roomId, message ?? 'Hello, world!');
  return roomId;
}

export async function getRoomId(page: Page) {
  await page.locator(`[data-test-room-settled]`).waitFor();
  let roomId = await page
    .locator('[data-test-room]')
    .getAttribute('data-test-room');
  if (roomId == null) {
    throw new Error('room ID is not found');
  }
  return roomId;
}

export async function isInRoom(page: Page, roomId: string) {
  await page.locator(`[data-test-room="${roomId}"]`).waitFor();
  await expect(page.locator(`[data-test-room-settled]`)).toHaveCount(1);
}

export async function deleteRoom(page: Page, roomId: string) {
  await page.locator(`[data-test-past-sessions-button]`).click();

  // Here, past sessions could be rerendered because in one case we're creating a new room when opening an AI panel, so we need to wait for the past sessions to settle
  await page.waitForTimeout(500);
  await page.locator(`[data-test-joined-room="${roomId}"]`).hover();
  await page
    .locator(`[data-test-past-session-options-button="${roomId}"]`)
    .click();

  await page.locator(`[data-test-boxel-menu-item-text="Delete"]`).click();
  await page
    .locator(
      `[data-test-delete-modal-container] [data-test-confirm-delete-button]`,
    )
    .click();
}

export async function openRoom(page: Page, roomId: string) {
  await page.locator(`[data-test-past-sessions-button]`).click(); // toggle past sessions on
  try {
    // Shorter than the test's own timeout, so the state below is printed
    // before the test is stopped.
    await page
      .locator(`[data-test-enter-room="${roomId}"]`)
      .click({ timeout: 30_000 });
  } catch (error) {
    console.log(
      `[openRoom] could not enter room ${roomId}: ${JSON.stringify(
        await pastSessionsState(page),
      )}`,
    );
    throw error;
  }
  await isInRoom(page, roomId);
}

// What the AI assistant panel shows, for a failure message: whether the
// past-sessions list is open, whether the panel is still loading its rooms,
// which room it shows, and which rooms the list offers.
async function pastSessionsState(page: Page) {
  return await page.evaluate(() => {
    let button = document.querySelector('[data-test-past-sessions-button]');
    return {
      pastSessionsExpanded: button?.getAttribute('aria-expanded') ?? null,
      roomsLoading: button?.hasAttribute('data-test-rooms-loading') ?? null,
      pastSessionsListShown: Boolean(
        document.querySelector('[data-test-past-sessions]'),
      ),
      currentRoom:
        document
          .querySelector('[data-test-room]')
          ?.getAttribute('data-test-room') ?? null,
      roomSettled: Boolean(document.querySelector('[data-test-room-settled]')),
      listedRooms: [...document.querySelectorAll('[data-test-enter-room]')].map(
        (el) => el.getAttribute('data-test-enter-room'),
      ),
    };
  });
}

export async function openRenameMenu(page: Page, roomId: string) {
  await page.locator(`[data-test-past-sessions-button]`).click();
  await page.waitForTimeout(500); // without this, the click on the options button result in the menu staying open
  await page.locator(`[data-test-joined-room="${roomId}"]`).hover();
  await page
    .locator(`[data-test-past-session-options-button="${roomId}"]`)
    .click();
  await page.locator(`[data-test-boxel-menu-item-text="Rename"]`).click();
  await page.locator(`[data-test-name-field]`).waitFor();
}

export async function writeMessage(
  page: Page,
  roomId: string,
  message: string,
) {
  await page.locator(`[data-test-message-field="${roomId}"]`).fill(message);
}

export async function selectCardFromCatalog(page: Page, cardId: string) {
  await page.locator('[data-test-attach-button]').click();
  await page.locator('[data-test-attach-card-btn]').click();
  await page
    .locator('[data-test-card-chooser-modal] [data-test-search-field]')
    .fill(cardId);
  await page
    .locator(
      `[data-test-card-chooser-modal] [data-test-item-button="${cardId}"]`,
    )
    .first()
    .click();
  await page.locator('[data-test-card-chooser-go-button]').click();
}

export async function setupTwoStackItems(
  page: Page,
  leftStackTopCardId: string,
  rightStackTopCardId: string,
) {
  await page
    .locator(
      `[data-test-stack-item-content] [data-test-cards-grid-item='${rightStackTopCardId}']`,
    )
    .click();
  await page
    .locator(
      `[data-test-stack-card='${rightStackTopCardId}'] [data-test-close-button]`,
    )
    .click();
  await page
    .locator(
      `[data-test-stack-item-content] [data-test-cards-grid-item='${leftStackTopCardId}']`,
    )
    .click();
  await page.locator('[data-test-add-card-right-stack]').click();
  await page
    .locator(`[data-test-search-result="${rightStackTopCardId}"]`)
    .click();
}

export async function sendMessage(
  page: Page,
  roomId: string,
  message: string | undefined,
  cardIds?: string[],
) {
  if (message == null && cardIds == null) {
    throw new Error(
      `sendMessage requires at least a message or a card ID be specified`,
    );
  }
  if (message != null) {
    await writeMessage(page, roomId, message);
  }
  if (cardIds?.length) {
    for (let cardId of cardIds) {
      await selectCardFromCatalog(page, cardId);
    }
  }
  let messageCountBeforeSend = await page
    .locator('[data-test-message-idx]')
    .count();
  await page.waitForSelector(`[data-test-room-settled]`);
  await page.waitForSelector(`[data-test-can-send-msg]`);
  await page.locator('[data-test-send-message-btn]').click();
  await expect(
    page.locator(`[data-test-message-field="${roomId}"]`),
  ).toHaveValue('');
  // The new message bubble is rendered optimistically a moment after the draft
  // clears. Wait for it to appear before asserting that nothing is pending:
  // checking for no-pending first can pass in the window before the bubble
  // exists, returning from this helper while the send is still in flight rather
  // than after the server has acknowledged it.
  await expect(page.locator('[data-test-message-idx]')).toHaveCount(
    messageCountBeforeSend + 1,
  );
  await expect(
    page.locator('[data-test-ai-assistant-message-pending]'),
  ).toHaveCount(0);
  await page.waitForSelector(`[data-test-room-settled]`);
}

// The transcript as rendered: each message's index, author, delivery state and
// text, for an assertion's failure message.
export async function describeMessages(page: Page) {
  let rows = await page.locator('[data-test-message-idx]').evaluateAll((els) =>
    els.map((el) => ({
      idx: el.getAttribute('data-test-message-idx'),
      from: el.getAttribute('data-test-boxel-message-from'),
      pending: el.hasAttribute('data-test-ai-assistant-message-pending'),
      delivery:
        el
          .querySelector('[data-test-pretui-user-bubble]')
          ?.getAttribute('data-test-pretui-user-bubble') ?? null,
      text: (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
    })),
  );
  return `messages at ${new Date().toISOString()}:\n${rows
    .map((row) => JSON.stringify(row))
    .join('\n')}`;
}

export async function assertMessages(
  page: Page,
  messages: {
    from: string;
    message?: string;
    cards?: { id: string; title?: string; realmIconUrl?: string }[];
    files?: { name: string; sourceUrl: string }[];
  }[],
) {
  await expect(page.locator('[data-test-message-idx]')).toHaveCount(
    messages.length,
  );
  for (let [index, { from, message, cards, files }] of messages.entries()) {
    await expect(
      page.locator(
        `[data-test-message-idx="${index}"][data-test-boxel-message-from="${from}"]`,
      ),
    ).toHaveCount(1);
    if (message != null) {
      await expect(
        page.locator(`[data-test-message-idx="${index}"] .content`),
      ).toContainText(message);
    }
    if (cards?.length) {
      await expect(
        page.locator(
          `[data-test-message-idx="${index}"] [data-test-message-items]`,
        ),
      ).toHaveCount(1);
      await expect(
        page.locator(
          `[data-test-message-idx="${index}"] [data-test-attached-card]`,
        ),
      ).toHaveCount(cards.length);
      for (let card of cards) {
        if (card.title) {
          if (message != null && card.title.includes(message)) {
            throw new Error(
              `This is not a good test since the message '${message}' overlaps with the asserted card text '${card.title}'`,
            );
          }
          await expect(
            page.locator(
              `[data-test-message-idx="${index}"] [data-test-attached-card="${card.id}"]`,
            ),
          ).toContainText(card.title);
        }

        if (card.realmIconUrl) {
          await expect(
            page.locator(
              `[data-test-message-idx="${index}"] [data-test-attached-card="${card.id}"] [data-test-realm-icon-url="${card.realmIconUrl}"]`,
            ),
          ).toHaveCount(1);
        }
      }
    }

    if (files?.length) {
      await expect(
        page.locator(
          `[data-test-message-idx="${index}"] [data-test-message-items]`,
        ),
      ).toHaveCount(1);
      await expect(
        page.locator(
          `[data-test-message-idx="${index}"] [data-test-attached-file]`,
        ),
      ).toHaveCount(files.length);
      files.map(async (file) => {
        await expect(
          page.locator(
            `[data-test-message-idx="${index}"] [data-test-attached-file="${file.sourceUrl}"]`,
          ),
        ).toContainText(file.name);
      });
    }

    if (!files?.length && !cards?.length) {
      await expect(
        page.locator(
          `[data-test-message-idx="${index}"] [data-test-message-items]`,
        ),
      ).toHaveCount(0);
    }
  }
}

export async function assertRooms(page: Page, rooms: string[]) {
  await page.locator(`[data-test-past-sessions-button]`).click(); // toggle past sessions on

  if (rooms && rooms.length > 0) {
    await Promise.all(
      rooms.map((name) =>
        expect(
          page.locator(`[data-test-joined-room="${name}"]`),
          `the joined room '${name}' is displayed`,
        ).toHaveCount(1),
      ),
    );
  } else {
    await expect(
      page.locator('[data-test-joined-room]'),
      `joined rooms are not displayed`,
    ).toHaveCount(0);
  }
  await page.locator('[data-test-ai-assistant-panel]').click();
}

// The app's password fields, and the sign-in form's username, are in a frame
// on the secure origin, out of reach of card code in the page. `form` names
// which one when the page could hold more than one.
export function credentialFields(page: Page, form?: string): FrameLocator {
  return page.frameLocator(
    form
      ? `[data-test-credential-fields-frame="${form}"]`
      : '[data-test-credential-fields-frame]',
  );
}

// Signs in on the secure origin's sign-in page, which a signed-out app sends
// the user to, and waits to be handed back to the app.
export async function signInOnSecureOrigin(
  page: Page,
  username: string,
  password: string,
) {
  let secureOrigin = new URL(secureOriginURL).origin;
  await page.waitForURL(isSecureSignInURL);
  await page.locator('[data-test-secure-username]').fill(username);
  await page.locator('[data-test-secure-password]').fill(password);
  await page.locator('[data-test-secure-password-submit]').click();
  await page.waitForURL((url) => url.origin !== secureOrigin, {
    timeout: 60_000,
  });
}

export async function assertLoggedIn(page: Page, opts: ProfileAssertions) {
  await page.locator('[data-test-profile-icon-button]').click();

  await expect(page.locator('[data-test-profile-display-name]')).toContainText(
    opts.displayName!,
  );
  await expect(page.locator('[data-test-profile-icon-handle]')).toContainText(
    opts.userId!,
  );

  if (opts?.email) {
    await page.locator('[data-test-settings-button]').click();
    await expect(page.locator('[data-test-current-email]')).toContainText(
      opts.email,
    );
    await page.locator('[data-test-confirm-cancel-button]').click(); // close settings modal + popover
  } else {
    await page.locator('[data-test-profile-icon-button]').click(); // close profile popover
  }
}

export async function setupUser(username: string, realmServer?: SQLExecutor) {
  let executor = realmServer ?? getSharedSQLExecutor();
  await executor.executeSQL(
    `INSERT INTO users (matrix_user_id) VALUES ('${username}')`,
  );
}

export async function setupPermissions(
  username: string,
  realmURL: string,
  realmServer?: SQLExecutor,
) {
  let executor = realmServer ?? getSharedSQLExecutor();
  await executor.executeSQL(
    `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
    VALUES (
      '${realmURL}',
      '${username}',
      true,
      true,
      false
    )
  `,
  );
}

export async function setupPayment(
  username: string,
  realmServer?: SQLExecutor,
  _page?: Page,
) {
  let executor = realmServer ?? getSharedSQLExecutor();
  // mock trigger stripe webhook 'checkout.session.completed'
  let starterPlan = await executor.executeSQL(
    `SELECT * FROM plans WHERE name = 'Starter'`,
  );

  const randomNumber = Math.random().toString(36).substring(2, 12);

  let subscriptionId = `sub_${randomNumber}`;
  let stripeCustomerId = `cus_${randomNumber}`;

  await executor.executeSQL(
    `UPDATE users SET stripe_customer_id = '${stripeCustomerId}' WHERE matrix_user_id = '${username}'`,
  );

  let findUser = await executor.executeSQL(
    `SELECT * FROM users WHERE matrix_user_id = '${username}'`,
  );

  const userId = findUser[0].id;

  const now = Math.floor(Date.now() / 1000); // Current time in seconds
  const oneYearFromNow = now + 31536000; // One year in seconds
  const oneMonthFromNow = now + 2592000; // One month in seconds

  // mock trigger stripe webhook 'invoice.payment_succeeded'
  await executor.executeSQL(
    `INSERT INTO subscriptions (
      user_id,
      plan_id,
      started_at,
      ended_at,
      status,
      stripe_subscription_id
    ) VALUES (
      '${userId}',
      '${starterPlan[0].id}',
      ${now},
      ${oneYearFromNow},
      'active',
      '${subscriptionId}'
    )`,
  );

  const getSubscription = await executor.executeSQL(
    `SELECT id FROM subscriptions WHERE stripe_subscription_id = '${subscriptionId}'`,
  );
  const subscriptionUUID = getSubscription[0].id;

  await executor.executeSQL(
    `INSERT INTO subscription_cycles (
      subscription_id,
      period_start,
      period_end
    ) VALUES (
      '${subscriptionUUID}',
      ${now},
      ${oneMonthFromNow}
    )`,
  );

  let subscriptionCycle = await executor.executeSQL(
    `SELECT id FROM subscription_cycles WHERE subscription_id = '${subscriptionUUID}'`,
  );
  const subscriptionCycleUUID = subscriptionCycle[0].id;

  await executor.executeSQL(
    `INSERT INTO credits_ledger (user_id, credit_amount, credit_type, subscription_cycle_id) VALUES ('${userId}', ${starterPlan[0].credits_included}, 'plan_allowance', '${subscriptionCycleUUID}')`,
  );
}

export async function setupUserSubscribed(
  username: string,
  realmServer?: SQLExecutor,
) {
  await setupUser(username, realmServer);
  await setupPayment(username, realmServer);
}

export function getUniqueUsername(prefix = 'user'): string {
  return `${prefix}-${randomUUID()}`;
}

export function getUniquePassword(): string {
  return randomUUID();
}

export async function createUser(
  prefix = 'user',
): Promise<{ username: string; password: string; credentials: Credentials }> {
  let { synapse } = getMatrixTestContext();
  const username = getUniqueUsername(prefix);
  const password = getUniquePassword();
  const credentials = await registerUser(synapse, username, password);
  return { username, password, credentials };
}

export async function createSubscribedUser(
  prefix = 'user',
): Promise<{ username: string; password: string; credentials: Credentials }> {
  const { username, password, credentials } = await createUser(prefix);
  await setupUserSubscribed(`@${username}:localhost`);
  return { username, password, credentials };
}

export async function createSubscribedUserAndLogin(
  page: Page,
  prefix: string,
  url = appURL,
): Promise<{ username: string; password: string; credentials: Credentials }> {
  const user = await createSubscribedUser(prefix);
  await login(page, user.username, user.password, { url });
  return user;
}

// A signed-out app sends the user to the secure origin's sign-in page.
export async function assertLoggedOut(page: Page) {
  await page.waitForURL(isSecureSignInURL);
  await expect(
    page.locator('[data-test-secure-sign-in-form]'),
    'the secure origin’s sign-in form is displayed',
  ).toBeVisible();
  await expect(
    page.locator('[data-test-field-value="userId"]'),
    'user profile - user ID is not displayed',
  ).toHaveCount(0);
  await expect(
    page.locator('[data-test-field-value="displayName"]'),
    'user profile - display name is not displayed',
  ).toHaveCount(0);
}

export async function getRoomEvents(
  username: string,
  password: string,
  roomId?: string,
) {
  let { accessToken } = await loginUser(username, password);
  let rooms = await getJoinedRooms(accessToken);
  if (!roomId) {
    let roomsWithEvents = await Promise.all(
      rooms.map((r) => getAllRoomEvents(r, accessToken)),
    );
    // there will generally be 2 rooms, one is the DM room we do for
    // authentication, the other is the actual chat (with app.boxel.message events)
    return (
      roomsWithEvents.find((messages) => {
        return messages.find(
          (message) =>
            message.type === 'm.room.message' &&
            message.content?.msgtype === APP_BOXEL_MESSAGE_MSGTYPE,
        );
      }) ?? []
    );
  }
  return await getAllRoomEvents(roomId, accessToken);
}

// The Boxel message events the server holds in the room the page is showing,
// once there is one whose body matches each of `bodies`. The transcript
// renders a sent message as a pending local echo the moment it is queued, and
// the send itself only goes out after the message's attached cards and files
// finish uploading, so a passing `assertMessages` does not mean the server has
// the event yet. Resolves to every Boxel message event in the room, in
// timeline order. A timeout reports both sides: every event the server holds
// in that room and the transcript as rendered.
export async function waitForBoxelMessageEvents(
  page: Page,
  username: string,
  password: string,
  bodies: string[],
  timeout = 20_000,
) {
  let roomId = await getRoomId(page);
  let start = Date.now();
  let deadline = start + timeout;
  let polls = 0;
  let events: Awaited<ReturnType<typeof getRoomEvents>> = [];
  let boxelMessages: typeof events = [];
  let missing: string[] = [];
  for (;;) {
    polls++;
    events = await getRoomEvents(username, password, roomId);
    boxelMessages = events.filter(
      (event) =>
        event.type === 'm.room.message' &&
        event.content?.msgtype === APP_BOXEL_MESSAGE_MSGTYPE,
    );
    missing = bodies.filter(
      (body) => !boxelMessages.some((event) => event.content?.body === body),
    );
    if (missing.length === 0 || Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (missing.length === 0) {
    if (polls > 1) {
      console.log(
        `waitForBoxelMessageEvents: the server held all ${bodies.length} expected Boxel message(s) in ${roomId} after ${Date.now() - start}ms and ${polls} polls`,
      );
    }
    return boxelMessages;
  }
  let serverEvents = events
    .map((event) =>
      JSON.stringify({
        type: event.type,
        msgtype: event.content?.msgtype,
        sender: event.sender,
        ts: event.origin_server_ts,
        body: event.content?.body?.slice(0, 80),
      }),
    )
    .join('\n');
  throw new Error(
    `Expected the server to hold Boxel messages with these bodies in ${roomId} within ${timeout}ms; missing: ${JSON.stringify(missing)}.\n` +
      `server events in the room (${events.length}):\n${serverEvents}\n` +
      (await describeMessages(page)),
  );
}

export function getAgentId(
  roomEvents: {
    content?: {
      data?: string;
    };
  }[],
) {
  // Iterate backwards and get the most recent agentId
  for (let i = roomEvents.length - 1; i >= 0; i--) {
    let event = roomEvents[i];
    let data = event.content?.data as any;
    if (data) {
      let parsedData = JSON.parse(data);
      if (parsedData.context?.agentId) {
        return parsedData.context.agentId;
      }
    }
  }
}

export async function getRoomsFromSync(username: string, password: string) {
  let { accessToken } = await loginUser(username, password);
  let response = (await sync(accessToken)) as any;
  return response.rooms;
}

export async function waitUntil<T>(
  condition: () => Promise<T>,
  timeout = 10000,
  interval = 250,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const result = await condition();
    if (result) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error('Timeout waiting for condition');
}

// Poll the server-rendered HTML at `url` until it contains `marker`. The
// `_publish-realm` POST returns before the published realm has finished
// re-indexing/prerendering, so navigating "cold" races that work and is the
// source of the flaky `page.goto` timeouts the host-mode suites hit. Gate any
// navigation to a freshly published realm on this so the document render is
// warm before the browser asks for it.
//
// Budget generously (not waitUntil's 10s default): this is the readiness gate
// for a realm that may still be indexing under CI load, so a tight poll would
// fail a slow-but-eventually-ready realm earlier than a bare navigation (which
// is bounded by the 60s test timeout). 45s stays under that test timeout while
// leaving headroom for the navigation/assertions that follow.
//
// On timeout, throw with everything needed to tell the candidate causes apart
// without a re-run. A bare `page.goto` failure only reports "timeout exceeded".
//
// The first split is the last observed status: "still erroring" (publish/index
// not done), "served but missing the marker", or "request kept failing".
//
// "Served but missing the marker" is the one that needs more than a status,
// because publishing already gated on `_readiness-check?awaitPrerenderHtml=true`
// — which holds until *every* live, non-errored index row has HTML at its own
// generation — so a 200 without the marker is not simply "needs longer". Three
// things separate the remaining explanations, and the message carries all
// three:
//
//   - the poll census (count, elapsed, slowest single request, status
//     histogram), which says whether the budget was spent sampling or lost to
//     one slow response;
//   - which `data-test-*` markers the served document does carry, which
//     separates a bare shell (nothing rendered for this URL) from another
//     card's HTML (the routing rule or rewrite resolved elsewhere);
//   - the realm's own readiness at the moment of failure, which says whether
//     the realm stopped being ready after publish or was ready all along while
//     this one URL stayed stale.
//
// Returns the body that carried the marker, so a caller can assert against the
// server-rendered HTML it just gated on.
const DATA_TEST_MARKER_RE = /data-test-[a-z0-9-]+/g;

export async function waitForPublishedMarker(
  page: Page,
  url: string,
  marker: string,
  opts: { timeout?: number; publishedRealmURL?: string } = {},
): Promise<string> {
  let timeout = opts.timeout ?? 45_000;
  let lastStatus: number | undefined;
  let lastBodyMissingMarker = false;
  let lastError: string | undefined;
  let lastBody = '';
  let polls = 0;
  let slowestPollMs = 0;
  let statuses = new Map<string, number>();
  let started = Date.now();
  try {
    // `waitUntil` only ever returns a truthy result, so the `false` the
    // condition uses to mean "poll again" cannot reach here.
    return (await waitUntil(async () => {
      polls++;
      let pollStarted = Date.now();
      try {
        let response = await page.request.get(url, {
          headers: { Accept: 'text/html' },
        });
        lastStatus = response.status();
        lastError = undefined;
        let status = String(lastStatus);
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
        if (!response.ok()) {
          lastBodyMissingMarker = false;
          return false;
        }
        let text = await response.text();
        lastBody = text;
        lastBodyMissingMarker = !text.includes(marker);
        return lastBodyMissingMarker ? false : text;
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
        statuses.set('error', (statuses.get('error') ?? 0) + 1);
        return false;
      } finally {
        slowestPollMs = Math.max(slowestPollMs, Date.now() - pollStarted);
      }
    }, timeout)) as string;
  } catch {
    let detail = lastError
      ? `last request error: ${lastError}`
      : lastBodyMissingMarker
        ? `last response HTTP ${lastStatus} served without marker "${marker}" (realm reachable but still indexing or rendering other content)`
        : `last response HTTP ${lastStatus ?? 'none'} not OK (publish/index not ready)`;
    let observed = [
      `${polls} polls over ${Date.now() - started}ms`,
      `slowest poll ${slowestPollMs}ms`,
      `responses ${
        [...statuses].map(([status, n]) => `${status}x${n}`).join(' ') || 'none'
      }`,
    ];
    if (lastBodyMissingMarker) {
      let seen = [...new Set(lastBody.match(DATA_TEST_MARKER_RE) ?? [])];
      observed.push(
        `last body ${lastBody.length}B carrying ${
          seen.slice(0, 12).join(', ') || 'no data-test markers'
        }`,
      );
    }
    if (opts.publishedRealmURL) {
      observed.push(
        `realm readiness ${await probeRealmReadiness(
          page,
          opts.publishedRealmURL,
        )}`,
      );
    }
    throw new Error(
      `waitForPublishedMarker timed out after ${timeout}ms for ${url}; ${detail}; ${observed.join(
        '; ',
      )}`,
    );
  }
}

// How long to give the readiness probe below. Readiness spends one shared
// budget across its gates and answers not-ready only once that budget is gone,
// then spends a little more naming what held it — so a deadline under the sum
// of the two turns every genuinely-not-ready realm into an aborted request, and
// reports the one case this probe exists to name as a network fault. This sits
// above both. It is the cost of the failure path, not of a passing test.
const READINESS_PROBE_TIMEOUT_MS = 15_000;

// Index-only readiness: `awaitPrerenderHtml` would add its own, much longer
// wait on top of the shared budget, and this runs on a path that is already out
// of time. A 200 means the realm is still serving and the stale URL is the
// anomaly; a 503 means readiness itself regressed after publish, and
// `X-Boxel-Not-Ready` carries which gate refused — the poll loops discard the
// body, so that header is the only place the stage is readable.
async function probeRealmReadiness(
  page: Page,
  publishedRealmURL: string,
): Promise<string> {
  try {
    let response = await page.request.get(
      `${publishedRealmURL}_readiness-check`,
      {
        headers: { Accept: 'text/html' },
        timeout: READINESS_PROBE_TIMEOUT_MS,
      },
    );
    let stage = response.headers()['x-boxel-not-ready'];
    return `HTTP ${response.status()}${stage ? ` (${stage})` : ''}`;
  } catch (e) {
    return `unreachable (${e instanceof Error ? e.message : String(e)})`;
  }
}

async function waitForRealmToken(page: Page, realmURL: string): Promise<void> {
  await page.waitForFunction(
    (url) => {
      try {
        let session = JSON.parse(
          window.localStorage.getItem('boxel-session') ?? '{}',
        ) as Record<string, string | undefined>;
        return Boolean(session[url]);
      } catch {
        return false;
      }
    },
    realmURL,
    { timeout: 30000 },
  );
}

export async function postNewCard(
  page: Page,
  realmURL: string,
  cardData: any,
): Promise<string> {
  await waitForRealmToken(page, realmURL);
  const cardId = await page.evaluate(
    async ({ realmURL, cardData }) => {
      let token = JSON.parse(localStorage['boxel-session'])[realmURL];

      let newCardResponse = await fetch(`${realmURL}`, {
        headers: {
          accept: 'application/vnd.card+json',
          authorization: token,
        },
        body: JSON.stringify(cardData),
        method: 'POST',
        mode: 'cors',
        credentials: 'include',
      });

      let newCard = await newCardResponse.json();
      return newCard?.data?.id;
    },
    { realmURL, cardData },
  );

  return cardId;
}

export async function postCardSource(
  page: Page,
  realmURL: string,
  filePath: string,
  source: string,
): Promise<void> {
  await waitForRealmToken(page, realmURL);
  await page.evaluate(
    async ({ realmURL, filePath, source }) => {
      let token = JSON.parse(localStorage['boxel-session'])[realmURL];

      await fetch(`${realmURL}${filePath}`, {
        headers: {
          accept: 'application/vnd.card+source',
          authorization: token,
        },
        body: source,
        method: 'POST',
        mode: 'cors',
        credentials: 'include',
      });
    },
    { realmURL, filePath, source },
  );
}

export async function patchCardInstance(
  page: Page,
  realmURL: string,
  cardURL: string,
  cardData: any,
): Promise<void> {
  await waitForRealmToken(page, realmURL);
  await page.evaluate(
    async ({ realmURL, cardURL, cardData }) => {
      let token = JSON.parse(localStorage['boxel-session'])[realmURL];

      await fetch(cardURL, {
        headers: {
          accept: 'application/vnd.card+json',
          authorization: token,
        },
        body: JSON.stringify(cardData),
        method: 'PATCH',
        mode: 'cors',
        credentials: 'include',
      });
    },
    { realmURL, cardURL, cardData },
  );
}
