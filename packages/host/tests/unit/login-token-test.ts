import window from 'ember-window-mock';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import {
  consumeLoginTokenFromUrl,
  stripLoginNonce,
  withLoginNonce,
} from '@cardstack/host/utils/login-token';

module('Unit | login-token', function (hooks) {
  setupWindowMock(hooks);

  let replacedWith: string[];
  hooks.beforeEach(function () {
    window.sessionStorage.clear();
    replacedWith = [];
    window.history.replaceState = (_state: unknown, _title: string, url) => {
      replacedWith.push(String(url));
    };
  });

  function arriveAt(url: string) {
    window.location.href = `http://localhost:4200${url}`;
  }

  // The page a sign-in this tab started comes back to, with its nonce.
  function askedFor(path: string) {
    let url = new URL(withLoginNonce(`http://localhost:4200${path}`));
    return url.pathname + url.search;
  }

  test('a complete hand-off signs in as its account and device', function (assert) {
    arriveAt(
      `${askedFor('/x')}#handoffToken=H&userId=%40a%3Ax&deviceId=D&keepWindows=1`,
    );
    assert.deepEqual(consumeLoginTokenFromUrl(), {
      token: 'H',
      deviceId: 'D',
      handoff: { userId: '@a:x', keepWindows: true },
    });
    assert.deepEqual(replacedWith, ['/x'], 'stripped from the address');
  });

  // ADR 061 §1.5: a hand-off token is never sent as a login token.
  for (let [missing, fragment] of [
    ['device', 'handoffToken=H&userId=%40a%3Ax'],
    ['account', 'handoffToken=H&deviceId=D'],
  ]) {
    test(`a hand-off without its ${missing} is stripped and switches nothing`, function (assert) {
      arriveAt(`${askedFor('/x')}#${fragment}`);
      assert.strictEqual(consumeLoginTokenFromUrl(), null);
      assert.deepEqual(replacedWith, ['/x'], 'stripped from the address');
    });
  }

  test('a login token still signs in with the device beside it', function (assert) {
    arriveAt(`${askedFor('/x?a=1')}#loginToken=L&deviceId=D&keep=1`);
    assert.deepEqual(consumeLoginTokenFromUrl(), { token: 'L', deviceId: 'D' });
    assert.deepEqual(
      replacedWith,
      ['/x?a=1#keep=1'],
      'the nonce leaves the address; other params stay',
    );
  });

  // ADR 005 §1.7: a crafted link carrying a token for someone else's account
  // signs nothing in.
  for (let [kind, fragment] of [
    ['login token', 'loginToken=L&deviceId=D'],
    ['hand-off token', 'handoffToken=H&userId=%40a%3Ax&deviceId=D'],
  ]) {
    test(`a ${kind} this tab never asked for is stripped and signs nothing in`, function (assert) {
      arriveAt(`/x#${fragment}`);
      assert.strictEqual(consumeLoginTokenFromUrl(), null);
      assert.deepEqual(replacedWith, ['/x'], 'stripped from the address');
    });

    test(`a ${kind} with another nonce than this tab's signs nothing in`, function (assert) {
      askedFor('/x');
      arriveAt(`/x?loginNonce=guessed#${fragment}`);
      assert.strictEqual(consumeLoginTokenFromUrl(), null);
      assert.deepEqual(replacedWith, ['/x']);
    });
  }

  test('a nonce matches one hand-off only', function (assert) {
    let page = askedFor('/x');
    arriveAt(`${page}#loginToken=L`);
    assert.deepEqual(consumeLoginTokenFromUrl(), { token: 'L' });
    arriveAt(`${page}#loginToken=L2`);
    assert.strictEqual(
      consumeLoginTokenFromUrl(),
      null,
      'the same address again is refused',
    );
  });

  test('a sign-in the user came back from without a token leaves no nonce to match', function (assert) {
    let page = askedFor('/x');
    arriveAt(page);
    stripLoginNonce();
    assert.deepEqual(replacedWith, ['/x'], 'stripped from the address');
    arriveAt(`${page}#loginToken=L`);
    assert.strictEqual(consumeLoginTokenFromUrl(), null);
  });

  test('a later sign-in in this tab replaces the nonce', function (assert) {
    let first = askedFor('/x');
    askedFor('/y');
    arriveAt(`${first}#loginToken=L`);
    assert.strictEqual(consumeLoginTokenFromUrl(), null);
  });

  test('a token in the query comes back unsolicited, nonce or not', function (assert) {
    arriveAt('/x?loginToken=Q&cardPath=c');
    assert.deepEqual(consumeLoginTokenFromUrl(), {
      token: 'Q',
      unsolicited: true,
    });
    assert.deepEqual(replacedWith, ['/x?cardPath=c']);

    arriveAt(`${askedFor('/x')}&loginToken=Q`);
    assert.deepEqual(
      consumeLoginTokenFromUrl(),
      { token: 'Q', unsolicited: true },
      'the secure origin never hands a token over in the query',
    );
  });
});
