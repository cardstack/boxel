import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import { PrefixRealmNetwork } from '@cardstack/runtime-common/prefix-realm-network';
import {
  createServeIndex,
  devHostStylesLinks,
} from '../handlers/serve-index.ts';
import { HostURLDomains } from '../lib/realm-host-urls-domains.ts';

function buildDeps(getIndexHTML: () => Promise<string>) {
  return {
    serverURL: new URL('http://127.0.0.1:4448'),
    // Non-localhost so the production cache branch is active.
    assetsURL: new URL('http://example.com/notional-assets-host/'),
    realms: [],
    reconciler: {} as any,
    dbAdapter: {} as any,
    matrixClient: {
      matrixURL: new URL('http://localhost:8008/'),
      serverName: 'localhost',
    } as any,
    getIndexHTML,
    virtualNetwork: new PrefixRealmNetwork(),
    hostURLDomains: new HostURLDomains({}),
    cardSizeLimitBytes: 0,
    fileSizeLimitBytes: 0,
    audioSizeLimitBytes: 0,
    videoSizeLimitBytes: 0,
  };
}

function validIndexHTML(): string {
  return `<html><head><meta name="@cardstack/host/config/environment" content="${encodeURIComponent(
    JSON.stringify({
      matrixURL: 'http://localhost:8008',
      matrixServerName: 'localhost',
      realmServerURL: 'http://localhost:4201/',
      publishedRealmBoxelSpaceDomain: 'localhost:4201',
      publishedRealmBoxelSiteDomain: 'localhost:4201',
    }),
  )}"></head><body></body></html>`;
}

module(basename(import.meta.filename), function () {
  test('a thrown error in retrieveIndexHTML clears the cache so the next call retries', async function (assert) {
    let calls = 0;
    let { retrieveIndexHTML } = createServeIndex(
      buildDeps(async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('simulated getIndexHTML failure');
        }
        return validIndexHTML();
      }),
    );

    await assert.rejects(
      retrieveIndexHTML(),
      /simulated getIndexHTML failure/,
      'first call propagates the underlying error',
    );

    let html = await retrieveIndexHTML();
    assert.ok(
      html.includes('@cardstack/host/config/environment'),
      'second call recovers and returns the rewritten index HTML',
    );
    assert.strictEqual(
      calls,
      2,
      'getIndexHTML was re-invoked after the failure (cache cleared)',
    );
  });

  test('a synchronous throw inside the rewrite step also clears the cache', async function (assert) {
    let calls = 0;
    let { retrieveIndexHTML } = createServeIndex(
      buildDeps(async () => {
        calls += 1;
        if (calls === 1) {
          // Malformed embedded config — JSON.parse inside the meta-rewrite
          // replacer will throw.
          return `<html><head><meta name="@cardstack/host/config/environment" content="not-a-valid-encoded-json"></head><body></body></html>`;
        }
        return validIndexHTML();
      }),
    );

    await assert.rejects(
      retrieveIndexHTML(),
      'first call propagates the JSON.parse failure',
    );

    let html = await retrieveIndexHTML();
    assert.ok(
      html.includes('@cardstack/host/config/environment'),
      'second call recovers after the synchronous rewrite failure',
    );
    assert.strictEqual(calls, 2, 'getIndexHTML was re-invoked after the throw');
  });

  test('successful calls are memoized — getIndexHTML runs once across concurrent callers', async function (assert) {
    let calls = 0;
    let { retrieveIndexHTML } = createServeIndex(
      buildDeps(async () => {
        calls += 1;
        return validIndexHTML();
      }),
    );

    let [a, b, c] = await Promise.all([
      retrieveIndexHTML(),
      retrieveIndexHTML(),
      retrieveIndexHTML(),
    ]);

    assert.strictEqual(calls, 1, 'getIndexHTML was only invoked once');
    assert.strictEqual(a, b, 'concurrent callers receive the same string');
    assert.strictEqual(b, c, 'concurrent callers receive the same string');

    let d = await retrieveIndexHTML();
    assert.strictEqual(calls, 1, 'subsequent calls also reuse the cache');
    assert.strictEqual(d, a, 'cached value is returned identically');
  });

  test("only the Vite dev server's index.html gets the dev stylesheet link", function (assert) {
    let assetsURL = new URL('https://localhost:4200/');
    let devIndexHTML = `<html><head><script type="module" src="/@vite/client"></script></head><body></body></html>`;
    let builtIndexHTML = `<html><head><link rel="stylesheet" href="/assets/app-3f2a9c1.css"><script type="module" src="/assets/app-3f2a9c1.js"></script></head><body></body></html>`;

    assert.deepEqual(
      devHostStylesLinks(devIndexHTML, assetsURL),
      [
        '<link rel="stylesheet" data-boxel-dev-host-styles href="https://localhost:4200/_dev-host-styles.css" />',
      ],
      "the dev server's index.html gets the link, on the assets host",
    );
    assert.deepEqual(
      devHostStylesLinks(builtIndexHTML, assetsURL),
      [],
      "a built host's index.html gets none, even with its assets on localhost",
    );
  });
});
