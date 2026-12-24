import { click, settled, visit, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
import { MatrixError } from 'matrix-js-sdk';
import { module, test } from 'qunit';

import { Deferred } from '@cardstack/runtime-common';

import ENV from '@cardstack/host/config/environment';
import {
  noteRedirect,
  stripSignInAs,
} from '@cardstack/host/lib/secure-sign-in';
import { withLoginNonce } from '@cardstack/host/utils/login-token';

import {
  setupLocalIndexing,
  setupAcceptanceTestRealm,
  testRealmURL,
  setupAuthEndpoints,
  setupUserSubscription,
  SYSTEM_CARD_FIXTURE_CONTENTS,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';

// `boxel browse` on a profile with no Matrix token opens the app with
// `?signInAs=<the profile's account>`, never a credential.
module('Acceptance | sign in as', function (hooks) {
  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);

  // Each sign-out the Matrix server was asked for: the session it ends, and
  // whether an account was up in the app when it was sent.
  let signOuts: { accessToken?: string; whileSignedIn: boolean }[];
  // How the Matrix server answers a sign-out.
  let answerSignOut: () => Promise<{}>;

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    loginWithTokenInterceptor: async () => {
      // The app has taken the token out of the address by now, which
      // the recorded `replaceState` below doesn't do to the window mock.
      window.location.href = '/';
      return {
        access_token: 'incoming-access-token',
        device_id: 'incoming-device-id',
        user_id: '@example-other:localhost',
      };
    },
    logoutInterceptor: async (accessToken) => {
      signOuts.push({
        accessToken,
        whileSignedIn: getService('matrix-service').isLoggedIn,
      });
      return answerSignOut();
    },
  });

  hooks.beforeEach(async function () {
    signOuts = [];
    answerSignOut = async () => ({});
    window.sessionStorage.clear();
    setupUserSubscription();
    setupAuthEndpoints();
    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: { ...SYSTEM_CARD_FIXTURE_CONTENTS },
    });
  });

  // The window mock has no history of its own, so the addresses the app
  // replaces its own with are recorded here instead of reaching the runner's.
  let replaced: string[];
  let originalReplaceState: History['replaceState'];

  hooks.beforeEach(function () {
    replaced = [];
    originalReplaceState = window.history.replaceState;
    (window.history as any).replaceState = (
      _state: unknown,
      _title: string,
      url?: string | null,
    ) => {
      if (url) {
        replaced.push(url);
      }
    };
  });

  hooks.afterEach(function () {
    // Lets go of any account a test left held for a sign-in.
    stripSignInAs();
    window.sessionStorage.clear();
    (window.history as any).replaceState = originalReplaceState;
  });

  function landedOnSecureSignIn() {
    let landed = new URL(window.location.href);
    let signIn = new URL(ENV.secureOriginURL);
    signIn.pathname = `${signIn.pathname.replace(/\/+$/, '')}/sign-in`;
    return landed.origin + landed.pathname === signIn.href
      ? new URLSearchParams(landed.hash.slice(1))
      : undefined;
  }

  async function open(path: string) {
    window.location.href = path;
    await visit(path);
  }

  // The app's address, as it replaced it, is the page it was opened on
  // without the account.
  function droppedSignInAs() {
    return replaced.includes('/');
  }

  test('already the account the link names, the app opens and drops it from the address', async function (assert) {
    await open(`/?signInAs=${encodeURIComponent('@testuser:localhost')}`);

    assert.true(getService('matrix-service').isLoggedIn);
    assert.dom('[data-test-secure-sign-in-landing]').doesNotExist();
    assert.true(droppedSignInAs(), 'the account is taken out of the address');
  });

  test('signed in as another account, the app sends the user to sign in as the one the link names', async function (assert) {
    await open(`/?signInAs=${encodeURIComponent('@example-other:localhost')}`);

    let fragment = landedOnSecureSignIn();
    assert.ok(fragment, 'the app goes to the secure origin’s sign-in');
    assert.strictEqual(fragment!.get('user'), '@example-other:localhost');
    assert.false(
      new URL(fragment!.get('return')!).searchParams.has('signInAs'),
      'the page to come back to asks for no account',
    );
    assert.false(
      getService('matrix-service').isLoggedIn,
      'the stored account is not booted',
    );
  });

  test('a dead session for the account the link names still asks to sign in as that account', async function (assert) {
    // The stored session is the named account's, but the server has ended
    // it: starting it fails and signs the app out, as `start()` does.
    let matrixService = getService('matrix-service');
    matrixService.start = (async () => {
      await matrixService.logout();
    }) as typeof matrixService.start;

    await open(`/?signInAs=${encodeURIComponent('@testuser:localhost')}`);

    let fragment = landedOnSecureSignIn();
    assert.ok(fragment, 'the app goes to the secure origin’s sign-in');
    assert.strictEqual(fragment!.get('user'), '@testuser:localhost');
    assert.false(droppedSignInAs(), 'the account stays until it signs in');
  });

  test('a link naming an account in any other shape is ignored', async function (assert) {
    await open(`/?signInAs=${encodeURIComponent('testuser')}`);
    await waitFor('[data-test-dashboard]');

    assert.true(getService('matrix-service').isLoggedIn);
    assert.strictEqual(landedOnSecureSignIn(), undefined);
  });

  test('back from the secure origin without switching, the app opens as the stored account', async function (assert) {
    noteRedirect(Date.now() - 1000);
    await open(`/?signInAs=${encodeURIComponent('@example-other:localhost')}`);
    await waitFor('[data-test-dashboard]');

    assert.true(getService('matrix-service').isLoggedIn);
    assert.true(droppedSignInAs(), 'the account is taken out of the address');
  });

  module('switching accounts', function (hooks) {
    // What the app reported as an error, and whether an account was up then.
    let reported: { message: string; whileSignedIn: boolean }[];
    let originalReportError: typeof globalThis.reportError;

    hooks.beforeEach(function () {
      reported = [];
      originalReportError = globalThis.reportError;
      globalThis.reportError = (e: unknown) =>
        reported.push({
          message: String(e),
          whileSignedIn: getService('matrix-service').isLoggedIn,
        });
    });

    hooks.afterEach(function () {
      globalThis.reportError = originalReportError;
    });

    // Back from a sign-in this tab started on the secure origin. The switch
    // ends by refreshing the route, which aborts the visit's own transition.
    async function comeBackWithToken() {
      window.location.href = `${withLoginNonce(new URL('/', window.location.origin).href)}#loginToken=handed-over`;
      try {
        await visit('/');
      } catch (e: any) {
        if (e.message !== 'TransitionAborted') {
          throw e;
        }
      }
    }

    test('the new account opens before the old session’s sign-out is answered, and a sign-out that then fails is reported', async function (assert) {
      let answer = new Deferred<{}>();
      answerSignOut = () => answer.promise;
      let opened = comeBackWithToken();
      try {
        await waitFor('[data-test-dashboard]', { timeout: 20_000 });

        let matrixService = getService('matrix-service');
        assert.true(matrixService.isLoggedIn);
        assert.strictEqual(matrixService.userId, '@example-other:localhost');
        assert.deepEqual(
          signOuts,
          [{ accessToken: 'mock-access-token', whileSignedIn: false }],
          'the old session’s sign-out was sent before the new account was up',
        );
        assert.deepEqual(reported, [], 'nothing has failed yet');

        answer.reject(new Error('the Matrix server is down'));
        await waitUntil(() => reported.length > 0, { timeout: 20_000 });

        assert.strictEqual(reported.length, 1);
        assert.true(reported[0].message.includes('the Matrix server is down'));
        assert.true(
          matrixService.isLoggedIn,
          'the new account stays signed in',
        );
      } finally {
        answer.fulfill({});
        await opened;
      }
    });

    test('a sign-out that fails while the new account boots is reported once that account is up', async function (assert) {
      answerSignOut = async () => {
        throw new Error('the Matrix server is down');
      };
      await comeBackWithToken();
      await waitUntil(() => reported.length > 0, { timeout: 20_000 });

      assert.strictEqual(reported.length, 1);
      assert.true(reported[0].message.includes('the Matrix server is down'));
      assert.true(
        reported[0].whileSignedIn,
        'client telemetry, which is off between sessions, can record it',
      );
    });

    test('a switch away from a session that had already ended reports nothing', async function (assert) {
      answerSignOut = async () => {
        throw new MatrixError(
          { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token passed.' },
          401,
        );
      };
      await comeBackWithToken();
      await waitFor('[data-test-dashboard]', { timeout: 20_000 });
      await settled();

      assert.strictEqual(signOuts.length, 1);
      assert.strictEqual(
        getService('matrix-service').userId,
        '@example-other:localhost',
      );
      assert.deepEqual(reported, []);
    });
  });

  test('turning down a link to another account opens the current one before the declined session’s sign-out is answered', async function (assert) {
    let answer = new Deferred<{}>();
    answerSignOut = () => answer.promise;
    try {
      await open('/?loginToken=from-a-link');
      assert
        .dom('[data-test-confirm-sign-in-account]')
        .hasText('@example-other:localhost');
      await click('[data-test-confirm-sign-in-decline]');
      await waitFor('[data-test-dashboard]', { timeout: 20_000 });

      assert.dom('[data-test-confirm-sign-in]').doesNotExist();
      assert.strictEqual(
        getService('matrix-service').userId,
        '@testuser:localhost',
      );
      assert.deepEqual(
        signOuts.map(({ accessToken }) => accessToken),
        ['incoming-access-token'],
        'only the declined session is signed out',
      );
    } finally {
      answer.fulfill({});
    }
  });
});
