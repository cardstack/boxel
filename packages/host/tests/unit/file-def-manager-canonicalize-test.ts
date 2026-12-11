import type Owner from '@ember/owner';

import { createClient } from 'matrix-js-sdk';
import { module, test } from 'qunit';

import { inferContentType } from '@cardstack/runtime-common';
import { canonicalizeMatrixMediaKey } from '@cardstack/runtime-common/ai/matrix-utils';

import FileDefManagerImpl from '@cardstack/host/lib/file-def-manager';
import type { ExtendedClient } from '@cardstack/host/services/matrix-sdk-loader';

import type { FileDef, SerializedFile } from '@cardstack/base/file-api';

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

  test('an upload of content a room event names reuses its item at the canonical HTTP URL', async function (assert) {
    assert.expect(2);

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
    let uploadedUrl = await manager.uploadContentWithCaching(
      content,
      'text/plain',
    );

    const expected = fakeClient.mxcUrlToHttp('mxc://localhost/abc123');
    assert.strictEqual(uploadedUrl, expected, 'the upload reuses the item');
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
      uploadContent() {
        return Promise.resolve({ content_uri: 'mxc://localhost/FRESH' });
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
    await manager.uploadContentWithCaching(content, 'image/png');

    assert.false(
      downloadCalled,
      'downloadContentAsBytes should not be called for non-Matrix URLs',
    );
    assert.strictEqual(
      manager.contentHashCache.get(contentHash),
      fakeClient.mxcUrlToHttp('mxc://localhost/FRESH'),
      'contentHashCache holds the fresh upload, not the realm URL',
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
  // Error statuses the fake homeserver answers with, by media path.
  let statuses: Map<string, number>;
  let originalFetch: typeof globalThis.fetch;
  let client: ReturnType<typeof createClient>;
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
    statuses = new Map();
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
      let status =
        url.origin === homeserverOrigin
          ? statuses.get(url.pathname)
          : undefined;
      if (status) {
        return new Response('error', { status });
      }
      let body =
        url.origin === homeserverOrigin ? media.get(url.pathname) : undefined;
      return body === undefined
        ? new Response('not found', { status: 404 })
        : new Response(body);
    };

    client = createClient({
      baseUrl: homeserverOrigin,
      accessToken,
      userId: '@user:example.test',
    });
    manager = new FileDefManagerImpl({
      owner: null as unknown as Owner,
      client: client as unknown as ExtendedClient,
      getCardAPI: () => ({}) as any,
      getFileAPI: () => makeFakeFileApi(),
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

  test('attaching identical content again reuses the first upload', async function (assert) {
    let uploads = 0;
    client.uploadContent = (async () => ({
      content_uri: `mxc://example.test/upload-${++uploads}`,
    })) as typeof client.uploadContent;

    let bytes = new TextEncoder().encode('same notes');
    let attach = async (name: string) => {
      let file = {
        sourceUrl: `http://test-realm/test/${name}`,
        name,
        contentType: 'text/plain',
      } as unknown as FileDef;
      await manager.prefetchLocalFileContent(file, bytes, 'text/plain');
      let [uploaded] = await manager.uploadFiles([file]);
      return uploaded;
    };

    let first = await attach('notes.txt');
    let second = await attach('notes-copy.txt');

    assert.strictEqual(uploads, 1, 'the content is uploaded once');
    assert.strictEqual(
      second.url,
      first.url,
      'the second attach reuses the first upload',
    );
    assert.strictEqual(
      new URL(first.url!).pathname,
      mediaPath('example.test', 'upload-1'),
      'the upload is stored under the authenticated media endpoint',
    );
  });

  // Counts uploads instead of sending them to the fake homeserver.
  function stubUploads() {
    let uploads = { count: 0 };
    client.uploadContent = (async () => ({
      content_uri: `mxc://example.test/upload-${++uploads.count}`,
    })) as typeof client.uploadContent;
    return uploads;
  }

  function mediaUrl(mediaId: string) {
    return `${homeserverOrigin}${mediaPath('example.test', mediaId)}`;
  }

  function requestedPaths() {
    return requests.map(({ url }) => new URL(url).pathname);
  }

  test('room events download nothing, and an upload of their content checks the newest item once', async function (assert) {
    let content = cardDocument('Stored');
    media.set(mediaPath('example.test', 'stored-card'), content);
    media.set(mediaPath('example.test', 'stored-card-copy'), content);
    let contentHash = await manager.getContentHash(content);
    let uploads = stubUploads();
    let roomPass = async (urls: string[]) => {
      for (let url of urls) {
        await manager.recacheContentHash(contentHash, url);
      }
    };

    await roomPass([mediaUrl('stored-card')]);
    await roomPass([mediaUrl('stored-card')]);
    assert.deepEqual(requests, [], 'room events download nothing');

    // Uploads made together share one check
    let [first, second] = await Promise.all([
      manager.uploadContentWithCaching(content, 'application/json'),
      manager.uploadContentWithCaching(content, 'application/json'),
    ]);
    assert.strictEqual(
      first,
      `${mediaUrl('stored-card')}?allow_redirect=true`,
      'the upload reuses the item the room names',
    );
    assert.strictEqual(second, first, 'both uploads reuse it');

    await roomPass([mediaUrl('stored-card'), mediaUrl('stored-card-copy')]);
    let third = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );
    assert.strictEqual(
      third,
      `${mediaUrl('stored-card-copy')}?allow_redirect=true`,
      'a newly seen item replaces the cached one',
    );

    // Later passes name both items again
    await roomPass([mediaUrl('stored-card'), mediaUrl('stored-card-copy')]);
    await roomPass([mediaUrl('stored-card'), mediaUrl('stored-card-copy')]);
    await manager.uploadContentWithCaching(content, 'application/json');

    assert.strictEqual(uploads.count, 0, 'nothing is uploaded');
    assert.deepEqual(
      requestedPaths(),
      [
        mediaPath('example.test', 'stored-card'),
        mediaPath('example.test', 'stored-card-copy'),
      ],
      'each item is downloaded once, however many passes name it',
    );
  });

  test('a missing or refused item is dropped, any other failed check is retried, and the content uploads', async function (assert) {
    statuses.set(mediaPath('example.test', 'refused-card'), 403);
    statuses.set(mediaPath('example.test', 'failing-card'), 500);
    let uploads = stubUploads();
    let items = await Promise.all(
      ['missing-card', 'refused-card', 'failing-card'].map(async (id) => {
        let content = cardDocument(id);
        return {
          content,
          contentHash: await manager.getContentHash(content),
          url: mediaUrl(id),
        };
      }),
    );

    // Two rounds of a room pass followed by an upload of each content. The
    // uploads are forgotten in between, so each upload checks the room's
    // items again.
    for (let round = 0; round < 2; round++) {
      manager.contentHashCache.clear();
      for (let { contentHash, url } of items) {
        await manager.recacheContentHash(contentHash, url);
      }
      for (let { content } of items) {
        await manager.uploadContentWithCaching(content, 'application/json');
      }
    }

    assert.strictEqual(uploads.count, 6, 'every upload goes ahead');
    assert.deepEqual(
      requestedPaths(),
      [
        mediaPath('example.test', 'missing-card'),
        mediaPath('example.test', 'refused-card'),
        mediaPath('example.test', 'failing-card'),
        mediaPath('example.test', 'failing-card'),
      ],
      'only the item that failed for another reason is checked again',
    );
  });

  test('an item that does not match a content hash is still checked against another', async function (assert) {
    let content = cardDocument('Checked');
    let otherContent = cardDocument('Other');
    media.set(mediaPath('example.test', 'checked-card'), content);
    let contentHash = await manager.getContentHash(content);
    let otherHash = await manager.getContentHash(otherContent);
    let url = mediaUrl('checked-card');
    let uploads = stubUploads();

    // The uploads are forgotten between rounds, so each upload checks the
    // room's items again.
    for (let round = 0; round < 2; round++) {
      manager.contentHashCache.clear();
      await manager.recacheContentHash(otherHash, url);
      await manager.recacheContentHash(contentHash, url);
      await manager.uploadContentWithCaching(otherContent, 'application/json');
    }
    let reused = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );

    assert.strictEqual(
      reused,
      `${url}?allow_redirect=true`,
      'the hash the item matches reuses it',
    );
    assert.strictEqual(
      uploads.count,
      2,
      'content the item does not match is uploaded',
    );
    assert.strictEqual(
      requests.length,
      2,
      'the mismatched hash is not checked again, and the matching one is',
    );
  });

  test('a cached item the homeserver has since said is gone is not reused', async function (assert) {
    let content = cardDocument('Gone later');
    let otherContent = cardDocument('Other');
    media.set(mediaPath('example.test', 'gone-card'), content);
    let contentHash = await manager.getContentHash(content);
    let otherHash = await manager.getContentHash(otherContent);
    let uploads = stubUploads();

    await manager.recacheContentHash(contentHash, mediaUrl('gone-card'));
    await manager.uploadContentWithCaching(content, 'application/json');
    // The item is deleted, and another event's check finds it gone
    media.delete(mediaPath('example.test', 'gone-card'));
    await manager.recacheContentHash(otherHash, mediaUrl('gone-card'));
    await manager.uploadContentWithCaching(otherContent, 'application/json');
    let uploaded = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );

    assert.strictEqual(
      new URL(uploaded).pathname,
      mediaPath('example.test', 'upload-2'),
      'the content is uploaded again',
    );
    assert.strictEqual(uploads.count, 2, 'both contents upload');
  });

  test('a check that finishes after a newer item is named does not cache the older one', async function (assert) {
    let content = cardDocument('Raced');
    media.set(mediaPath('example.test', 'older-card'), content);
    media.set(mediaPath('example.test', 'newer-card'), content);
    let contentHash = await manager.getContentHash(content);
    stubUploads();
    let fetchWithMedia = globalThis.fetch;
    let releaseOlder: () => void = () => {};
    let olderRequested = new Promise<void>((requested) => {
      globalThis.fetch = (async (input, init) => {
        if (String(input).includes('older-card')) {
          requested();
          await new Promise<void>((release) => (releaseOlder = release));
        }
        return fetchWithMedia(input, init);
      }) as typeof globalThis.fetch;
    });

    await manager.recacheContentHash(contentHash, mediaUrl('older-card'));
    let firstUpload = manager.uploadContentWithCaching(
      content,
      'application/json',
    );
    await olderRequested;
    await manager.recacheContentHash(contentHash, mediaUrl('newer-card'));
    releaseOlder();
    let first = await firstUpload;
    let second = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );

    assert.strictEqual(
      first,
      `${mediaUrl('older-card')}?allow_redirect=true`,
      'the upload in progress still reuses the item it checked',
    );
    assert.strictEqual(
      second,
      `${mediaUrl('newer-card')}?allow_redirect=true`,
      'the next upload checks the newer item',
    );
  });

  test('an upload waits on a slow check only until it times out', async function (assert) {
    let content = cardDocument('Stalled');
    let contentHash = await manager.getContentHash(content);
    let uploads = stubUploads();
    let fetchWithMedia = globalThis.fetch;
    let stalledSignal: AbortSignal | undefined;
    globalThis.fetch = (async (input, init) => {
      if (!String(input).includes('stalled-card')) {
        return fetchWithMedia(input, init);
      }
      stalledSignal = init?.signal ?? undefined;
      // Answers only when the request is canceled
      return new Promise<Response>((_resolve, reject) =>
        stalledSignal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        ),
      );
    }) as typeof globalThis.fetch;
    (
      manager as unknown as { mediaCheckTimeoutMs: number }
    ).mediaCheckTimeoutMs = 10;

    await manager.recacheContentHash(contentHash, mediaUrl('stalled-card'));
    let uploaded = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );

    assert.true(stalledSignal?.aborted, 'the slow download is canceled');
    assert.strictEqual(uploads.count, 1, 'the content uploads');
    assert.strictEqual(
      new URL(uploaded).pathname,
      mediaPath('example.test', 'upload-1'),
      'the upload is used',
    );
  });

  test("an upload checks a room event's item against the homeserver's copy", async function (assert) {
    let content = cardDocument('Recached');
    media.set(mediaPath('example.test', 'recached-card'), content);
    let contentHash = await manager.getContentHash(content);
    let unnamedContent = cardDocument('Not media');
    let unnamedContentHash = await manager.getContentHash(unnamedContent);
    stubUploads();

    await manager.recacheContentHash(
      contentHash,
      'https://files.example.test/_matrix/media/v3/download/example.test/recached-card',
    );
    await manager.recacheContentHash(
      unnamedContentHash,
      'https://files.example.test/_matrix/media/recached-card.json',
    );
    let reused = await manager.uploadContentWithCaching(
      content,
      'application/json',
    );
    let uploaded = await manager.uploadContentWithCaching(
      unnamedContent,
      'application/json',
    );

    assert.strictEqual(
      new URL(uploaded).pathname,
      mediaPath('example.test', 'upload-1'),
      'a url naming no media item is not reused',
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
    assert.strictEqual(
      new URL(reused).origin,
      homeserverOrigin,
      'the reused url is the homeserver URL',
    );
  });
});
