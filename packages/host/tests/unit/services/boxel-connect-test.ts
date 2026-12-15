import Service from '@ember/service';

import { waitUntil } from '@ember/test-helpers';

import { setupTest } from 'ember-qunit';
import window from 'ember-window-mock';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import ENV from '@cardstack/host/config/environment';
import type BoxelConnectService from '@cardstack/host/services/boxel-connect';
import type NetworkService from '@cardstack/host/services/network';
import type RealmService from '@cardstack/host/services/realm';

import { setupFeatureFlag } from '../../helpers/feature-flags';

// A site served whole at its host URL: its origin serves one realm, at the
// origin's root.
const SITE = 'http://attendance.site.test';
const SITE_REALM = `${SITE}/`;
// The same realm by its own URL on the realm server, which is how
// `_connect-status` and the realm name it.
const REALM = 'http://realms.test/owner/attendance/';
const OTHER_REALM = 'http://elsewhere.test/realm/';
// The page as the app sees it while simulating host mode.
const PAGE = `${SITE}/check-in?hostModeOrigin=${encodeURIComponent(SITE)}`;
const VISITOR = '@visitor:localhost';
const TOKEN = 'connect.session.token';
const LATER = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const RENEWED_TOKEN = 'renewed.connect.session.token';
const HOUR = 60 * 60 * 1000;

type Recorded = {
  method: string;
  url: string;
  authorization: string | null;
  body: string;
};

module('Unit | Service | boxel-connect', function (hooks) {
  setupTest(hooks);
  setupWindowMock(hooks);
  setupFeatureFlag(hooks, 'boxelConnect');

  let requests: Recorded[];
  let mints: string[];
  let assigned: string[];
  let replacedLocation: string[];
  let addressRewrites: {
    url: string | null | undefined;
    held: string | null;
  }[];
  let originalReplaceState: History['replaceState'];
  let originalWarn: typeof console.warn;
  let originalError: typeof console.error;

  hooks.beforeEach(function () {
    requests = [];
    mints = [];
    assigned = [];
    replacedLocation = [];
    addressRewrites = [];
    window.sessionStorage.clear();
    window.localStorage.clear();
    // Recorded with what the visitor's sessions held at that moment, which
    // shows the code left the address before anything was redeemed.
    originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => {
      addressRewrites.push({
        url,
        held: window.localStorage.getItem('boxel-connect-session'),
      });
      window.location.href = new URL(url ?? '', window.location.href).href;
    };
    window.location.assign = (url: string | URL) => {
      assigned.push(String(url));
    };
    window.location.replace = (url: string | URL) => {
      replacedLocation.push(String(url));
    };
    originalWarn = console.warn;
    originalError = console.error;
    console.warn = () => {};
    console.error = () => {};

    this.owner.register(
      'service:matrix-service',
      class extends Service {
        isLoggedIn = false;
        persistedUserId = undefined;
        async createRealmSession(realmURL: URL) {
          mints.push(realmURL.href);
          throw new Error('a site never signs in to Matrix');
        }
      },
    );
    let realm = this.owner.lookup('service:realm') as RealmService;
    realm.waitForTokenRefresh = () => new Promise<void>(() => {});
  });

  hooks.afterEach(function () {
    (window.history as any).replaceState = originalReplaceState;
    console.warn = originalWarn;
    console.error = originalError;
  });

  function services(owner: any) {
    return {
      connect: owner.lookup('service:boxel-connect') as BoxelConnectService,
      realm: owner.lookup('service:realm') as RealmService,
      network: owner.lookup('service:network') as NetworkService,
    };
  }

  interface SiteOptions {
    available?: boolean;
    // The realm refuses to exchange a code.
    refusesExchange?: boolean;
    // A realm request carrying this is refused as a dead connect session.
    dead?: { token: string; connectStatus: 'sign-in-again' | 'signed-out' };
    // What a realm's `_search` answers, by the realm's URL.
    searchAnswers?: Record<string, unknown>;
    // Realms whose `_search` fails outright.
    searchFailures?: string[];
    // How the realm answers a renewal: with a new session (the default), a
    // refusal, or not at all.
    renew?: 'refuse' | 'unreachable' | { connectStatus: 'signed-out' };
  }

  // The realm server's `_connect-status` and the site's realm.
  function mountSite(network: NetworkService, options: SiteOptions = {}) {
    network.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        let isStatus = url.pathname.endsWith('/_connect-status');
        if (
          !isStatus &&
          !request.url.startsWith(SITE) &&
          !request.url.startsWith(REALM) &&
          !request.url.startsWith(OTHER_REALM)
        ) {
          return null;
        }
        let authorization = request.headers.get('Authorization');
        requests.push({
          method: request.method,
          url: request.url,
          authorization,
          body: request.method === 'GET' ? '' : await request.clone().text(),
        });
        if (isStatus) {
          return Response.json(
            options.available === false
              ? { available: false }
              : { available: true, realm: REALM },
          );
        }
        let headers = {
          'x-boxel-realm-url':
            [SITE_REALM, REALM].find((realm) =>
              request.url.startsWith(realm),
            ) ?? OTHER_REALM,
        };
        if (url.pathname.endsWith('/_connect-session/renew')) {
          if (options.renew === 'unreachable') {
            return new Response('down', { status: 503, headers });
          }
          if (options.renew) {
            return Response.json(
              {
                errors: [
                  {
                    status: '401',
                    code: 'connect-session-dead',
                    meta: {
                      connectStatus:
                        options.renew === 'refuse'
                          ? 'sign-in-again'
                          : options.renew.connectStatus,
                    },
                  },
                ],
              },
              { status: 401, headers },
            );
          }
          return Response.json(
            {
              token: RENEWED_TOKEN,
              realm: REALM,
              user: VISITOR,
              expiresAt: LATER,
            },
            { status: 200, headers },
          );
        }
        if (url.pathname.endsWith('/_connect-session')) {
          if (request.method === 'DELETE') {
            return new Response(null, { status: 204, headers });
          }
          if (options.refusesExchange) {
            return Response.json({ errors: [] }, { status: 401, headers });
          }
          return Response.json(
            {
              token: TOKEN,
              realm: REALM,
              user: VISITOR,
              expiresAt: LATER,
            },
            { status: 201, headers },
          );
        }
        if (
          options.dead &&
          authorization?.replace(/^Bearer /, '') === options.dead.token
        ) {
          return Response.json(
            {
              errors: [
                {
                  status: '401',
                  code: 'connect-session-dead',
                  meta: { connectStatus: options.dead.connectStatus },
                },
              ],
            },
            { status: 401, headers },
          );
        }
        if (
          request.method === 'QUERY' &&
          options.searchFailures?.includes(headers['x-boxel-realm-url'])
        ) {
          return Response.json(
            { errors: [{ status: '500' }] },
            { status: 500, headers },
          );
        }
        if (request.method === 'QUERY' && options.searchAnswers) {
          let answer =
            options.searchAnswers[headers['x-boxel-realm-url']] ??
            options.searchAnswers['*'];
          if (answer) {
            return Response.json(answer, { status: 200, headers });
          }
        }
        return Response.json(
          { data: [], included: [], meta: { page: { total: 0 } } },
          { status: 200, headers },
        );
      },
      { prepend: true },
    );
  }

  function holdSession(token = TOKEN, expiresAt = LATER) {
    window.localStorage.setItem(
      'boxel-connect-session',
      JSON.stringify({
        [SITE_REALM]: { token, realm: REALM, user: VISITOR, expiresAt },
      }),
    );
  }

  test('on a site that lets visitors connect, Sign in sends the visitor to the secure origin with the page, a nonce hash and a device', async function (assert) {
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network);

    await connect.start();
    assert.strictEqual(connect.status, 'signed-out');
    let status = requests.find((r) => r.url.includes('_connect-status'));
    assert.strictEqual(
      new URL(status!.url).searchParams.get('site'),
      SITE,
      'asks about the page’s origin',
    );

    await connect.signIn();
    assert.strictEqual(assigned.length, 1);
    let entry = new URL(assigned[0]!);
    assert.strictEqual(
      entry.origin,
      new URL(ENV.secureOriginURL).origin,
      'goes to the secure origin',
    );
    assert.true(entry.pathname.endsWith('/sign-in'));
    assert.strictEqual(entry.search, '', 'nothing rides in the query');
    let fragment = new URLSearchParams(entry.hash.slice(1));
    assert.strictEqual(fragment.get('site'), PAGE);
    let device = window.localStorage.getItem('boxel-connect-device');
    assert.ok(device, 'the device id is kept');
    assert.strictEqual(fragment.get('device'), device);

    let pending = JSON.parse(
      window.sessionStorage.getItem('boxel-connect-nonce') ?? 'null',
    );
    assert.strictEqual(pending.page, PAGE);
    assert.strictEqual(
      pending.realm,
      REALM,
      'the code is redeemed at the realm’s own URL',
    );
    let digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(pending.nonce),
    );
    let expected = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    assert.strictEqual(
      fragment.get('nonceHash'),
      expected,
      'the secure origin gets only the nonce’s hash',
    );

    await connect.signIn();
    assert.strictEqual(
      new URLSearchParams(new URL(assigned[1]!).hash.slice(1)).get('device'),
      device,
      'the device id is made once',
    );
  });

  test('a site that doesn’t let visitors connect shows no sign-in', async function (assert) {
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network, { available: false });
    await connect.start();
    assert.strictEqual(connect.status, 'unavailable');
  });

  test('the return path takes the code out of the address first, redeems it with the nonce, and goes back to the page', async function (assert) {
    window.sessionStorage.setItem(
      'boxel-connect-nonce',
      JSON.stringify({ nonce: 'the-nonce', page: PAGE, realm: REALM }),
    );
    window.location.href = `${SITE}/_boxel-connect/return?hostModeOrigin=${encodeURIComponent(
      SITE,
    )}#code=single-use-code`;
    let { connect, network } = services(this.owner);
    mountSite(network);

    await connect.start();

    assert.strictEqual(addressRewrites.length, 1);
    assert.strictEqual(
      new URL(addressRewrites[0]!.url ?? '', SITE).hash,
      '',
      'the code leaves the address',
    );
    assert.strictEqual(
      addressRewrites[0]!.held,
      null,
      'before anything is redeemed',
    );
    let exchange = requests.find(
      (r) => r.method === 'POST' && r.url === `${REALM}_connect-session`,
    );
    assert.deepEqual(JSON.parse(exchange!.body), {
      code: 'single-use-code',
      nonce: 'the-nonce',
    });
    assert.deepEqual(
      JSON.parse(window.localStorage.getItem('boxel-connect-session')!),
      {
        [SITE_REALM]: {
          token: TOKEN,
          realm: REALM,
          user: VISITOR,
          expiresAt: LATER,
        },
      },
      'the session is kept for the site’s realm',
    );
    assert.strictEqual(
      window.sessionStorage.getItem('boxel-connect-nonce'),
      null,
      'the nonce is spent',
    );
    assert.deepEqual(replacedLocation, [PAGE], 'back to the page');
    assert.strictEqual(connect.status, 'connected');
  });

  test('when the code can’t be redeemed, the page the visitor comes back to says so, once', async function (assert) {
    window.sessionStorage.setItem(
      'boxel-connect-nonce',
      JSON.stringify({ nonce: 'the-nonce', page: PAGE, realm: REALM }),
    );
    window.location.href = `${SITE}/_boxel-connect/return?hostModeOrigin=${encodeURIComponent(
      SITE,
    )}#code=expired-code`;
    let { connect, network } = services(this.owner);
    mountSite(network, { refusesExchange: true });
    await connect.start();
    assert.deepEqual(replacedLocation, [PAGE], 'back to the page');
    assert.strictEqual(
      window.localStorage.getItem('boxel-connect-session'),
      null,
      'no session is kept',
    );

    // Going back reloads the app; starting again on the page stands in for it.
    window.location.href = PAGE;
    await connect.start();
    assert.strictEqual(connect.status, 'signed-out');
    assert.ok(connect.error, 'the visitor is told');

    connect.error = undefined;
    await connect.start();
    assert.strictEqual(connect.error, undefined, 'and not told again');
  });

  test('a code with no nonce this tab kept is never redeemed', async function (assert) {
    window.location.href = `${SITE}/_boxel-connect/return?hostModeOrigin=${encodeURIComponent(
      SITE,
    )}#code=single-use-code`;
    let { connect, network } = services(this.owner);
    mountSite(network);
    await connect.start();
    assert.false(
      requests.some((r) => r.url.endsWith('_connect-session')),
      'nothing is redeemed',
    );
    assert.strictEqual(connect.status, 'unavailable');
    assert.strictEqual(replacedLocation.length, 1);
  });

  test('the session goes to the site’s realm and its own _search, and nowhere else', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, realm, network } = services(this.owner);
    mountSite(network);
    await connect.start();
    assert.strictEqual(connect.status, 'connected');
    assert.strictEqual(connect.user, VISITOR);

    assert.strictEqual(realm.token(`${SITE_REALM}card`), TOKEN);
    assert.strictEqual(realm.token(`${REALM}card`), TOKEN);
    for (let root of [SITE_REALM, REALM]) {
      assert.strictEqual(
        realm.token(root.replace(/\/$/, '')),
        TOKEN,
        'the realm’s root without its trailing slash is the realm',
      );
    }
    assert.strictEqual(
      realm.token('http://realms.test/owner/attendance-notes/card'),
      undefined,
      'a realm whose URL only begins like it is not',
    );
    assert.strictEqual(
      realm.token('@cardstack/base/card-api'),
      undefined,
      'an identifier that is no URL is not',
    );
    assert.strictEqual(realm.token(`${OTHER_REALM}card`), undefined);
    assert.strictEqual(
      realm.token(`${SITE_REALM}_federated-search`),
      undefined,
      'never to a realm-server route',
    );

    await network.authedFetch(`${SITE_REALM}card.json`);
    await network.authedFetch(`${OTHER_REALM}card.json`);
    assert.deepEqual(
      requests
        .filter((r) => r.url.endsWith('card.json'))
        .map((r) => [r.url, r.authorization]),
      [
        [`${SITE_REALM}card.json`, TOKEN],
        [`${OTHER_REALM}card.json`, null],
      ],
    );

    let store = this.owner.lookup('service:store') as any;
    for (let searched of [SITE_REALM, REALM]) {
      await store.fetchSearchEntryDoc({ filter: {} }, [searched]);
    }
    assert.deepEqual(
      requests
        .filter((r) => r.method === 'QUERY')
        .map((r) => [r.url, r.authorization]),
      [
        [`${SITE_REALM}_search`, TOKEN],
        [`${REALM}_search`, TOKEN],
      ],
      'a search over the site’s realm, by either URL, goes to its own _search',
    );
    assert.deepEqual(mints, [], 'nothing is minted through Matrix');
  });

  test('a session expired by more than a day is dropped as it is picked up, and the visitor is asked to sign in again', async function (assert) {
    holdSession(TOKEN, new Date(Date.now() - 25 * HOUR).toISOString());
    window.location.href = PAGE;
    let { connect, realm, network } = services(this.owner);
    mountSite(network);
    await connect.start();
    assert.strictEqual(connect.status, 'sign-in-again');
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.deepEqual(
      requests.filter((r) => r.url.endsWith('/renew')),
      [],
      'the realm is not asked to renew it',
    );
  });

  for (let connectStatus of ['sign-in-again', 'signed-out'] as const) {
    test(`a dead session (${connectStatus}) is dropped, its 401 stands, and nothing is retried signed out`, async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, realm, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus },
        renew: 'refuse',
      });
      await connect.start();

      let response = await network.authedFetch(`${SITE_REALM}card.json`);
      assert.strictEqual(response.status, 401, 'the refusal is surfaced');
      assert.deepEqual(
        requests
          .filter((r) => r.url.endsWith('card.json'))
          .map((r) => r.authorization),
        [TOKEN],
        'sent once, never again without the session',
      );
      assert.strictEqual(connect.status, connectStatus);
      assert.ok(connect.error, 'the visitor is told');
      assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
      assert.strictEqual(
        window.localStorage.getItem('boxel-connect-session'),
        '{}',
        'the session is forgotten',
      );
      assert.deepEqual(mints, []);
    });
  }

  test('Disconnect ends the connection at the realm and forgets the session', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, realm, network } = services(this.owner);
    mountSite(network);
    await connect.start();

    await connect.disconnect();
    let ended = requests.find((r) => r.method === 'DELETE');
    assert.strictEqual(ended?.url, `${REALM}_connect-session`);
    assert.strictEqual(ended?.authorization, `Bearer ${TOKEN}`);
    assert.strictEqual(connect.status, 'signed-out');
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.strictEqual(
      window.localStorage.getItem('boxel-connect-session'),
      '{}',
    );
  });

  // A search answer of cards with a `title`, as one realm returns them.
  function titledAnswer(cards: [string, string][]) {
    return {
      data: cards.map(([id]) => ({
        type: 'entry',
        id,
        relationships: { item: { data: { type: 'card', id } } },
      })),
      included: cards.map(([id, title]) => ({
        type: 'card',
        id,
        attributes: { title },
        meta: {},
      })),
      meta: { page: { total: cards.length } },
    };
  }

  test('a search over two realms goes to each realm’s own _search, the session only on the connected realm’s, and is merged in realm order', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network, {
      searchAnswers: {
        [SITE_REALM]: titledAnswer([
          [`${SITE_REALM}b`, 'Bravo'],
          [`${SITE_REALM}d`, 'Delta'],
        ]),
        [OTHER_REALM]: titledAnswer([
          [`${OTHER_REALM}a`, 'Alpha'],
          [`${OTHER_REALM}c`, 'Charlie'],
        ]),
      },
    });
    await connect.start();

    let store = this.owner.lookup('service:store') as any;
    let doc = await store.fetchSearchEntryDoc(
      {
        sort: [
          {
            by: 'item.title',
            'item.on': { module: 'http://x.test/m', name: 'M' },
          },
        ],
      },
      [OTHER_REALM, SITE_REALM],
    );
    let searches = requests.filter((r) => r.method === 'QUERY');
    assert.deepEqual(
      searches
        .map((r) => [r.url, r.authorization])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        [`${SITE_REALM}_search`, TOKEN],
        [`${OTHER_REALM}_search`, null],
      ],
      'each part goes to its realm’s own _search; only the connected realm’s carries the session',
    );
    assert.ok(
      searches.every((r) => !JSON.parse(r.body).realms),
      'no part names realms',
    );
    assert.deepEqual(
      doc.data.map((entry: { id: string }) => entry.id),
      [
        `${OTHER_REALM}a`,
        `${OTHER_REALM}c`,
        `${SITE_REALM}b`,
        `${SITE_REALM}d`,
      ],
      'concatenated in the order the realms were asked, as a federated search is',
    );
    assert.strictEqual(doc.meta.page.total, 4);
    assert.notOk(doc.meta.incomplete);
  });

  test('a split search reaches a realm spelled in prefix form at its own _search and keeps its part', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    network.virtualNetwork.addRealmMapping('@elsewhere/realm/', OTHER_REALM);
    mountSite(network, {
      searchAnswers: {
        [SITE_REALM]: titledAnswer([[`${SITE_REALM}b`, 'Bravo']]),
        [OTHER_REALM]: titledAnswer([[`${OTHER_REALM}a`, 'Alpha']]),
      },
    });
    await connect.start();

    let store = this.owner.lookup('service:store') as any;
    let doc = await store.fetchSearchEntryDoc({}, [
      '@elsewhere/realm/',
      SITE_REALM,
    ]);
    assert.deepEqual(
      requests
        .filter((r) => r.method === 'QUERY')
        .map((r) => r.url)
        .sort(),
      [`${OTHER_REALM}_search`, `${SITE_REALM}_search`].sort(),
      'the prefix-form realm is searched at its own _search',
    );
    assert.deepEqual(
      doc.data.map((entry: { id: string }) => entry.id),
      [`${OTHER_REALM}a`, `${SITE_REALM}b`],
      'both parts are present',
    );
    assert.notOk(doc.meta.incomplete);
  });

  test('another realm’s failure leaves its part out of a split search and marks it incomplete', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network, {
      searchAnswers: {
        [SITE_REALM]: titledAnswer([[`${SITE_REALM}b`, 'Bravo']]),
      },
      searchFailures: [OTHER_REALM],
    });
    await connect.start();

    let store = this.owner.lookup('service:store') as any;
    let doc = await store.fetchSearchEntryDoc({}, [OTHER_REALM, SITE_REALM]);
    assert.deepEqual(
      doc.data.map((entry: { id: string }) => entry.id),
      [`${SITE_REALM}b`],
      'the connected realm’s part survives',
    );
    assert.true(doc.meta.incomplete, 'the result says a realm is missing');
  });

  test('the connected realm’s failure fails a split search', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network, {
      searchAnswers: {
        [OTHER_REALM]: titledAnswer([[`${OTHER_REALM}a`, 'Alpha']]),
      },
      searchFailures: [SITE_REALM],
    });
    await connect.start();

    let store = this.owner.lookup('service:store') as any;
    await assert.rejects(
      store.fetchSearchEntryDoc({}, [OTHER_REALM, SITE_REALM]),
    );
  });

  test('only a search reaching the connected realm and others is split', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network);
    await connect.start();
    assert.false(connect.splitsSearch([OTHER_REALM, `${OTHER_REALM}two/`]));
    assert.false(connect.splitsSearch([SITE_REALM]), 'one realm is not split');
    assert.true(connect.splitsSearch([SITE_REALM, OTHER_REALM]));
  });

  test('a connected visitor’s page head is read from the realm with the session', async function (assert) {
    holdSession();
    window.location.href = PAGE;
    let { connect, network } = services(this.owner);
    mountSite(network, {
      searchAnswers: {
        '*': {
          data: [
            {
              type: 'entry',
              id: `${SITE_REALM}index`,
              relationships: { html: { data: [{ type: 'html', id: 'h1' }] } },
            },
          ],
          included: [
            {
              type: 'html',
              id: 'h1',
              attributes: { html: '<title>Private page</title>' },
            },
          ],
          meta: { page: { total: 1 } },
        },
      },
    });
    await connect.start();

    let hostMode = this.owner.lookup('service:host-mode-service') as any;
    let head = await hostMode.fetchPrerenderedHead(`${SITE_REALM}index`);
    assert.strictEqual(head, '<title>Private page</title>');
    let search = requests.find((r) => r.method === 'QUERY');
    assert.strictEqual(search?.url, `${SITE_REALM}_search`);
    assert.strictEqual(search?.authorization, TOKEN);
    assert.notOk(
      JSON.parse(search!.body).realms,
      'the realm is addressed by its own URL, not named to the realm server',
    );
  });

  module('renewal', function () {
    const renewals = () => requests.filter((r) => r.url.endsWith('/renew'));

    test('a session close to expiring is renewed in the background, with no navigation', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() + 5 * 60 * 1000).toISOString());
      window.location.href = PAGE;
      let { connect, realm, network } = services(this.owner);
      mountSite(network);
      await connect.start();
      await waitUntil(() => connect.session?.token === RENEWED_TOKEN);

      assert.deepEqual(
        renewals().map((r) => [r.method, r.url, r.authorization]),
        [['POST', `${REALM}_connect-session/renew`, `Bearer ${TOKEN}`]],
        'the current session is presented once',
      );
      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(
        realm.token(`${SITE_REALM}card`),
        RENEWED_TOKEN,
        'requests carry the new session',
      );
      assert.true(
        window.localStorage
          .getItem('boxel-connect-session')!
          .includes(RENEWED_TOKEN),
        'the new session is stored for other tabs',
      );
      assert.deepEqual([assigned, replacedLocation], [[], []], 'no navigation');
    });

    test('a visitor who returns after the session expired is renewed before the page goes on', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() - 10 * HOUR).toISOString());
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network);
      await connect.start();

      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(connect.session?.token, RENEWED_TOKEN);
      assert.strictEqual(renewals().length, 1);
      assert.deepEqual([assigned, replacedLocation], [[], []], 'no redirect');
    });

    test('a refused renewal reports sign-in-again and navigates nowhere', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() + 5 * 60 * 1000).toISOString());
      window.location.href = PAGE;
      let { connect, realm, network } = services(this.owner);
      mountSite(network, { renew: 'refuse' });
      await connect.start();
      await waitUntil(() => connect.status === 'sign-in-again');

      assert.strictEqual(connect.session, undefined);
      assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
      assert.strictEqual(
        window.localStorage.getItem('boxel-connect-session'),
        '{}',
        'the session is forgotten',
      );
      assert.deepEqual([assigned, replacedLocation], [[], []], 'no navigation');
    });

    test('a renewal the realm refuses as signed-out reports signed-out', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() - HOUR).toISOString());
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, { renew: { connectStatus: 'signed-out' } });
      await connect.start();
      assert.strictEqual(connect.status, 'signed-out');
      assert.deepEqual([assigned, replacedLocation], [[], []]);
    });

    test('a realm that can’t be reached keeps the session for the next try', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() + 5 * 60 * 1000).toISOString());
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, { renew: 'unreachable' });
      await connect.start();
      await waitUntil(() => renewals().length === 1);
      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(connect.session?.token, TOKEN);
    });

    test('a request that goes out while a returning visitor’s expired session is renewed is sent again with the new one', async function (assert) {
      holdSession(TOKEN, new Date(Date.now() - 10 * HOUR).toISOString());
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus: 'sign-in-again' },
      });
      // The app doesn't wait for Connect to start before it asks for the page.
      let started = connect.start();
      let response = await network.authedFetch(`${SITE_REALM}index.json`);
      await started;
      assert.strictEqual(response.status, 200);
      assert.strictEqual(renewals().length, 1, 'one renewal');
      assert.strictEqual(connect.status, 'connected');
    });

    test('a request the realm refuses as expired renews the session', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus: 'sign-in-again' },
      });
      await connect.start();
      let response = await network.authedFetch(`${SITE_REALM}card.json`);
      assert.strictEqual(
        response.status,
        200,
        'the request is sent once more with the renewed session',
      );
      assert.deepEqual(
        requests
          .filter((r) => r.url === `${SITE_REALM}card.json`)
          .map((r) => r.authorization),
        [TOKEN, RENEWED_TOKEN],
      );
      assert.strictEqual(connect.session?.token, RENEWED_TOKEN);
      assert.strictEqual(connect.status, 'connected');
    });

    test('callers in one tab share one renewal request', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network);
      await connect.start();
      let results = await Promise.all([
        connect.renewSession(),
        connect.renewSession(),
      ]);
      assert.deepEqual(results, ['renewed', 'renewed']);
      assert.strictEqual(renewals().length, 1);
    });

    test('a tab renews with the session another tab stored, and asks no one when that is fresh', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network);
      await connect.start();
      // Another tab renewed first and stored its result.
      window.localStorage.setItem(
        'boxel-connect-session',
        JSON.stringify({
          [SITE_REALM]: {
            token: 'other.tab.token',
            realm: REALM,
            user: VISITOR,
            expiresAt: LATER,
          },
        }),
      );
      assert.strictEqual(await connect.renewSession(), 'renewed');
      assert.strictEqual(connect.session?.token, 'other.tab.token');
      assert.strictEqual(renewals().length, 0, 'no request of its own');
    });

    test('a request refused because another tab already renewed takes up the stored successor rather than ending it', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus: 'signed-out' },
      });
      await connect.start();
      // Another tab renewed; this one hasn't heard the storage event yet.
      window.localStorage.setItem(
        'boxel-connect-session',
        JSON.stringify({
          [SITE_REALM]: {
            token: RENEWED_TOKEN,
            realm: REALM,
            user: VISITOR,
            expiresAt: LATER,
          },
        }),
      );
      let response = await network.authedFetch(`${SITE_REALM}card.json`);
      assert.strictEqual(response.status, 200, 'sent again with the successor');
      assert.strictEqual(connect.session?.token, RENEWED_TOKEN);
      assert.strictEqual(connect.status, 'connected');
      assert.true(
        window.localStorage
          .getItem('boxel-connect-session')!
          .includes(RENEWED_TOKEN),
        'the successor stays stored for the other tabs',
      );
      assert.strictEqual(renewals().length, 0);
    });

    test('a refusal that arrives while another tab’s renewal holds the lock waits for it and takes up its successor rather than ending the session', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus: 'signed-out' },
      });
      await connect.start();
      // Another tab is mid-renewal: it holds the lock, and the realm has
      // already rotated the session, but the successor isn't stored yet.
      let finishRenewal!: () => void;
      let held = new Promise<void>((resolve) => (finishRenewal = resolve));
      let acquired = new Promise<void>((resolve) => {
        navigator.locks.request(`boxel-connect-renew:${SITE_REALM}`, () => {
          resolve();
          return held;
        });
      });
      await acquired;
      let pending = network.authedFetch(`${SITE_REALM}card.json`);
      await waitUntil(() =>
        requests.some((r) => r.url === `${SITE_REALM}card.json`),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        connect.status,
        'connected',
        'not ended while waiting',
      );
      assert.strictEqual(connect.error, undefined);
      window.localStorage.setItem(
        'boxel-connect-session',
        JSON.stringify({
          [SITE_REALM]: {
            token: RENEWED_TOKEN,
            realm: REALM,
            user: VISITOR,
            expiresAt: LATER,
          },
        }),
      );
      finishRenewal();
      let response = await pending;
      assert.strictEqual(response.status, 200, 'sent again with the successor');
      assert.strictEqual(connect.session?.token, RENEWED_TOKEN);
      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(connect.error, undefined);
      assert.true(
        window.localStorage
          .getItem('boxel-connect-session')!
          .includes(RENEWED_TOKEN),
        'the successor stays stored for the other tabs',
      );
    });

    test('taking up a session another tab stored clears the error an ended session left', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network, {
        dead: { token: TOKEN, connectStatus: 'signed-out' },
      });
      await connect.start();
      await network.authedFetch(`${SITE_REALM}card.json`);
      assert.ok(connect.error, 'the visitor was told');
      window.localStorage.setItem(
        'boxel-connect-session',
        JSON.stringify({
          [SITE_REALM]: {
            token: RENEWED_TOKEN,
            realm: REALM,
            user: VISITOR,
            expiresAt: LATER,
          },
        }),
      );
      globalThis.dispatchEvent(
        new StorageEvent('storage', { key: 'boxel-connect-session' }),
      );
      assert.strictEqual(connect.session?.token, RENEWED_TOKEN);
      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(connect.error, undefined, 'the stale error is gone');
    });

    test('another tab’s renewal, announced through storage, is picked up', async function (assert) {
      holdSession();
      window.location.href = PAGE;
      let { connect, network } = services(this.owner);
      mountSite(network);
      await connect.start();
      window.localStorage.setItem(
        'boxel-connect-session',
        JSON.stringify({
          [SITE_REALM]: {
            token: 'other.tab.token',
            realm: REALM,
            user: VISITOR,
            expiresAt: LATER,
          },
        }),
      );
      globalThis.dispatchEvent(
        new StorageEvent('storage', { key: 'boxel-connect-session' }),
      );
      assert.strictEqual(connect.session?.token, 'other.tab.token');
      assert.strictEqual(connect.status, 'connected');
      assert.strictEqual(renewals().length, 0);

      // Another tab disconnected.
      window.localStorage.setItem('boxel-connect-session', '{}');
      globalThis.dispatchEvent(
        new StorageEvent('storage', { key: 'boxel-connect-session' }),
      );
      assert.strictEqual(connect.session, undefined);
      assert.strictEqual(connect.status, 'signed-out');
    });
  });

  test('without the build flag nothing starts', async function (assert) {
    (ENV.featureFlags as Record<string, boolean>).boxelConnect = false;
    holdSession();
    window.location.href = PAGE;
    let { connect, realm, network } = services(this.owner);
    mountSite(network);
    await connect.start();
    assert.strictEqual(connect.status, 'unavailable');
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.deepEqual(requests, [], 'not even the status is asked');
  });
});
