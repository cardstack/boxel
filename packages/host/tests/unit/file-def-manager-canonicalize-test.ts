import type Owner from '@ember/owner';

import { createClient } from 'matrix-js-sdk';
import { module, test } from 'qunit';

import { inferContentType } from '@cardstack/runtime-common';
import { canonicalizeMatrixMediaKey } from '@cardstack/runtime-common/ai/matrix-utils';

import FileDefManagerImpl from '@cardstack/host/lib/file-def-manager';
import type { ExtendedClient } from '@cardstack/host/services/matrix-sdk-loader';

import type { SerializedFile } from '@cardstack/base/file-api';

function makeFakeFileApi() {
  return {
    createFileDef(initial: any) {
      return {
        ...initial,
        serialize() {
          return {
            sourceUrl: this.sourceUrl,
            name: this.name,
            url: this.url,
            contentType: this.contentType,
            contentHash: this.contentHash,
            contentSize: this.contentSize,
          };
        },
      };
    },
  } as any;
}

module('Unit | file-def-manager canonicalize', function () {
  test('canonicalizeMatrixMediaKey normalizes various Matrix URLs to mxc://host/id', function (assert) {
    let cases = [
      {
        in: 'mxc://localhost/abc123',
        out: 'mxc://localhost/abc123',
      },
      {
        in: 'http://localhost/_matrix/media/v3/download/localhost/abc123',
        out: 'mxc://localhost/abc123',
      },
      {
        in: 'http://localhost/_matrix/media/v3/download/localhost/abc123/somefile.txt?version=1',
        out: 'mxc://localhost/abc123',
      },
      {
        in: 'http://localhost/_matrix/media/v3/thumbnail/localhost/abc123/256',
        out: 'mxc://localhost/abc123',
      },
      {
        in: 'http://localhost/_matrix/client/v1/media/download/localhost/abc123?allow_redirect=true',
        out: 'mxc://localhost/abc123',
      },
      {
        in: 'http://localhost/_matrix/client/v1/media/thumbnail/localhost/abc123?width=96',
        out: 'mxc://localhost/abc123',
      },
    ];

    for (let c of cases) {
      let got = canonicalizeMatrixMediaKey(c.in);
      assert.strictEqual(got, c.out, `canonicalized ${c.in} => ${got}`);
    }
  });

  test('canonicalizeMatrixMediaKey leaves a URL whose path is not a Matrix media path unchanged', function (assert) {
    let urls = [
      'http://test-realm/reports/download/quarterly/latest',
      'http://test-realm/images/thumbnail/localhost/abc123/256',
      'http://test-realm/proxy/_matrix/media/v3/download/localhost/abc123',
      'http://localhost/_matrix/media/v3/config',
      'http://localhost/_matrix/media/v3/download/localhost',
    ];

    for (let url of urls) {
      assert.strictEqual(canonicalizeMatrixMediaKey(url), url, url);
    }
  });

  test('recacheContentHash stores a canonical HTTP URL in contentHashCache', async function (assert) {
    assert.expect(1);

    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent() {
        return Promise.resolve({ content_uri: 'mxc://localhost/FAKE' });
      },
      mxcUrlToHttp(mxc: string) {
        // normalize mxc://host/id -> http download URL without filename/query
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    const dummyApi = {} as any;
    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => dummyApi,
      getFileAPI: () => dummyApi,
    }) as any;

    const content = 'canonical-test-content';
    const contentHash = await manager.getContentHash(content);

    // Stub downloadContentAsBytes to return the content that matches the hash
    manager.downloadContentAsBytes = async (_url: string) =>
      new TextEncoder().encode(content);

    const originalUrl =
      'http://localhost/_matrix/media/v3/download/localhost/abc123/somefile.txt?version=1';

    await manager.recacheContentHash(contentHash, originalUrl);

    const expected = fakeClient.mxcUrlToHttp('mxc://localhost/abc123');
    assert.strictEqual(
      manager.contentHashCache.get(contentHash),
      expected,
      'contentHashCache stores canonical HTTP URL',
    );
  });

  test('recacheContentHash skips non-Matrix URLs (realm URLs)', async function (assert) {
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    const dummyApi = {} as any;
    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => dummyApi,
      getFileAPI: () => dummyApi,
    }) as any;

    const content = 'realm-url-test-content';
    const contentHash = await manager.getContentHash(content);

    // Stub downloadContentAsBytes — should NOT be called for non-Matrix URLs
    let downloadCalled = false;
    manager.downloadContentAsBytes = async (_url: string) => {
      downloadCalled = true;
      return new TextEncoder().encode(content);
    };

    const realmUrl = 'http://localhost:4201/experiments/image.png';
    await manager.recacheContentHash(contentHash, realmUrl);

    assert.false(
      downloadCalled,
      'downloadContentAsBytes should not be called for non-Matrix URLs',
    );
    assert.strictEqual(
      manager.contentHashCache.get(contentHash),
      undefined,
      'contentHashCache should not contain a realm URL',
    );
  });

  test('uploadFiles throws when local file content was not prefetched', async function (assert) {
    assert.expect(1);

    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent() {
        return Promise.resolve({ content_uri: 'mxc://localhost/FAKE' });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    const fakeCardApi = {
      serializeCard(card: any) {
        return {
          data: {
            type: 'file-meta',
            attributes: card.serialize(),
          },
        };
      },
    } as any;
    const fakeFileApi = makeFakeFileApi();
    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => fakeCardApi,
      getFileAPI: () => fakeFileApi,
    }) as any;

    let localFile: any = {
      sourceUrl: 'boxel-local://local-id/local.txt',
      name: 'local.txt',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    try {
      await manager.uploadFiles([localFile]);
      assert.ok(false, 'expected upload to throw');
    } catch (e: any) {
      assert.true(
        String(e?.message).includes('Local file content is not available'),
        'throws actionable error for missing local prefetch bytes',
      );
    }
  });

  test('uploadFiles uploads local file bytes from prefetched content', async function (assert) {
    assert.expect(4);

    let uploadCalls: any[] = [];
    let callCounter = 0;
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent(content: XMLHttpRequestBodyInit) {
        callCounter++;
        uploadCalls.push(content);
        return Promise.resolve({
          content_uri: `mxc://localhost/upload-${callCounter}`,
        });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    const fakeCardApi = {} as any;
    const fakeFileApi = makeFakeFileApi();
    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => fakeCardApi,
      getFileAPI: () => fakeFileApi,
    }) as any;

    let localFile: any = {
      sourceUrl: 'boxel-local://local-id/local.txt',
      name: 'local.txt',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          url: this.url,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    let bytes = new TextEncoder().encode('hello local file');
    await manager.prefetchLocalFileContent(localFile, bytes, 'text/plain');
    let [uploadedFile] = await manager.uploadFiles([localFile]);

    assert.strictEqual(uploadCalls.length, 1, 'uploaded local file bytes once');
    assert.ok(uploadedFile.url, 'sets uploaded file URL');
    assert.strictEqual(
      uploadedFile.contentType,
      'text/plain',
      'sets file content type from prefetched local bytes',
    );
    assert.strictEqual(
      localFile.url,
      undefined,
      'does not mutate original file def instance',
    );
  });

  test('uploadFiles keeps prefetched local bytes on failure so retry succeeds', async function (assert) {
    assert.expect(4);

    let uploadAttempt = 0;
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent(_content: XMLHttpRequestBodyInit) {
        uploadAttempt++;
        if (uploadAttempt === 1) {
          return Promise.reject(new Error('transient upload failure'));
        }
        return Promise.resolve({
          content_uri: `mxc://localhost/upload-${uploadAttempt}`,
        });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => makeFakeFileApi(),
    }) as any;

    let localFile: any = {
      sourceUrl: 'boxel-local://local-id/retry.txt',
      name: 'retry.txt',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          url: this.url,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    let bytes = new TextEncoder().encode('retry local file');
    await manager.prefetchLocalFileContent(localFile, bytes, 'text/plain');

    await assert.rejects(
      manager.uploadFiles([localFile]),
      /transient upload failure/,
      'first upload attempt fails',
    );

    let [uploadedFile] = await manager.uploadFiles([localFile]);

    assert.strictEqual(
      uploadAttempt,
      2,
      'retries upload with prefetched bytes',
    );
    assert.ok(uploadedFile.url, 'retry succeeds and returns uploaded URL');
    assert.false(
      manager.prefetchedContent.has(localFile.sourceUrl),
      'prefetched bytes are cleared after successful upload',
    );
  });

  test('uploadFiles preserves known image content type when prefetched type is generic', async function (assert) {
    assert.expect(3);

    let uploadedType: string | undefined;
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent(
        _content: XMLHttpRequestBodyInit,
        opts?: { type?: string },
      ) {
        uploadedType = opts?.type;
        return Promise.resolve({
          content_uri: 'mxc://localhost/workspace-image-upload',
        });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => makeFakeFileApi(),
    }) as any;

    let workspaceImageFile: any = {
      sourceUrl: 'http://test-realm-server/my-realm/diagram.png',
      name: 'diagram.png',
      contentType: 'image/png',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          url: this.url,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await manager.prefetchLocalFileContent(
      workspaceImageFile,
      bytes,
      'application/vnd.card+source',
    );
    let [uploadedFile] = await manager.uploadFiles([workspaceImageFile]);

    assert.strictEqual(
      uploadedType,
      'image/png',
      'uploads workspace image bytes using original image mime type',
    );
    assert.strictEqual(
      uploadedFile.contentType,
      'image/png',
      'retains image contentType instead of generic fetched type',
    );
    assert.ok(uploadedFile.url, 'sets uploaded URL');
  });

  test('uploadFiles infers image content type for workspace files when realm source reports text/plain', async function (assert) {
    assert.expect(5);

    let uploadedType: string | undefined;
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent(
        _content: XMLHttpRequestBodyInit,
        opts?: { type?: string },
      ) {
        uploadedType = opts?.type;
        return Promise.resolve({
          content_uri: 'mxc://localhost/workspace-inferred-image-upload',
        });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => makeFakeFileApi(),
    }) as any;

    let imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]);
    manager.network = {
      authedFetch(url: string, opts?: { headers?: { Accept?: string } }) {
        assert.strictEqual(
          url,
          'http://test-realm-server/my-realm/green-mango.png',
          'fetches workspace file bytes from sourceUrl',
        );
        assert.strictEqual(
          opts?.headers?.Accept,
          'application/vnd.card+source',
          'requests realm source representation',
        );
        return Promise.resolve({
          arrayBuffer: async () => imageBytes.slice().buffer,
          headers: {
            get(name: string) {
              if (name.toLowerCase() === 'content-type') {
                return 'text/plain; charset=UTF-8';
              }
              return null;
            },
          },
        });
      },
    } as any;

    let workspaceImageFile: any = {
      sourceUrl: 'http://test-realm-server/my-realm/green-mango.png',
      name: 'green-mango.png',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          url: this.url,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    let [uploadedFile] = await manager.uploadFiles([workspaceImageFile]);

    assert.strictEqual(
      uploadedType,
      'image/png',
      'infers image MIME type from file name instead of using text/plain',
    );
    assert.strictEqual(
      uploadedFile.contentType,
      'image/png',
      'uploaded file keeps inferred image MIME type',
    );
    assert.ok(uploadedFile.url, 'sets uploaded URL');
  });

  test('uploadFiles ignores stale non-Matrix content-hash cache entry and uploads fresh media', async function (assert) {
    assert.expect(3);

    let uploadCalls = 0;
    let fakeClient: any = {
      getAccessToken() {
        return 'fake-token';
      },
      uploadContent(
        _content: XMLHttpRequestBodyInit,
        opts?: { type?: string },
      ) {
        uploadCalls++;
        assert.strictEqual(opts?.type, 'image/png', 'uploads with image mime');
        return Promise.resolve({
          content_uri: `mxc://localhost/fresh-upload-${uploadCalls}`,
        });
      },
      mxcUrlToHttp(mxc: string) {
        return `http://localhost/_matrix/media/v3/download/localhost/${mxc.split('/').pop()}`;
      },
    };

    let manager = new FileDefManagerImpl({
      owner: null as unknown as any,
      client: fakeClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => makeFakeFileApi(),
    }) as any;

    let workspaceImageFile: any = {
      sourceUrl: 'http://test-realm-server/my-realm/stale-cache.png',
      name: 'stale-cache.png',
      contentType: 'image/png',
      serialize() {
        return {
          sourceUrl: this.sourceUrl,
          name: this.name,
          url: this.url,
          contentType: this.contentType,
          contentHash: this.contentHash,
          contentSize: this.contentSize,
        };
      },
    };

    let bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]);
    await manager.prefetchLocalFileContent(
      workspaceImageFile,
      bytes,
      'image/png',
    );
    let staleHash = await manager.getContentHash(bytes);
    manager.contentHashCache.set(
      staleHash,
      'http://test-realm-server/my-realm/stale-cache.png',
    );

    let [uploadedFile] = await manager.uploadFiles([workspaceImageFile]);

    assert.strictEqual(
      uploadCalls,
      1,
      'stale non-Matrix cache entry is ignored',
    );
    assert.true(
      String(uploadedFile.url).includes('/_matrix/media/'),
      'file URL is refreshed to Matrix media URL',
    );
  });

  test('inferContentType correctly classifies PDF, audio, and video extensions', function (assert) {
    let cases: { filename: string; expected: string }[] = [
      // PDF
      { filename: 'report.pdf', expected: 'application/pdf' },
      { filename: 'REPORT.PDF', expected: 'application/pdf' },
      // Audio
      { filename: 'clip.wav', expected: 'audio/wave' },
      { filename: 'song.mp3', expected: 'audio/mpeg' },
      { filename: 'voice.aac', expected: 'audio/x-aac' },
      { filename: 'track.ogg', expected: 'audio/ogg' },
      { filename: 'lossless.flac', expected: 'audio/x-flac' },
      { filename: 'podcast.m4a', expected: 'audio/mp4' },
      { filename: 'sample.aiff', expected: 'audio/x-aiff' },
      // Video
      { filename: 'demo.mp4', expected: 'video/mp4' },
      { filename: 'clip.mpeg', expected: 'video/mpeg' },
      { filename: 'screen.mov', expected: 'video/quicktime' },
      { filename: 'stream.webm', expected: 'video/webm' },
    ];

    for (let c of cases) {
      let result = inferContentType(c.filename);
      assert.strictEqual(result, c.expected, `${c.filename} => ${c.expected}`);
    }
  });
});

module('Unit | file-def-manager media downloads', function (hooks) {
  const homeserverOrigin = 'https://matrix.example.test';
  const accessToken = 'user-matrix-access-token';
  // Every host the tests name ends in `.example.test`; requests to any of
  // them are recorded, so a request to one that isn't the homeserver shows up.
  const testHostSuffix = '.example.test';

  let requests: { url: string; authorization: string | null }[];
  // What the fake homeserver serves, by media path.
  let media: Map<string, string>;
  let originalFetch: typeof globalThis.fetch;
  let manager: FileDefManagerImpl;

  // The homeserver's authenticated media download path for a media item.
  function mediaPath(serverName: string, mediaId: string) {
    return `/_matrix/client/v1/media/download/${serverName}/${mediaId}`;
  }

  function cardFile(url: string): SerializedFile {
    return {
      url,
      sourceUrl: 'http://test-realm/test/Skill/1',
      name: 'Skill',
      contentType: 'application/vnd.card+json',
    } as SerializedFile;
  }

  function cardDocument(title: string) {
    return JSON.stringify({
      data: { type: 'card', attributes: { cardTitle: title } },
    });
  }

  hooks.beforeEach(function () {
    requests = [];
    media = new Map();
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      let url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.hostname.endsWith(testHostSuffix)) {
        return originalFetch(input, init);
      }
      requests.push({
        url: url.href,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      let body =
        url.origin === homeserverOrigin ? media.get(url.pathname) : undefined;
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body);
    };

    let client = createClient({
      baseUrl: homeserverOrigin,
      accessToken,
      userId: '@user:example.test',
    });
    manager = new FileDefManagerImpl({
      owner: null as unknown as Owner,
      client: client as unknown as ExtendedClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => ({}) as any,
    });
  });

  hooks.afterEach(function () {
    globalThis.fetch = originalFetch;
  });

  test('a card file downloads from the homeserver, whatever host its url names', async function (assert) {
    media.set(mediaPath('example.test', 'stored-card'), cardDocument('Stored'));
    media.set(
      mediaPath('example.test', 'other-host-card'),
      cardDocument('Other'),
    );
    media.set(mediaPath('example.test', 'mxc-card'), cardDocument('Mxc'));

    let stored = await manager.downloadCardFileDef(
      cardFile(
        `${homeserverOrigin}${mediaPath('example.test', 'stored-card')}?allow_redirect=true`,
      ),
    );
    let otherHost = await manager.downloadCardFileDef(
      cardFile(
        'https://files.example.test/_matrix/media/v3/download/example.test/other-host-card/skill.json?v=1',
      ),
    );
    let mxc = await manager.downloadCardFileDef(
      cardFile('mxc://example.test/mxc-card'),
    );

    assert.deepEqual(
      [stored, otherHost, mxc].map((doc) => doc.data.attributes?.cardTitle),
      ['Stored', 'Other', 'Mxc'],
      'each card downloads',
    );
    assert.deepEqual(
      requests.map(({ url, authorization }) => ({
        origin: new URL(url).origin,
        path: new URL(url).pathname,
        authorization,
      })),
      ['stored-card', 'other-host-card', 'mxc-card'].map((mediaId) => ({
        origin: homeserverOrigin,
        path: mediaPath('example.test', mediaId),
        authorization: `Bearer ${accessToken}`,
      })),
      'every request goes to the homeserver with the token',
    );
  });

  test('a file blob downloads from the homeserver, whatever host its url names', async function (assert) {
    media.set(mediaPath('example.test', 'debug-log'), 'debug event list');

    let blob = await manager.downloadContentAsBlob(
      cardFile(
        'https://files.example.test/_matrix/client/v1/media/download/example.test/debug-log',
      ),
    );

    assert.strictEqual(await blob.text(), 'debug event list');
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).origin),
      [homeserverOrigin],
      'the only request goes to the homeserver',
    );
  });

  test('a url that names no Matrix media item is refused without a request', async function (assert) {
    let urls = [
      'https://files.example.test/skills/skill.json',
      // A `download/<a>/<b>` path outside a homeserver media path names no
      // media item.
      'https://files.example.test/exports/download/example.test/stored-card',
    ];

    for (let url of urls) {
      await assert.rejects(
        manager.downloadCardFileDef(cardFile(url)),
        /Not a Matrix media URL/,
        `card download of ${url} is refused`,
      );
      await assert.rejects(
        manager.downloadContentAsBlob(cardFile(url)),
        /Not a Matrix media URL/,
        `blob download of ${url} is refused`,
      );
    }
    assert.deepEqual(requests, [], 'no request is made');
  });

  test("room events' content hashes are checked against the homeserver's copy", async function (assert) {
    let content = cardDocument('Recached');
    media.set(mediaPath('example.test', 'recached-card'), content);
    let contentHash = await manager.getContentHash(content);

    let unnamedContentHash = await manager.getContentHash(
      cardDocument('Not media'),
    );

    await manager.recacheContentHash(
      contentHash,
      'https://files.example.test/_matrix/media/v3/download/example.test/recached-card',
    );
    // Room events reach this unawaited, so a URL naming no media item is
    // skipped rather than rejected.
    await manager.recacheContentHash(
      unnamedContentHash,
      'https://files.example.test/_matrix/media/recached-card.json',
    );

    assert.false(
      manager.contentHashCache.has(unnamedContentHash),
      'a url naming no media item is skipped',
    );
    assert.deepEqual(
      requests.map(({ url, authorization }) => ({
        origin: new URL(url).origin,
        path: new URL(url).pathname,
        authorization,
      })),
      [
        {
          origin: homeserverOrigin,
          path: mediaPath('example.test', 'recached-card'),
          authorization: `Bearer ${accessToken}`,
        },
      ],
      'the only request goes to the homeserver',
    );
    let cachedUrl = new URL(
      manager.contentHashCache.get(contentHash) ?? '',
      'about:blank',
    );
    assert.strictEqual(
      cachedUrl.origin,
      homeserverOrigin,
      'the cache keeps the homeserver URL',
    );
  });
});
