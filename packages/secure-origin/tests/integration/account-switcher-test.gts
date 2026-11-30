import { click, fillIn, findAll, render, waitFor } from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import { forgetSession, storeSession } from '../../src/security/session.js';
import { navigation } from '../../src/shell/navigation.js';
import SignInPage from '../../src/shell/sign-in/sign-in-page.gts';
import SignOutPage from '../../src/shell/sign-in/sign-out-page.gts';
import { setupWaitedBrowserWork, waitedFetch } from '../helpers/waiters.ts';

// The account chooser: a page opened to switch accounts lists the accounts
// this browser can be without signing in again, and hands the chosen one's
// sign-in back to the app.

const REALM_SERVER = 'https://realm-server.test/';
const APP = 'https://app.test';
const RETURN = `${APP}/some/path`;
const ACCOUNTS_KEY = 'boxel-secure-accounts';
const SESSION_KEY = 'boxel-secure-session';

const HEAD_TEACHER = {
  token: 'head-teacher-session',
  user: '@avery.allen:example.test',
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const INSTRUCTOR = {
  token: 'instructor-session',
  user: '@alex.walker:example.test',
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const GUARDIAN = {
  token: 'guardian-session',
  user: '@emery.clark:example.test',
  expiresAt: '2099-01-01T00:00:00.000Z',
};

type Answer = { status: number; body?: unknown };
type Request = { method: string; path: string; body: any; token?: string };
type Route = (request: Request) => Answer;

function json(status: number, body: unknown): Answer {
  return { status, body };
}

const MINTS: Record<string, Route> = {
  'POST _secure-session/login-token': () =>
    json(201, {
      data: {
        type: 'login-token',
        attributes: { loginToken: 'a-login-token', expiresInMs: 120000 },
      },
    }),
};
// Every session presented is still signed in.
const LIVE: Record<string, Route> = {
  'GET _secure-session': () => json(200, { data: { attributes: {} } }),
};

module('Integration | account switcher', function (hooks) {
  setupRenderingTest(hooks);
  setupWaitedBrowserWork(hooks);

  let requests: Request[];
  let navigations: { how: 'assign' | 'replace'; url: string }[];
  let originalFetch = window.fetch;
  let originalNavigation = { ...navigation };
  let originalURL: string;
  let metas: HTMLMetaElement[];

  function serve(...routes: Record<string, Route>[]) {
    let table: Record<string, Route> = Object.assign({}, ...routes);
    window.fetch = waitedFetch(async (input, init = {}) => {
      let url = new URL(String(input));
      let method = init.method ?? 'GET';
      let request: Request = {
        method,
        path: url.pathname.replace(/^\//, ''),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        token: new Headers(init.headers)
          .get('Authorization')
          ?.replace(/^Bearer /, ''),
      };
      requests.push(request);
      let route = table[`${method} ${request.path}`];
      let answer = route
        ? route(request)
        : json(404, { errors: [{ status: 404, code: 'not-found' }] });
      return new Response(JSON.stringify(answer.body ?? {}), {
        status: answer.status,
        headers: { 'Content-Type': 'application/vnd.api+json' },
      });
    });
  }

  function addMeta(name: string, content: string) {
    let meta = document.createElement('meta');
    meta.name = name;
    meta.content = content;
    document.head.append(meta);
    metas.push(meta);
  }

  function visit(fragment: Record<string, string>) {
    history.replaceState(
      null,
      '',
      `/secure/sign-in#${new URLSearchParams(fragment)}`,
    );
  }

  function setAside(...sessions: (typeof HEAD_TEACHER)[]) {
    localStorage.setItem(
      ACCOUNTS_KEY,
      JSON.stringify(Object.fromEntries(sessions.map((s) => [s.user, s]))),
    );
  }

  function accountsSetAside(): string[] {
    return Object.keys(JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? '{}'));
  }

  function currentSession() {
    return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
  }

  hooks.beforeEach(function () {
    originalURL = window.location.href;
    requests = [];
    navigations = [];
    metas = [];
    navigation.assign = (url: string) => {
      navigations.push({ how: 'assign', url });
    };
    navigation.replace = (url: string) => {
      navigations.push({ how: 'replace', url });
    };
    addMeta('boxel-realm-server-url', REALM_SERVER);
    addMeta('boxel-app-origins', APP);
    forgetSession();
    localStorage.removeItem(ACCOUNTS_KEY);
    sessionStorage.clear();
  });

  hooks.afterEach(function () {
    window.fetch = originalFetch;
    Object.assign(navigation, originalNavigation);
    for (let meta of metas) {
      meta.remove();
    }
    forgetSession();
    localStorage.removeItem(ACCOUNTS_KEY);
    sessionStorage.clear();
    history.replaceState(null, '', originalURL);
  });

  test('a page opened to switch lists the signed-in account and offers another', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(HEAD_TEACHER);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-account-chooser]');
    assert.strictEqual(window.location.hash, '', 'the fragment is taken out');
    assert.dom(`[data-test-secure-account="${HEAD_TEACHER.user}"]`).exists();
    assert.dom('[data-test-secure-account-current]').hasText('Signed in');
    assert.dom('[data-test-secure-account-use-another]').exists();
    assert.deepEqual(navigations, [], 'nothing is handed over before a choice');
  });

  test('a plain sign-in the app started still hands over without a chooser', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(HEAD_TEACHER);
    visit({ return: RETURN });
    await render(SignInPage);
    assert.deepEqual(navigations, [
      { how: 'replace', url: `${RETURN}#loginToken=a-login-token` },
    ]);
    assert.deepEqual(accountsSetAside(), [], 'nothing is set aside');
  });

  test('using another account sets the current one aside and asks the app to keep its windows', async function (assert) {
    serve(LIVE, MINTS, {
      'POST _secure-session': () =>
        json(201, { data: { attributes: INSTRUCTOR } }),
    });
    storeSession(HEAD_TEACHER);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click('[data-test-secure-account-use-another]');
    assert.deepEqual(accountsSetAside(), [HEAD_TEACHER.user]);
    assert.strictEqual(currentSession(), null, 'the window is signed out');
    assert.false(
      requests.some((r) => r.method === 'DELETE'),
      'the account set aside is not signed out on the server',
    );
    await waitFor('[data-test-secure-sign-in-form]');
    await fillIn('[data-test-secure-username]', 'alex.walker');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    assert.deepEqual(currentSession(), INSTRUCTOR);
    assert.deepEqual(navigations, [
      {
        how: 'replace',
        url: `${RETURN}#loginToken=a-login-token&keepWindows=1`,
      },
    ]);
    let mint = requests.find((r) => r.path === '_secure-session/login-token');
    assert.strictEqual(mint?.token, INSTRUCTOR.token);
  });

  test('choosing an account set aside switches to it with no password', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    setAside(HEAD_TEACHER, GUARDIAN);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-account-chooser]');
    assert.deepEqual(
      findAll('[data-test-secure-account]').map((el) =>
        el.getAttribute('data-test-secure-account'),
      ),
      [INSTRUCTOR.user, HEAD_TEACHER.user, GUARDIAN.user],
    );
    await click(`[data-test-secure-account="${HEAD_TEACHER.user}"]`);
    assert.deepEqual(currentSession(), HEAD_TEACHER);
    assert.deepEqual(
      accountsSetAside().sort(),
      [INSTRUCTOR.user, GUARDIAN.user].sort(),
    );
    assert.false(
      requests.some((r) => r.path === '_secure-session' && r.method === 'POST'),
      'no password sign-in is made',
    );
    let mint = requests.find((r) => r.path === '_secure-session/login-token');
    assert.strictEqual(mint?.token, HEAD_TEACHER.token);
    assert.deepEqual(navigations, [
      {
        how: 'replace',
        url: `${RETURN}#loginToken=a-login-token&keepWindows=1`,
      },
    ]);
  });

  test('an account set aside whose session has ended asks for its password in its row', async function (assert) {
    serve(MINTS, {
      'GET _secure-session': (request) =>
        request.token === HEAD_TEACHER.token
          ? json(401, { errors: [{ status: 401, code: 'signed-out' }] })
          : json(200, { data: { attributes: {} } }),
    });
    storeSession(INSTRUCTOR);
    setAside(HEAD_TEACHER);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click(`[data-test-secure-account="${HEAD_TEACHER.user}"]`);
    await waitFor(
      `[data-test-secure-account-password-form="${HEAD_TEACHER.user}"]`,
    );
    assert
      .dom(
        `[data-test-secure-account-row="${HEAD_TEACHER.user}"] [data-test-secure-account-needs-password]`,
      )
      .hasText('Password needed');
    assert.deepEqual(
      currentSession(),
      INSTRUCTOR,
      'the window goes back to the account it had',
    );
    assert.deepEqual(
      accountsSetAside(),
      [HEAD_TEACHER.user],
      'it stays listed',
    );
    assert.deepEqual(navigations, [], 'nothing is handed over');
  });

  test('signing in again in a row hands the account over and keeps the one before', async function (assert) {
    serve(LIVE, MINTS, {
      'POST _secure-session': () =>
        json(201, { data: { attributes: HEAD_TEACHER } }),
    });
    storeSession(INSTRUCTOR);
    localStorage.setItem(
      ACCOUNTS_KEY,
      JSON.stringify({ [HEAD_TEACHER.user]: { user: HEAD_TEACHER.user } }),
    );
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    assert
      .dom(
        `[data-test-secure-account-row="${HEAD_TEACHER.user}"] [data-test-secure-account-needs-password]`,
      )
      .exists('an account with no session is listed as needing its password');
    await click(`[data-test-secure-account="${HEAD_TEACHER.user}"]`);
    await fillIn(
      `[data-test-secure-account-password="${HEAD_TEACHER.user}"]`,
      'a-password',
    );
    await click(`[data-test-secure-account-sign-in="${HEAD_TEACHER.user}"]`);
    let signIn = requests.find(
      (r) => r.method === 'POST' && r.path === '_secure-session',
    );
    assert.strictEqual(
      signIn?.body.data.attributes.username,
      HEAD_TEACHER.user,
      'signs in as that account',
    );
    assert.deepEqual(currentSession(), HEAD_TEACHER);
    assert.deepEqual(accountsSetAside(), [INSTRUCTOR.user]);
    assert.deepEqual(navigations, [
      {
        how: 'replace',
        url: `${RETURN}#loginToken=a-login-token&keepWindows=1`,
      },
    ]);
  });

  test('a refused password is said in the row', async function (assert) {
    serve(LIVE, MINTS, {
      'POST _secure-session': () =>
        json(401, {
          errors: [{ status: 401, code: 'invalid-credentials', detail: 'no' }],
        }),
    });
    storeSession(INSTRUCTOR);
    localStorage.setItem(
      ACCOUNTS_KEY,
      JSON.stringify({ [HEAD_TEACHER.user]: { user: HEAD_TEACHER.user } }),
    );
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click(`[data-test-secure-account="${HEAD_TEACHER.user}"]`);
    await fillIn(
      `[data-test-secure-account-password="${HEAD_TEACHER.user}"]`,
      'wrong',
    );
    await click(`[data-test-secure-account-sign-in="${HEAD_TEACHER.user}"]`);
    assert
      .dom(`[data-test-secure-account-password-form="${HEAD_TEACHER.user}"]`)
      .includesText('check your credentials');
    assert.deepEqual(currentSession(), INSTRUCTOR, 'the window is unchanged');
    assert.deepEqual(navigations, []);
  });

  test('rows show the display names kept beside the accounts', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    setAside(GUARDIAN);
    localStorage.setItem(
      'boxel-secure-account-names',
      JSON.stringify({
        [INSTRUCTOR.user]: 'Alex Walker',
        [GUARDIAN.user]: 'Emery Clark',
      }),
    );
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-account-chooser]');
    assert
      .dom(`[data-test-secure-account-row="${INSTRUCTOR.user}"]`)
      .includesText('Alex Walker');
    assert
      .dom(`[data-test-secure-account-row="${GUARDIAN.user}"]`)
      .includesText('Emery Clark');
    assert
      .dom(`[data-test-secure-account-copy="${GUARDIAN.user}"]`)
      .exists('a named row offers to copy its Boxel id');
    localStorage.removeItem('boxel-secure-account-names');
  });

  test('a page opened to add an account sets the current one aside and shows the sign-in form', async function (assert) {
    serve(LIVE, MINTS, {
      'POST _secure-session': () =>
        json(201, { data: { attributes: GUARDIAN } }),
    });
    storeSession(INSTRUCTOR);
    visit({ return: RETURN, switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-sign-in-form]');
    assert.deepEqual(accountsSetAside(), [INSTRUCTOR.user]);
    assert.strictEqual(currentSession(), null);
    await fillIn('[data-test-secure-username]', 'emery.clark');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    assert.deepEqual(currentSession(), GUARDIAN);
    assert.deepEqual(navigations, [
      {
        how: 'replace',
        url: `${RETURN}#loginToken=a-login-token&keepWindows=1`,
      },
    ]);
  });

  test('a page that names an account set aside is switched to it without asking', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    setAside(GUARDIAN);
    visit({ return: RETURN, user: GUARDIAN.user });
    await render(SignInPage);
    assert.deepEqual(currentSession(), GUARDIAN);
    assert.deepEqual(navigations, [
      {
        how: 'replace',
        url: `${RETURN}#loginToken=a-login-token&keepWindows=1`,
      },
    ]);
  });

  test('removing an account set aside signs it out on the server', async function (assert) {
    serve(LIVE, MINTS, {
      'DELETE _secure-session': () => json(204, {}),
    });
    storeSession(INSTRUCTOR);
    setAside(HEAD_TEACHER);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click(`[data-test-secure-account-remove="${HEAD_TEACHER.user}"]`);
    assert.deepEqual(accountsSetAside(), []);
    assert
      .dom(`[data-test-secure-account="${HEAD_TEACHER.user}"]`)
      .doesNotExist();
    let ended = requests.find((r) => r.method === 'DELETE');
    assert.strictEqual(ended?.token, HEAD_TEACHER.token);
    assert.deepEqual(
      currentSession(),
      INSTRUCTOR,
      'the window stays signed in',
    );
  });

  test('cancel goes back to the app as it is', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click('[data-test-secure-account-cancel]');
    assert.deepEqual(navigations, [{ how: 'replace', url: RETURN }]);
    assert.strictEqual(
      sessionStorage.getItem('boxel-secure-switch'),
      null,
      'the request to switch is forgotten',
    );
  });

  test('an account set aside past its expiry is offered as needing its password', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    setAside({ ...HEAD_TEACHER, expiresAt: '2001-01-01T00:00:00.000Z' });
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-account-chooser]');
    assert
      .dom(
        `[data-test-secure-account-row="${HEAD_TEACHER.user}"] [data-test-secure-account-needs-password]`,
      )
      .exists();
    await click(`[data-test-secure-account="${HEAD_TEACHER.user}"]`);
    assert.false(
      requests.some((r) => r.token === HEAD_TEACHER.token),
      'its ended session is never presented',
    );
    assert
      .dom(`[data-test-secure-account-password-form="${HEAD_TEACHER.user}"]`)
      .exists();
  });

  test('removing an account that needs its password ends nothing on the server', async function (assert) {
    serve(LIVE, MINTS);
    storeSession(INSTRUCTOR);
    localStorage.setItem(
      ACCOUNTS_KEY,
      JSON.stringify({ [HEAD_TEACHER.user]: { user: HEAD_TEACHER.user } }),
    );
    visit({ return: RETURN, switch: '1' });
    await render(SignInPage);
    await click(`[data-test-secure-account-remove="${HEAD_TEACHER.user}"]`);
    assert.deepEqual(accountsSetAside(), []);
    assert.false(requests.some((r) => r.method === 'DELETE'));
  });

  test('signing out signs out of every account set aside', async function (assert) {
    serve({ 'DELETE _secure-session': () => json(204, {}) });
    storeSession(INSTRUCTOR);
    setAside(HEAD_TEACHER, GUARDIAN);
    history.replaceState(null, '', '/secure/sign-out');
    await render(SignOutPage);
    assert.deepEqual(accountsSetAside(), []);
    assert.strictEqual(currentSession(), null);
    assert.deepEqual(
      requests
        .filter((r) => r.method === 'DELETE')
        .map((r) => r.token)
        .sort(),
      [GUARDIAN.token, HEAD_TEACHER.token, INSTRUCTOR.token].sort(),
    );
  });
});
