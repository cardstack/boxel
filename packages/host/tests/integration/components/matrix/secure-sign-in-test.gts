import { click, render, waitFor, waitUntil } from '@ember/test-helpers';

import window from 'ember-window-mock';

import { module, test } from 'qunit';

import { Deferred } from '@cardstack/runtime-common';

import SecureSignIn from '@cardstack/host/components/matrix/secure-sign-in';
import ENV from '@cardstack/host/config/environment';
import {
  framing,
  noteRedirect,
  REDIRECT_GUARD_MS,
} from '@cardstack/host/lib/secure-sign-in';
import type MatrixService from '@cardstack/host/services/matrix-service';
import { withLoginNonce } from '@cardstack/host/utils/login-token';

import { setupMockMatrix } from '../../../helpers/mock-matrix';
import { setupRenderingTest } from '../../../helpers/setup';

const APP_PAGE = '/some/path?operatorModeState=%7B%7D';
// The app's own origin, read before any test sends the page elsewhere.
const APP_ORIGIN = window.location.origin;

function secureURL(page: string) {
  let url = new URL(ENV.secureOriginURL);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${page}`;
  return url;
}

// The sign-in a page sends the user to, with the nonce this tab now keeps
// in the page to come back to.
function signInURLFor(appPage: string) {
  let returnTo = new URL(appPage, APP_ORIGIN);
  returnTo.searchParams.set(
    'loginNonce',
    window.sessionStorage.getItem('boxel-login-nonce') ?? '',
  );
  let url = secureURL('sign-in');
  url.hash = new URLSearchParams({ return: returnTo.href }).toString();
  return url.href;
}

// `appPage` as the secure origin hands a sign-in this tab started back to
// it: with the tab's nonce in the query and `fragment` in place of its own.
function handedBack(appPage: string, fragment: string) {
  let url = new URL(
    withLoginNonce(new URL(appPage, window.location.origin).href),
  );
  return `${url.pathname}${url.search}#${fragment}`;
}

module('Integration | Component | matrix/secure-sign-in', function (hooks) {
  setupRenderingTest(hooks);

  // Answers the Matrix server's sign-out of a session.
  let answerSignOut: (accessToken?: string) => Promise<{}>;

  let { setLoginWithTokenInterceptor } = setupMockMatrix(hooks, {
    logoutInterceptor: (accessToken) => answerSignOut(accessToken),
  });

  hooks.beforeEach(function () {
    answerSignOut = async () => ({});
    window.sessionStorage.clear();
    window.location.href = APP_PAGE;
  });

  hooks.afterEach(function () {
    window.sessionStorage.clear();
  });

  function matrixService(testContext: any): MatrixService {
    return testContext.owner.lookup('service:matrix-service') as MatrixService;
  }

  test('a signed-out app sends the user to the secure origin with the page to come back to, and draws no sign-in form', async function (assert) {
    await render(<template><SecureSignIn /></template>);
    let expected = signInURLFor(APP_PAGE);
    assert.notStrictEqual(
      window.sessionStorage.getItem('boxel-login-nonce'),
      null,
      'the tab keeps a nonce for the sign-in it started',
    );

    assert.strictEqual(
      window.location.href,
      expected,
      'the page is replaced by the secure origin’s sign-in, `return` in its fragment',
    );
    assert.notOk(
      new URL(expected).search.includes('return'),
      'nothing naming a URL is in the query string',
    );
    assert
      .dom('h1[data-test-secure-sign-in-status]')
      .hasText('Taking you to sign in…', 'the status is the heading');
    assert
      .dom('[data-test-secure-sign-in-button]')
      .hasAttribute('href', expected, 'a plain link goes there too');
    assert.dom('input').doesNotExist('no field to type a credential into');
    assert.dom('iframe').doesNotExist('no credential frame');
  });

  test('a signed-out app names the account a link asks it to sign in as, and leaves it off the page to come back to', async function (assert) {
    window.location.href = `${APP_PAGE}&signInAs=${encodeURIComponent('@example-other:localhost')}`;
    let expectedReturn = new URL(APP_PAGE, window.location.origin).href;
    await render(<template><SecureSignIn /></template>);

    let landed = new URL(window.location.href);
    assert.strictEqual(
      landed.origin + landed.pathname,
      secureURL('sign-in').href,
    );
    let fragment = new URLSearchParams(landed.hash.slice(1));
    assert.strictEqual(fragment.get('user'), '@example-other:localhost');
    let returnTo = new URL(fragment.get('return') ?? '');
    returnTo.searchParams.delete('loginNonce');
    assert.strictEqual(
      returnTo.href,
      expectedReturn,
      'the page to come back to no longer asks for an account',
    );
  });

  test('coming back signed out moments after being sent stops sending the user round', async function (assert) {
    noteRedirect(Date.now() - 1000);
    await render(<template><SecureSignIn /></template>);

    assert.strictEqual(
      new URL(window.location.href).pathname,
      '/some/path',
      'the page stays where it is',
    );
    assert
      .dom('h1[data-test-secure-sign-in-status]')
      .hasText('Sign-in didn’t complete');
    assert
      .dom('[data-test-secure-sign-in-button]')
      .hasAttribute('href', signInURLFor(APP_PAGE));
  });

  test('a sign-in long after the last redirect is sent on as usual', async function (assert) {
    noteRedirect(Date.now() - REDIRECT_GUARD_MS - 1000);
    await render(<template><SecureSignIn /></template>);
    assert.strictEqual(window.location.href, signInURLFor(APP_PAGE));
  });

  test('a framed app is never navigated; its link opens the app in a page of its own, which signs in', async function (assert) {
    let originalIsFramed = framing.isFramed;
    framing.isFramed = () => true;
    try {
      await render(<template><SecureSignIn /></template>);
      assert.strictEqual(
        new URL(window.location.href).pathname,
        '/some/path',
        'the frame stays where it is',
      );
      assert
        .dom('[data-test-secure-sign-in-button]')
        .hasAttribute('target', '_blank')
        .hasAttribute('href', new URL(APP_PAGE, window.location.origin).href);
    } finally {
      framing.isFramed = originalIsFramed;
    }
  });

  test('the login token the secure origin hands back is redeemed and taken out of the address', async function (assert) {
    window.location.href = handedBack(APP_PAGE, 'loginToken=handed-over');
    let redeemed: string | undefined;
    setLoginWithTokenInterceptor((token: string) => {
      redeemed = token;
      return Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any);
    });
    let replaced: (string | null | undefined)[] = [];
    let originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => replaced.push(url);
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let started = false;
    service.start = (async () => {
      started = true;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => started);
      assert.strictEqual(redeemed, 'handed-over');
      assert.true(started, 'the session boots');
      assert.strictEqual(
        replaced.at(-1),
        APP_PAGE,
        'the spent token and its nonce are taken out of the address',
      );
      assert.strictEqual(
        new URL(window.location.href).host,
        new URL(window.location.origin).host,
        'and the app stays put rather than going back to sign in',
      );
      assert.strictEqual(
        window.sessionStorage.getItem('boxel-secure-sign-in-redirected-at'),
        null,
      );
    } finally {
      service.start = originalStart;
      (window.history as any).replaceState = originalReplaceState;
    }
  });

  test('a hand-off that names a device signs the app in as that device, and both leave the address', async function (assert) {
    window.location.href = handedBack(
      APP_PAGE,
      'loginToken=handed-over&deviceId=WINDOWBOUND',
    );
    let redeemed: { token: string; deviceId?: string } | undefined;
    setLoginWithTokenInterceptor((token: string, deviceId?: string) => {
      redeemed = { token, deviceId };
      return Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: deviceId,
      } as any);
    });
    let replaced: (string | null | undefined)[] = [];
    let originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => replaced.push(url);
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let started = false;
    service.start = (async () => {
      started = true;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => started);
      assert.deepEqual(redeemed, {
        token: 'handed-over',
        deviceId: 'WINDOWBOUND',
      });
      let address = new URL(replaced.at(-1) ?? '', 'http://x');
      assert.strictEqual(address.hash, '', 'neither is left in the fragment');
    } finally {
      service.start = originalStart;
      (window.history as any).replaceState = originalReplaceState;
    }
  });

  test('a sign-in that lands on the app’s root page shows the workspace chooser as soon as the session is up', async function (assert) {
    window.location.href = handedBack('/', 'loginToken=handed-over');
    setLoginWithTokenInterceptor(() =>
      Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any),
    );
    let operatorModeStateService = this.owner.lookup(
      'service:operator-mode-state-service',
    ) as any;
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let chooserOpenAtStart: boolean | undefined;
    service.start = (async () => {
      chooserOpenAtStart = operatorModeStateService.workspaceChooserOpened;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => chooserOpenAtStart !== undefined);
      assert.true(
        chooserOpenAtStart,
        'the chooser is open before the session that renders it is up',
      );
    } finally {
      service.start = originalStart;
    }
  });

  test('a sign-in that lands on the root page with an empty interact state shows the workspace chooser as soon as the session is up', async function (assert) {
    let emptyInteract = encodeURIComponent(
      JSON.stringify({
        stacks: [],
        submode: 'interact',
        workspaceChooserOpened: false,
      }),
    );
    window.location.href = handedBack(
      `/?operatorModeState=${emptyInteract}`,
      'loginToken=handed-over',
    );
    setLoginWithTokenInterceptor(() =>
      Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any),
    );
    let operatorModeStateService = this.owner.lookup(
      'service:operator-mode-state-service',
    ) as any;
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let chooserOpenAtStart: boolean | undefined;
    service.start = (async () => {
      chooserOpenAtStart = operatorModeStateService.workspaceChooserOpened;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => chooserOpenAtStart !== undefined);
      assert.true(chooserOpenAtStart);
    } finally {
      service.start = originalStart;
    }
  });

  test('a sign-in that lands on a page naming its own state leaves the workspace chooser to it', async function (assert) {
    window.location.href = handedBack(APP_PAGE, 'loginToken=handed-over');
    setLoginWithTokenInterceptor(() =>
      Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any),
    );
    let operatorModeStateService = this.owner.lookup(
      'service:operator-mode-state-service',
    ) as any;
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let chooserOpenAtStart: boolean | undefined;
    service.start = (async () => {
      chooserOpenAtStart = operatorModeStateService.workspaceChooserOpened;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => chooserOpenAtStart !== undefined);
      assert.false(chooserOpenAtStart);
    } finally {
      service.start = originalStart;
    }
  });

  test('a login token handed over in the fragment is redeemed and taken out of the address', async function (assert) {
    window.location.href = handedBack(APP_PAGE, 'loginToken=in-the-fragment');
    let redeemed: string | undefined;
    setLoginWithTokenInterceptor((token: string) => {
      redeemed = token;
      return Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any);
    });
    let replaced: (string | null | undefined)[] = [];
    let originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => replaced.push(url);
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let started = false;
    service.start = (async () => {
      started = true;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitUntil(() => started);
      assert.strictEqual(redeemed, 'in-the-fragment');
      assert.strictEqual(
        replaced.at(-1),
        APP_PAGE,
        'the address keeps its path and query, and loses the token',
      );
    } finally {
      service.start = originalStart;
      (window.history as any).replaceState = originalReplaceState;
    }
  });

  test('a session that fails to start after the token redeems says so, and keeps the guard', async function (assert) {
    window.location.href = handedBack(APP_PAGE, 'loginToken=handed-over');
    noteRedirect(Date.now() - 1000);
    setLoginWithTokenInterceptor(() =>
      Promise.resolve({
        access_token: 't',
        user_id: '@u:s',
        device_id: 'd',
      } as any),
    );
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    // `start()` signs out again on a failure after the Matrix login, rather
    // than throwing; this one never signs in.
    service.start = (async () => {}) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitFor('[data-test-secure-sign-in-landing="failed"]');
      assert
        .dom('[data-test-secure-sign-in-status]')
        .hasText('Sign-in didn’t complete');
      assert.dom('[data-test-secure-sign-in-button]').exists();
      assert.notStrictEqual(
        window.sessionStorage.getItem('boxel-secure-sign-in-redirected-at'),
        null,
        'the guard still stops the next signed-out arrival from redirecting',
      );
    } finally {
      service.start = originalStart;
    }
  });

  test('a spent login token says so, with a link to sign in again', async function (assert) {
    window.location.href = handedBack(APP_PAGE, 'loginToken=spent');
    setLoginWithTokenInterceptor(() =>
      Promise.reject({
        httpStatus: 403,
        errcode: 'M_FORBIDDEN',
        data: { errcode: 'M_FORBIDDEN', error: 'Invalid login token' },
      }),
    );
    await render(<template><SecureSignIn /></template>);
    await waitFor('[data-test-secure-sign-in-message]');
    assert
      .dom('[data-test-secure-sign-in-message]')
      .hasText(
        'This sign-in link has expired or was already used. Sign in again.',
      );
    assert.dom('[data-test-secure-sign-in-button]').exists();
  });

  // ADR 005 §1.7: a crafted link carrying a login token for someone else's
  // account doesn't sign the app in as them.
  test('a login token in the fragment that this tab never asked for is not redeemed; the user goes to sign in', async function (assert) {
    window.location.href = `${APP_PAGE}#loginToken=crafted`;
    let redeemed = false;
    setLoginWithTokenInterceptor(() => {
      redeemed = true;
      return Promise.resolve({
        access_token: 't',
        user_id: '@attacker:s',
        device_id: 'd',
      } as any);
    });
    await render(<template><SecureSignIn /></template>);
    assert.false(redeemed, 'the token is never redeemed');
    assert.strictEqual(
      window.location.href,
      signInURLFor(APP_PAGE),
      'the user is sent to sign in as usual',
    );
  });

  test('a login token in the query names its account and signs in only once the user agrees', async function (assert) {
    window.location.href = `${APP_PAGE}&loginToken=from-a-link`;
    let redeemed: string | undefined;
    setLoginWithTokenInterceptor((token: string) => {
      redeemed = token;
      return Promise.resolve({
        access_token: 't',
        user_id: '@linked:s',
        device_id: 'd',
      } as any);
    });
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let startedWith: any;
    service.start = (async (opts: any) => {
      startedWith = opts?.auth;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitFor('[data-test-confirm-sign-in]');
      assert.strictEqual(redeemed, 'from-a-link');
      assert.strictEqual(startedWith, undefined, 'nothing signs in yet');
      assert
        .dom('[data-test-confirm-sign-in-account]')
        .hasText('@linked:s', 'the account is named');
      assert
        .dom('[data-test-confirm-sign-in-accept]')
        .hasText('Continue as @linked:s');
      await click('[data-test-confirm-sign-in-accept]');
      await waitUntil(() => startedWith);
      assert.strictEqual(startedWith.user_id, '@linked:s');
    } finally {
      service.start = originalStart;
    }
  });

  test('turning down the account a query login token names ends its session and goes to sign in without waiting for that', async function (assert) {
    window.location.href = `${APP_PAGE}&loginToken=from-a-link`;
    setLoginWithTokenInterceptor(() =>
      Promise.resolve({
        access_token: 'declined-token',
        user_id: '@linked:s',
        device_id: 'd',
      } as any),
    );
    let service = matrixService(this);
    let originalStart = service.start.bind(service);
    let started = false;
    let signedOut: (string | undefined)[] = [];
    let answer = new Deferred<{}>();
    answerSignOut = (accessToken) => {
      signedOut.push(accessToken);
      return answer.promise;
    };
    service.start = (async () => {
      started = true;
    }) as typeof service.start;
    try {
      await render(<template><SecureSignIn /></template>);
      await waitFor('[data-test-confirm-sign-in]');
      await click('[data-test-confirm-sign-in-decline]');
      assert.deepEqual(signedOut, ['declined-token'], 'its session is ended');
      assert.false(started, 'it never signs in');
      assert.strictEqual(window.location.href, signInURLFor(APP_PAGE));
    } finally {
      service.start = originalStart;
      answer.fulfill({});
    }
  });

  test('a password reset link sent to the app goes on to the secure origin’s reset page', async function (assert) {
    window.location.href =
      '/?clientSecret=a-secret#email=someone%40example.test&sid=a-sid';
    await render(<template><SecureSignIn /></template>);
    let landed = new URL(window.location.href);
    let expected = secureURL('reset-password');
    assert.strictEqual(
      landed.origin + landed.pathname,
      expected.origin + expected.pathname,
    );
    assert.strictEqual(landed.search, '', 'nothing rides in the query string');
    assert.false(
      landed.searchParams.has('clientSecret'),
      'the secret is not in the query string',
    );
    let fragment = new URLSearchParams(landed.hash.slice(1));
    assert.strictEqual(fragment.get('clientSecret'), 'a-secret');
    assert.strictEqual(fragment.get('sid'), 'a-sid');
    assert.strictEqual(fragment.get('email'), 'someone@example.test');
  });
});
