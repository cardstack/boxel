import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkedConnectPage,
  checkedNonce,
  connectedURL,
  connectFromFragment,
  isConnectRefusal,
} from '../src/security/connect.js';
import { SecureSessionError } from '../src/security/session.js';

const NONCE = 'aBcD_efGh-1234567890';

test('a page on any origin is kept, path and query included, without its fragment', () => {
  assert.equal(
    checkedConnectPage('https://attendance.example.site/check-in?day=1#top'),
    'https://attendance.example.site/check-in?day=1',
  );
  assert.equal(
    checkedConnectPage('https://localhost:4201/'),
    'https://localhost:4201/',
  );
});

test('a page that is not an absolute http(s) URL without credentials is refused', () => {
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
    assert.equal(checkedConnectPage(value), undefined, String(value));
  }
});

test('a nonce is a run of URL-safe characters of a sensible length', () => {
  assert.equal(checkedNonce(NONCE), NONCE);
  for (let value of [
    'short',
    'has space in it 12345',
    'has&amp;ersand12345678',
    'x'.repeat(257),
    '',
    undefined,
  ]) {
    assert.equal(checkedNonce(value), undefined, String(value));
  }
});

test('a connect is read from the fragment only with both a page and a nonce', () => {
  let fragment = `#connect=${encodeURIComponent('https://site.example/a?b=c')}&nonce=${NONCE}`;
  assert.deepEqual(connectFromFragment(fragment), {
    page: 'https://site.example/a?b=c',
    nonce: NONCE,
  });
  assert.equal(
    connectFromFragment(
      `#connect=${encodeURIComponent('https://site.example/')}`,
    ),
    undefined,
  );
  assert.equal(connectFromFragment(`#nonce=${NONCE}`), undefined);
  assert.equal(
    connectFromFragment(`#connect=not-a-url&nonce=${NONCE}`),
    undefined,
  );
});

test('the session and nonce go in the fragment, replacing any, never the query', () => {
  let url = new URL(
    connectedURL('https://site.example/a?b=c#old', 'a-connect-session', NONCE),
  );
  assert.equal(url.search, '?b=c');
  assert.equal(url.pathname, '/a');
  let fragment = new URLSearchParams(url.hash.slice(1));
  assert.equal(fragment.get('connectSession'), 'a-connect-session');
  assert.equal(fragment.get('connectNonce'), NONCE);
  assert.equal([...fragment.keys()].length, 2);
});

test('only a 403 naming connect-not-allowed is a refusal to connect', () => {
  assert.equal(
    isConnectRefusal(new SecureSessionError(403, 'connect-not-allowed', 'no')),
    true,
  );
  assert.equal(
    isConnectRefusal(new SecureSessionError(403, 'forbidden', 'no')),
    false,
  );
  assert.equal(
    isConnectRefusal(new SecureSessionError(0, 'network', 'down')),
    false,
  );
  assert.equal(isConnectRefusal(undefined), false);
});
