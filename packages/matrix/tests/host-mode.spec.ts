import { expect, test } from './fixtures.ts';
import {
  signInOnSecureOrigin,
  createRealm,
  createSubscribedUserAndLogin,
  logout,
  postCardSource,
  waitForPublishedMarker,
  waitUntil,
  withTracedContext,
} from '../helpers/index.ts';
import { appURL } from '../support/isolated-realm-server.ts';
import { randomUUID } from 'crypto';
import type { Page } from '@playwright/test';

interface PublishedHostModeRealm {
  username: string;
  password: string;
  realmURL: string;
  publishedRealmURL: string;
  publishedCardURL: string;
  publishedWhitePaperCardURL: string;
  publishedMyCardURL: string;
  connectRouteURL: string;
}

// POST /_publish-realm using the source realm's session token. Returns once
// the server accepts the request; the published realm finishes re-indexing
// asynchronously, so callers must poll the published URL before navigating.
async function publishRealm(
  page: Page,
  realmURL: string,
  publishedRealmURL: string,
) {
  await page.evaluate(
    async ({ realmURL, publishedRealmURL }) => {
      let sessions = JSON.parse(
        window.localStorage.getItem('boxel-session') ?? '{}',
      );
      let token = sessions[realmURL];
      if (!token) {
        throw new Error(`No session token found for ${realmURL}`);
      }

      let response = await fetch('https://localhost:4205/_publish-realm', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: token,
        },
        body: JSON.stringify({
          sourceRealmURL: realmURL,
          publishedRealmURL,
        }),
      });

      if (!response.ok) {
        throw new Error(await response.text());
      }
    },
    { realmURL, publishedRealmURL },
  );

  // Publishing is 202/async. A published realm's rendered HTML is its
  // deliverable, so wait until its readiness check reports both indexed AND
  // rendered — `awaitPrerenderHtml` holds the readiness response until the
  // prerendered HTML is live, not just the index (readiness returns 503 while
  // it isn't). Poll until 200 rather than polling the served URL and racing
  // the HTML job.
  let readinessURL = `${publishedRealmURL}_readiness-check?awaitPrerenderHtml=true`;
  let lastStatus: number | undefined;
  try {
    await waitUntil(async () => {
      let readiness = await page.request.get(readinessURL, {
        headers: { Accept: 'text/html' },
        timeout: 120_000,
      });
      lastStatus = readiness.status();
      return readiness.ok();
    }, 120_000);
  } catch {
    throw new Error(
      `published realm did not become ready (indexed + rendered): last HTTP ${
        lastStatus ?? 'none'
      } for ${readinessURL}`,
    );
  }
}

// Create a fresh source realm, seed it with the host-mode fixture cards, and
// publish it. Leaves the page logged out. The `page` must already have realm
// redirects registered — the per-test `page` fixture and `withTracedContext`
// both do this.
//
// `options.routingRulePath` seeds a `realm.json` host routing rule (mapping
// that path to the white-paper card) BEFORE the single publish — so routing
// tests don't have to publish, rewrite realm.json, and re-publish. Each
// `_publish-realm` POST is the heaviest, contention-prone step in the suite,
// so collapsing two publishes into one is what keeps the routing tests from
// timing out on a first-attempt publish under shard load.
//
// `options.routingRuleTarget` overrides the rule's `instance` link (default
// `./white-paper`). Point it at a card that is never created to exercise a
// dangling routing target.
async function createAndPublishHostModeRealm(
  page: Page,
  options: { routingRulePath?: string; routingRuleTarget?: string } = {},
): Promise<PublishedHostModeRealm> {
  const serverIndexUrl = new URL(appURL).origin;
  const { username, password } = await createSubscribedUserAndLogin(
    page,
    'host-mode',
    serverIndexUrl,
  );

  const realmName = `host-mode-${randomUUID()}`;

  await createRealm(page, realmName);
  const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;

  await page.goto(realmURL, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-test-stack-item-content]').first().waitFor();

  await postCardSource(
    page,
    realmURL,
    'host-mode-isolated-card.gts',
    `
      import { CardDef, Component } from '@cardstack/base/card-api';

      export class HostModeIsolatedCard extends CardDef {
        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <p data-test-host-mode-isolated>Host mode isolated</p>
          </template>
        };
      }
    `,
  );

  await postCardSource(
    page,
    realmURL,
    'white-paper-card.gts',
    `
      import { CardDef, Component } from '@cardstack/base/card-api';

      export class WhitePaperCard extends CardDef {
        static prefersWideFormat = true;

        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <article class='white-paper' data-test-white-paper>
              <section class='page-block'>Page 1</section>
              <section class='page-block'>Page 2</section>
              <section class='page-block'>Page 3</section>
            </article>
            <style scoped>
              .white-paper {
                padding: 0;
                margin: 0;
                font-family: serif;
              }

              .page-block {
                height: 9.5in;
                padding: 0.75in;
                box-sizing: border-box;
              }

              @media print {
                .page-block {
                  break-after: page;
                  page-break-after: always;
                }

                .page-block:last-child {
                  break-after: auto;
                  page-break-after: auto;
                }
              }
            </style>
          </template>
        };
      }
    `,
  );

  await postCardSource(
    page,
    realmURL,
    'index.json',
    JSON.stringify({
      data: {
        type: 'card',
        attributes: {},
        meta: {
          adoptsFrom: {
            module: './host-mode-isolated-card.gts',
            name: 'HostModeIsolatedCard',
          },
        },
      },
    }),
  );

  await postCardSource(
    page,
    realmURL,
    'white-paper.json',
    JSON.stringify({
      data: {
        type: 'card',
        attributes: {},
        meta: {
          adoptsFrom: {
            module: './white-paper-card.gts',
            name: 'WhitePaperCard',
          },
        },
      },
    }),
  );

  await postCardSource(
    page,
    realmURL,
    'card-with-head-title.gts',
    `
      import { CardDef, Component } from '@cardstack/base/card-api';

      export class CardWithHeadTitle extends CardDef {
        static displayName = 'Card With Head Title';

        static head = class Head extends Component<typeof this> {
          <template>
            {{! template-lint-disable no-forbidden-elements }}
            <title>My Custom Title From Head Template</title>
            <meta name='description' content='A card with a custom title' />
          </template>
        };

        static isolated = class Isolated extends Component<typeof this> {
          <template>
            <p data-test-card-with-head-title>Card content</p>
          </template>
        };
      }
    `,
  );

  await postCardSource(
    page,
    realmURL,
    'my-card.json',
    JSON.stringify({
      data: {
        type: 'card',
        attributes: {},
        meta: {
          adoptsFrom: {
            module: './card-with-head-title.gts',
            name: 'CardWithHeadTitle',
          },
        },
      },
    }),
  );

  if (options.routingRulePath) {
    // Overwrite the auto-generated realm.json with a host routing rule that
    // maps the given path to the white-paper card posted above. Seeding it
    // here means the rule is present at the initial publish, so the routing
    // tests need only one publish instead of publish-then-republish.
    await postCardSource(
      page,
      realmURL,
      'realm.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {
            cardInfo: { name: `Routed Realm ${randomUUID()}` },
            hostRoutingRules: [{ path: options.routingRulePath }],
          },
          relationships: {
            'hostRoutingRules.0.instance': {
              links: { self: options.routingRuleTarget ?? './white-paper' },
            },
          },
          meta: {
            adoptsFrom: {
              module: '@cardstack/base/realm-config',
              name: 'RealmConfig',
            },
          },
        },
      }),
    );
  }

  await page.reload();
  await page.locator('[data-test-host-mode-isolated]').waitFor();

  const publishedRealmURL = `https://published.localhost:4205/${username}/${realmName}/`;

  await publishRealm(page, realmURL, publishedRealmURL);

  await logout(page);

  return {
    username,
    password,
    realmURL,
    publishedRealmURL,
    publishedCardURL: `${publishedRealmURL}index.json`,
    publishedWhitePaperCardURL: `${publishedRealmURL}white-paper.json`,
    publishedMyCardURL: `${publishedRealmURL}my-card.json`,
    connectRouteURL: `https://localhost:4205/connect/${encodeURIComponent(
      publishedRealmURL,
    )}`,
  };
}

// Read-only tests share a single published realm created once per worker.
// Publishing fans out a full reindex + prerender; doing it once instead of in
// a per-test `beforeEach` removes the prerender storm that drove the flake.
test.describe('Host mode', () => {
  let realm: PublishedHostModeRealm;

  test.beforeAll(async ({ browser }) => {
    // This shared setup does the work of several tests' setup, and a failure
    // here fails the whole read-only group — so give it a longer budget and
    // retry with a fresh context. Retrying in-hook (rather than leaning on
    // Playwright's hook retry) avoids the failure mode where the hand-rolled
    // context wedges and every subsequent retry times out closing it.
    test.setTimeout(180_000);
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      // `beforeAll` only has access to worker-scoped fixtures, so the context is
      // built by hand. Publishing is server-side state that outlives it, so it
      // closes once setup is done. Each attempt traces separately — the trace of
      // the attempt that failed is what explains why setup never took.
      try {
        realm = await withTracedContext(
          browser,
          `host-mode-setup-attempt-${attempt}`,
          (page) => createAndPublishHostModeRealm(page),
        );
        return;
      } catch (e) {
        lastError = e;
        console.log(
          `[host-mode beforeAll] setup attempt ${attempt}/3 failed: ${
            (e as Error)?.message
          }`,
        );
      }
    }
    throw lastError;
  });

  test('published card response includes isolated template markup', async ({
    page,
  }) => {
    // The same readiness gate the rest of the suite uses, rather than a poll
    // written out here: a hand-rolled one reports a bare "Timeout waiting for
    // condition", which says nothing about whether the realm was erroring,
    // serving a shell, or serving another card.
    let html = await waitForPublishedMarker(
      page,
      realm.publishedCardURL,
      'data-test-host-mode-isolated',
      { publishedRealmURL: realm.publishedRealmURL },
    );

    // The gate matched on the marker attribute, so assert on what it did not
    // decide: the isolated template's own content reached the served HTML,
    // rather than an element carrying the marker and nothing inside it.
    expect(html).toContain('Host mode isolated');

    await page.goto(realm.publishedCardURL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-test-host-mode-isolated]')).toBeVisible();
    await expect(page.locator('body.boxel-ready')).toBeAttached();
  });

  test('printed isolated card produces a stable page count', async ({
    page,
  }) => {
    // Warm up so we only navigate once the published card is render-ready;
    // navigating cold is what previously timed out under load.
    let warmupStart = Date.now();
    await waitForPublishedMarker(
      page,
      realm.publishedWhitePaperCardURL,
      'data-test-white-paper',
      { publishedRealmURL: realm.publishedRealmURL },
    );
    // Diagnostic: if this test ever times out again, the warm-up timing
    // tells us whether the prerender was the slow part (long warm-up) or
    // the navigation itself stalled (short warm-up, then goto hangs).
    console.log(
      `[host-mode print] warm-up ready after ${Date.now() - warmupStart}ms`,
    );

    let gotoStart = Date.now();
    await page.goto(realm.publishedWhitePaperCardURL, {
      waitUntil: 'domcontentloaded',
    });
    console.log(
      `[host-mode print] page.goto resolved after ${Date.now() - gotoStart}ms`,
    );
    await page.locator('[data-test-white-paper]').waitFor();
    await page.locator('[data-test-host-mode-card-loaded]').waitFor();
    await page.emulateMedia({ media: 'print' });
    let pdf = await page.pdf({ format: 'Letter', printBackground: true });
    let pageCount =
      pdf.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length ?? 0;

    expect(pageCount).toBe(3);
  });

  test.skip('card in a published realm renders in host mode with a connect button', async ({
    page,
  }) => {
    await page.goto(realm.publishedCardURL, { waitUntil: 'domcontentloaded' });

    await expect(
      page.locator(`[data-test-card="${realm.publishedRealmURL}index"]`),
    ).toBeVisible();

    let connectIframe = page.frameLocator('iframe');
    await expect(connectIframe.locator('[data-test-connect]')).toBeVisible();
  });

  test.skip('clicking connect button logs in on main site and redirects back to host mode', async ({
    page,
  }) => {
    await page.goto(realm.publishedCardURL, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('iframe')).toBeVisible();

    let connectIframe = page.frameLocator('iframe');
    await connectIframe.locator('[data-test-connect]').click();

    await signInOnSecureOrigin(page, realm.username, realm.password);

    await expect(page).toHaveURL(realm.publishedCardURL);

    await expect(page.locator('iframe')).toBeVisible();
    connectIframe = page.frameLocator('iframe');
    await expect(
      connectIframe.locator(
        `[data-test-profile-icon-userid="@${realm.username}:localhost"]`,
      ),
    ).toBeVisible();
  });

  test('visiting connect route with known origin includes a matching frame-ancestors CSP', async ({
    page,
  }) => {
    let response = await page.goto(realm.connectRouteURL, {
      waitUntil: 'domcontentloaded',
    });

    expect(response?.headers()['content-security-policy']).toBe(
      `frame-ancestors ${realm.publishedRealmURL}`,
    );
  });

  test('visiting connect route with origin not in realm_registry returns 404', async ({
    page,
  }) => {
    let response = await page.goto(
      'https://localhost:4205/connect/http%3A%2F%2Fexample.com',
      { waitUntil: 'domcontentloaded' },
    );

    expect(response?.status()).toBe(404);
    expect(await page.textContent('body')).toContain(
      'No published realm found for origin http://example.com',
    );
  });

  test('page title comes from head format template', async ({ page }) => {
    // Warm up before the cold navigation (see `waitForPublishedMarker`).
    await waitForPublishedMarker(
      page,
      realm.publishedMyCardURL,
      'data-test-card-with-head-title',
      { publishedRealmURL: realm.publishedRealmURL },
    );

    await page.goto(realm.publishedMyCardURL, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('[data-test-card-with-head-title]').waitFor();

    // Wait for the head template to be injected
    await waitUntil(async () => {
      const title = await page.title();
      return title === 'My Custom Title From Head Template';
    });

    const pageTitle = await page.title();
    expect(pageTitle).toBe('My Custom Title From Head Template');
  });
});

// Each test gets its own realm, published once with the routing rule already
// seeded into realm.json (see `createAndPublishHostModeRealm`) — no
// rewrite-and-republish, which is what made these the suite's heaviest,
// flakiest tests.
test.describe('Host mode routing rules', () => {
  // Each test here publishes a realm and then waits for its server-rendered
  // HTML, and every step of that carries a deadline of its own. Those deadlines
  // are the useful ones: each says which specific thing did not happen, where
  // the enclosing test timeout can only say that time ran out. They report only
  // if they expire first, so this budget is sized to sit above them — the suite
  // default of 60s sits below, which is why a failure here has been a bare
  // timeout carrying nothing.
  //
  // The costs it has to clear, largest first: publish readiness polls
  // `_readiness-check?awaitPrerenderHtml=true` for 120s; each marker wait is
  // 45s and the trailing-slash test performs two; the closing `toBeVisible`
  // runs at the 15s expect timeout.
  //
  // Deliberately a ceiling with headroom rather than a sum, because no exact
  // worst case exists to add up. `waitUntil` checks its deadline only between
  // attempts, so any poll can overshoot by one whole in-flight request — a
  // readiness request can hold up to `READINESS_REQUEST_BUDGET_MS` before
  // answering. And realm creation's
  // navigations and `locator.waitFor()` calls have no deadline at all: the
  // config sets neither `actionTimeout` nor `navigationTimeout`, so this budget
  // is the only thing bounding them.
  //
  // These pass in well under a minute against a healthy stack. If this starts
  // firing, the answer is to give those waits real per-attempt deadlines so a
  // worst case can be computed — not to raise this number again.
  test.describe.configure({ timeout: 300_000 });

  // CS-10054 + CS-10055: routing rules in the realm config card resolve a
  // bare path (no .json extension) to a target card and render it in host
  // mode. This test fails until the host-mode request handler reads the
  // routing map from the indexed RealmConfig card and applies it.
  test('routing rule resolves a bare path to its target card', async ({
    page,
  }) => {
    let realm = await createAndPublishHostModeRealm(page, {
      routingRulePath: '/whitepaper',
    });

    // Poll the bare URL until the server-rendered HTML contains the target
    // card's marker — that confirms the routing rule is indexed in the
    // published realm AND the server cardURL rewrite is applying it.
    let routedURL = `${realm.publishedRealmURL}whitepaper`;
    await waitForPublishedMarker(page, routedURL, 'data-test-white-paper', {
      publishedRealmURL: realm.publishedRealmURL,
    });

    await page.goto(routedURL, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-test-white-paper]')).toBeVisible();
  });

  test('routing rule for `/` resolves when realm root is visited without a trailing slash', async ({
    page,
  }) => {
    // The realm publishes at e.g. `https://published.localhost:4205/<user>/<realm>/`
    // (with trailing slash). When a visitor types the URL without the
    // trailing slash, the server-rendered HTML is correct (the SSR
    // path-in-realm computation handles the missing slash), but the
    // Ember SPA's catch-all `/*path` strips the trailing slash from
    // the URL on the client side. Without canonicalization the
    // injected map key `/<user>/<realm>/` for the `/` rule wouldn't
    // match the client's `params.path === '<user>/<realm>'`, and
    // hydration would replace the SSR'd card with the bare-shell
    // fallback. This test pins the canonicalized comparator.
    let realm = await createAndPublishHostModeRealm(page, {
      routingRulePath: '/',
    });

    // Wait until the SSR HTML at the canonical (trailing-slash) URL
    // contains the routed card's marker, then navigate to the
    // NO-TRAILING-SLASH variant and assert the marker stays visible
    // through hydration. The no-slash navigation is what the
    // canonicalization fix targets.
    await waitForPublishedMarker(
      page,
      realm.publishedRealmURL,
      'data-test-white-paper',
      { publishedRealmURL: realm.publishedRealmURL },
    );

    let noSlashURL = realm.publishedRealmURL.replace(/\/$/, '');
    // The no-slash URL is a distinct server-render path from the
    // trailing-slash one gated above; warm it on its own before
    // navigating so `page.goto` doesn't race a cold render of this
    // variant under prerender-pool load (a cold no-slash render that
    // outruns the 60s test timeout is the flake this gate closes).
    await waitForPublishedMarker(page, noSlashURL, 'data-test-white-paper', {
      publishedRealmURL: realm.publishedRealmURL,
    });
    await page.goto(noSlashURL, { waitUntil: 'domcontentloaded' });
    // `[data-test-host-mode-card="<id>"]` is set by the host SPA's
    // CardRenderer — that attribute exists ONLY post-hydration (it's
    // not in the SSR'd isolated_html). Pinning it to the rule's target
    // id means:
    //   (a) `toBeVisible` implicitly waits for hydration to finish,
    //       so it can't pass on the brief SSR flash before the SPA
    //       replaces it; and
    //   (b) if the resolveRoutedPath miss makes the SPA fall back to
    //       the realm index card, the attribute value is `…/index`
    //       (or similar) and this assertion fails with a clear diff
    //       instead of silently catching the SSR'd marker.
    let expectedRoutedCardId = `${realm.publishedRealmURL}white-paper`;
    await expect(
      page.locator(`[data-test-host-mode-card="${expectedRoutedCardId}"]`),
    ).toBeVisible();
  });

  // A routing rule whose target card no longer exists must degrade
  // gracefully: the realm config keeps the rule (the read path only filters
  // cross-realm targets, not missing ones), so serve-index rewrites the root
  // to the dead card and the SPA's first store fetch for it 404s. Rather than
  // taking the whole published site down with a raw card error, the host
  // renders a friendly 404 placeholder for that path.
  test('dangling `/` routing rule target renders a 404 placeholder', async ({
    page,
  }) => {
    let realm = await createAndPublishHostModeRealm(page, {
      routingRulePath: '/',
      // Never created in the helper, so the rule dangles.
      routingRuleTarget: './dangling-target',
    });

    // The usual card-marker gate can't be used here: the target 404s, so
    // no isolated HTML is ever served at the root. Gate instead on the
    // dead target's id appearing in serve-index's injected hostRoutingMap
    // — that confirms the RealmConfig card is indexed and the rewrite is
    // live (the base config ships an empty hostRoutingMap, so the slug
    // only shows up once the rule is active).
    await waitForPublishedMarker(
      page,
      realm.publishedRealmURL,
      'dangling-target',
      { publishedRealmURL: realm.publishedRealmURL },
    );

    await page.goto(realm.publishedRealmURL, {
      waitUntil: 'domcontentloaded',
    });

    await expect(page.locator('[data-test-host-mode-404]')).toBeVisible();
  });
});

test.describe('Host submode preview', () => {
  test('a visitor preview holds no session, and draws the page again after the realm indexes a change', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const serverIndexUrl = new URL(appURL).origin;
    const { username } = await createSubscribedUserAndLogin(
      page,
      'host-preview',
      serverIndexUrl,
    );
    const realmName = `host-preview-${randomUUID()}`;
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    await page.goto(realmURL, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-test-stack-item-content]').first().waitFor();

    await postCardSource(
      page,
      realmURL,
      'preview-card.gts',
      `
        import { CardDef, Component } from '@cardstack/base/card-api';

        export class PreviewCard extends CardDef {
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <p data-test-preview-page>The preview page</p>
              <a href='another-page' data-test-preview-link>Another page</a>
            </template>
          };
        }
      `,
    );
    await postCardSource(
      page,
      realmURL,
      'page.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          meta: {
            adoptsFrom: { module: './preview-card', name: 'PreviewCard' },
          },
        },
      }),
    );

    let state = encodeURIComponent(
      JSON.stringify({
        stacks: [],
        submode: 'host',
        trail: [`${realmURL}page`],
      }),
    );
    await page.goto(`${appURL}?operatorModeState=${state}`);

    let frameElement = page.locator('[data-test-device-preview-frame]');
    let frame = page.frameLocator('[data-test-device-preview-frame]');
    // The author's frame reads the private realm with the author's session.
    await expect(frame.locator('[data-test-preview-page]')).toBeVisible({
      timeout: 60_000,
    });
    await expect(frameElement).not.toHaveAttribute('name', /.+/);

    // A visitor who isn't signed in may read nothing in a private realm, and
    // host mode answers a card it refuses them as not found.
    // The option's label takes the click: its text covers the radio.
    await page
      .locator('[data-test-preview-viewer] label', {
        has: page.locator('[data-test-pretui-segmented-option="visitor"]'),
      })
      .click();
    await expect(frameElement).toHaveAttribute('name', 'boxel-visitor-preview');
    await expect(frame.locator('[data-test-host-mode-404]')).toBeVisible({
      timeout: 60_000,
    });
    await expect(frame.locator('[data-test-preview-page]')).toHaveCount(0);

    // Opening the realm to everyone sends the frame no event: it holds no
    // session, so it hears none. The preview draws it again once the realm's
    // next index pass reaches the author's page.
    let status = await page.evaluate(async (realmURL) => {
      let token = JSON.parse(localStorage['boxel-session'])[realmURL];
      let response = await fetch(`${realmURL}_permissions`, {
        method: 'PATCH',
        headers: {
          Accept: 'application/vnd.api+json',
          'Content-Type': 'application/vnd.api+json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          data: {
            id: realmURL,
            type: 'permissions',
            attributes: { permissions: { '*': ['read'] } },
          },
        }),
      });
      return response.status;
    }, realmURL);
    expect(status).toBeLessThan(300);
    await expect(frame.locator('[data-test-host-mode-404]')).toBeVisible();

    await postCardSource(
      page,
      realmURL,
      'another-page.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: {},
          meta: {
            adoptsFrom: { module: './preview-card', name: 'PreviewCard' },
          },
        },
      }),
    );
    // The card the app draws, rather than any stored HTML the page came with.
    let drawnCard = frame.locator('[data-test-host-mode-card-loaded]');
    await expect(drawnCard.locator('[data-test-preview-page]')).toBeVisible({
      timeout: 60_000,
    });
    await expect(frameElement).toHaveAttribute('name', 'boxel-visitor-preview');
    // The frame shows only what the app draws for a visitor.
    await expect(frame.locator('[data-test-preview-link]')).toHaveCount(1);

    // A link on the page opens the site's next page in the frame, still in
    // host mode, and the author's trail follows it.
    await drawnCard.locator('[data-test-preview-link]').click();
    await expect
      .poll(() => page.frame({ name: 'boxel-visitor-preview' })?.url())
      .toContain('/another-page?hostModeOrigin=');
    await expect(drawnCard.locator('[data-test-preview-page]')).toBeVisible();
    await expect(page).toHaveURL(/another-page/);
  });

  test('Back steps through the pages opened in the preview, then leaves it', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const serverIndexUrl = new URL(appURL).origin;
    const { username } = await createSubscribedUserAndLogin(
      page,
      'host-preview-back',
      serverIndexUrl,
    );
    const realmName = `host-preview-back-${randomUUID()}`;
    await createRealm(page, realmName);
    const realmURL = new URL(`${username}/${realmName}/`, serverIndexUrl).href;
    await page.goto(realmURL, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-test-stack-item-content]').first().waitFor();

    await postCardSource(
      page,
      realmURL,
      'pages.gts',
      `
        import { CardDef, Component } from '@cardstack/base/card-api';

        export class PageOne extends CardDef {
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <p data-test-page-one>Page one</p>
              <a href='page-two' data-test-page-two-link>Page two</a>
            </template>
          };
        }

        export class PageTwo extends CardDef {
          static isolated = class Isolated extends Component<typeof this> {
            <template>
              <p data-test-page-two>Page two</p>
            </template>
          };
        }
      `,
    );
    for (let name of ['PageOne', 'PageTwo']) {
      await postCardSource(
        page,
        realmURL,
        name === 'PageOne' ? 'page-one.json' : 'page-two.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: {},
            meta: { adoptsFrom: { module: './pages', name } },
          },
        }),
      );
    }

    let state = encodeURIComponent(
      JSON.stringify({
        stacks: [],
        submode: 'host',
        trail: [`${realmURL}page-one`],
      }),
    );
    await page.goto(`${appURL}?operatorModeState=${state}`);

    let frameElement = page.locator('[data-test-device-preview-frame]');
    let frame = page.frameLocator('[data-test-device-preview-frame]');
    await expect(frame.locator('[data-test-page-one]')).toBeVisible({
      timeout: 60_000,
    });

    // A link in the frame opens the next page there, and the trail follows.
    await frame.locator('[data-test-page-two-link]').click();
    await expect(frame.locator('[data-test-page-two]')).toBeVisible();
    await expect(page).toHaveURL(/page-two/);

    // Back returns the frame to the page before, and the trail with it. The
    // history call, since this Back moves only the frame and Playwright's
    // goBack waits for the page itself to navigate.
    await page.evaluate(() => history.back());
    await expect(frame.locator('[data-test-page-one]')).toBeVisible();
    await expect(page).toHaveURL(/page-one/);

    // The next Back leaves host submode for the page opened before it,
    // rather than opening page two again.
    await page.evaluate(() => history.back());
    await expect(frameElement).toHaveCount(0);
    await expect(
      page.locator('[data-test-stack-item-content]').first(),
    ).toBeVisible();
  });
});
