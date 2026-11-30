import Service from '@ember/service';

import { setupTest } from 'ember-qunit';
import window from 'ember-window-mock';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import ENV from '@cardstack/host/config/environment';
import type BoxelConnectService from '@cardstack/host/services/boxel-connect';
import type NetworkService from '@cardstack/host/services/network';
import type RealmService from '@cardstack/host/services/realm';

import { setupFeatureFlag } from '../../helpers/feature-flags';

// A site served at a host URL with the `/` path prefix: its origin serves one
// realm, at the origin's root.
const SITE = 'http://attendance.site.test';
const SITE_REALM = `${SITE}/`;
const OTHER_REALM = 'http://elsewhere.test/realm/';
// The page as the app sees it while simulating host mode.
const PAGE = `${SITE}/check-in?hostModeOrigin=${encodeURIComponent(SITE)}`;
const VISITOR = '@visitor:localhost';
const NONCE = 'kept-nonce-0123456789';

// A connect session is only read for its claims on the site, never verified,
// so a header, payload and signature of any content is the whole shape.
function connectSession(claims: Record<string, unknown> = {}): string {
  let now = Math.floor(Date.now() / 1000);
  return `header.${btoa(
    JSON.stringify({
      user: VISITOR,
      realm: SITE_REALM,
      connection: 'a-connection',
      iat: now,
      exp: now + 60 * 60,
      ...claims,
    }),
  )}.signature`;
}

function handOff(token: string, nonce = NONCE) {
  return `${PAGE}#${new URLSearchParams({
    connectSession: token,
    connectNonce: nonce,
  })}`;
}

function realmSessions(): Record<string, string> {
  return JSON.parse(window.localStorage.getItem('boxel-session') ?? '{}');
}

module('Unit | Service | boxel-connect', function (hooks) {
  setupTest(hooks);
  setupWindowMock(hooks);
  setupFeatureFlag(hooks, 'hostModeV2');

  let mints: string[];
  let requests: { method: string; url: string; authorization: string | null }[];
  let replaced: { url: string | null | undefined; sessions: string | null }[];
  let originalReplaceState: History['replaceState'];
  let originalConsoleWarn: typeof console.warn;

  hooks.beforeEach(function () {
    mints = [];
    requests = [];
    replaced = [];
    window.sessionStorage.clear();
    window.localStorage.clear();
    // Taking the hand-off out of the address is recorded with what the realm
    // sessions held at that moment, which shows it came before the session
    // was used.
    originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => {
      replaced.push({
        url,
        sessions: window.localStorage.getItem('boxel-session'),
      });
      window.location.href = new URL(url ?? '', window.location.href).href;
    };
    originalConsoleWarn = console.warn;
    console.warn = () => {};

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
    console.warn = originalConsoleWarn;
  });

  function services(owner: any) {
    return {
      connect: owner.lookup('service:boxel-connect') as BoxelConnectService,
      realm: owner.lookup('service:realm') as RealmService,
      network: owner.lookup('service:network') as NetworkService,
    };
  }

  // The site's realm: it refuses a request carrying `refuse`, and answers
  // every other one, recording what each carried.
  function mountSite(network: NetworkService, refuse?: string) {
    network.mount(
      async (request: Request) => {
        if (
          !request.url.startsWith(SITE) &&
          !request.url.startsWith(OTHER_REALM)
        ) {
          return null;
        }
        let authorization = request.headers.get('Authorization');
        requests.push({
          method: request.method,
          url: request.url,
          authorization,
        });
        let headers = {
          'x-boxel-realm-url': request.url.startsWith(SITE)
            ? SITE_REALM
            : OTHER_REALM,
        };
        if (request.method === 'DELETE') {
          return new Response(null, { status: 204, headers });
        }
        if (refuse && authorization === refuse) {
          return new Response('{}', { status: 401, headers });
        }
        return new Response('{}', { status: 200, headers });
      },
      { prepend: true },
    );
  }

  test('a connect session that brings back the kept nonce is held for the site’s realm alone, after the fragment leaves the address', async function (assert) {
    let token = connectSession();
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = handOff(token);
    let { connect, realm, network } = services(this.owner);
    mountSite(network);

    connect.start();

    assert.strictEqual(replaced.length, 1, 'the address is rewritten once');
    assert.strictEqual(
      new URL(replaced[0].url ?? '', SITE).hash,
      '',
      'the fragment is taken out of the address',
    );
    assert.notOk(
      replaced[0].sessions?.includes(token),
      'before the session is held anywhere',
    );
    assert.true(connect.isConnected);
    assert.strictEqual(connect.connectedUser, VISITOR);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), token);
    assert.strictEqual(realm.token(`${OTHER_REALM}card`), undefined);
    assert.deepEqual(
      Object.keys(realmSessions()),
      [SITE_REALM],
      'the only session the site holds is its own realm’s',
    );
    assert.strictEqual(
      window.sessionStorage.getItem('boxel-connect-nonce'),
      null,
      'the nonce is spent',
    );

    await network.authedFetch(`${SITE_REALM}card.json`);
    await network.authedFetch(`${OTHER_REALM}card.json`);
    assert.deepEqual(
      requests.map((r) => [r.url, r.authorization]),
      [
        [`${SITE_REALM}card.json`, token],
        [`${OTHER_REALM}card.json`, null],
      ],
      'only the site’s realm is sent the session',
    );
    assert.deepEqual(mints, [], 'nothing is minted through Matrix');
    assert.strictEqual(
      window.localStorage.getItem('boxel-realm-server-session'),
      null,
      'no realm-server session is held',
    );
  });

  test('a connect session that brings back another nonce is refused', async function (assert) {
    let token = connectSession();
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = handOff(token, 'some-other-nonce-0123');
    let { connect, realm } = services(this.owner);

    connect.start();

    assert.strictEqual(new URL(window.location.href).hash, '');
    assert.false(connect.isConnected);
    assert.strictEqual(connect.connectedUser, undefined);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.deepEqual(realmSessions(), {});
    assert.strictEqual(
      window.sessionStorage.getItem('boxel-connect-nonce'),
      NONCE,
      'the page’s own connect can still come back',
    );
  });

  test('a connect session this tab never set off for is refused', async function (assert) {
    window.location.href = handOff(connectSession());
    let { connect, realm } = services(this.owner);

    connect.start();

    assert.false(connect.isConnected);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
  });

  test('a garbage session leaves the page an anonymous visitor', async function (assert) {
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = handOff('not-a-token');
    let { connect, realm, network } = services(this.owner);
    mountSite(network);

    connect.start();

    assert.strictEqual(new URL(window.location.href).hash, '');
    assert.false(connect.isConnected);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    let response = await network.authedFetch(`${SITE_REALM}card.json`);
    assert.strictEqual(response.status, 200, 'the page still loads its cards');
    assert.strictEqual(requests[0].authorization, null, 'anonymously');
  });

  test('a garbage fragment leaves the page an anonymous visitor', async function (assert) {
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = `${PAGE}#connectSession=%E0%A4%A&connectNonce`;
    let { connect } = services(this.owner);

    connect.start();

    assert.strictEqual(new URL(window.location.href).hash, '');
    assert.false(connect.isConnected);
  });

  test('a reload stays connected with the session the site holds', async function (assert) {
    let token = connectSession();
    window.localStorage.setItem(
      'boxel-connect-session',
      JSON.stringify({ realmURL: SITE_REALM, token }),
    );
    window.location.href = PAGE;
    let { connect, realm } = services(this.owner);

    connect.start();

    assert.true(connect.isConnected);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), token);
  });

  test('an expired session the site holds is forgotten', async function (assert) {
    let token = connectSession({ exp: Math.floor(Date.now() / 1000) - 60 });
    window.localStorage.setItem(
      'boxel-connect-session',
      JSON.stringify({ realmURL: SITE_REALM, token }),
    );
    window.location.href = PAGE;
    let { connect, realm } = services(this.owner);

    connect.start();

    assert.false(connect.isConnected);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.strictEqual(
      window.localStorage.getItem('boxel-connect-session'),
      null,
    );
  });

  test('disconnecting ends the connection on the server and forgets the session', async function (assert) {
    let token = connectSession();
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = handOff(token);
    let { connect, realm, network } = services(this.owner);
    mountSite(network);
    connect.start();

    await connect.disconnect();

    assert.deepEqual(requests, [
      {
        method: 'DELETE',
        url: `${SITE_REALM}_connect-session`,
        authorization: `Bearer ${token}`,
      },
    ]);
    assert.false(connect.isConnected);
    assert.strictEqual(connect.connectedUser, undefined);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.deepEqual(realmSessions(), {});
    assert.strictEqual(
      window.localStorage.getItem('boxel-connect-session'),
      null,
    );
  });

  test('a session the realm refuses is forgotten, and the site carries on anonymously without Matrix', async function (assert) {
    let token = connectSession();
    window.sessionStorage.setItem('boxel-connect-nonce', NONCE);
    window.location.href = handOff(token);
    let { connect, realm, network } = services(this.owner);
    mountSite(network, token);
    connect.start();

    let refused = await network.authedFetch(`${SITE_REALM}card.json`);
    assert.strictEqual(refused.status, 401);
    assert.false(connect.isConnected);
    assert.strictEqual(realm.token(`${SITE_REALM}card`), undefined);
    assert.deepEqual(realmSessions(), {});
    assert.deepEqual(mints, [], 'no session is minted through Matrix');

    let next = await network.authedFetch(`${SITE_REALM}card.json`);
    assert.strictEqual(next.status, 200);
    assert.strictEqual(requests.at(-1)?.authorization, null);
  });

  test('connecting sends the visitor to the secure origin’s sign-in with this page and a nonce it keeps', async function (assert) {
    window.location.href = `${PAGE}#section`;
    let { connect } = services(this.owner);

    connect.beginConnect();

    let landed = new URL(window.location.href);
    let signIn = new URL(ENV.secureOriginURL);
    assert.strictEqual(landed.origin, signIn.origin);
    assert.true(landed.pathname.endsWith('/sign-in'));
    assert.strictEqual(landed.search, '', 'nothing in the query string');
    let fragment = new URLSearchParams(landed.hash.slice(1));
    assert.strictEqual(fragment.get('connect'), PAGE, 'without its fragment');
    let nonce = fragment.get('nonce') ?? '';
    assert.true(nonce.length >= 16, 'a nonce of some length');
    assert.strictEqual(
      window.sessionStorage.getItem('boxel-connect-nonce'),
      nonce,
      'kept in this tab',
    );
  });
});
