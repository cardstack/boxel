import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkedReturnURL,
  checkedSite,
  connectFromFragment,
  isConnectRefusal,
} from '../src/security/connect.js';
import { SecureSessionError } from '../src/security/session.js';

const NONCE_HASH = 'n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg';
const DEVICE = 'device-0123456789';

test('the page the visitor started on is kept, path and query included, without its fragment', () => {
  assert.equal(
    checkedSite('https://attendance.example.site/check-in?day=1#top'),
    'https://attendance.example.site/check-in?day=1',
  );
});

test('a site that is not an absolute http(s) URL without credentials is refused', () => {
  for (let value of [
    'https://user:pass@site.example/',
    'javascript:alert(1)',
    'data:text/html,hi',
    '//site.example/',
    '/relative',
    `https://site.example/${'a'.repeat(5000)}`,
    '',
    undefined,
    42,
  ]) {
    assert.equal(checkedSite(value), undefined, String(value));
  }
});

test('a connect needs a site, a SHA-256 nonce hash and a device id', () => {
  let site = encodeURIComponent('https://site.example/a?b=1');
  assert.deepEqual(
    connectFromFragment(
      `#site=${site}&nonceHash=${NONCE_HASH}&device=${DEVICE}`,
    ),
    {
      site: 'https://site.example/a?b=1',
      nonceHash: NONCE_HASH,
      device: DEVICE,
    },
  );
  for (let hash of [
    `#site=${site}&nonceHash=${NONCE_HASH}`,
    `#site=${site}&device=${DEVICE}`,
    `#nonceHash=${NONCE_HASH}&device=${DEVICE}`,
    `#site=${site}&nonceHash=short&device=${DEVICE}`,
    `#site=${site}&nonceHash=${NONCE_HASH}&device=bad%20device`,
  ]) {
    assert.equal(connectFromFragment(hash), undefined, hash);
  }
});

test('a code goes back only to the return path on the site’s own origin', () => {
  let site = 'https://site.example/page?x=1';
  assert.equal(
    checkedReturnURL(
      'https://site.example/_boxel-connect/return#code=abc',
      site,
    ),
    'https://site.example/_boxel-connect/return#code=abc',
  );
  for (let value of [
    'https://other.example/_boxel-connect/return#code=abc',
    'http://site.example/_boxel-connect/return#code=abc',
    'https://site.example/elsewhere#code=abc',
    'https://site.example/_boxel-connect/return?x=1#code=abc',
    'https://site.example/_boxel-connect/return#code=abc&more=1',
    'https://site.example/_boxel-connect/return',
    'not a url',
    undefined,
  ]) {
    assert.equal(checkedReturnURL(value, site), undefined, String(value));
  }
});

test('a refusal is a 4xx naming why the site can’t connect', () => {
  for (let code of [
    'connect-off',
    'not-canonical',
    'not-whole-origin',
    'unknown-site',
  ]) {
    assert.ok(isConnectRefusal(new SecureSessionError(422, code, 'no')), code);
  }
  assert.ok(
    isConnectRefusal(new SecureSessionError(404, undefined, 'Not Found')),
    'Connect is off for the server',
  );
  assert.equal(
    isConnectRefusal(new SecureSessionError(500, 'connect-off', 'no')),
    false,
  );
  assert.equal(
    isConnectRefusal(new SecureSessionError(403, 'something-else', 'no')),
    false,
  );
});
