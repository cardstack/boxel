import { module, test } from 'qunit';

import {
  accountListURL,
  readAccountListMessage,
} from '@cardstack/host/lib/account-list';

// The account menu's list of other accounts is a frame on the secure origin.
// It is told the page's origin as the credential fields are, and the app
// takes from it only the messages it knows, in their known shapes: never a
// credential.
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

  test('a pick names the account, and nothing else rides along', function (assert) {
    assert.deepEqual(
      readAccountListMessage({
        type: 'needs-navigation',
        user: '@emery.clark:localhost',
        loginToken: 'smuggled',
      }),
      { type: 'needs-navigation', user: '@emery.clark:localhost' },
    );
    assert.strictEqual(
      readAccountListMessage({ type: 'needs-navigation' }),
      undefined,
    );
  });

  test('the two facts about kept accounts are yes or no', function (assert) {
    assert.deepEqual(
      readAccountListMessage({ type: 'accounts', hasKept: true, atLimit: 1 }),
      { type: 'accounts', hasKept: true, atLimit: false },
    );
  });

  test('an in-place hand-off, or anything unknown, is not a message of the list', function (assert) {
    for (let data of [
      { type: 'handoff', user: '@a:localhost', loginToken: 'token' },
      { type: 'switching', user: '@a:localhost' },
      { type: 'resize', height: -1 },
      'ready',
      null,
    ]) {
      assert.strictEqual(readAccountListMessage(data), undefined);
    }
  });
});
