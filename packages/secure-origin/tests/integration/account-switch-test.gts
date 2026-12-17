import { click, fillIn, render, settled, waitFor } from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import {
  MAX_ACCOUNTS,
  otherAccounts,
  setCurrentAside,
} from '../../src/security/accounts.js';
import { storedSession, storeSession } from '../../src/security/session.js';
import { navigation } from '../../src/shell/navigation.js';
import SignInPage from '../../src/shell/sign-in/sign-in-page.gts';
import SignOutPage from '../../src/shell/sign-in/sign-out-page.gts';
import { setupWaitedBrowserWork, waitedFetch } from '../helpers/waiters.ts';

const REALM_SERVER = 'https://realm-server.test/';
const RETURN = 'https://realm-server.test/some/card';
const ALICE = '@alice:example.test';
const BOB = '@bob:example.test';
const CAROL = '@carol:example.test';

function session(user: string, token = `token-of-${user}`) {
  return { token, user, expiresAt: '2099-01-01T00:00:00.000Z' };
}

type Answer = { status: number; body?: unknown };
type Seen = { method: string; path: string; token?: string; body?: any };

// A realm server whose secure sessions are the tokens in `live`: it answers
// a check of a live one, ends one on DELETE, mints a hand-off token for a live
// one, and signs in with a password as `signsInAs`.
function realmServer({
  live,
  signsInAs,
}: {
  live: Set<string>;
  signsInAs?: string;
}) {
  let seen: Seen[] = [];
  let original = window.fetch;
  window.fetch = waitedFetch(
    async (
      input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1] = {},
    ) => {
      let url = new URL(String(input));
      let method = init.method ?? 'GET';
      let path = url.pathname.replace(/^\//, '');
      let token = new Headers(init.headers)
        .get('Authorization')
        ?.replace(/^Bearer /, '');
      let body = init.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ method, path, token, body });
      let answer: Answer = { status: 404, body: {} };
      let isLive = token !== undefined && live.has(token);
      if (method === 'GET' && path === '_secure-session') {
        answer = isLive ? { status: 200, body: { data: {} } } : { status: 401 };
      } else if (method === 'DELETE' && path === '_secure-session') {
        live.delete(token!);
        answer = { status: 204 };
      } else if (
        method === 'POST' &&
        path === '_secure-session/handoff-token'
      ) {
        answer = isLive
          ? {
              status: 201,
              body: {
                data: {
                  attributes: {
                    handoffToken: 'the-handoff-token',
                    deviceId: 'APPDEVICE',
                    expiresInMs: 60000,
                  },
                },
              },
            }
          : { status: 401 };
      } else if (method === 'POST' && path === '_secure-session' && signsInAs) {
        let signedIn = session(signsInAs, `fresh-token-of-${signsInAs}`);
        live.add(signedIn.token);
        answer = { status: 201, body: { data: { attributes: signedIn } } };
      }
      return new Response(
        answer.status === 204 ? null : JSON.stringify(answer.body ?? {}),
        {
          status: answer.status,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      );
    },
  );
  return {
    seen,
    restore() {
      window.fetch = original;
    },
  };
}

module('Integration | account switch', function (hooks) {
  setupRenderingTest(hooks);
  setupWaitedBrowserWork(hooks);

  let server: ReturnType<typeof realmServer> | undefined;
  let navigations: string[];
  let originalNavigation = { ...navigation };
  let originalURL: string;
  let metas: HTMLMetaElement[];

  function serve(options: Parameters<typeof realmServer>[0]) {
    server = realmServer(options);
    return server;
  }

  function addMeta(name: string, content: string) {
    let meta = document.createElement('meta');
    meta.name = name;
    meta.content = content;
    document.head.append(meta);
    metas.push(meta);
  }

  // The sign-in page as the app opens it to switch.
  function visit(fragment: Record<string, string>) {
    history.replaceState(
      null,
      '',
      `/secure/sign-in#${new URLSearchParams({ return: RETURN, ...fragment })}`,
    );
  }

  // The browser keeps `kept`, with the window signed in as `current`.
  function keep(kept: { user: string; token?: string }[], current?: string) {
    for (let { user, token } of kept) {
      storeSession(session(user, token));
      setCurrentAside();
    }
    if (current) {
      storeSession(session(current));
    }
  }

  function handOff() {
    let url = new URL(navigations.at(-1)!);
    return {
      page: url.origin + url.pathname,
      fragment: Object.fromEntries(new URLSearchParams(url.hash.slice(1))),
    };
  }

  hooks.beforeEach(function () {
    originalURL = window.location.href;
    navigations = [];
    metas = [];
    navigation.assign = (url: string) => navigations.push(url);
    navigation.replace = (url: string) => navigations.push(url);
    addMeta('boxel-realm-server-url', REALM_SERVER);
    addMeta('boxel-account-switcher', 'on');
    localStorage.clear();
    sessionStorage.clear();
  });

  hooks.afterEach(function () {
    server?.restore();
    server = undefined;
    Object.assign(navigation, originalNavigation);
    for (let meta of metas) {
      meta.remove();
    }
    localStorage.clear();
    sessionStorage.clear();
    history.replaceState(null, '', originalURL);
  });

  test('switching to a kept account hands it to the app with a hand-off token, keeping the one it leaves', async function (assert) {
    keep([{ user: BOB }], ALICE);
    let { seen } = serve({
      live: new Set([`token-of-${ALICE}`, `token-of-${BOB}`]),
    });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-confirm]');
    await click('[data-test-secure-switch-confirm-continue]');
    await settled();

    assert.deepEqual(handOff(), {
      page: RETURN,
      fragment: {
        handoffToken: 'the-handoff-token',
        userId: BOB,
        deviceId: 'APPDEVICE',
        keepWindows: '1',
      },
    });
    let mint = seen.find((r) => r.path === '_secure-session/handoff-token');
    assert.strictEqual(mint?.token, `token-of-${BOB}`, 'minted as Bob');
    assert.strictEqual(storedSession()?.user, BOB);
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [ALICE],
      'Alice is kept, to switch back to',
    );
    assert.notOk(
      seen.some((r) => r.method === 'DELETE'),
      'no session is ended',
    );
    assert.strictEqual(
      sessionStorage.getItem('boxel-secure-switch'),
      null,
      'the switch is over',
    );
  });

  test('a kept account named in the address is switched to only once the user confirms it here', async function (assert) {
    keep([{ user: BOB }], ALICE);
    let { seen } = serve({
      live: new Set([`token-of-${ALICE}`, `token-of-${BOB}`]),
    });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-confirm]');

    assert.dom('[data-test-secure-switch-confirm]').includesText(BOB);
    assert.strictEqual(storedSession()?.user, ALICE, 'still Alice');
    assert.notOk(
      seen.some((r) => r.path === '_secure-session/handoff-token'),
      'nothing is minted before the user confirms',
    );
    assert.deepEqual(navigations, [], 'nothing is handed over');

    await click('[data-test-secure-switch-cancel]');
    await settled();

    assert.strictEqual(storedSession()?.user, ALICE, 'Alice kept the window');
    assert.notOk(
      seen.some((r) => r.path === '_secure-session/handoff-token'),
      'cancelling mints nothing',
    );
    assert.strictEqual(
      handOff().fragment['handoffToken'],
      undefined,
      'back to the app with no token',
    );
  });

  test('picking an account from the list here switches with no second confirmation', async function (assert) {
    keep([{ user: BOB }], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`, `token-of-${BOB}`]) });
    visit({ switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-chooser]');
    await click(`[data-test-secure-account="${BOB}"]`);
    await settled();

    assert.dom('[data-test-secure-switch-confirm]').doesNotExist();
    assert.strictEqual(handOff().fragment['userId'], BOB);
  });

  test('a kept account whose session has ended is signed in again before the switch', async function (assert) {
    keep([{ user: BOB }], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`]), signsInAs: BOB });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-confirm]');
    await click('[data-test-secure-switch-confirm-continue]');
    await waitFor('[data-test-secure-switch-sign-in-again]');

    assert.dom('[data-test-secure-switch-sign-in-again]').includesText(BOB);
    assert.strictEqual(storedSession(), undefined, 'the window is signed out');
    assert.deepEqual(
      otherAccounts()
        .map((a) => [a.user, a.needsSignIn])
        .sort(),
      [
        [ALICE, false],
        [BOB, true],
      ],
    );

    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], BOB);
    assert.strictEqual(storedSession()?.user, BOB);
  });

  test('signing in as another account than the one switched to ends that session and says so', async function (assert) {
    keep([], ALICE);
    let live = new Set([`token-of-${ALICE}`]);
    serve({ live, signsInAs: CAROL });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-sign-in-again]');
    assert.strictEqual(
      storedSession()?.user,
      ALICE,
      'opening the switch sets nothing aside',
    );
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.dom('[data-test-secure-switch-other-account]').includesText(CAROL);
    assert.dom('[data-test-secure-switch-other-account]').includesText(BOB);
    assert.notOk(live.has(`fresh-token-of-${CAROL}`), 'Carol’s session ended');
    assert.notOk(
      otherAccounts().some((a) => a.user === CAROL),
      'Carol isn’t kept',
    );
    assert.strictEqual(navigations.length, 0, 'nothing handed over');

    await click('[data-test-secure-switch-cancel]');
    assert.strictEqual(
      storedSession()?.user,
      ALICE,
      'Cancel gives the window back to Alice',
    );
    assert.strictEqual(navigations.at(-1), RETURN, 'back with no token');
  });

  test('back from a Google sign-in as another account, the switch says so and Cancel gives the window back', async function (assert) {
    keep([], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`]) });
    // As the Google callback leaves this tab: the switch in progress, and the
    // sign-in page opened with no fragment.
    sessionStorage.setItem('boxel-secure-return', RETURN);
    sessionStorage.setItem('boxel-secure-return-user', BOB);
    sessionStorage.setItem('boxel-secure-switch', '1');
    sessionStorage.setItem('boxel-secure-switch-from', ALICE);
    sessionStorage.setItem('boxel-secure-switch-other-account', CAROL);
    history.replaceState(null, '', '/secure/sign-in');
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-other-account]');

    assert.dom('[data-test-secure-switch-other-account]').includesText(CAROL);
    assert.dom('[data-test-secure-switch-other-account]').includesText(BOB);
    await click('[data-test-secure-switch-cancel]');
    assert.strictEqual(storedSession()?.user, ALICE);
    assert.strictEqual(navigations.at(-1), RETURN, 'back with no token');
  });

  test('adding an account sets the current one aside once the new one signs in, and switches to it', async function (assert) {
    keep([], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`]), signsInAs: CAROL });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    assert.strictEqual(
      storedSession()?.user,
      ALICE,
      'opening the add sets nothing aside',
    );

    await fillIn('[data-test-secure-username]', 'carol');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], CAROL);
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [ALICE],
    );
  });

  test('adding the account the app is already on goes back without a switch', async function (assert) {
    keep([], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`]), signsInAs: ALICE });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'alice');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(navigations.at(-1), RETURN);
    assert.strictEqual(storedSession()?.user, ALICE);
    assert.deepEqual(otherAccounts(), []);
  });

  test('cancelling an add gives the window back to the account it had', async function (assert) {
    keep([], ALICE);
    serve({ live: new Set([`token-of-${ALICE}`]) });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await click('[data-test-secure-sign-in-cancel]');

    assert.strictEqual(storedSession()?.user, ALICE);
    assert.deepEqual(otherAccounts(), []);
    assert.strictEqual(navigations.at(-1), RETURN);
  });

  test('a browser at its limit refuses to add another account', async function (assert) {
    keep(
      Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => ({
        user: `@kept${i}:example.test`,
      })),
      ALICE,
    );
    serve({ live: new Set([`token-of-${ALICE}`]) });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-at-limit]');

    assert
      .dom('[data-test-secure-title]')
      .hasText('This browser has 10 accounts');
    assert.strictEqual(storedSession()?.user, ALICE, 'nothing set aside');
  });

  test('a browser at its limit refuses to switch to an account it doesn’t keep', async function (assert) {
    keep(
      Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => ({
        user: `@kept${i}:example.test`,
      })),
      ALICE,
    );
    serve({ live: new Set([`token-of-${ALICE}`]), signsInAs: CAROL });
    visit({ user: CAROL, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-at-limit]');

    assert.dom('[data-test-secure-switch-sign-in-again]').doesNotExist();
    assert.strictEqual(storedSession()?.user, ALICE, 'nothing set aside');
  });

  test('signing out of the account in use keeps the others, and the sign-in page offers them', async function (assert) {
    keep([{ user: BOB }, { user: CAROL }], ALICE);
    let live = new Set([
      `token-of-${ALICE}`,
      `token-of-${BOB}`,
      `token-of-${CAROL}`,
    ]);
    serve({ live });
    history.replaceState(null, '', `/secure/sign-out#return=${RETURN}`);
    await render(SignOutPage);
    await settled();

    assert.deepEqual(
      [...live].sort(),
      [`token-of-${BOB}`, `token-of-${CAROL}`].sort(),
      'only Alice’s session ended',
    );
    assert.strictEqual(storedSession(), undefined);
    assert.deepEqual(
      otherAccounts()
        .map((a) => a.user)
        .sort(),
      [BOB, CAROL],
    );

    history.replaceState(null, '', '/secure/sign-in');
    await render(SignInPage);
    await waitFor('[data-test-secure-kept-chooser]');
    await click(`[data-test-secure-account="${CAROL}"]`);
    await settled();

    assert.strictEqual(storedSession()?.user, CAROL, 'signed in as Carol');
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [BOB],
      'Bob is still kept',
    );
  });

  test('signing out of all accounts signs out of every kept account', async function (assert) {
    keep([{ user: BOB }, { user: CAROL }], ALICE);
    let live = new Set([
      `token-of-${ALICE}`,
      `token-of-${BOB}`,
      `token-of-${CAROL}`,
    ]);
    serve({ live });
    history.replaceState(null, '', `/secure/sign-out#return=${RETURN}&all=1`);
    await render(SignOutPage);
    await settled();

    assert.deepEqual([...live], [], 'every session ended');
    assert.deepEqual(otherAccounts(), []);
    assert.strictEqual(storedSession(), undefined);
  });

  test('with the account switcher off, a switch request is an ordinary sign-in', async function (assert) {
    for (let meta of metas.filter((m) => m.name === 'boxel-account-switcher')) {
      meta.content = '';
    }
    keep([{ user: BOB }], ALICE);
    let { seen } = serve({ live: new Set([`token-of-${ALICE}`]) });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await settled();

    assert.dom('[data-test-secure-other-account]').exists();
    assert.strictEqual(storedSession()?.user, ALICE);
    assert.notOk(
      seen.some((r) => r.path === '_secure-session/handoff-token'),
      'no hand-off token is minted',
    );
  });
});
