import { module, test } from 'qunit';

import ENV from '@cardstack/host/config/environment';
import {
  secureAddAccountURL,
  secureCliAuthURL,
  secureSignInURL,
  secureSignOutURL,
  secureSwitchAccountURL,
} from '@cardstack/host/lib/secure-sign-in';

// Anything that names an origin or a URL travels to the secure origin in the
// fragment: a firewall in front of a deployment refuses a query string naming
// a loopback origin.
// A page of the secure origin, at its own path beneath the configured URL.
function secureOriginPage(page: string) {
  return `${ENV.secureOriginURL.replace(/\/+$/, '')}/${page}`;
}

// The page to come back to, named in a secure-origin address, checked to
// carry the nonce this tab now keeps for the sign-in, and returned without it.
function returnTo(assert: Assert, url: URL) {
  let page = new URL(new URLSearchParams(url.hash.slice(1)).get('return')!);
  assert.strictEqual(
    page.searchParams.get('loginNonce'),
    window.sessionStorage.getItem('boxel-login-nonce'),
    'the page to come back to carries the nonce this tab keeps',
  );
  page.searchParams.delete('loginNonce');
  return page.href;
}

module('Unit | secure-sign-in', function () {
  const LOCAL_APP = 'http://localhost:4200/some/path?operatorModeState=%7B%7D';

  test('signing in carries the page to come back to in the fragment', function (assert) {
    let url = new URL(secureSignInURL(LOCAL_APP));
    assert.strictEqual(url.href.split('#')[0], secureOriginPage('sign-in'));
    assert.strictEqual(
      returnTo(assert, url),
      LOCAL_APP,
      'path and query are kept in full',
    );
  });

  test('signing in names the account a link asks for beside the page to come back to', function (assert) {
    let url = new URL(secureSignInURL(LOCAL_APP, '@example-other:localhost'));
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.strictEqual(returnTo(assert, url), LOCAL_APP);
    assert.strictEqual(fragment.get('user'), '@example-other:localhost');
    assert.strictEqual(url.search, '', 'nothing rides in the query string');
  });

  test('signing out carries the page to come back to in the fragment', function (assert) {
    let url = new URL(secureSignOutURL('http://127.0.0.1:4200/'));
    assert.strictEqual(url.href.split('#')[0], secureOriginPage('sign-out'));
    assert.strictEqual(returnTo(assert, url), 'http://127.0.0.1:4200/');
  });

  test('signing out of all accounts says so beside the page to come back to', function (assert) {
    let one = new URLSearchParams(
      new URL(secureSignOutURL(LOCAL_APP)).hash.slice(1),
    );
    assert.false(one.has('all'), 'signing out of one account keeps the rest');

    let url = new URL(secureSignOutURL(LOCAL_APP, { allAccounts: true }));
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.strictEqual(url.href.split('#')[0], secureOriginPage('sign-out'));
    assert.strictEqual(fragment.get('all'), '1');
    assert.strictEqual(returnTo(assert, url), LOCAL_APP);
  });

  test('switching accounts names the account to switch to beside the page to come back to', function (assert) {
    let url = new URL(
      secureSwitchAccountURL('@example-other:localhost', LOCAL_APP),
    );
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.strictEqual(url.href.split('#')[0], secureOriginPage('sign-in'));
    assert.strictEqual(fragment.get('switch'), '1');
    assert.strictEqual(fragment.get('user'), '@example-other:localhost');
    assert.strictEqual(returnTo(assert, url), LOCAL_APP);
    assert.strictEqual(url.search, '', 'nothing rides in the query string');
  });

  test('adding an account asks the sign-in page for another account, coming back to the page', function (assert) {
    let url = new URL(secureAddAccountURL('@alice:localhost', LOCAL_APP));
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.strictEqual(url.href.split('#')[0], secureOriginPage('sign-in'));
    assert.strictEqual(fragment.get('switch'), 'add');
    assert.false(fragment.has('user'), 'no account is asked for');
    assert.strictEqual(
      fragment.get('current'),
      '@alice:localhost',
      'the account the app is on',
    );
    assert.strictEqual(returnTo(assert, url), LOCAL_APP);
  });

  test("an older CLI's /cli-auth goes on with its port and state", function (assert) {
    let url = new URL(secureCliAuthURL('53412', 'abc123def456'));
    assert.strictEqual(url.origin + url.pathname, secureOriginPage('cli-auth'));
    assert.strictEqual(url.searchParams.get('port'), '53412');
    assert.strictEqual(url.searchParams.get('state'), 'abc123def456');
    assert.strictEqual(url.hash, '');
  });

  test('a /cli-auth missing its port or state goes on without them, for the secure page to refuse', function (assert) {
    let url = new URL(secureCliAuthURL('', ''));
    assert.strictEqual(url.origin + url.pathname, secureOriginPage('cli-auth'));
    assert.deepEqual([...url.searchParams.keys()], []);
  });
});
