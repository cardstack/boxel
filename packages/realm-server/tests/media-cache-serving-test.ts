import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  MediaCacheEntry,
  QueuePublisher,
  Realm,
  RequestContext,
  ResponseWithNodeStream,
} from '@cardstack/runtime-common';
import {
  CAPTURE_SERVING_PREFIX,
  LEGACY_CAPTURE_SERVING_PREFIX,
  isCaptureServingPath,
  withoutCaptureServingPrefix,
  MEDIA_CACHE_MAX_AGE_SECONDS,
  MEDIA_CACHE_STALE_WHILE_REVALIDATE_SECONDS,
  MEDIA_CACHE_TOUCH_THROTTLE_MS,
  findMediaCacheEntry,
  mediaCacheMissResponse,
  putMedia,
  ANONYMOUS_RENDER,
  REALM_AUTHORITY_RENDER,
  serveMediaCacheEntry,
} from '@cardstack/runtime-common';

import { nodeStreamToBuffer } from '../stream.ts';
import { FakeMediaCacheAdapter } from './helpers/fake-media-cache-adapter.ts';
import { setupDB } from './helpers/index.ts';
import { withDisclosure } from '@cardstack/runtime-common/realm-procedures/disclose';

const REALM_URL = 'http://test-realm/a/';
const BYTES = new TextEncoder().encode('png-bytes');

function requestContext(
  permissions: Record<string, string[]> = {},
): RequestContext {
  return withDisclosure({
    realm: { url: REALM_URL } as unknown as Realm,
    permissions,
  } as RequestContext);
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let adapter: FakeMediaCacheAdapter;
  let entry: MediaCacheEntry;

  setupDB(hooks, {
    beforeEach: async (
      _dbAdapter: PgAdapter,
      _publisher: QueuePublisher,
    ): Promise<void> => {
      dbAdapter = _dbAdapter;
      adapter = new FakeMediaCacheAdapter();
      await putMedia(dbAdapter, adapter, {
        renderedAs: ANONYMOUS_RENDER,
        realmURL: REALM_URL,
        sourceURL: `${REALM_URL}card-1`,
        captureSpecHash: 'spec-1',
        sourceGeneration: 1,
        bytes: BYTES,
        contentType: 'image/png',
        lane: 'on-demand',
      });
      entry = (await findMediaCacheEntry(dbAdapter, {
        realmURL: REALM_URL,
        sourceURL: `${REALM_URL}card-1`,
        captureSpecHash: 'spec-1',
        servedTo: ANONYMOUS_RENDER,
      }))!;
    },
  });

  function serve(
    init: { method?: string; headers?: Record<string, string> } = {},
    permissions: Record<string, string[]> = {},
  ): Promise<ResponseWithNodeStream> {
    return serveMediaCacheEntry({
      request: new Request(`${REALM_URL}_capture/card-1`, init),
      requestContext: requestContext(permissions),
      entry,
      mediaCacheAdapter: adapter,
      dbAdapter,
    });
  }

  async function lastAccessedAt(): Promise<number> {
    let row = await findMediaCacheEntry(dbAdapter, {
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-1`,
      captureSpecHash: 'spec-1',
      servedTo: ANONYMOUS_RENDER,
    });
    return row!.lastAccessedAt;
  }

  // Both prefixes are served, so both must also be refused as write
  // destinations and both must strip to the same instance path — a capture URL
  // is meant to be stored, and the previously installed auth service worker
  // matches capture requests on the old prefix until the browser updates it.
  test('the capture-serving subtree covers the prefix it was renamed from', function (assert) {
    for (let prefix of [
      CAPTURE_SERVING_PREFIX,
      LEGACY_CAPTURE_SERVING_PREFIX,
    ]) {
      assert.true(
        isCaptureServingPath(`${prefix}Person/fadhlan.png`),
        `${prefix} is a capture-serving path`,
      );
      assert.strictEqual(
        withoutCaptureServingPrefix(`${prefix}Person/fadhlan.png`),
        'Person/fadhlan.png',
        `${prefix} strips to the addressed instance`,
      );
    }
    assert.false(
      isCaptureServingPath('Person/fadhlan.json'),
      'an ordinary realm path is untouched',
    );
    assert.strictEqual(
      withoutCaptureServingPrefix('Person/fadhlan.json'),
      'Person/fadhlan.json',
      'a non-capture path strips to itself',
    );
  });

  test('a hit streams the bytes with content-hash validators', async function (assert) {
    let response = await serve();

    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers.get('content-type'), 'image/png');
    assert.strictEqual(
      response.headers.get('content-length'),
      String(BYTES.length),
    );
    assert.strictEqual(
      response.headers.get('etag'),
      `"${entry.objectKey}"`,
      'the ETag is the content hash',
    );
    assert.strictEqual(
      response.headers.get('cache-control'),
      `private, max-age=${MEDIA_CACHE_MAX_AGE_SECONDS}, stale-while-revalidate=${MEDIA_CACHE_STALE_WHILE_REVALIDATE_SECONDS}`,
    );
    assert.ok(response.nodeStream, 'a node Readable rides nodeStream');
    assert.deepEqual(
      [...(await nodeStreamToBuffer(response.nodeStream!))],
      [...BYTES],
      'the streamed bytes are the stored bytes',
    );
  });

  test('a world-readable realm gets public cache-control', async function (assert) {
    let response = await serve({}, { '*': ['read'] });
    assert.ok(response.headers.get('cache-control')!.startsWith('public, '));
  });

  test('an If-None-Match echo of the ETag answers as a bodyless 304', async function (assert) {
    for (let headerValue of [
      `"${entry.objectKey}"`,
      `W/"${entry.objectKey}"`,
      `"something-else", "${entry.objectKey}"`,
      '*',
    ]) {
      let response = await serve({
        headers: { 'if-none-match': headerValue },
      });
      assert.strictEqual(response.status, 304, `304 for ${headerValue}`);
      assert.strictEqual(response.nodeStream, undefined);
      assert.strictEqual(
        response.headers.get('etag'),
        `"${entry.objectKey}"`,
        'the 304 re-states the validator',
      );
    }
  });

  test('a stale If-None-Match gets the new bytes', async function (assert) {
    let response = await serve({
      headers: { 'if-none-match': '"some-prior-capture-hash"' },
    });
    assert.strictEqual(response.status, 200);
  });

  test('a bare async-iterable stream still exits via nodeStream', async function (assert) {
    // Any body shape other than nodeStream is drained through text by the
    // realm-server's Koa bridge, corrupting binary — so both interface-legal
    // stream shapes must leave through nodeStream.
    adapter.streamShape = 'iterable';
    let response = await serve();
    assert.strictEqual(response.status, 200);
    assert.ok(response.nodeStream, 'the wrapped iterable rides nodeStream');
    assert.deepEqual(
      [...(await nodeStreamToBuffer(response.nodeStream!))],
      [...BYTES],
    );
  });

  test('an entry whose object is gone serves as an uncaptured miss', async function (assert) {
    await adapter.delete(entry.objectKey);
    let response = await serve();
    assert.strictEqual(response.status, 404);
    assert.strictEqual(
      response.headers.get('cache-control'),
      `private, max-age=${MEDIA_CACHE_MAX_AGE_SECONDS}`,
      'the miss is briefly cacheable, so image retries are cheap',
    );
  });

  test('200 and 304 both bump last_accessed_at once the throttle window has lapsed', async function (assert) {
    let before = await lastAccessedAt();
    for (let init of [
      {},
      { headers: { 'if-none-match': `"${entry.objectKey}"` } },
    ]) {
      // the bump gates on the in-hand entry's own stamp; age it past the
      // throttle window so the serve writes
      entry.lastAccessedAt = Date.now() - MEDIA_CACHE_TOUCH_THROTTLE_MS - 1;
      // ensure the clock can only move forward past the prior stamp
      await new Promise((resolve) => setTimeout(resolve, 5));
      await serve(init as any);
      let after = await lastAccessedAt();
      assert.true(
        after > before,
        `serving with ${JSON.stringify(init)} bumped last_accessed_at`,
      );
      before = after;
    }
  });

  test('a serve within the throttle window skips the bump', async function (assert) {
    let before = await lastAccessedAt();
    // findMediaCacheEntry returned a freshly-put entry, so its stamp is
    // inside the window
    let response = await serve();
    assert.strictEqual(response.status, 200);
    assert.strictEqual(
      await lastAccessedAt(),
      before,
      'last_accessed_at is untouched',
    );
  });

  test('a declared-lane entry never bumps last_accessed_at', async function (assert) {
    // only the GC's on-demand age-out arm reads last_accessed_at — declared
    // captures age out on generation — so serving one skips the write even
    // past the throttle window
    await putMedia(dbAdapter, adapter, {
      renderedAs: REALM_AUTHORITY_RENDER,
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-2`,
      captureSpecHash: 'spec-declared',
      sourceGeneration: 1,
      bytes: BYTES,
      contentType: 'image/png',
      lane: 'declared',
    });
    let declaredKey = {
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-2`,
      captureSpecHash: 'spec-declared',
    };
    let declaredEntry = (await findMediaCacheEntry(dbAdapter, declaredKey))!;
    let before = declaredEntry.lastAccessedAt;
    declaredEntry.lastAccessedAt =
      Date.now() - MEDIA_CACHE_TOUCH_THROTTLE_MS - 1;
    let response = await serveMediaCacheEntry({
      request: new Request(`${REALM_URL}_capture/card-2`),
      requestContext: requestContext(),
      entry: declaredEntry,
      mediaCacheAdapter: adapter,
      dbAdapter,
    });
    assert.strictEqual(response.status, 200);
    let after = (await findMediaCacheEntry(dbAdapter, declaredKey))!
      .lastAccessedAt;
    assert.strictEqual(after, before, 'last_accessed_at is untouched');
  });

  test('a capture drawn as a user is private to every cache, whatever the realm allows', async function (assert) {
    await putMedia(dbAdapter, adapter, {
      renderedAs: '@reader:localhost',
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-1`,
      captureSpecHash: 'spec-1',
      sourceGeneration: 1,
      bytes: BYTES,
      contentType: 'image/png',
      lane: 'on-demand',
    });
    let readers = (await findMediaCacheEntry(dbAdapter, {
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-1`,
      captureSpecHash: 'spec-1',
      servedTo: '@reader:localhost',
    }))!;
    assert.strictEqual(
      readers.renderedAs,
      '@reader:localhost',
      "the reader is answered with the capture drawn as them, not anyone else's",
    );
    let response = await serveMediaCacheEntry({
      request: new Request(`${REALM_URL}_capture/card-1`),
      requestContext: requestContext({ '*': ['read'] }),
      entry: readers,
      mediaCacheAdapter: adapter,
      dbAdapter,
      variesByReader: true,
    });
    assert.true(
      response.headers.get('cache-control')!.startsWith('private, '),
      `a world-readable realm's capture drawn as a user stays private: ${response.headers.get('cache-control')}`,
    );
    assert.true(
      (response.headers.get('vary') ?? '').includes('Authorization'),
      `and a cache keyed by URL alone keeps it to that reader: ${response.headers.get('vary')}`,
    );

    await adapter.delete(readers.objectKey);
    let reclaimed = await serveMediaCacheEntry({
      request: new Request(`${REALM_URL}_capture/card-1`),
      requestContext: requestContext({ '*': ['read'] }),
      entry: readers,
      mediaCacheAdapter: adapter,
      dbAdapter,
      variesByReader: true,
    });
    assert.strictEqual(reclaimed.status, 404);
    assert.true(
      (reclaimed.headers.get('vary') ?? '').includes('Authorization'),
      `a miss for that reader once its object is reclaimed never stands in for another reader's capture: ${reclaimed.headers.get('vary')}`,
    );
  });

  test('a capture drawn as one reader answers no other, and an on-demand capture that names no reader answers no one', async function (assert) {
    await putMedia(dbAdapter, adapter, {
      renderedAs: '@reader:localhost',
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-3`,
      captureSpecHash: 'spec-3',
      sourceGeneration: 1,
      bytes: BYTES,
      contentType: 'image/png',
      lane: 'on-demand',
    });
    await putMedia(dbAdapter, adapter, {
      renderedAs: REALM_AUTHORITY_RENDER,
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-4`,
      captureSpecHash: 'spec-4',
      sourceGeneration: 1,
      bytes: BYTES,
      contentType: 'image/png',
      lane: 'on-demand',
    });
    await putMedia(dbAdapter, adapter, {
      renderedAs: REALM_AUTHORITY_RENDER,
      realmURL: REALM_URL,
      sourceURL: `${REALM_URL}card-4`,
      captureSpecHash: 'spec-5',
      sourceGeneration: 1,
      bytes: BYTES,
      contentType: 'image/png',
      lane: 'declared',
    });
    let lookup = (
      sourceURL: string,
      captureSpecHash: string,
      servedTo?: string,
    ) =>
      findMediaCacheEntry(dbAdapter, {
        realmURL: REALM_URL,
        sourceURL,
        captureSpecHash,
        ...(servedTo ? { servedTo } : {}),
      });

    assert.strictEqual(
      await lookup(`${REALM_URL}card-3`, 'spec-3', '@other:localhost'),
      undefined,
      "another reader isn't served a capture drawn as someone else",
    );
    assert.strictEqual(
      await lookup(`${REALM_URL}card-3`, 'spec-3', ANONYMOUS_RENDER),
      undefined,
      'nor is a reader who authenticated nobody',
    );
    assert.strictEqual(
      await lookup(`${REALM_URL}card-4`, 'spec-4', '@other:localhost'),
      undefined,
      'an on-demand capture that names no reader answers no reader',
    );
    assert.strictEqual(
      await lookup(`${REALM_URL}card-4`, 'spec-4'),
      undefined,
      "and isn't the realm's own either",
    );
    assert.strictEqual(
      (await lookup(`${REALM_URL}card-4`, 'spec-5', '@other:localhost'))?.lane,
      'declared',
      "while the realm's own declared capture answers every reader",
    );
  });

  test('the miss response carries realm visibility', async function (assert) {
    let response = mediaCacheMissResponse({
      requestContext: requestContext({ '*': ['read'] }),
    });
    assert.strictEqual(response.status, 404);
    assert.strictEqual(
      response.headers.get('cache-control'),
      `public, max-age=${MEDIA_CACHE_MAX_AGE_SECONDS}`,
    );
  });
});
