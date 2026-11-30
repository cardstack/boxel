import { module, test } from 'qunit';

import {
  AccountFrame,
  mayStart,
  readParams,
} from '../../src/security/account-frame.js';

const APP_ORIGIN = 'https://app.example.test';
const ALEX = '@alex.walker:example.test';
const EMERY = '@emery.clark:example.test';
const MINA = '@mina.rowe:example.test';

interface Account {
  user: string;
  displayName?: string;
  needsPassword: boolean;
}

// A frame whose accounts and sessions are stand-ins, with what it sends the
// app and what it asks of each recorded.
function harness({
  accounts = [
    { user: EMERY, displayName: 'Emery Clark', needsPassword: false },
    { user: MINA, needsPassword: true },
  ] as Account[],
  switched = (user: string): any => ({ token: `${user}-token`, user }),
  signIn = (_attributes: any): any => ({ token: 'new-token', user: MINA }),
  mint = (): any => ({ loginToken: 'a-login-token', deviceId: 'DEVICE' }),
  handsOffByNavigation = false,
}: {
  accounts?: Account[];
  switched?: (user: string) => any;
  signIn?: (attributes: any) => any;
  mint?: () => any;
  handsOffByNavigation?: boolean;
} = {}) {
  let parent = {};
  let sent: any[] = [];
  let calls: string[] = [];
  let names: [string, string][] = [];
  let adopted: any[] = [];
  let frame = new AccountFrame({
    appOrigin: APP_ORIGIN,
    parent,
    send: (message: object) => sent.push(message),
    config: {},
    accounts: {
      otherAccounts: (except?: string) =>
        accounts.filter((account) => account.user !== except),
      switchToKept: async (_config: unknown, user: string) => {
        calls.push(`switch ${user}`);
        return switched(user);
      },
      adoptSession: (session: any) => adopted.push(session),
      rememberDisplayName: (user: string, displayName: string) =>
        names.push([user, displayName]),
    },
    session: {
      signInWithPassword: async (_config: unknown, attributes: any) => {
        calls.push(`sign in ${attributes.username}`);
        return signIn(attributes);
      },
      loginToken: async (_config: unknown, session: any) => {
        calls.push(`mint ${session.token}`);
        return mint();
      },
    },
    handsOffByNavigation,
    signInFailed: () => 'Sign-in failed.',
  });
  let receive = (
    data: unknown,
    from: { source?: unknown; origin?: string } = {},
  ) =>
    frame.receive({
      source: from.source ?? parent,
      origin: from.origin ?? APP_ORIGIN,
      data,
    } as MessageEvent);
  return { frame, parent, sent, calls, names, adopted, receive };
}

module('Unit | account frame', function () {
  test('it starts only framed by a listed app origin', function (assert) {
    let appOrigins = [APP_ORIGIN];
    assert.true(mayStart({ appOrigin: APP_ORIGIN, appOrigins, framed: true }));
    assert.false(
      mayStart({ appOrigin: APP_ORIGIN, appOrigins, framed: false }),
      'not framed',
    );
    assert.false(
      mayStart({
        appOrigin: 'https://elsewhere.example.test',
        appOrigins,
        framed: true,
      }),
      'an origin that is not listed',
    );
    assert.strictEqual(
      readParams(
        `https://secure.example.test/accounts#origin=${encodeURIComponent(APP_ORIGIN)}`,
      ).appOrigin,
      APP_ORIGIN,
    );
  });

  test('it lists the other accounts, leaving out the one the app is signed in as', function (assert) {
    let h = harness({
      accounts: [
        { user: ALEX, needsPassword: false },
        { user: EMERY, needsPassword: false },
        { user: MINA, needsPassword: true },
      ],
    });
    h.frame.ready();
    assert.deepEqual(h.sent, [{ type: 'ready' }]);
    h.receive({ type: 'profile', user: ALEX, displayName: 'Alex Walker' });
    assert.deepEqual(
      h.frame.rows.map(({ user, state }) => [user, state]),
      [
        [EMERY, 'kept'],
        [MINA, 'needs-password'],
      ],
    );
    assert.deepEqual(h.names, [[ALEX, 'Alex Walker']], 'the name is offered');
  });

  test('it ignores a message from another window or origin', function (assert) {
    let h = harness();
    h.receive(
      { type: 'profile', user: ALEX, displayName: 'X' },
      { source: {} },
    );
    h.receive(
      { type: 'profile', user: ALEX, displayName: 'X' },
      { origin: 'https://elsewhere.example.test' },
    );
    assert.deepEqual(h.names, []);
  });

  test('picking a kept account switches to it and hands its login token to the app', async function (assert) {
    let h = harness();
    h.frame.ready();
    await h.frame.choose(EMERY);
    assert.deepEqual(h.calls, [`switch ${EMERY}`, `mint ${EMERY}-token`]);
    assert.deepEqual(h.sent.slice(1), [
      { type: 'switching', user: EMERY },
      {
        type: 'handoff',
        user: EMERY,
        loginToken: 'a-login-token',
        deviceId: 'DEVICE',
        keepWindows: true,
      },
    ]);
    assert.false(
      JSON.stringify(h.sent).includes(`${EMERY}-token`),
      'the secure session is never sent',
    );
  });

  test('a row says the switch is slow once it runs long', async function (assert) {
    let release!: () => void;
    let h = harness({
      mint: () =>
        new Promise((resolve) => {
          release = () => resolve({ loginToken: 'a-login-token' });
        }),
    });
    h.frame.slowMs = 0;
    h.frame.ready();
    let switching = h.frame.choose(EMERY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(h.frame.rows[0]!.state, 'switching');
    assert.true(h.frame.slow);
    release();
    await switching;
    assert.strictEqual(h.frame.rows[0]!.state, 'kept');
    assert.false(h.frame.slow);
  });

  test('an account whose kept session has ended asks for its password', async function (assert) {
    let h = harness({ switched: () => undefined });
    h.frame.ready();
    await h.frame.choose(EMERY);
    assert.strictEqual(h.frame.passwordFor, EMERY);
    assert.false(
      h.sent.some((message) => message.type === 'handoff'),
      'nothing is handed over',
    );
  });

  test('a password-needed account opens its row, and signs in with the password typed there', async function (assert) {
    let h = harness();
    h.frame.ready();
    await h.frame.choose(MINA);
    assert.strictEqual(h.frame.rows[1]!.state, 'password');
    assert.deepEqual(h.calls, [], 'nothing is asked of the server');
    await h.frame.signIn(MINA, 'a-password');
    assert.deepEqual(h.calls, [`sign in ${MINA}`, 'mint new-token']);
    assert.deepEqual(h.adopted, [{ token: 'new-token', user: MINA }]);
    let handoff = h.sent.find((message) => message.type === 'handoff');
    assert.strictEqual(handoff.loginToken, 'a-login-token');
    assert.false(
      JSON.stringify(h.sent).includes('a-password'),
      'the password is never sent to the app',
    );
  });

  test('a refused password is shown in the row', async function (assert) {
    let h = harness({
      signIn: () => {
        throw Object.assign(new Error('nope'), { code: 'invalid-credentials' });
      },
    });
    h.frame.ready();
    await h.frame.choose(MINA);
    await h.frame.signIn(MINA, 'wrong');
    assert.strictEqual(h.frame.error, 'Sign-in failed.');
    assert.strictEqual(h.frame.passwordFor, MINA, 'the row stays open');
    assert.deepEqual(h.adopted, []);
  });

  test('an app on the user’s own machine goes through the sign-in page', async function (assert) {
    let h = harness({ handsOffByNavigation: true });
    h.frame.ready();
    await h.frame.choose(EMERY);
    assert.deepEqual(h.calls, [], 'the frame switches nothing itself');
    assert.deepEqual(h.sent.slice(1), [
      { type: 'needs-navigation', user: EMERY },
    ]);
  });

  test('a login token that can’t be minted goes through the sign-in page', async function (assert) {
    let h = harness({
      mint: () => {
        throw new Error('rate limited');
      },
    });
    h.frame.ready();
    await h.frame.choose(EMERY);
    assert.deepEqual(h.sent.at(-1), { type: 'needs-navigation', user: EMERY });
  });
});
