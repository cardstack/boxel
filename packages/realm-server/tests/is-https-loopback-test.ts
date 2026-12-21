import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { isHttpsLoopback } from '@cardstack/runtime-common/is-https-loopback';

module(basename(import.meta.filename), function () {
  test('an https loopback origin is loopback', function (assert) {
    for (let url of [
      'https://localhost',
      'https://localhost:4201/base/',
      'https://realm-server.my-branch.localhost:8443',
      'https://127.0.0.1:4200',
      'https://[::1]:4200/',
    ]) {
      assert.true(isHttpsLoopback(url), url);
    }
  });

  test('anything else is not', function (assert) {
    for (let url of [
      undefined,
      '',
      'not a url',
      'http://localhost:4201',
      'http://[::1]:4200',
      'https://app.boxel.ai',
      'https://localhost.example.com',
      'https://[::2]',
    ]) {
      assert.false(isHttpsLoopback(url), String(url));
    }
  });
});
