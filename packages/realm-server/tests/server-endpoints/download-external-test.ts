import QUnit from 'qunit';
const { module, test } = QUnit;
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename } from 'path';
import Koa from 'koa';
import Router from '@koa/router';
import handleDownloadExternal, {
  DOWNLOAD_EXTERNAL_PATH,
} from '../../handlers/handle-download-external.ts';
import { configureOutbound, resetOutbound } from '../../lib/outbound/client.ts';
import { scrubRequestTelemetry } from '../../lib/request-telemetry.ts';
import { startStubVendor, type StubVendor } from '../helpers/stub-vendor.ts';

module(basename(import.meta.filename), function (hooks) {
  let server: http.Server | undefined;
  let origin = '';
  let vendor: StubVendor | undefined;

  hooks.beforeEach(async function () {
    let app = new Koa();
    let router = new Router();
    router.post(DOWNLOAD_EXTERNAL_PATH, handleDownloadExternal());
    app.use(router.routes());
    server = http.createServer(app.callback());
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve),
    );
    let { port } = server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
  });

  hooks.afterEach(async function () {
    resetOutbound();
    if (vendor) {
      await vendor.close();
      vendor = undefined;
    }
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });

  test('rejects invalid JSON, missing url, non-http schemes, and invalid maxBytes', async function (assert) {
    let badJson = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.strictEqual(badJson.status, 400);

    let missingUrl = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(missingUrl.status, 400);

    let fileScheme = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'file:///etc/passwd' }),
    });
    assert.strictEqual(fileScheme.status, 400);

    let badMax = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/a.png', maxBytes: -10 }),
    });
    assert.strictEqual(badMax.status, 400);
  });

  test('refuses loopback and metadata addresses through outboundFetch', async function (assert) {
    resetOutbound();

    let loopback = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:8080/secret' }),
    });
    assert.strictEqual(loopback.status, 400);
    let loopbackText = await loopback.text();
    assert.true(
      loopbackText.includes('Destination refused'),
      `refusal names outbound guard: ${loopbackText}`,
    );

    let metadata = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: 'https://169.254.169.254/latest/meta-data/',
      }),
    });
    assert.strictEqual(metadata.status, 400);
    let metadataText = await metadata.text();
    assert.true(
      metadataText.includes('Destination refused'),
      `metadata address refused: ${metadataText}`,
    );
  });

  test('streams upstream bytes with nosniff and no-store headers, enforces maxBytes, and propagates upstream errors', async function (assert) {
    vendor = await startStubVendor();
    configureOutbound({
      devAllowlist: [new URL(vendor.url).hostname],
    });

    let ok = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${vendor.url}/echo` }),
    });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(ok.headers.get('cache-control'), 'no-store');
    assert.true(
      (ok.headers.get('content-type') ?? '').includes('application/json'),
    );
    let echoed = (await ok.json()) as { method: string; path: string };
    assert.strictEqual(echoed.method, 'GET');
    assert.strictEqual(echoed.path, '/echo');

    let tooLarge = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: `${vendor.url}/large?bytes=4096`,
        maxBytes: 256,
      }),
    });
    assert.strictEqual(tooLarge.status, 413);

    let notFound = await fetch(`${origin}${DOWNLOAD_EXTERNAL_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `${vendor.url}/status/404` }),
    });
    assert.strictEqual(notFound.status, 404);
  });

  test('strips request body, headers, and query string from Sentry telemetry on /_download-external', function (assert) {
    let event = scrubRequestTelemetry({
      request: {
        method: 'POST',
        url: `https://realms.example${DOWNLOAD_EXTERNAL_PATH}?token=secret-query`,
        headers: {
          authorization: 'Bearer secret-jwt',
          cookie: 'session=secret',
        },
        data: JSON.stringify({
          url: 'https://signed-cdn.example/out.png?X-Amz-Signature=topsecret',
        }),
      },
    } as Parameters<typeof scrubRequestTelemetry>[0]);

    assert.deepEqual(event.request, {
      method: 'POST',
      url: `https://realms.example${DOWNLOAD_EXTERNAL_PATH}`,
    });
  });
});
