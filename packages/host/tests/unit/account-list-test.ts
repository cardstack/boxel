import { module, test } from 'qunit';

import {
  accountListURL,
  readAccountListMessage,
} from '@cardstack/host/lib/account-list';

// The account menu's list of other accounts is a frame on the secure origin.
// It is told the page's origin as the credential fields are, and the app
// takes from it only the messages it knows, in their known shapes.
module('Unit | account-list', function () {
  test('a page on this machine passes its origin in the fragment alone', function (assert) {
    let url = new URL(
      accountListURL(
        'https://realm-server-secure.my-branch.localhost/secure',
        'https://host.my-branch.localhost',
      ),
    );
    assert.strictEqual(
      `${url.origin}${url.pathname}`,
      'https://realm-server-secure.my-branch.localhost/secure/accounts',
    );
    assert.strictEqual(url.search, '');
    assert.strictEqual(
      new URLSearchParams(url.hash.slice(1)).get('origin'),
      'https://host.my-branch.localhost',
    );
  });

  test('a page elsewhere passes its origin in the query as well', function (assert) {
    let url = new URL(
      accountListURL('https://secure.boxel.ai/', 'https://app.boxel.ai'),
    );
    assert.strictEqual(url.pathname, '/accounts');
    assert.strictEqual(url.searchParams.get('origin'), 'https://app.boxel.ai');
    assert.strictEqual(
      new URLSearchParams(url.hash.slice(1)).get('origin'),
      'https://app.boxel.ai',
    );
  });

  test('a hand-off is read with its token, device and whether to keep windows', function (assert) {
    assert.deepEqual(
      readAccountListMessage({
        type: 'handoff',
        user: '@emery.clark:localhost',
        loginToken: 'a-login-token',
        deviceId: 'DEVICE',
        keepWindows: true,
        extra: 'ignored',
      }),
      {
        type: 'handoff',
        user: '@emery.clark:localhost',
        loginToken: 'a-login-token',
        deviceId: 'DEVICE',
        keepWindows: true,
      },
    );
    assert.deepEqual(
      readAccountListMessage({
        type: 'handoff',
        user: '@emery.clark:localhost',
        loginToken: 'a-login-token',
      }),
      {
        type: 'handoff',
        user: '@emery.clark:localhost',
        loginToken: 'a-login-token',
        keepWindows: false,
      },
      'a window is kept only when the list says so',
    );
  });

  test('anything else is not a message of the list', function (assert) {
    for (let data of [
      null,
      'ready',
      { type: 'handoff', user: '@a:b' },
      { type: 'resize', height: 'tall' },
      { type: 'resize', height: -1 },
      { type: 'needs-navigation' },
      { type: 'profile', user: '@a:b' },
    ]) {
      assert.strictEqual(
        readAccountListMessage(data),
        undefined,
        JSON.stringify(data),
      );
    }
    assert.deepEqual(readAccountListMessage({ type: 'resize', height: 120 }), {
      type: 'resize',
      height: 120,
    });
  });
});
