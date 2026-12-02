import { module, test } from 'qunit';

import { describeError } from '@cardstack/runtime-common/describe-error';

import { realmCallFailureText } from '@cardstack/host/lib/realm-runner/runner';

module('Unit | realm-runner | realm call failure text', function () {
  test('an Error reads as its message, and a string as itself', function (assert) {
    assert.strictEqual(describeError(new Error('disk full')), 'disk full');
    assert.strictEqual(describeError(new TypeError('')), 'TypeError');
    assert.strictEqual(describeError('no such file'), 'no such file');
    assert.strictEqual(describeError(404), '404');
    assert.strictEqual(describeError(undefined), 'undefined');
  });

  test("a realm's error document reads as its first error, with its title and status", function (assert) {
    assert.strictEqual(
      describeError({
        errors: [
          {
            status: 413,
            title: 'Payload Too Large',
            message:
              'File size (600000 bytes) exceeds maximum allowed size (524288 bytes)',
          },
        ],
      }),
      'Payload Too Large: File size (600000 bytes) exceeds maximum allowed size (524288 bytes) (HTTP 413)',
    );
    assert.strictEqual(
      describeError({ status: 403, detail: 'Writes cap reached' }),
      'Writes cap reached (HTTP 403)',
    );
    assert.strictEqual(
      describeError(
        new Response(null, { status: 502, statusText: 'Bad Gateway' }),
      ),
      'Bad Gateway (HTTP 502)',
    );
    assert.strictEqual(describeError({ status: 500 }), 'HTTP 500');
  });

  test('an object with no message reads as its JSON, cut short, and never as [object Object]', function (assert) {
    assert.strictEqual(
      describeError({ code: 'ENOSPC', path: 'feed/day.json' }),
      '{"code":"ENOSPC","path":"feed/day.json"}',
    );
    let long = describeError({ pad: 'x'.repeat(5_000) });
    assert.strictEqual(long.length, 1_001, 'cut to 1,000 characters and …');
    assert.true(long.endsWith('…'));
    assert.strictEqual(describeError({}), 'An error with no message');
    class Refusal {}
    assert.strictEqual(
      describeError(new Refusal()),
      'A Refusal with no message',
    );
    let circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.strictEqual(describeError(circular), 'An error with no message');
  });

  test("a failed file call's message names the call and its path", function (assert) {
    let rejection = {
      errors: [{ status: 413, message: 'File size exceeds the limit' }],
    };
    assert.strictEqual(
      realmCallFailureText(
        'fs.writeText',
        ['feed/example-resort/2026-12-01.json', '{}'],
        rejection,
      ),
      'realm.fs.writeText("feed/example-resort/2026-12-01.json") failed: File size exceeds the limit (HTTP 413)',
    );
    assert.strictEqual(
      realmCallFailureText('fs.copy', ['a.json', 'b.json'], new Error('No')),
      'realm.fs.copy("a.json", "b.json") failed: No',
    );
    assert.strictEqual(
      realmCallFailureText(
        'fs.download',
        ['https://example.com/x?token=secret', 'files/x.png'],
        new Error('Timed out'),
      ),
      'realm.fs.download("files/x.png") failed: Timed out',
      'the URL a download fetches, which can carry a credential, is left out',
    );
  });

  test('a reason that already names the call is not prefixed again, and a call that takes no path is not prefixed', function (assert) {
    let limit =
      'realm.fs.writeText can write at most 5 MiB in one file; the content for feed/day.json is 6,000,000 bytes';
    assert.strictEqual(
      realmCallFailureText(
        'fs.writeText',
        ['feed/day.json', '…'],
        new Error(limit),
      ),
      limit,
    );
    let refused =
      "You can't read this workspace directly; realm.fs.list was not run";
    assert.strictEqual(
      realmCallFailureText('fs.list', [''], new Error(refused)),
      refused,
    );
    assert.strictEqual(
      realmCallFailureText(
        'fs.readText',
        ['notes.md'],
        new Error('Use realm.fs.readText.length checks'),
      ),
      'realm.fs.readText("notes.md") failed: Use realm.fs.readText.length checks',
      'a longer name that begins with the call is not the call',
    );
    assert.strictEqual(
      realmCallFailureText('cards.search', [{}], { message: 'Bad query' }),
      'Bad query',
    );
  });
});
