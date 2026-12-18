import { test, expect } from './fixtures.ts';
import type { Page } from '@playwright/test';
import { appURL } from '../support/isolated-realm-server.ts';
import {
  createRealm,
  createSubscribedUserAndLogin,
  enterWorkspace,
  postCardSource,
  postNewCard,
  waitForPublishedMarker,
} from '../helpers/index.ts';

let serverIndexUrl = new URL(appURL).origin;

// Longer than the report's own wait for indexing (10 s), so a slow pass gets
// several reports to settle in, and well inside the test's budget.
const PUBLISHABILITY_SETTLE_TIMEOUT_MS = 60_000;

interface PublishabilitySummary {
  status: number;
  warningTypes: string[];
  violationKinds: string[];
}

function describePublishability(summary: PublishabilitySummary) {
  return (
    `status=${summary.status}` +
    ` warningTypes=${summary.warningTypes.join(',') || 'none'}` +
    ` violations=${summary.violationKinds.join(',') || 'none'}`
  );
}

// The `_publishability` report waits for the caller's indexing only up to its
// read budget. Past it the report answers with the `index-pending` warning,
// and without the violations the pending pass would add. This asks until a
// report no longer says `index-pending`, and logs each answer, so a slow
// workspace shows up as a count of reports and the time they took.
async function waitForPublishabilityToSettle(page: Page, realmURL: string) {
  let startedAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    let summary = await page.evaluate(
      async (realmURL): Promise<PublishabilitySummary> => {
        let token = JSON.parse(localStorage['boxel-session'])[realmURL];
        let response = await fetch(`${realmURL}_publishability`, {
          headers: {
            accept: 'application/vnd.api+json',
            authorization: token,
          },
        });
        let body = await response.json().catch(() => null);
        let attributes = body?.data?.attributes;
        return {
          status: response.status,
          warningTypes: attributes?.warningTypes ?? [],
          violationKinds: (attributes?.violations ?? []).map(
            (violation: { kind: string }) => violation.kind,
          ),
        };
      },
      realmURL,
    );
    let elapsedMs = Date.now() - startedAt;
    console.log(
      `[publishability-settle] attempt=${attempt} elapsedMs=${elapsedMs} ${describePublishability(summary)}`,
    );
    if (
      summary.status === 200 &&
      !summary.warningTypes.includes('index-pending')
    ) {
      return;
    }
    if (elapsedMs >= PUBLISHABILITY_SETTLE_TIMEOUT_MS) {
      throw new Error(
        `${realmURL} was still indexing after ${elapsedMs} ms; the last publishability report had ${describePublishability(summary)}`,
      );
    }
    await page.waitForTimeout(1_000);
  }
}

// Logs every publishability report the page receives, with the time since the
// call, so a failure shows what the dialog was answered and when.
function logPublishabilityResponses(page: Page) {
  let startedAt = Date.now();
  page.on('response', async (response) => {
    if (!new URL(response.url()).pathname.endsWith('/_publishability')) {
      return;
    }
    let body = await response.json().catch(() => null);
    let attributes = body?.data?.attributes;
    console.log(
      `[publishability-dialog] sinceMs=${Date.now() - startedAt} ${describePublishability(
        {
          status: response.status(),
          warningTypes: attributes?.warningTypes ?? [],
          violationKinds: (attributes?.violations ?? []).map(
            (violation: { kind: string }) => violation.kind,
          ),
        },
      )}`,
    );
  });
}

test.describe('Publish realm', () => {
  let user: { username: string; password: string; credentials: any };

  async function openPublishRealmModal(page: Page) {
    user = await createSubscribedUserAndLogin(
      page,
      'publish-realm',
      serverIndexUrl,
    );

    await createRealm(page, 'new-workspace', '1New Workspace');
    await enterWorkspace(page, '1New Workspace');

    await page.locator('[data-test-submode-switcher] button').click();
    await page.locator('[data-test-boxel-menu-item-text="Host"]').click();

    await page.locator('[data-test-publish-realm-button]').click();
  }

  async function publishDefaultRealm(page: Page) {
    await openPublishRealmModal(page);
    await page.locator('[data-test-default-domain-checkbox]').click();
    await page.locator('[data-test-publish-button]').click();

    await page.waitForSelector('[data-test-unpublish-button]');
    await expect(
      page.locator(
        '[data-test-publish-realm-modal] [data-test-open-boxel-space-button]',
      ),
    ).toBeVisible();
  }

  test('it can publish a realm to a subdirectory', async ({ page }) => {
    await publishDefaultRealm(page);

    let newTabPromise = page.waitForEvent('popup');

    await page
      .locator(
        '[data-test-publish-realm-modal] [data-test-open-boxel-space-button]',
      )
      .click();

    let newTab = await newTabPromise;
    await newTab.waitForLoadState();

    await expect(newTab).toHaveURL(
      `https://${user.username}.localhost:4205/new-workspace/`,
    );
    await expect(
      newTab.locator(
        `[data-test-card="https://${user.username}.localhost:4205/new-workspace/index"]`,
      ),
    ).toBeVisible();
    await newTab.close();
    await page.bringToFront();
  });

  test('it can publish an unlisted link', async ({ page }) => {
    await openPublishRealmModal(page);

    await page.waitForSelector('[data-test-unlisted-link-url]');
    let publishedURL = (
      await page.locator('[data-test-unlisted-link-url]').innerText()
    ).replace(/\s+/g, '');

    // The unlisted link is the user's own space subdomain with a random path.
    expect(publishedURL).toMatch(
      new RegExp(`^https://${user.username}\\.localhost:4205/[a-z0-9]+/$`),
    );

    await page.locator('[data-test-unlisted-link-checkbox]').click();
    await page.locator('[data-test-publish-button]').click();
    await page.waitForSelector(
      '[data-test-publish-realm-modal] [data-test-open-unlisted-link-button]',
    );

    let newTabPromise = page.waitForEvent('popup');
    await page
      .locator(
        '[data-test-publish-realm-modal] [data-test-open-unlisted-link-button]',
      )
      .click();

    let newTab = await newTabPromise;
    await newTab.waitForLoadState();

    await expect(newTab).toHaveURL(publishedURL);
    await expect(
      newTab.locator(`[data-test-card="${publishedURL}index"]`),
    ).toBeVisible();
    await newTab.close();
    await page.bringToFront();
  });

  test('it validates, claims, and publishes to a custom subdomain', async ({
    page,
  }) => {
    await openPublishRealmModal(page);

    // Use a unique subdomain per attempt. The claim persists on the
    // realm-server, and a partial first attempt leaves a fixed name already
    // taken, so every Playwright retry in the same run would then fail the
    // "no error message" assertion on re-claim. A fresh name each attempt
    // keeps retries isolated (CS-12428). The extra hyphens keep it clear of
    // the single-hyphen reserved patterns, and it stays well under 63 chars.
    let subdomain = `acceptable-subdomain-${Date.now().toString(36)}${Math.random()
      .toString(36)
      .slice(2, 6)}`;

    await page.locator('[data-test-custom-subdomain-setup-button]').click();

    let customSubdomainInput = page.locator(
      '[data-test-custom-subdomain-input]',
    );
    let claimButton = page.locator('[data-test-claim-custom-subdomain-button]');
    let customSubdomainField = customSubdomainInput.locator('input');

    await customSubdomainField.fill('xn--punycodetest');
    await claimButton.click();

    await expect(
      page.locator('[data-test-boxel-input-group-error-message]'),
    ).toHaveText('Punycode domains are not allowed for security reasons');

    await customSubdomainField.fill(subdomain);
    await claimButton.click();

    await expect(
      page.locator('[data-test-boxel-input-group-error-message]'),
    ).toHaveCount(0);

    await expect(
      page.locator('[data-test-custom-subdomain-input]'),
    ).toHaveCount(0);

    await expect(
      page.locator('[data-test-custom-subdomain-checkbox]'),
    ).toBeChecked();
    await page.locator('[data-test-publish-button]').click();

    // Wait for the publish to finish as its own step, before arming the popup
    // listener. Publishing a brand-new realm runs a from-scratch index plus a
    // prerender pass server-side, and this control only renders once the
    // claimed domain reports published. Waiting explicitly means a stalled
    // publish fails on the wait — naming the stage that stalled — instead of
    // reporting a popup that never arrived alongside a click that was still
    // waiting for its target.
    let openPublishedSiteButton = page.locator(
      '[data-test-publish-realm-modal] [data-test-open-custom-subdomain-button]',
    );
    await openPublishedSiteButton.waitFor({ state: 'visible' });

    let newTabPromise = page.waitForEvent('popup');

    await openPublishedSiteButton.click();

    let newTab = await newTabPromise;
    await newTab.waitForLoadState();

    await expect(newTab).toHaveURL(`https://${subdomain}.localhost:4205/`);
    await expect(
      newTab.locator(
        `[data-test-card="https://${subdomain}.localhost:4205/index"]`,
      ),
    ).toBeVisible();
    await newTab.close();
    await page.bringToFront();
  });

  test('it warns when private dependencies would cause host mode errors', async ({
    page,
  }) => {
    user = await createSubscribedUserAndLogin(
      page,
      'publish-realm',
      serverIndexUrl,
    );

    let serverURL = new URL(serverIndexUrl);
    let publishedRealmBase = `${serverURL.protocol}//${serverURL.host}/${user.username}`;

    let defaultRealmURL = `${publishedRealmBase}/new-workspace/`;
    let privateRealmURL = `${publishedRealmBase}/secret-realm/`;

    await createRealm(page, 'new-workspace', '1New Workspace');
    await createRealm(page, 'secret-realm', 'Secret Realm');

    await postCardSource(
      page,
      privateRealmURL,
      'secret-card.gts',
      `
        import { CardDef, field, contains } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class SecretCard extends CardDef {
          @field name = contains(StringField);
        }
      `,
    );

    await postNewCard(page, privateRealmURL, {
      data: {
        attributes: {
          name: 'Private Info',
        },
        meta: {
          adoptsFrom: {
            module: './secret-card',
            name: 'SecretCard',
          },
        },
      },
    });

    await postCardSource(
      page,
      defaultRealmURL,
      'dependent-card.gts',
      `
        import { CardDef, field, contains, linksTo } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { SecretCard } from "${privateRealmURL}secret-card";

        export class DependentCard extends CardDef {
          @field label = contains(StringField);
          @field secret = linksTo(() => SecretCard);
        }
      `,
    );

    await postCardSource(
      page,
      defaultRealmURL,
      'index.json',
      JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: {
              label: 'Leaky Card',
            },
            meta: {
              adoptsFrom: {
                module: './dependent-card',
                name: 'DependentCard',
              },
            },
          },
        },
        null,
        2,
      ),
    );
    let dependentCardURL = `${defaultRealmURL}index.json`;

    // The dialog shows the report it is given, and a report answered while the
    // writes above are still indexing lists no violation for them.
    await waitForPublishabilityToSettle(page, defaultRealmURL);
    logPublishabilityResponses(page);

    await enterWorkspace(page, '1New Workspace');
    await page.locator('[data-test-submode-switcher] button').click();
    await page.locator('[data-test-boxel-menu-item-text="Host"]').click();
    await page.locator('[data-test-publish-realm-button]').click();

    await expect(
      page.locator('[data-test-private-dependency-warning]'),
    ).toBeVisible();

    await expect(
      page.locator(
        `[data-test-private-dependency-resource="${dependentCardURL}"]`,
      ),
    ).toBeVisible();

    await expect(
      page.locator(`[data-test-private-dependency-realm="${privateRealmURL}"]`),
    ).toBeVisible();
  });

  test('republishing reflects updated source content on the published URL (CS-11043)', async ({
    page,
    request,
  }) => {
    // A publish becomes visible on the published URL only once the published
    // realm has re-indexed and re-rendered its HTML. That pipeline runs
    // behind the POST's 202 and shares workers with every other realm on the
    // shard, so it is routinely a minute wide. This test drives two complete
    // publish cycles, so its budget is the workspace setup plus two of those
    // waits — and each wait is bounded on its own, so an overrun fails inside
    // the leg that overran (naming what the published URL was serving)
    // instead of the enclosing deadline cutting an assertion short and
    // reporting the assertion's stale value as the defect.
    const PUBLISH_READY_TIMEOUT = 90_000;
    const SETUP_BUDGET = 60_000;
    // Held back from each wait's budget for the tab assertions that follow it.
    const TAB_ASSERTION_RESERVE = 30_000;
    // Also held back, for the two requests the timeout path makes before it
    // throws. Both are bounded to half of it, so together they cannot outlive
    // the test and swallow the message they exist to produce.
    const DIAGNOSTIC_BUDGET = 10_000;
    test.setTimeout(SETUP_BUDGET + 2 * PUBLISH_READY_TIMEOUT);
    let testStartedAt = Date.now();
    // The regression net: a republish can report success server-side while
    // the published URL keeps serving the previous publish's rendered HTML.
    // Every other publish-realm test does exactly one publish, so only this
    // one covers the second cycle — publish, change the source, publish
    // again, and require the published URL to show the new content and not
    // the old.

    user = await createSubscribedUserAndLogin(
      page,
      'publish-realm',
      serverIndexUrl,
    );

    let serverURL = new URL(serverIndexUrl);
    let defaultRealmURL = `${serverURL.protocol}//${serverURL.host}/${user.username}/new-workspace/`;
    let publishedRealmURL = `${serverURL.protocol}//${user.username}.${serverURL.host}/new-workspace/`;

    // Gate on the served HTML over plain HTTP rather than by reloading a
    // browser tab: a reload re-boots the whole host app in a fresh document,
    // which competes for CPU with the very prerender being waited on and
    // stretches one poll iteration into tens of seconds.
    //
    // A timeout here has two very different causes, so report the evidence
    // that separates them. `_readiness-check?awaitPrerenderHtml=true` answers
    // 200 only once the published realm is both indexed and rendered, so a
    // 503 alongside missing content means the publish pipeline is still
    // running (contention, or this budget is too small), while a 200
    // alongside the previous sentinel means the pipeline finished and the
    // published URL is serving stale HTML — the defect this test exists to
    // catch. Elapsed time is logged on success too, so a failure shows
    // whether one leg was slow or the whole shard was.
    async function waitForPublishedSentinel(
      sentinel: string,
      previousSentinel?: string,
    ) {
      let startedAt = Date.now();
      // Never ask for more than the test has left. Whichever deadline is
      // nearer, this wait has to be the one that fires: its message names
      // what the published URL was serving, where the enclosing test
      // deadline reports only whichever assertion it happened to interrupt.
      // The floor keeps at least one poll — and so the diagnostic below —
      // reachable even when nothing is left.
      let budget = Math.max(
        1_000,
        Math.min(
          PUBLISH_READY_TIMEOUT,
          test.info().timeout -
            (startedAt - testStartedAt) -
            TAB_ASSERTION_RESERVE -
            DIAGNOSTIC_BUDGET,
        ),
      );
      try {
        // No readiness probe from inside the gate here: the `catch` below
        // already probes readiness under the stronger `awaitPrerenderHtml`
        // gate and names which sentinel is being served, and a second probe
        // would both spend budget this test holds back for that path and
        // report a second verdict that can disagree with it.
        await waitForPublishedMarker(page, publishedRealmURL, sentinel, {
          timeout: budget,
        });
      } catch (e) {
        let body = await page.request
          .get(publishedRealmURL, {
            headers: { Accept: 'text/html' },
            timeout: DIAGNOSTIC_BUDGET / 2,
          })
          .then((r) => r.text())
          .catch(() => '');
        let serving = !body
          ? 'nothing readable'
          : previousSentinel && body.includes(previousSentinel)
            ? `the previous sentinel "${previousSentinel}"`
            : 'a body carrying neither sentinel';
        let readiness = await page.request
          .get(`${publishedRealmURL}_readiness-check?awaitPrerenderHtml=true`, {
            headers: { Accept: 'text/html' },
            timeout: DIAGNOSTIC_BUDGET / 2,
          })
          .then((r) => `HTTP ${r.status()}`)
          .catch((readinessError) => `unreachable (${readinessError.message})`);
        throw new Error(
          `${(e as Error).message}\npublished URL is serving ${serving} ` +
            `after ${Date.now() - startedAt}ms; indexed+rendered readiness ` +
            `reports ${readiness}`,
        );
      }
      console.log(
        `[publish-realm republish] "${sentinel}" live on ${publishedRealmURL} after ${
          Date.now() - startedAt
        }ms`,
      );
    }

    await createRealm(page, 'new-workspace', '1New Workspace');

    // Define a card type whose isolated template renders a single
    // sentinel string we can grep for in the published HTML.
    await postCardSource(
      page,
      defaultRealmURL,
      'sentinel-card.gts',
      `
        import { CardDef, Component, field, contains } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";

        export class SentinelCard extends CardDef {
          @field value = contains(StringField);

          static isolated = class extends Component<typeof this> {
            <template>
              <div data-test-sentinel-output>{{@model.value}}</div>
            </template>
          };
        }
      `,
    );

    // Initial index.json: an instance of SentinelCard carrying the
    // sentinel that we expect the first publish to render.
    let initialSentinel = `sentinel-initial-${Date.now()}`;
    await postCardSource(
      page,
      defaultRealmURL,
      'index.json',
      JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: { value: initialSentinel },
            meta: {
              adoptsFrom: { module: './sentinel-card', name: 'SentinelCard' },
            },
          },
        },
        null,
        2,
      ),
    );

    // Open the publish modal and do the first publish.
    await enterWorkspace(page, '1New Workspace');
    await page.locator('[data-test-submode-switcher] button').click();
    await page.locator('[data-test-boxel-menu-item-text="Host"]').click();
    await page.locator('[data-test-publish-realm-button]').click();
    await page.locator('[data-test-default-domain-checkbox]').click();
    await page.locator('[data-test-publish-button]').click();
    await page.waitForSelector('[data-test-unpublish-button]');

    // Wait for the first publish to reach the published URL, then open it in
    // a tab that is already warm and verify the initial sentinel renders.
    await waitForPublishedSentinel(initialSentinel);

    let firstTabPromise = page.waitForEvent('popup');
    await page
      .locator(
        '[data-test-publish-realm-modal] [data-test-open-boxel-space-button]',
      )
      .click();
    let firstTab = await firstTabPromise;
    await firstTab.waitForLoadState();
    await expect(firstTab.locator('[data-test-sentinel-output]')).toHaveText(
      initialSentinel,
    );
    await firstTab.close();
    await page.bringToFront();

    // Close the modal so we can re-open it cleanly for the second publish.
    await page.locator('[data-test-close-modal]').click();

    // Change the index card's sentinel value. This is the "user edits
    // their realm between publishes" step.
    let updatedSentinel = `sentinel-updated-${Date.now()}`;
    await postCardSource(
      page,
      defaultRealmURL,
      'index.json',
      JSON.stringify(
        {
          data: {
            type: 'card',
            attributes: { value: updatedSentinel },
            meta: {
              adoptsFrom: { module: './sentinel-card', name: 'SentinelCard' },
            },
          },
        },
        null,
        2,
      ),
    );

    // Guard against the failure mode where `postCardSource` silently
    // returns non-ok and the source still has the initial bytes —
    // without this, the test below would fail with a misleading
    // "expected updated, received initial" sentinel assertion and the
    // root cause (a failed write) would be invisible. Read the source
    // back via the realm-server's source-MIME endpoint and assert the
    // new sentinel landed before continuing to the publish step.
    let sourceAuthToken = await page.evaluate(
      (realmURL) =>
        JSON.parse(window.localStorage['boxel-session'])[realmURL] as string,
      defaultRealmURL,
    );
    let sourceCheck = await request.get(`${defaultRealmURL}index.json`, {
      headers: {
        accept: 'application/vnd.card+source',
        authorization: sourceAuthToken,
      },
    });
    expect(
      (await sourceCheck.text()).includes(updatedSentinel),
      'source index.json should contain the updated sentinel after postCardSource',
    ).toBeTruthy();

    // Re-open the publish modal and re-trigger publish. The
    // default-domain checkbox can lose its selection on modal close,
    // so check its state and click only when needed — otherwise the
    // publish button is disabled (`!hasSelectedPublishedRealmURLs`)
    // and the click silently no-ops.
    await page.locator('[data-test-publish-realm-button]').click();
    let domainCheckbox = page.locator('[data-test-default-domain-checkbox]');
    if (!(await domainCheckbox.isChecked())) {
      await domainCheckbox.click();
    }
    let publishButton = page.locator('[data-test-publish-button]');

    // Set up the network wait BEFORE clicking so the POST cannot be missed.
    // The handler enqueues the re-index and answers 202 straight away, so
    // this only confirms the click reached the server — the published URL is
    // what proves the republish landed. Caught so a transient hiccup
    // downgrades to null and the published-URL wait below reports the
    // failure, rather than this masking it with a response-event timeout.
    let publishResponsePromise = page
      .waitForResponse(
        (r) =>
          r.url().endsWith('/_publish-realm') &&
          r.request().method() === 'POST',
        { timeout: PUBLISH_READY_TIMEOUT },
      )
      .catch(() => null);
    await publishButton.click();
    let publishResponse = await publishResponsePromise;
    if (publishResponse) {
      expect(
        publishResponse.status(),
        'second publish should be accepted',
      ).toBeLessThan(300);
    } else {
      console.log(
        '[publish-realm republish] no POST /_publish-realm observed for the second publish',
      );
    }

    // The load-bearing check: the published URL has to serve the updated
    // sentinel, and the page rendered from it must show that value and not
    // the initial one.
    await waitForPublishedSentinel(updatedSentinel, initialSentinel);

    let secondTabPromise = page.waitForEvent('popup');
    await page
      .locator(
        '[data-test-publish-realm-modal] [data-test-open-boxel-space-button]',
      )
      .click();
    let secondTab = await secondTabPromise;
    await secondTab.waitForLoadState();
    await expect(secondTab.locator('[data-test-sentinel-output]')).toHaveText(
      updatedSentinel,
    );
    await expect(secondTab.locator('body')).not.toContainText(initialSentinel);
    await secondTab.close();
    await page.bringToFront();
  });

  test('open site popover opens with shift-click', async ({ page }) => {
    await publishDefaultRealm(page);

    let newTabPromise = page.waitForEvent('popup');

    await page.locator('[data-test-close-modal]').click();
    await page.locator('[data-test-open-site-button]').click();

    let newTab = await newTabPromise;
    await newTab.waitForLoadState();

    await expect(newTab).toHaveURL(
      `https://${user.username}.localhost:4205/new-workspace/`,
    );
    await newTab.close();
    await page.bringToFront();

    await expect(page.locator('[data-test-open-site-popover]')).toHaveCount(0);

    let popupPromise = page
      .waitForEvent('popup', { timeout: 1_000 })
      .catch(() => null);

    await page.locator('[data-test-open-site-button]').click({
      modifiers: ['Shift'],
    });

    let popup = await popupPromise;
    expect(popup).toBeNull();

    await expect(page.locator('[data-test-open-site-popover]')).toBeVisible();

    newTabPromise = page.waitForEvent('popup');

    await page
      .locator('[data-test-open-site-popover] [data-test-open-site-button]')
      .click();

    newTab = await newTabPromise;
    await newTab.waitForLoadState();

    await expect(newTab).toHaveURL(
      `https://${user.username}.localhost:4205/new-workspace/`,
    );
    await newTab.close();
    await page.bringToFront();
  });
});
