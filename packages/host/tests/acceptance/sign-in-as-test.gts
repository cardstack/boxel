import { visit, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import window from 'ember-window-mock';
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
  // While set, the Matrix server answers no sign-out until it settles.
  let signOutAnswer: Deferred<{}> | undefined;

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
      return (await signOutAnswer?.promise) ?? {};
    },
  });

  hooks.beforeEach(async function () {
    signOuts = [];
    signOutAnswer = undefined;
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

  test('a switch opens the new account before the old session’s sign-out is answered, and reports a sign-out that fails', async function (assert) {
    signOutAnswer = new Deferred<{}>();
    let reported: unknown[] = [];
    let originalReportError = globalThis.reportError;
    globalThis.reportError = (e: unknown) => reported.push(e);
    // Back from a sign-in this tab started on the secure origin. The switch
    // ends by refreshing the route, which aborts this visit's own transition.
    window.location.href = `${withLoginNonce(new URL('/', window.location.origin).href)}#loginToken=handed-over`;
    let opened = visit('/').catch((e) => {
      if (e.message !== 'TransitionAborted') {
        throw e;
      }
    });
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

      signOutAnswer.reject(new Error('the Matrix server is down'));
      await waitUntil(() => reported.length > 0);

      assert.strictEqual(reported.length, 1);
      assert.true(String(reported[0]).includes('the Matrix server is down'));
      assert.true(matrixService.isLoggedIn, 'the new account stays signed in');
    } finally {
      signOutAnswer.fulfill({});
      await opened;
      globalThis.reportError = originalReportError;
    }
  });
});
