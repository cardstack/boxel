import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { inspect } from 'node:util';
import * as Sentry from '@sentry/node';
import { logger } from '@cardstack/runtime-common';
import { addressPolicyCases } from '@cardstack/runtime-common/address-policy-cases';
import {
  guardedLookup,
  isMetadataAddress,
  isPublicAddress,
} from '../lib/outbound/address-policy.ts';
import {
  checkOutboundSettings,
  DEFAULT_OUTBOUND_SETTINGS,
  configureOutbound,
  isDeployedServerURL,
  outboundFetch,
  OutboundRefusedError,
  OutboundResponseTooLargeError,
  OutboundSendError,
  type OutboundCredential,
  outboundSettingsFromEnv,
  OutboundSettingsError,
  OutboundTimeoutError,
  resetOutbound,
  startOutboundGuard,
} from '../lib/outbound/client.ts';
import { scrubError } from '../lib/outbound/scrub-error.ts';
import { CredentialScrubber, REDACTED } from '../lib/outbound/scrubber.ts';
import { logLinesDuring } from './helpers/log-capture.ts';
import { startStubVendor, type StubVendor } from './helpers/stub-vendor.ts';
import {
  startSentryCapture,
  type SentryCapture,
} from './helpers/sentry-capture.ts';
import { leaksCredential } from './helpers/credential-leaks.ts';

// Every line logged on the `outbound` channel while `fn` runs, at info and
// louder whatever LOG_LEVELS says.
async function outboundLogDuring(
  fn: () => Promise<void>,
): Promise<{ level: string; message: string }[]> {
  let log = logger('outbound');
  let lines: { level: string; message: string }[] = [];
  let originalFactory = log.methodFactory;
  let originalLevel = log.getLevel();
  log.methodFactory = (methodName, level, loggerName) => {
    let raw = originalFactory(methodName, level, loggerName);
    return (...args: unknown[]) => {
      lines.push({ level: methodName, message: args.map(String).join(' ') });
      raw(...args);
    };
  };
  log.setLevel('info');
  try {
    await fn();
  } finally {
    log.methodFactory = originalFactory;
    log.setLevel(originalLevel);
  }
  return lines;
}

async function refusal(
  promise: Promise<unknown>,
): Promise<OutboundRefusedError | OutboundTimeoutError | unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

function lookupAddresses(
  hostname: string,
  resolved: string[],
): Promise<{ error?: Error; addresses?: { address: string }[] }> {
  let lookup = guardedLookup({
    resolveHost: async () => resolved,
    isAllowlisted: () => false,
  });
  return new Promise((resolve) =>
    lookup(hostname, { all: true }, (error: any, addresses: any) =>
      resolve(error ? { error } : { addresses }),
    ),
  );
}

module(basename(import.meta.filename), function () {
  module('outbound address policy', function () {
    for (let { address, public: isPublic, label } of addressPolicyCases) {
      test(`${isPublic ? 'allows' : 'refuses'} ${label} (${address})`, async function (assert) {
        assert.strictEqual(
          isPublicAddress(address),
          isPublic,
          `is ${isPublic ? '' : 'not '}a public address`,
        );
        let { error } = await lookupAddresses('vendor.example', [address]);
        assert.strictEqual(
          error === undefined,
          isPublic,
          `a host resolving to it is ${isPublic ? 'allowed' : 'refused'}`,
        );
      });
    }

    test('allows a host whose addresses are all public, and connects to exactly those', async function (assert) {
      let { error, addresses } = await lookupAddresses('vendor.example', [
        '8.8.8.8',
        '2606:4700::1111',
      ]);
      assert.notOk(error, 'a host resolving to public addresses is allowed');
      assert.deepEqual(
        addresses?.map((entry) => entry.address),
        ['8.8.8.8', '2606:4700::1111'],
        'the socket connects to exactly the addresses that were checked',
      );
    });

    test('refuses a host when any one of its addresses is not public', async function (assert) {
      let { error } = await lookupAddresses('vendor.example', [
        '8.8.8.8',
        '10.0.0.1',
      ]);
      assert.ok(error, 'one private answer refuses the host');
    });

    test('recognizes the metadata addresses in every form', function (assert) {
      assert.true(isMetadataAddress('169.254.169.254'));
      assert.true(isMetadataAddress('::ffff:169.254.169.254'));
      assert.true(isMetadataAddress('fd00:ec2::254'));
      assert.false(isMetadataAddress('169.254.169.253'));
    });
  });

  module('outbound client', function (hooks) {
    let vendor: StubVendor;

    hooks.before(async function () {
      vendor = await startStubVendor();
    });
    hooks.after(async function () {
      await vendor.close();
    });
    hooks.beforeEach(function () {
      vendor.requests.length = 0;
      configureOutbound({
        devAllowlist: ['127.0.0.1', 'localhost'],
        // Public-looking names resolve where each test says.
        resolveHost: async (hostname) =>
          hostname === 'rebind.test' ? ['10.0.0.7'] : ['127.0.0.1'],
      });
    });
    hooks.afterEach(function () {
      resetOutbound();
    });

    test('sends exactly the headers it is given', async function (assert) {
      let response = await outboundFetch({
        url: `${vendor.url}/echo`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-vendor': 'one' },
        body: JSON.stringify({ hello: 'world' }),
        sizePath: 'system-key',
        destinationSetBy: 'platform',
      });
      let echoed = await response.json();
      assert.strictEqual(echoed.headers['x-vendor'], 'one');
      assert.strictEqual(echoed.body, '{"hello":"world"}');
      assert.notOk(echoed.headers.authorization, 'no credential was added');
    });

    test('refuses plain HTTP to a host the allowlist does not name', async function (assert) {
      let error: unknown;
      let lines = await logLinesDuring(['outbound'], async () => {
        error = await refusal(
          outboundFetch({
            url: 'http://vendor.example/v1?key=secret',
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
          }),
        );
      });
      assert.true(error instanceof OutboundRefusedError);
      assert.strictEqual((error as OutboundRefusedError).reason, 'scheme');
      assert.deepEqual(
        lines
          .map((line) => line.message)
          .filter((message) => message.startsWith('outbound guard refused')),
        [
          'outbound guard refused: path=system-key host=vendor.example reason=scheme destinationSetBy=platform',
        ],
        'the refusal is logged with who set the destination, and the host alone',
      );
    });

    test('refuses an IP literal destination that is not public, in both families', async function (assert) {
      for (let url of [
        'https://10.0.0.1/',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/',
        'https://[fd00:ec2::254]/',
        'https://[::ffff:127.0.0.1]/',
      ]) {
        let error = await refusal(
          outboundFetch({
            url,
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
          }),
        );
        assert.strictEqual(
          (error as OutboundRefusedError)?.reason,
          'address',
          `${url} is refused`,
        );
      }
      assert.strictEqual(vendor.requests.length, 0);
    });

    test('refuses the metadata address even for an allowlisted host', async function (assert) {
      configureOutbound({
        devAllowlist: ['169.254.169.254', 'metadata.test'],
        resolveHost: async () => ['169.254.169.254'],
      });
      for (let url of [
        'http://169.254.169.254/latest/meta-data/',
        'http://metadata.test/latest/meta-data/',
      ]) {
        let error = await refusal(
          outboundFetch({
            url,
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
          }),
        );
        assert.strictEqual(
          (error as OutboundRefusedError)?.reason,
          'address',
          `${url} is refused`,
        );
      }
    });

    test('refuses a hostname that resolves to a private address', async function (assert) {
      let error = await refusal(
        outboundFetch({
          url: 'https://rebind.test/v1',
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        }),
      );
      assert.true(error instanceof OutboundRefusedError);
      assert.strictEqual((error as OutboundRefusedError).reason, 'address');
    });

    test('a redirect into a private address is refused', async function (assert) {
      for (let to of ['https://10.0.0.1/x', 'https://rebind.test/x']) {
        let error = await refusal(
          outboundFetch({
            url: `${vendor.url}/redirect?to=${encodeURIComponent(to)}`,
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
          }),
        );
        assert.strictEqual(
          (error as OutboundRefusedError)?.reason,
          'address',
          `redirect to ${to} is refused`,
        );
      }
    });

    test('a redirect to plain HTTP on a host the allowlist does not name is refused', async function (assert) {
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/redirect?to=${encodeURIComponent('http://vendor.example/x')}`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        }),
      );
      assert.strictEqual((error as OutboundRefusedError)?.reason, 'scheme');
    });

    test('follows a same-origin redirect with the credential, and drops it on another origin', async function (assert) {
      let credential: OutboundCredential = {
        name: 'vendor',
        value: 'vendor-key',
        placement: { in: 'header', header: 'Authorization', scheme: 'Bearer' },
      };
      let sameOrigin = await outboundFetch({
        url: `${vendor.url}/redirect?to=/echo`,
        method: 'GET',
        headers: {},
        sizePath: 'system-key',
        destinationSetBy: 'platform',
        credential,
      });
      await sameOrigin.text();
      // What the vendor received, not what it echoed back: the response is
      // scrubbed of the credential.
      assert.strictEqual(
        vendor.requests.at(-1)?.headers.authorization,
        'Bearer vendor-key',
        'the credential follows a redirect on the same origin',
      );

      let crossOrigin = await outboundFetch({
        url: `${vendor.url}/redirect?to=${encodeURIComponent(`${vendor.alternateUrl}/echo`)}`,
        method: 'GET',
        headers: { 'x-vendor': 'kept' },
        sizePath: 'system-key',
        destinationSetBy: 'platform',
        credential,
      });
      let echoed = await crossOrigin.json();
      assert.notOk(
        echoed.headers.authorization,
        'the credential is not sent to another origin',
      );
      assert.strictEqual(echoed.headers['x-vendor'], 'kept');
    });

    test('a 303 redirect continues as a GET without the body', async function (assert) {
      let response = await outboundFetch({
        url: `${vendor.url}/redirect?status=303&to=/echo`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"a":1}',
        sizePath: 'system-key',
        destinationSetBy: 'platform',
      });
      let echoed = await response.json();
      assert.strictEqual(echoed.method, 'GET');
      assert.strictEqual(echoed.body, '');
    });

    test('with noRedirects, a redirect is the response, even on the same origin', async function (assert) {
      let before = vendor.requests.length;
      let response = await outboundFetch({
        url: `${vendor.url}/redirect?to=/echo`,
        method: 'GET',
        headers: {},
        sizePath: 'call-api',
        destinationSetBy: 'user',
        noRedirects: true,
      });
      await response.body?.cancel();
      assert.strictEqual(response.status, 302);
      assert.strictEqual(response.headers.get('location'), '/echo');
      assert.strictEqual(
        vendor.requests.length - before,
        1,
        'the redirect is not followed',
      );
    });

    test('stops after too many redirects', async function (assert) {
      configureOutbound({ maxRedirects: 2 });
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/redirect?to=${encodeURIComponent('/redirect?to=/redirect%3Fto%3D/echo')}`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        }),
      );
      assert.strictEqual(
        (error as OutboundRefusedError)?.reason,
        'too-many-redirects',
      );
    });

    test('times out a destination that does not answer', async function (assert) {
      configureOutbound({ totalTimeoutMs: 200 });
      let started = Date.now();
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/slow?ms=5000`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        }),
      );
      assert.true(error instanceof OutboundTimeoutError, 'a timeout error');
      assert.strictEqual((error as OutboundTimeoutError).phase, 'total');
      assert.true(Date.now() - started < 4000, 'gave up at the timeout');
    });

    test('a caller cancelling is passed through as its own abort', async function (assert) {
      let controller = new AbortController();
      let pending = outboundFetch({
        url: `${vendor.url}/slow?ms=5000`,
        method: 'GET',
        headers: {},
        signal: controller.signal,
        sizePath: 'system-key',
        destinationSetBy: 'platform',
      });
      controller.abort(new Error('client went away'));
      let error = await refusal(pending);
      assert.false(error instanceof OutboundTimeoutError);
      assert.false(error instanceof OutboundRefusedError);
    });

    test('refuses an X-Boxel header', async function (assert) {
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/echo`,
          method: 'GET',
          headers: { 'X-Boxel-Consuming-Realm': 'http://example/' },
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        }),
      );
      assert.strictEqual(
        (error as OutboundRefusedError)?.reason,
        'forbidden-header',
      );
      assert.strictEqual(vendor.requests.length, 0, 'nothing was sent');
    });

    test('passes a vendor error status through unchanged', async function (assert) {
      let response = await outboundFetch({
        url: `${vendor.url}/status/429`,
        method: 'GET',
        headers: {},
        sizePath: 'system-key',
        destinationSetBy: 'platform',
      });
      assert.strictEqual(response.status, 429);
      assert.deepEqual(await response.json(), { status: 429 });
    });

    test('logs every response size', async function (assert) {
      let lines = await outboundLogDuring(async () => {
        let response = await outboundFetch({
          url: `${vendor.url}/large?bytes=1000`,
          method: 'GET',
          headers: {},
          sizePath: 'call-api',
          destinationSetBy: 'platform',
        });
        await response.text();
      });
      let size = lines.find((line) =>
        line.message.startsWith('outbound response size:'),
      );
      assert.ok(size, 'the size is logged');
      assert.true(size!.message.includes('path=call-api'));
      assert.true(size!.message.includes('bytes=1000'));
      assert.true(size!.message.includes('outcome=complete'));
      assert.false(
        lines.some((line) => line.message.includes('refused=')),
        'nothing under the cap is refused',
      );
    });

    test('a body exactly at the cap is delivered whole', async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let response = await outboundFetch({
        url: `${vendor.url}/large?bytes=10000`,
        method: 'GET',
        headers: {},
        sizePath: 'system-key',
        destinationSetBy: 'platform',
      });
      assert.strictEqual((await response.text()).length, 10_000);
    });

    test('a declared length over the cap is refused before the body is read', async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let error: unknown;
      let lines = await outboundLogDuring(async () => {
        error = await refusal(
          outboundFetch({
            url: `${vendor.url}/large?bytes=50000`,
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
            credential: {
              name: 'system:test',
              value: 'sk-test-0123456789abcdefghij',
              placement: { in: 'header', header: 'Authorization' },
            },
          }),
        );
      });
      assert.true(
        error instanceof OutboundResponseTooLargeError,
        'the call is refused for size',
      );
      let tooLarge = error as OutboundResponseTooLargeError;
      assert.strictEqual(tooLarge.measured, 'declared-length');
      assert.strictEqual(tooLarge.cap, 10_000);
      assert.deepEqual(
        tooLarge.context,
        { keyName: 'system:test', url: `${vendor.url}/large` },
        'the error names the key and the URL as given',
      );
      let declared = lines.find((line) =>
        line.message.includes('refused=declared-length'),
      );
      assert.ok(declared, 'the refusal is logged');
      assert.strictEqual(declared!.level, 'warn');
      assert.true(declared!.message.includes('declaredBytes=50000'));
      assert.true(declared!.message.includes('path=system-key'));
    });

    test('a body with no declared length ends at the cap with an error, never a truncated body', async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let received = 0;
      let error: unknown;
      let lines = await outboundLogDuring(async () => {
        let response = await outboundFetch({
          url: `${vendor.url}/respond`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chunks: ['a'.repeat(6_000), 'b'.repeat(6_000), 'c'.repeat(6_000)],
          }),
          sizePath: 'call-api',
          destinationSetBy: 'user',
        });
        assert.strictEqual(
          response.headers.get('content-length'),
          null,
          'the vendor declares no length',
        );
        let reader = response.body!.getReader();
        try {
          for (;;) {
            let { done, value } = await reader.read();
            if (done) break;
            received += value!.byteLength;
          }
        } catch (e) {
          error = e;
        }
      });
      assert.true(
        error instanceof OutboundResponseTooLargeError,
        'the stream ends with a size refusal rather than ending normally',
      );
      assert.strictEqual(
        (error as OutboundResponseTooLargeError).measured,
        'stream-reached-cap',
      );
      assert.true(
        received <= 10_000,
        `no byte past the cap reaches the caller (received ${received})`,
      );
      assert.ok(
        lines.find(
          (line) =>
            line.level === 'warn' &&
            line.message.includes('refused=stream-reached-cap') &&
            line.message.includes('path=call-api'),
        ),
        'the refusal is logged',
      );
      let size = lines.find((line) =>
        line.message.startsWith('outbound response size:'),
      );
      assert.true(size?.message.includes('outcome=too-large'));
    });

    test('a gzip bomb is refused on its decompressed bytes', async function (assert) {
      let decompressedBytes = 8 * 1024 * 1024;
      let cap = 1024 * 1024;
      configureOutbound({
        responseSizeCaps: { 'system-key': cap, 'call-api': cap },
      });
      let received = 0;
      let error: unknown;
      let lines = await outboundLogDuring(async () => {
        let response = await outboundFetch({
          url: `${vendor.url}/gzip-bomb?bytes=${decompressedBytes}`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
        });
        let reader = response.body!.getReader();
        try {
          for (;;) {
            let { done, value } = await reader.read();
            if (done) break;
            received += value!.byteLength;
          }
        } catch (e) {
          error = e;
        }
      });
      assert.true(
        error instanceof OutboundResponseTooLargeError,
        'the decompressed body passing the cap is refused',
      );
      assert.strictEqual(
        (error as OutboundResponseTooLargeError).measured,
        'stream-reached-cap',
      );
      assert.true(
        received <= cap,
        `no decompressed byte past the cap reaches the caller (received ${received})`,
      );
      assert.false(
        lines.some((line) => line.message.includes('refused=declared-length')),
        'the compressed declared length is under the cap',
      );
      assert.ok(
        lines.find((line) =>
          line.message.includes('refused=stream-reached-cap'),
        ),
        'the refusal is logged',
      );
    });

    test('a response with no body is not refused for the length it declares', async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let response = await outboundFetch({
        url: `${vendor.url}/large?bytes=50000`,
        method: 'HEAD',
        headers: {},
        sizePath: 'call-api',
        destinationSetBy: 'user',
      });
      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get('content-length'), '50000');
    });

    test('the size and refusal lines end with the name of the key the call attached', async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let credential = {
        name: 'system:https://vendor.test/v1',
        value: 'sk-test-0123456789abcdefghij',
        placement: { in: 'header' as const, header: 'Authorization' },
      };
      let lines = await outboundLogDuring(async () => {
        let response = await outboundFetch({
          url: `${vendor.url}/large?bytes=1000`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential,
        });
        await response.text();
        await refusal(
          outboundFetch({
            url: `${vendor.url}/large?bytes=50000`,
            method: 'GET',
            headers: {},
            sizePath: 'system-key',
            destinationSetBy: 'platform',
            credential,
          }),
        );
        let unnamed = await outboundFetch({
          url: `${vendor.url}/large?bytes=10`,
          method: 'GET',
          headers: {},
          sizePath: 'call-api',
          destinationSetBy: 'user',
        });
        await unnamed.text();
      });
      let sizes = lines.filter((line) =>
        line.message.startsWith('outbound response size:'),
      );
      assert.true(
        sizes[0]?.message.endsWith(
          'bytes=1000 outcome=complete key=system:https://vendor.test/v1',
        ),
        `the size line names the key (${sizes[0]?.message})`,
      );
      let refused = lines.find((line) =>
        line.message.startsWith('outbound response over size cap:'),
      );
      assert.true(
        refused?.message.endsWith(
          'refused=declared-length key=system:https://vendor.test/v1',
        ),
        `the refusal line names the key (${refused?.message})`,
      );
      assert.true(
        sizes[1]?.message.endsWith('outcome=complete key=(none)'),
        `a call with no named key says so (${sizes[1]?.message})`,
      );
    });

    test("a call's own response size cap takes the place of its path's", async function (assert) {
      configureOutbound({
        responseSizeCaps: { 'system-key': 10_000, 'call-api': 10_000 },
      });
      let lines = await outboundLogDuring(async () => {
        let raised = await outboundFetch({
          url: `${vendor.url}/large?bytes=50000`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          responseSizeCap: 60_000,
          destinationSetBy: 'platform',
        });
        assert.strictEqual(
          (await raised.text()).length,
          50_000,
          'a raised cap lets a response over the path cap through whole',
        );
      });
      assert.true(
        lines.some(
          (line) =>
            line.message.startsWith('outbound response size:') &&
            line.message.includes('cap=60000 bytes=50000 outcome=complete'),
        ),
        'the size line reports the cap the call was held to',
      );

      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/large?bytes=5000`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          responseSizeCap: 1_000,
          destinationSetBy: 'platform',
        }),
      );
      assert.true(
        error instanceof OutboundResponseTooLargeError,
        'a lowered cap refuses a response under the path cap',
      );
      assert.strictEqual((error as OutboundResponseTooLargeError).cap, 1_000);
    });
  });

  module('credentials on the send path', function (hooks) {
    let vendor: StubVendor;
    // Characters that every encoding changes, so each encoded form differs
    // from the raw value.
    const key = 'sk-planted/Key+value=0123456789abcdef';

    hooks.before(async function () {
      vendor = await startStubVendor();
    });
    hooks.after(async function () {
      await vendor.close();
    });
    hooks.beforeEach(function () {
      vendor.requests.length = 0;
      configureOutbound({ devAllowlist: ['127.0.0.1', 'localhost'] });
    });
    hooks.afterEach(function () {
      resetOutbound();
    });

    function queryCredential(value = key): OutboundCredential {
      return {
        name: 'stub-vendor-key',
        value,
        placement: { in: 'query', parameter: 'key' },
      };
    }

    test('the scrubber removes a credential raw, percent-encoded, form-encoded, base64 at every alignment, and JSON-escaped', function (assert) {
      let scrubber = new CredentialScrubber();
      scrubber.register(key);
      let embedded = [
        key,
        encodeURIComponent(key),
        encodeURIComponent(key).replace(/%[0-9A-F]{2}/g, (e) =>
          e.toLowerCase(),
        ),
        new URLSearchParams({ k: key }).toString(),
        Buffer.from(key).toString('base64'),
        Buffer.from(key).toString('base64url'),
        Buffer.from(`u:${key}`).toString('base64'),
        Buffer.from(`us:${key}`).toString('base64'),
        Buffer.from(`user:${key}`).toString('base64url'),
        JSON.stringify({ quoted: `${key}"` }),
      ];
      for (let text of embedded) {
        let scrubbed = scrubber.scrubText(`before ${text} after`);
        assert.false(
          leaksCredential(scrubbed, key),
          `nothing of ${text} survives: ${scrubbed}`,
        );
        assert.true(scrubbed.includes(REDACTED), 'it is marked as removed');
      }
      assert.strictEqual(
        scrubber.scrubText('nothing secret here'),
        'nothing secret here',
        'text without the credential is left alone',
      );
    });

    // The three Node errors that quote their input. Each is raised for real
    // with a credential planted in it, so the test fails if Node stops
    // quoting (the precondition) or the scrub stops removing it. JSON.parse
    // quotes only a short input whole, so its credential is short.
    const shortKey = 'sk-0123456789';
    const nodeErrors: [string, string, () => unknown][] = [
      [
        'new Headers with an invalid value',
        key,
        () => new Headers({ Authorization: `Bearer ${key}\r\nInjected: 1` }),
      ],
      ['new URL', key, () => new URL(`https://vendor example/?key=${key}`)],
      ['JSON.parse', shortKey, () => JSON.parse(`{"a": ${shortKey}}`)],
    ];
    for (let [label, planted, raise] of nodeErrors) {
      test(`scrubbing removes the credential from ${label}: message, stack, cause and own properties`, function (assert) {
        let original: unknown;
        try {
          raise();
        } catch (error) {
          original = error;
        }
        let wrapped = new Error('while sending', { cause: original });
        assert.true(
          leaksCredential(inspect(wrapped, { depth: 10 }), planted),
          'precondition: Node quotes the credential in the error',
        );

        let scrubber = new CredentialScrubber();
        scrubber.register(planted);
        let scrubbed = scrubError(wrapped, scrubber);

        assert.strictEqual(scrubbed, wrapped, 'the same error, scrubbed');
        assert.strictEqual(
          scrubbed.cause,
          original,
          'its cause keeps its identity',
        );
        assert.true(original instanceof Error, 'and its class');
        assert.false(
          leaksCredential(inspect(scrubbed, { depth: 10 }), planted),
          'nothing a logger prints carries it',
        );
        assert.false(
          leaksCredential(String((original as Error).stack), planted),
          'the stack does not carry it',
        );
      });
    }

    test('attaches a query credential the caller never puts in the URL, and records only the URL it was given', async function (assert) {
      let lines = await outboundLogDuring(async () => {
        let response = await outboundFetch({
          url: `${vendor.url}/echo?q=1`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: queryCredential(),
        });
        await response.text();
      });
      assert.strictEqual(
        new URL(vendor.requests[0].path, vendor.url).searchParams.get('key'),
        key,
        'the vendor receives the credential',
      );
      let size = lines.find((line) =>
        line.message.startsWith('outbound response size:'),
      );
      assert.true(
        size?.message.includes(`destination=${vendor.url}/echo `),
        'the size line names the URL as given',
      );
      assert.false(
        lines.some((line) => leaksCredential(line.message, key)),
        'no log line carries the credential',
      );
    });

    test('a credential Node refuses as a header value fails with an error that names the key and the URL as given, never the value', async function (assert) {
      let value = `${key}\r\nInjected: 1`;
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/echo`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: {
            name: 'stub-vendor-key',
            value,
            placement: {
              in: 'header',
              header: 'Authorization',
              scheme: 'Bearer',
            },
          },
        }),
      );
      assert.true(error instanceof OutboundSendError, 'a send error');
      let sendError = error as OutboundSendError;
      assert.deepEqual(sendError.context, {
        keyName: 'stub-vendor-key',
        url: `${vendor.url}/echo`,
      });
      assert.true(sendError.message.includes('stub-vendor-key'));
      assert.true(sendError.message.includes(`${vendor.url}/echo`));
      assert.true(
        inspect(sendError.cause).includes('invalid header value'),
        "the cause is Node's own error",
      );
      assert.false(
        leaksCredential(inspect(sendError, { depth: 10 }), key),
        'nothing a logger prints carries the credential',
      );
      assert.strictEqual(vendor.requests.length, 0, 'nothing was sent');
    });

    test('a header credential with whitespace around it is scrubbed in the trimmed form Node quotes', async function (assert) {
      // A key pasted with a line break inside it and one at the end. fetch
      // strips the trailing whitespace before quoting the value it refuses.
      let error = await refusal(
        outboundFetch({
          url: `${vendor.url}/echo`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: {
            name: 'stub-vendor-key',
            value: `\t${key}\nabcdef\r\n`,
            placement: {
              in: 'header',
              header: 'Authorization',
              scheme: 'Bearer',
            },
          },
        }),
      );
      assert.true(error instanceof OutboundSendError, 'a send error');
      assert.true(
        inspect((error as OutboundSendError).cause).includes(
          'invalid header value',
        ),
        "the cause is Node's own error",
      );
      assert.false(
        leaksCredential(inspect(error, { depth: 10 }), key),
        'nothing a logger prints carries the credential',
      );
    });

    test("a refusal after the credential is attached keeps its message and carries the key's name and the origin and path of the URL", async function (assert) {
      configureOutbound({ maxRedirects: 1 });
      let url = `${vendor.url}/redirect?to=${encodeURIComponent('/redirect?to=/echo')}`;
      let error = await refusal(
        outboundFetch({
          url,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: queryCredential(),
        }),
      );
      assert.strictEqual(
        (error as OutboundRefusedError)?.reason,
        'too-many-redirects',
      );
      assert.strictEqual(
        (error as OutboundRefusedError).message,
        '127.0.0.1 redirected more than 1 times',
        'the message callers see is unchanged',
      );
      assert.deepEqual(
        (error as OutboundRefusedError).context,
        { keyName: 'stub-vendor-key', url: `${vendor.url}/redirect` },
        "the caller's query string is not recorded",
      );
      assert.false(leaksCredential(inspect(error, { depth: 10 }), key));
    });

    module('with Sentry', function (hooks) {
      let sentry: SentryCapture | undefined;
      hooks.afterEach(async function () {
        await sentry?.stop();
        sentry = undefined;
      });

      test('a guarded request leaves no breadcrumb, while any other fetch still does', async function (assert) {
        sentry = startSentryCapture({ tracing: true });
        let control = 'control-value-for-an-unguarded-fetch';
        await (await fetch(`${vendor.url}/echo?key=${control}`)).text();
        let response = await outboundFetch({
          url: `${vendor.url}/echo`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: queryCredential(),
        });
        await response.text();
        Sentry.captureException(new Error('probe'));
        let sent = await sentry.flushed();

        assert.true(
          sent.includes(control),
          'precondition: the instrumentation records an unguarded fetch',
        );
        assert.false(
          leaksCredential(sent, key),
          'the guarded request is in no breadcrumb',
        );
      });

      test('a guarded request carries no trace headers, while any other fetch still does', async function (assert) {
        sentry = startSentryCapture({ tracing: false });
        await (await fetch(`${vendor.url}/echo`)).text();
        let response = await outboundFetch({
          url: `${vendor.url}/echo`,
          method: 'GET',
          headers: {},
          sizePath: 'system-key',
          destinationSetBy: 'platform',
          credential: queryCredential(),
        });
        await response.text();

        assert.ok(
          vendor.requests[0].headers['sentry-trace'],
          'precondition: the instrumentation adds trace headers to an unguarded fetch',
        );
        assert.notOk(vendor.requests[1].headers['sentry-trace']);
        assert.notOk(vendor.requests[1].headers.baggage);
      });
    });
  });

  module('outbound guard settings', function (hooks) {
    hooks.afterEach(function () {
      resetOutbound();
    });

    test('a deployed server is any server whose URL is not a local host', function (assert) {
      assert.true(isDeployedServerURL('https://app.boxel.ai'));
      assert.true(isDeployedServerURL('https://realms-staging.stack.cards/'));
      assert.false(isDeployedServerURL('http://localhost:4201'));
      assert.false(
        isDeployedServerURL('https://realm-server.my-env.localhost'),
      );
      assert.false(isDeployedServerURL('http://127.0.0.1:4445/'));
      assert.true(isDeployedServerURL('not a url'));
    });

    test('a deployed server refuses any allowlist entry', function (assert) {
      assert.throws(
        () =>
          checkOutboundSettings(
            { devAllowlist: ['localhost'] },
            { deployed: true },
          ),
        OutboundSettingsError,
      );
      assert.throws(
        () =>
          startOutboundGuard({
            serverURL: 'https://app.boxel.ai',
            env: { OUTBOUND_DEV_ALLOWLIST: 'localhost' },
          }),
        /must be empty on a deployed server/,
      );
    });

    test('a wildcard or non-host allowlist entry is refused everywhere', function (assert) {
      for (let entry of [
        '*',
        '*.example.com',
        'localhost:4201',
        '127.0.0.1:8080',
        'localhost:4201/x',
        'a b',
      ]) {
        assert.throws(
          () =>
            checkOutboundSettings(
              { devAllowlist: [entry] },
              { deployed: false },
            ),
          OutboundSettingsError,
          `"${entry}" is refused`,
        );
      }
    });

    test('an IPv6 literal allowlist entry is a host, not a port', function (assert) {
      for (let entry of ['::1', '[::1]']) {
        checkOutboundSettings({ devAllowlist: [entry] }, { deployed: false });
      }
      assert.ok(true, 'accepted');
    });

    test('a local server takes its allowlist and limits from the environment', function (assert) {
      startOutboundGuard({
        serverURL: 'http://localhost:4201',
        env: {
          OUTBOUND_DEV_ALLOWLIST: 'localhost, 127.0.0.1',
          OUTBOUND_RESPONSE_CAP_CALL_API_BYTES: '2048',
          OUTBOUND_TOTAL_TIMEOUT_MS: '5000',
        },
      });
      let settings = outboundSettingsFromEnv({
        OUTBOUND_DEV_ALLOWLIST: 'localhost, 127.0.0.1',
        OUTBOUND_RESPONSE_CAP_CALL_API_BYTES: '2048',
        OUTBOUND_RESPONSE_CAP_MCP_UPLOAD_BYTES: '4096',
      });
      assert.deepEqual(settings.devAllowlist, ['localhost', '127.0.0.1']);
      assert.strictEqual(settings.responseSizeCaps?.['call-api'], 2048);
      assert.strictEqual(settings.responseSizeCaps?.['mcp-upload'], 4096);
      assert.strictEqual(
        settings.responseSizeCaps?.['system-key'],
        DEFAULT_OUTBOUND_SETTINGS.responseSizeCaps['system-key'],
      );
      assert.throws(
        () => outboundSettingsFromEnv({ OUTBOUND_TOTAL_TIMEOUT_MS: 'soon' }),
        OutboundSettingsError,
      );
    });

    test('a deployed server with no allowlist starts', function (assert) {
      startOutboundGuard({ serverURL: 'https://app.boxel.ai', env: {} });
      assert.ok(true, 'no error');
    });
  });
});
