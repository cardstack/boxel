import { click, settled, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import {
  validateHostRoutes,
  VirtualNetwork,
  type HostRoute,
  type RawHostRoutingRule,
} from '@cardstack/runtime-common';

import {
  setupAcceptanceTestRealm,
  setupAuthEndpoints,
  setupLocalIndexing,
  setupOnSave,
  setupUserSubscription,
  testRealmURL,
  visitOperatorMode,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupApplicationTest } from '../../helpers/setup';

import type { CardDef as CardDefType } from '@cardstack/base/card-api';
import type * as HrefToModule from '@cardstack/base/href-to';

// The realm's routes, as its routes endpoint answers them.
function validRoutes(rules: RawHostRoutingRule[]): readonly HostRoute[] {
  let { routes, warnings } = validateHostRoutes(rules, {
    realmURL: new URL(testRealmURL),
    virtualNetwork: new VirtualNetwork(),
    lookupType: () => undefined,
  });
  if (warnings.some((w) => w.dropped)) {
    throw new Error(`test routes were dropped: ${JSON.stringify(warnings)}`);
  }
  return routes;
}

// A second realm, with no routes, that the user can read.
const otherRealmURL = 'http://test-realm/test2/';

// One route that serves authors at `path`, a redirect to it, and a redirect
// out of the realm.
function rulesServingAuthorsAt(path: string): RawHostRoutingRule[] {
  return [
    { path, card: './Author/:id' },
    { path: '/writers/:id', redirectTo: path },
    { path: '/elsewhere', redirectTo: 'https://example.com/elsewhere' },
  ];
}

module('Acceptance | interact submode | routed links', function (hooks) {
  // The `hrefTo` helper of the loader the app renders with, which the
  // post's link calls.
  let linkHrefTo: (typeof HrefToModule)['hrefTo'] | undefined;
  // The path the realm's routes endpoint serves authors at. The endpoint is
  // answered here, so a test controls what the app reads, and when.
  let authorsPath: string;
  // When set, the routes endpoint answers these rules instead.
  let otherRules: RawHostRoutingRule[] | undefined;
  let routesReads: number;
  // When set, the routes endpoint fails with a 500.
  let routesFail: boolean;
  // While set, a request for Jane waits for it, so a test can change the
  // stacks while a click's lookup is under way.
  let janeRequestGate: Promise<void> | undefined;
  let serveRoutes = async (request: Request) => {
    if (request.url === `${testRealmURL}Author/jane` && janeRequestGate) {
      await janeRequestGate;
      return null;
    }
    if (request.url === `${testRealmURL}Author/broken`) {
      return new Response('the realm failed', { status: 500 });
    }
    if (request.url !== `${testRealmURL}_host-routes`) {
      return null;
    }
    routesReads++;
    if (routesFail) {
      return new Response('the realm failed', { status: 500 });
    }
    return new Response(
      JSON.stringify({
        routes: validRoutes(otherRules ?? rulesServingAuthorsAt(authorsPath)),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL, otherRealmURL],
  });

  // A click the app does not take over would load another page in the
  // test's own tab, so a listener that runs after the app's records each
  // such click and stops it there.
  let leftToBrowser: string[];
  let stopNavigation = (event: MouseEvent) => {
    let anchor = (event.target as Element).closest('a[href]');
    if (event.defaultPrevented || !anchor) {
      return;
    }
    leftToBrowser.push(anchor.getAttribute('data-test-link') ?? '');
    event.preventDefault();
  };
  let link = (name: string) => `[data-test-link="${name}"]`;
  let post = `[data-test-stack-card="${testRealmURL}Post/hello"]`;
  let author = `[data-test-stack-card="${testRealmURL}Author/jane"]`;

  hooks.beforeEach(async function () {
    mockMatrixUtils.createAndJoinRoom({
      sender: '@testuser:localhost',
      name: 'room-test',
    });
    setupUserSubscription();
    setupAuthEndpoints();

    let loader = getService('loader-service').loader;
    let cardApi: typeof import('@cardstack/base/card-api') =
      await loader.import('@cardstack/base/card-api');
    let string: typeof import('@cardstack/base/string') = await loader.import(
      '@cardstack/base/string',
    );
    ({ hrefTo: linkHrefTo } = await loader.import<typeof HrefToModule>(
      '@cardstack/base/href-to',
    ));
    let { field, contains, linksTo, CardDef, Component } = cardApi;
    let { default: StringField } = string;

    class Author extends CardDef {
      static displayName = 'Author';
      @field name = contains(StringField);
      @field cardTitle = contains(StringField, {
        computeVia: function (this: Author) {
          return this.name;
        },
      });

      // A linked author is itself a link to the author.
      static embedded = class Embedded extends Component<typeof this> {
        // `@model` here is the author's partial fields, not a card type.
        routedHref = (card: unknown) => linkHrefTo?.(card as CardDefType);

        <template>
          <a
            data-test-link='linked-card'
            href={{this.routedHref @model}}
          >{{@model.name}}</a>
        </template>
      };
    }
    class Post extends CardDef {
      static displayName = 'Post';
      @field author = linksTo(Author);

      static isolated = class Isolated extends Component<typeof this> {
        realm = testRealmURL;
        otherRealm = otherRealmURL;
        routedHref = (card: CardDefType | null | undefined) =>
          linkHrefTo?.(card);

        <template>
          <@fields.author @format='embedded' />
          <a
            data-test-link='routed'
            href={{this.routedHref @model.author}}
          >Author</a>
          <a
            data-test-link='missing'
            href='{{this.realm}}people/nobody'
          >Missing</a>
          <a
            data-test-link='redirect'
            href='{{this.realm}}writers/jane'
          >Redirect</a>
          <a
            data-test-link='elsewhere'
            href='{{this.realm}}elsewhere'
          >Elsewhere</a>
          <a
            data-test-link='broken'
            href='{{this.realm}}people/broken'
          >Broken</a>
          <a data-test-link='own' href='{{this.realm}}Author/joe'>Joe</a>
          <a data-test-link='file' href='{{this.realm}}Author/joe.json'>Joe's
            file</a>
          <a data-test-link='module' href='{{this.realm}}blog.gts'>Module</a>
          <a
            data-test-link='own-dotted'
            href='{{this.realm}}Author/v1.2'
          >Version</a>
          <a
            data-test-link='routed-dotted'
            href='{{this.realm}}people/v1.2'
          >Version, routed</a>
          <a
            data-test-link='other-realm'
            href='{{this.otherRealm}}Author/sam'
          >Sam</a>
          <a
            data-test-link='unread-realm'
            href='http://test-realm/unread/Author/sam'
          >Sam, unread</a>
          <a
            data-test-link='around-card'
            href={{this.routedHref @model.author}}
          >
            <@fields.author @format='fitted' />
            <span>About the author</span>
          </a>
        </template>
      };
    }

    // Before the realm starts, so that the renders of its own index read the
    // same routes as the app.
    authorsPath = '/people/:id';
    otherRules = undefined;
    routesReads = 0;
    routesFail = false;
    janeRequestGate = undefined;
    getService('network').virtualNetwork.mount(serveRoutes, { prepend: true });

    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        'blog.gts': { Author, Post },
        'Author/jane.json': {
          data: {
            attributes: { name: 'Jane' },
            meta: { adoptsFrom: { module: '../blog', name: 'Author' } },
          },
        },
        'Author/joe.json': {
          data: {
            attributes: { name: 'Joe' },
            meta: { adoptsFrom: { module: '../blog', name: 'Author' } },
          },
        },
        // A card's id can have a dot in its last segment.
        'Author/v1.2.json': {
          data: {
            attributes: { name: 'Version' },
            meta: { adoptsFrom: { module: '../blog', name: 'Author' } },
          },
        },
        'Post/hello.json': {
          data: {
            relationships: {
              author: { links: { self: '../Author/jane' } },
            },
            meta: { adoptsFrom: { module: '../blog', name: 'Post' } },
          },
        },
      },
    });

    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      realmURL: otherRealmURL,
      contents: {
        'Author/sam.json': {
          data: {
            attributes: { name: 'Sam' },
            meta: {
              adoptsFrom: { module: `${testRealmURL}blog`, name: 'Author' },
            },
          },
        },
      },
    });

    leftToBrowser = [];
    globalThis.addEventListener('click', stopNavigation);
  });

  hooks.afterEach(function () {
    globalThis.removeEventListener('click', stopNavigation);
    getService('network').virtualNetwork.unmount(serveRoutes);
    linkHrefTo = undefined;
  });

  async function openPost(
    otherStacks: { id: string; format: 'isolated' }[][] = [],
  ) {
    await visitOperatorMode({
      stacks: [
        [{ id: `${testRealmURL}Post/hello`, format: 'isolated' }],
        ...otherStacks,
      ],
    });
    // The link has its routed address once the app has read the routes.
    await waitFor(`${link('routed')}[href="${testRealmURL}people/jane"]`);
    await settled();
  }

  // The post, in a realm whose routes endpoint answers no routes. Its links
  // keep card URLs.
  async function openPostInRealmWithNoRoutes() {
    otherRules = [];
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Post/hello`, format: 'isolated' }]],
    });
    await waitUntil(() => routesReads > 0);
    await waitFor(`${link('routed')}[href="${testRealmURL}Author/jane"]`);
    await settled();
  }

  test('a click on a routed link opens its card in the stack, with no page load', async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('routed'));

    assert
      .dom(`[data-test-operator-mode-stack="0"] ${author}`)
      .exists('the card the address resolves to is on the stack');
    assert.dom(`[data-test-operator-mode-stack="0"] ${post}`).exists();
    assert.dom('[data-test-operator-mode-stack]').exists({ count: 1 });
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a click with a modifier key is left to the browser', async function (assert) {
    await openPost();

    await click(link('routed'), { metaKey: true });

    assert.deepEqual(leftToBrowser, ['routed']);
    assert.dom(author).doesNotExist();
  });

  test('a click on a linked card whose template is a link opens the card in the stack once, with no page load', async function (assert) {
    await openPost();
    await waitFor(`${link('linked-card')}[href="${testRealmURL}people/jane"]`);
    let pageURL = window.location.href;

    await click(link('linked-card'));

    assert
      .dom(`[data-test-operator-mode-stack="0"] ${author}`)
      .exists({ count: 1 }, 'the linked card is on the stack once');
    assert
      .dom('[data-test-operator-mode-stack="0"] [data-test-stack-card]')
      .exists({ count: 2 }, 'only the linked card was added to the stack');
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a click with a modifier key on a linked card whose template is a link is left to the browser', async function (assert) {
    await openPost();
    await waitFor(`${link('linked-card')}[href="${testRealmURL}people/jane"]`);

    await click(link('linked-card'), { metaKey: true });

    assert.deepEqual(leftToBrowser, ['linked-card']);
    assert.dom(author).doesNotExist('the card does not open in the stack');
  });

  test('in a realm with no routes, a click on a linked card whose template is a link opens the card in the stack once, with no page load', async function (assert) {
    otherRules = [];
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Post/hello`, format: 'isolated' }]],
    });
    // With no routes, the linked card's link is its own URL.
    await waitFor(`${link('linked-card')}[href="${testRealmURL}Author/jane"]`);
    await settled();
    let pageURL = window.location.href;

    await click(link('linked-card'));

    assert
      .dom(`[data-test-operator-mode-stack="0"] ${author}`)
      .exists({ count: 1 }, 'the linked card is on the stack once');
    assert
      .dom('[data-test-operator-mode-stack="0"] [data-test-stack-card]')
      .exists({ count: 2 }, 'only the linked card was added to the stack');
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test("in a realm with no routes, a click on a link to another card's URL opens the card in the stack, with no page load", async function (assert) {
    await openPostInRealmWithNoRoutes();
    let pageURL = window.location.href;

    await click(link('routed'));

    assert.dom(`[data-test-operator-mode-stack="0"] ${author}`).exists();
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test("in a realm with no routes, a click with a modifier key on a link to a card's URL is left to the browser", async function (assert) {
    await openPostInRealmWithNoRoutes();

    await click(link('routed'), { metaKey: true });

    assert.deepEqual(leftToBrowser, ['routed']);
    assert.dom(author).doesNotExist();
  });

  test("in a realm with no routes, a link to a card's file is loaded by the browser", async function (assert) {
    await openPostInRealmWithNoRoutes();
    let href = (document.querySelector(link('file')) as HTMLAnchorElement).href;

    await click(link('file'));

    assert.strictEqual(window.location.href, href);
  });

  test('a click on a link to a card in another realm opens the card in the stack, with no page load', async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('other-realm'));

    assert
      .dom(
        `[data-test-operator-mode-stack="0"] [data-test-stack-card="${otherRealmURL}Author/sam"]`,
      )
      .exists();
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a click on a link to a realm the app has not read is left to the browser', async function (assert) {
    await openPost();

    await click(link('unread-realm'));

    assert.deepEqual(leftToBrowser, ['unread-realm']);
    assert.dom(post).exists('the app stays where it is');
  });

  test("while the open realm's routes could not be read, a click on a link to a card's own URL is left to the browser", async function (assert) {
    // A page load follows the realm's routes, which the app doesn't hold.
    routesFail = true;
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Post/hello`, format: 'isolated' }]],
    });
    await waitUntil(() => routesReads > 0);
    await waitFor(`${link('routed')}[href="${testRealmURL}Author/jane"]`);
    await settled();

    await click(link('own'));

    assert.deepEqual(leftToBrowser, ['own']);
    assert
      .dom(`[data-test-stack-card="${testRealmURL}Author/joe"]`)
      .doesNotExist();
  });

  test('a click on the part of a link around a card that is outside the card opens the card in the stack once, with no page load', async function (assert) {
    await openPostInRealmWithNoRoutes();
    await waitFor(`${link('around-card')}[href="${testRealmURL}Author/jane"]`);
    let pageURL = window.location.href;

    // The test helper clicks the link itself, not the card inside it. A
    // keyboard activation of the link (Enter) dispatches the same click on
    // the link itself, so this covers it too.
    await click(link('around-card'));

    assert
      .dom(`[data-test-operator-mode-stack="0"] ${author}`)
      .exists({ count: 1 }, 'the linked card is on the stack once');
    assert
      .dom('[data-test-operator-mode-stack="0"] [data-test-stack-card]')
      .exists({ count: 2 }, 'only the linked card was added to the stack');
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test("a click on a linked card whose link is its own URL follows the realm's route for that URL", async function (assert) {
    // No route serves authors, so the linked card's link is its own URL, and
    // a route redirects that URL out of the realm.
    otherRules = [
      { path: '/Author/jane', redirectTo: 'https://example.com/jane' },
    ];
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}Post/hello`, format: 'isolated' }]],
    });
    await waitFor(`${link('linked-card')}[href="${testRealmURL}Author/jane"]`);
    await waitUntil(() =>
      getService('host-route-links').holdsRoutesFor(
        new URL(`${testRealmURL}Author/jane`),
      ),
    );
    await settled();

    await click(link('linked-card'));

    assert.strictEqual(window.location.href, 'https://example.com/jane');
    assert.dom(author).doesNotExist('the card does not open in the stack');
  });

  test('a link to an address that resolves to no card is loaded by the browser', async function (assert) {
    await openPost();
    let href = (document.querySelector(link('missing')) as HTMLAnchorElement)
      .href;

    await click(link('missing'));

    assert.strictEqual(
      window.location.href,
      href,
      'the browser was sent to the address',
    );
    assert.dom(author).doesNotExist();
  });

  test("a link to a card's own URL, which no route serves, opens the card in the stack", async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('own'));

    assert
      .dom(
        `[data-test-operator-mode-stack="0"] [data-test-stack-card="${testRealmURL}Author/joe"]`,
      )
      .exists();
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test("a link to a card's file is loaded by the browser", async function (assert) {
    await openPost();
    let href = (document.querySelector(link('file')) as HTMLAnchorElement).href;

    await click(link('file'));

    assert.strictEqual(window.location.href, href);
  });

  test('a link to the own URL of a card whose id has a dot opens the card in the stack', async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('own-dotted'));

    assert
      .dom(
        `[data-test-operator-mode-stack="0"] [data-test-stack-card="${testRealmURL}Author/v1.2"]`,
      )
      .exists();
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a link to a module is loaded by the browser', async function (assert) {
    await openPost();
    let href = (document.querySelector(link('module')) as HTMLAnchorElement)
      .href;

    await click(link('module'));

    assert.strictEqual(window.location.href, href);
  });

  test('a change to the routes reaches the app after the realm is indexed', async function (assert) {
    await openPost();
    let readsBefore = routesReads;

    authorsPath = '/authors/:id';
    getService('message-service').relayRealmEvent({
      eventName: 'index',
      indexType: 'incremental',
      invalidations: [`${testRealmURL}realm`],
      realmURL: testRealmURL,
    });

    await waitFor(`${link('routed')}[href="${testRealmURL}authors/jane"]`);
    await settled();
    await click(link('routed'));

    assert.strictEqual(
      routesReads,
      readsBefore + 1,
      'the app read the routes again after the index',
    );
    assert.dom(`[data-test-operator-mode-stack="0"] ${author}`).exists();
    assert.deepEqual(leftToBrowser, []);
  });
  test('an index that changes no route source does not read the routes again', async function (assert) {
    await openPost();
    let readsBefore = routesReads;

    getService('message-service').relayRealmEvent({
      eventName: 'index',
      indexType: 'incremental',
      invalidations: [`${testRealmURL}Author/jane`],
      realmURL: testRealmURL,
    });
    await settled();

    assert.strictEqual(routesReads, readsBefore);
  });

  test('a click whose stack item closes before its card is known is dropped', async function (assert) {
    await openPost();
    let release!: () => void;
    janeRequestGate = new Promise((resolve) => (release = resolve));

    // Not the test helpers' click, which waits until the app settles, and
    // the app waits for the lookup.
    (document.querySelector(link('routed')) as HTMLElement).click();
    (
      document.querySelector(
        `[data-test-operator-mode-stack="0"] [data-test-close-button]`,
      ) as HTMLElement
    ).click();
    await waitUntil(() => !document.querySelector(post));
    release();
    await settled();

    assert.dom(author).doesNotExist('no card opened for the closed item');
    assert.deepEqual(leftToBrowser, []);
  });

  test('a routed link outside the stacks opens its card in the right-most stack', async function (assert) {
    await openPost([
      [{ id: `${testRealmURL}Author/jane`, format: 'isolated' }],
    ]);
    let pageURL = window.location.href;
    let outside = document.createElement('a');
    outside.setAttribute('data-test-link', 'outside');
    outside.href = `${testRealmURL}people/joe`;
    outside.textContent = 'Joe';
    document.querySelector('#ember-testing')!.append(outside);

    try {
      await click(link('outside'));
    } finally {
      outside.remove();
    }

    assert
      .dom(
        `[data-test-operator-mode-stack="1"] [data-test-stack-card="${testRealmURL}Author/joe"]`,
      )
      .exists();
    assert.deepEqual(leftToBrowser, [], 'the app took the click');
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a redirect inside the realm is followed in the app', async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('redirect'));

    assert.dom(`[data-test-operator-mode-stack="0"] ${author}`).exists();
    assert.deepEqual(leftToBrowser, []);
    assert.strictEqual(window.location.href, pageURL, 'no page load');
  });

  test('a redirect out of the realm is loaded by the browser', async function (assert) {
    await openPost();

    await click(link('elsewhere'));

    assert.strictEqual(window.location.href, 'https://example.com/elsewhere');
  });

  test('a failed lookup keeps the app where it is and shows the failure', async function (assert) {
    await openPost();
    let pageURL = window.location.href;

    await click(link('broken'));

    assert.strictEqual(window.location.href, pageURL, 'no page load');
    assert.deepEqual(leftToBrowser, []);
    assert
      .dom(`[data-test-operator-mode-stack="0"] [data-test-card-error]`)
      .exists('the card whose load failed shows its failure');
  });

  module('in code mode', function () {
    async function openPostFile() {
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Post/hello.json`,
      });
      // The link in the preview has its routed address once the app has
      // read the routes.
      await waitFor(`${link('routed')}[href="${testRealmURL}people/jane"]`);
      await settled();
    }

    test("a click on a routed link in the preview opens its card's file, with no page load", async function (assert) {
      await openPostFile();
      let pageURL = window.location.href;

      await click(link('routed'));

      assert
        .dom('[data-test-card-url-bar-input]')
        .hasValue(`${testRealmURL}Author/jane.json`);
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
    });

    test("a link to a card's own URL opens the card's file", async function (assert) {
      await openPostFile();
      let pageURL = window.location.href;

      await click(link('own'));

      assert
        .dom('[data-test-card-url-bar-input]')
        .hasValue(`${testRealmURL}Author/joe.json`);
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
    });

    test("a routed link to a card whose id has a dot opens the card's file", async function (assert) {
      await openPostFile();
      let pageURL = window.location.href;

      await click(link('routed-dotted'));

      assert
        .dom('[data-test-card-url-bar-input]')
        .hasValue(`${testRealmURL}Author/v1.2.json`);
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
    });

    test("in a realm with no routes, a link to another card's URL in the preview opens the card's file", async function (assert) {
      otherRules = [];
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Post/hello.json`,
      });
      await waitUntil(() => routesReads > 0);
      await waitFor(`${link('routed')}[href="${testRealmURL}Author/jane"]`);
      await settled();
      let pageURL = window.location.href;

      await click(link('routed'));

      assert
        .dom('[data-test-card-url-bar-input]')
        .hasValue(`${testRealmURL}Author/jane.json`);
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
    });

    test("in a realm with no routes, a link to a card's file in the preview opens in a new tab", async function (assert) {
      otherRules = [];
      await visitOperatorMode({
        submode: 'code',
        codePath: `${testRealmURL}Post/hello.json`,
      });
      await waitUntil(() => routesReads > 0);
      await waitFor(`${link('routed')}[href="${testRealmURL}Author/jane"]`);
      await settled();
      let pageURL = window.location.href;
      let opened: string[] = [];
      let open = window.open;
      window.open = ((url?: string | URL) => {
        opened.push(String(url));
        return null;
      }) as typeof window.open;
      let href = (document.querySelector(link('file')) as HTMLAnchorElement)
        .href;

      try {
        await click(link('file'));
      } finally {
        window.open = open;
      }

      assert.deepEqual(opened, [href], 'the file opened in a new tab');
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
    });

    test('a link to an address that resolves to no card opens in a new tab', async function (assert) {
      await openPostFile();
      let pageURL = window.location.href;
      let opened: string[] = [];
      window.open = ((url?: string | URL) => {
        opened.push(String(url));
        return null;
      }) as typeof window.open;
      let href = (document.querySelector(link('missing')) as HTMLAnchorElement)
        .href;

      await click(link('missing'));

      assert.deepEqual(opened, [href], 'the address opened in a new tab');
      assert.deepEqual(leftToBrowser, [], 'the app took the click');
      assert.strictEqual(window.location.href, pageURL, 'no page load');
      assert
        .dom('[data-test-card-url-bar-input]')
        .hasValue(`${testRealmURL}Post/hello.json`, 'the file stays open');
    });
  });
});
