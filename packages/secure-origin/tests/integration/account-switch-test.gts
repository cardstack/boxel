import { click, fillIn, render, settled, waitFor } from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import {
  MAX_ACCOUNTS,
  displayNameOf,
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

function session(
  user: string,
  token = `token-of-${user}`,
  expiresAt = '2099-01-01T00:00:00.000Z',
) {
  return { token, user, expiresAt };
}

type Answer = { status: number; body?: unknown };
type Seen = { method: string; path: string; token?: string; body?: any };

// A realm server whose secure sessions are the tokens in `live`: it answers
// a check of a live one, ends one on DELETE, mints a hand-off token for a live
// one (or answers 500 when `mintFails`), and signs in with a password as
// `signsInAs`. It renews a live one for a week, as the realm server renews a
// session whose app device still exists, and answers a kept one as it stands,
// ending at `endsAt`.
function realmServer({
  live,
  signsInAs,
  mintFails,
  endsAt,
}: {
  live: Set<string>;
  signsInAs?: string;
  mintFails?: boolean;
  endsAt?: Record<string, string>;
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
        answer = mintFails
          ? { status: 500, body: { errors: [{ detail: 'Server error' }] } }
          : isLive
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
      } else if (method === 'POST' && path === '_secure-session/renewal') {
        if (isLive) {
          let renewed = session(
            token!.replace(/^token-of-/, ''),
            `renewed-${token}`,
            url.searchParams.get('kept') === 'true'
              ? endsAt?.[token!]
              : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
          );
          live.add(renewed.token);
          answer = { status: 201, body: { data: { attributes: renewed } } };
        } else {
          answer = { status: 401 };
        }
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
  function keep(
    kept: { user: string; token?: string; expiresAt?: string }[],
    current?: string,
  ) {
    for (let { user, token, expiresAt } of kept) {
      storeSession(session(user, token, expiresAt));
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

  test('when the hand-off token can’t be minted, Cancel gives the window back to the account it had', async function (assert) {
    keep([{ user: BOB }], ALICE);
    serve({
      live: new Set([`token-of-${ALICE}`, `token-of-${BOB}`]),
      mintFails: true,
    });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-confirm]');
    await click('[data-test-secure-switch-confirm-continue]');
    await waitFor('[data-test-secure-error]');

    assert.strictEqual(storedSession()?.user, BOB, 'switched before the mint');
    await click('[data-test-secure-handoff-cancel]');
    await settled();

    assert.strictEqual(storedSession()?.user, ALICE, 'Alice has the window');
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [BOB],
      'Bob is kept again',
    );
    assert.strictEqual(navigations.at(-1), RETURN, 'back with no token');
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
    assert.strictEqual(
      storedSession()?.user,
      ALICE,
      'the window keeps its account until Bob signs in',
    );
    assert.deepEqual(
      otherAccounts().map((a) => [a.user, a.needsSignIn]),
      [[BOB, true]],
    );

    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], BOB);
    assert.strictEqual(storedSession()?.user, BOB);
  });

  test('switching back to a kept account in its last day hands it over without renewing it', async function (assert) {
    // The switch away from Bob failed to sign his app device out, so the
    // realm server would still renew his session as the window's own.
    let lastDay = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    keep([{ user: BOB, expiresAt: lastDay }], ALICE);
    let { seen } = serve({
      live: new Set([`token-of-${ALICE}`, `token-of-${BOB}`]),
      endsAt: { [`token-of-${BOB}`]: lastDay },
    });
    visit({ user: BOB, switch: '1' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-confirm]');
    await click('[data-test-secure-switch-confirm-continue]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], BOB);
    assert.strictEqual(storedSession()?.user, BOB);
    assert.strictEqual(
      storedSession()?.expiresAt,
      lastDay,
      'his session still ends where it did',
    );
    assert.deepEqual(
      seen
        .filter((request) => request.path === '_secure-session/renewal')
        .map((request) => request.token),
      [`token-of-${BOB}`],
      "only Bob's kept session was checked",
    );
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

  test('adding an account the browser keeps ends its older session', async function (assert) {
    keep([{ user: BOB }], ALICE);
    let live = new Set([`token-of-${ALICE}`, `token-of-${BOB}`]);
    serve({ live, signsInAs: BOB });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'bob');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], BOB);
    assert.strictEqual(storedSession()?.token, `fresh-token-of-${BOB}`);
    assert.deepEqual(
      [...live].sort(),
      [`fresh-token-of-${BOB}`, `token-of-${ALICE}`].sort(),
      'Bob’s older session is ended, Alice’s kept',
    );
  });

  test('adding the account the app is already on says so, and Go back returns without a switch', async function (assert) {
    keep([], ALICE);
    let { seen } = serve({
      live: new Set([`token-of-${ALICE}`]),
      signsInAs: ALICE,
    });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'alice');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await waitFor('[data-test-secure-switch-already-using]');

    assert.dom('[data-test-secure-switch-already-using]').includesText(ALICE);
    assert.deepEqual(navigations, [], 'still here');
    await click('[data-test-secure-switch-cancel]');

    assert.strictEqual(navigations.at(-1), RETURN, 'back with no token');
    assert.false(
      seen.some(({ path }) => path === '_secure-session/handoff-token'),
      'no hand-off token is minted',
    );
    assert.strictEqual(storedSession()?.user, ALICE);
    assert.deepEqual(otherAccounts(), []);
  });

  test('signing in as a different account after that adds it with no note that it was already here', async function (assert) {
    keep([], ALICE);
    let live = new Set([`token-of-${ALICE}`]);
    let first = serve({ live, signsInAs: ALICE });
    visit({ switch: 'add' });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'alice');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await waitFor('[data-test-secure-switch-already-using]');
    await click('[data-test-secure-switch-add-different]');
    await waitFor('[data-test-secure-switch-add]');

    first.restore();
    serve({ live, signsInAs: CAROL });
    await fillIn('[data-test-secure-username]', 'carol');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], CAROL);
    assert.dom('[data-test-secure-switch-note]').doesNotExist();
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [ALICE],
    );
  });

  test('back from a Google sign-in as the account the app named, an add with no window session says so', async function (assert) {
    // The window held no session when the add began, so only the app's
    // `current` tells it apart from a new account. As the Google callback
    // leaves this tab: Alice's session the window's own, the sign-in page
    // opened with no fragment.
    keep([], ALICE);
    let { seen } = serve({
      live: new Set([`token-of-${ALICE}`]),
      signsInAs: CAROL,
    });
    sessionStorage.setItem('boxel-secure-return', RETURN);
    sessionStorage.setItem('boxel-secure-switch', 'add');
    sessionStorage.setItem('boxel-secure-switch-from', '');
    sessionStorage.setItem('boxel-secure-switch-app-account', ALICE);
    history.replaceState(null, '', '/secure/sign-in');
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-already-using]');

    assert.dom('[data-test-secure-switch-already-using]').includesText(ALICE);
    assert.false(
      seen.some(({ path }) => path === '_secure-session/handoff-token'),
      'no hand-off token is minted',
    );

    await click('[data-test-secure-switch-add-different]');
    await waitFor('[data-test-secure-switch-add]');
    // A reload carries on with the form, not this page again.
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'carol');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.strictEqual(handOff().fragment['userId'], CAROL);
    assert.deepEqual(
      otherAccounts().map((a) => a.user),
      [ALICE],
      'Alice is kept to switch back to',
    );
  });

  test('an add from a window with no session knows the app’s account from `current`', async function (assert) {
    serve({ live: new Set(), signsInAs: ALICE });
    visit({ switch: 'add', current: ALICE });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'alice');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await waitFor('[data-test-secure-switch-already-using]');

    assert.dom('[data-test-secure-switch-already-using]').includesText(ALICE);
    assert.deepEqual(navigations, [], 'no hand-off');
  });

  test('retrying an add after a failed switch hands the account to the app', async function (assert) {
    // The window took Bob before a hand-off the app couldn't redeem, so the
    // window is on Bob and the app still on Alice.
    keep([], BOB);
    serve({ live: new Set([`token-of-${BOB}`]), signsInAs: BOB });
    visit({ switch: 'add', current: ALICE });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'bob');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await settled();

    assert.dom('[data-test-secure-switch-already-using]').doesNotExist();
    assert.strictEqual(handOff().fragment['userId'], BOB);
  });

  test('signing in as a different account from a browser at its limit shows the limit', async function (assert) {
    keep(
      Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => ({
        user: `@kept${i}:example.test`,
      })),
    );
    serve({ live: new Set(), signsInAs: ALICE });
    visit({ switch: 'add', current: ALICE });
    await render(SignInPage);
    await waitFor('[data-test-secure-switch-add]');
    await fillIn('[data-test-secure-username]', 'alice');
    await fillIn('[data-test-secure-password]', 'a-password');
    await click('[data-test-secure-password-submit]');
    await waitFor('[data-test-secure-switch-already-using]');
    await click('[data-test-secure-switch-add-different]');

    assert.dom('[data-test-secure-switch-at-limit]').exists();
    assert.dom('[data-test-secure-switch-add]').doesNotExist();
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
    localStorage.setItem(
      'boxel-secure-account-names',
      JSON.stringify({ [ALICE]: 'Alice', [BOB]: 'Bob' }),
    );
    history.replaceState(null, '', `/secure/sign-out#return=${RETURN}`);
    await render(SignOutPage);
    await settled();

    assert.deepEqual(
      [...live].sort(),
      [`token-of-${BOB}`, `token-of-${CAROL}`].sort(),
      'only Alice’s session ended',
    );
    assert.strictEqual(displayNameOf(ALICE), undefined, 'Alice’s name is gone');
    assert.strictEqual(displayNameOf(BOB), 'Bob', 'Bob’s name is kept');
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
