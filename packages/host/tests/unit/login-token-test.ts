import window from 'ember-window-mock';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import { consumeLoginTokenFromUrl } from '@cardstack/host/utils/login-token';

module('Unit | login-token', function (hooks) {
  setupWindowMock(hooks);

  let replacedWith: string[];
  hooks.beforeEach(function () {
    replacedWith = [];
    window.history.replaceState = (_state: unknown, _title: string, url) => {
      replacedWith.push(String(url));
    };
  });

  function arriveAt(url: string) {
    window.location.href = `http://localhost:4200${url}`;
  }

  test('a complete hand-off signs in as its account and device', function (assert) {
    arriveAt('/x#handoffToken=H&userId=%40a%3Ax&deviceId=D&keepWindows=1');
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
      arriveAt(`/x#${fragment}`);
      assert.strictEqual(consumeLoginTokenFromUrl(), null);
      assert.deepEqual(replacedWith, ['/x'], 'stripped from the address');
    });
  }

  test('a login token still signs in with the device beside it', function (assert) {
    arriveAt('/x#loginToken=L&deviceId=D&keep=1');
    assert.deepEqual(consumeLoginTokenFromUrl(), { token: 'L', deviceId: 'D' });
    assert.deepEqual(replacedWith, ['/x#keep=1'], 'other fragment params stay');
  });
});
