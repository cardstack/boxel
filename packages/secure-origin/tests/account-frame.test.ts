import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AccountFrame, mayStart } from '../src/security/account-frame.js';

const APP_ORIGIN = 'https://app.example.test';
const ALICE = '@alice:example.test';
const BOB = '@bob:example.test';
const CAROL = '@carol:example.test';

// A frame over `kept`, the accounts the browser keeps besides the window's,
// with what it sends and the names it keeps recorded.
function harness(kept: { user: string; needsSignIn?: boolean }[]) {
  let parent = {};
  let sent: any[] = [];
  let names: [string, string][] = [];
  let removed: string[] = [];
  let accounts = kept.map((a) => ({ needsSignIn: false, ...a }));
  let frame = new AccountFrame({
    appOrigin: APP_ORIGIN,
    parent,
    send: (message) => sent.push(message),
    config: {},
    accounts: {
      otherAccounts: (except?: string) =>
        accounts.filter((a) => a.user !== except),
      atLimit: () => accounts.length + 1 >= 10,
      removeAccount: async (_config, user) => {
        removed.push(user);
        accounts = accounts.filter((a) => a.user !== user);
      },
      rememberDisplayName: (user, name) => names.push([user, name]),
    },
  });
  let receive = (
    data: unknown,
    from: { source?: unknown; origin?: string } = {},
  ) =>
    frame.receive({
      source: from.source ?? parent,
      origin: from.origin ?? APP_ORIGIN,
      data,
    });
  return { frame, sent, names, removed, receive };
}

test('the frame starts only for a listed app origin that frames it', () => {
  let appOrigins = ['https://app.example.test'];
  assert.ok(mayStart({ appOrigin: APP_ORIGIN, appOrigins, framed: true }));
  assert.ok(!mayStart({ appOrigin: APP_ORIGIN, appOrigins, framed: false }));
  assert.ok(
    !mayStart({ appOrigin: 'https://evil.test', appOrigins, framed: true }),
  );
  assert.ok(!mayStart({ appOrigin: null, appOrigins, framed: true }));
});

test('the app hears only whether accounts are kept and whether the browser is at its limit', () => {
  let { frame, sent } = harness([{ user: BOB }]);
  frame.ready();
  assert.deepEqual(sent, [
    { type: 'accounts', hasKept: true, atLimit: false },
    { type: 'ready' },
  ]);
});

test('the app’s own account is left out of the list, and its name kept', () => {
  let { frame, sent, names, receive } = harness([
    { user: ALICE },
    { user: BOB },
  ]);
  frame.ready();
  receive({ type: 'profile', user: ALICE, displayName: 'Alice' });
  assert.deepEqual(
    frame.rows.map((r) => r.user),
    [BOB],
  );
  assert.deepEqual(names, [[ALICE, 'Alice']]);
  // Still kept accounts, still not at the limit: nothing new to say.
  assert.equal(sent.filter((m) => m.type === 'accounts').length, 1);
});

test('messages from anyone but the framing app page are ignored', () => {
  let { frame, names, receive } = harness([{ user: ALICE }, { user: BOB }]);
  frame.ready();
  receive(
    { type: 'profile', user: ALICE, displayName: 'Alice' },
    { origin: 'https://evil.test' },
  );
  receive(
    { type: 'profile', user: ALICE, displayName: 'Alice' },
    { source: {} },
  );
  assert.deepEqual(names, []);
  assert.equal(frame.rows.length, 2);
});

test('picking an account asks the app to navigate, whether or not it needs signing in again', () => {
  for (let needsSignIn of [false, true]) {
    let { frame, sent } = harness([{ user: BOB, needsSignIn }]);
    frame.ready();
    frame.choose(BOB);
    assert.deepEqual(sent.at(-1), { type: 'needs-navigation', user: BOB });
    assert.equal(frame.rows[0]!.state, 'switching');
    // A second pick while the app navigates says nothing more.
    frame.choose(BOB);
    assert.equal(sent.filter((m) => m.type === 'needs-navigation').length, 1);
    assert.ok(
      sent.every((m) => !('token' in m) && !('session' in m)),
      'no credential is ever sent',
    );
  }
});

test('picking an account the list doesn’t show does nothing', () => {
  let { frame, sent } = harness([{ user: BOB }]);
  frame.ready();
  frame.choose(CAROL);
  assert.ok(sent.every((m) => m.type !== 'needs-navigation'));
});

test('signing out of the last kept account tells the app none are kept', async () => {
  let { frame, sent, removed } = harness([{ user: BOB }]);
  frame.ready();
  let removing = frame.remove(BOB);
  assert.equal(frame.rows[0]!.state, 'removing');
  await removing;
  assert.deepEqual(removed, [BOB]);
  assert.deepEqual(frame.rows, []);
  assert.deepEqual(sent.at(-1), {
    type: 'accounts',
    hasKept: false,
    atLimit: false,
  });
});

test('the list’s height is sent only when it changes', () => {
  let { frame, sent } = harness([]);
  frame.sendSize(40);
  frame.sendSize(40);
  frame.sendSize(80);
  assert.deepEqual(
    sent.filter((m) => m.type === 'resize').map((m) => m.height),
    [40, 80],
  );
});
