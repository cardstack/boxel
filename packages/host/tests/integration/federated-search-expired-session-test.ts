import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { module, test } from 'qunit';

import type { CardError } from '@cardstack/runtime-common';

import type { ExtendedClient } from '@cardstack/host/services/matrix-sdk-loader';
import { createAuthErrorGuard } from '@cardstack/host/utils/auth-error-guard';
import {
  RealmServerSessionLocalStorageKey,
  SessionLocalStorageKey,
} from '@cardstack/host/utils/local-storage-keys';

import { setupIntegrationTestRealm, setupLocalIndexing } from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupRenderingTest } from '../helpers/setup';

const PRIVATE_REALM_URL = 'https://private-realm.example.com/realm/';
const SEARCH_URL = 'https://private-realm.example.com/_federated-search';

// The host reads a session token's claims and never verifies it, so a header
// and a payload are all a token needs here.
function sessionToken(secondsUntilExpiry: number): string {
  let exp = Math.floor(Date.now() / 1000) + secondsUntilExpiry;
  return `header.${btoa(JSON.stringify({ exp }))}`;
}

// A render races its work against the auth guard, and a refused federated
// search reaches it only through the guard's event: the search itself settles
// on no rows. So what the guard hears decides whether a card's HTML is stored
// with an empty query field or the render fails and the last good HTML stays.
module('Integration | federated search | expired session', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  // Nobody signs in, as in a prerender tab, so no session can be minted to
  // replace the one a search was refused with.
  let mockMatrixUtils = setupMockMatrix(hooks);

  let guard: ReturnType<typeof createAuthErrorGuard>;

  hooks.beforeEach(async function () {
    // Mounts the realm server the host's services call as they start.
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      contents: {},
      skipBootIndex: true,
    });
    guard = createAuthErrorGuard();
    guard.register();
  });

  hooks.afterEach(function () {
    guard.unregister();
    window.localStorage.removeItem(SessionLocalStorageKey);
    window.localStorage.removeItem(RealmServerSessionLocalStorageKey);
  });

  // Sends one search and answers with what the render's guard heard of it.
  async function search(opts: {
    token?: string;
    status: number;
    body: unknown;
  }): Promise<{ reported: CardError | undefined; authorization: unknown }> {
    if (opts.token) {
      window.localStorage.setItem(
        SessionLocalStorageKey,
        JSON.stringify({ [PRIVATE_REALM_URL]: opts.token }),
      );
    }
    let authorization: unknown = 'the search was never sent';
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        if (request.url !== SEARCH_URL) {
          return null;
        }
        authorization = request.headers.get('Authorization');
        return new Response(JSON.stringify(opts.body), {
          status: opts.status,
        });
      },
      { prepend: true },
    );
    let response = await getService('realm-server').maybeAuthedFetchForRealms(
      SEARCH_URL,
      [PRIVATE_REALM_URL],
      { method: 'QUERY', body: '{}' },
    );
    if (response.status !== opts.status) {
      throw new Error(`the caller got ${response.status}, not the answer sent`);
    }
    let reported: CardError | undefined;
    try {
      await guard.race(async () => undefined);
    } catch (error) {
      reported = error as CardError;
    }
    return { reported, authorization };
  }

  test('a search refused because its expired session was left off reports the expiry', async function (assert) {
    let { reported, authorization } = await search({
      token: sessionToken(-60),
      status: 401,
      body: {
        errors: [`Authorization required for realms: ${PRIVATE_REALM_URL}`],
      },
    });

    assert.strictEqual(authorization, null, 'the expired session is not sent');
    assert.true(reported?.sessionExpired, 'the render hears of the expiry');
    assert.strictEqual(reported?.status, 401);
  });

  test('a search whose session expires on the way to the server reports the expiry', async function (assert) {
    let token = sessionToken(600);
    let { reported, authorization } = await search({
      token,
      status: 401,
      body: { errors: ['Token expired'] },
    });

    assert.strictEqual(authorization, `Bearer ${token}`);
    assert.true(reported?.sessionExpired, 'the render hears of the expiry');
  });

  test('a search whose session was revoked reports it as over', async function (assert) {
    let token = sessionToken(600);
    let { reported, authorization } = await search({
      token,
      status: 401,
      body: { errors: ['Session revoked'] },
    });

    assert.strictEqual(authorization, `Bearer ${token}`);
    assert.true(reported?.sessionExpired, 'the render hears of the refusal');
  });

  test('a search refused for any other reason leaves the render to carry on', async function (assert) {
    let { reported: unreadable } = await search({
      token: sessionToken(600),
      status: 403,
      body: { errors: ['Insufficient permissions'] },
    });
    assert.strictEqual(unreadable, undefined, 'a realm it may not read');

    let { reported: invalid } = await search({
      token: sessionToken(600),
      status: 401,
      body: { errors: ['Token invalid'] },
    });
    assert.strictEqual(invalid, undefined, 'a live session that is refused');
  });

  test('a search refused with no session to send leaves the render to carry on', async function (assert) {
    let { reported } = await search({
      status: 401,
      body: {
        errors: [`Authorization required for realms: ${PRIVATE_REALM_URL}`],
      },
    });

    assert.strictEqual(reported, undefined);
  });

  test('a search answered without its expired session reports the expiry', async function (assert) {
    let { reported, authorization } = await search({
      token: sessionToken(-60),
      status: 200,
      body: { data: [], meta: { page: { total: 0 } } },
    });

    assert.strictEqual(authorization, null);
    assert.true(
      reported?.sessionExpired,
      'the rows may be only those open to a caller who is not signed in',
    );
  });

  test('a search answered without its expired realm-server session reports the expiry', async function (assert) {
    let realmServer = getService('realm-server');
    // The session stays expired: the refresher would otherwise replace it.
    realmServer.waitForTokenRefresh = () => new Promise<void>(() => {});
    window.localStorage.setItem(
      RealmServerSessionLocalStorageKey,
      sessionToken(-60),
    );
    // The service restores its stored session when it is handed a client.
    realmServer.setClient({
      getUserId: () => null,
    } as unknown as ExtendedClient);

    let { reported, authorization } = await search({
      status: 200,
      body: { data: [], meta: { page: { total: 0 } } },
    });

    assert.strictEqual(authorization, null, 'the expired session is not sent');
    assert.true(reported?.sessionExpired, 'the render hears of the expiry');
  });
});
