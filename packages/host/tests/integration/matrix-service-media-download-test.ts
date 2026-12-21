import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { baseRealm } from '@cardstack/runtime-common';

import type MatrixService from '@cardstack/host/services/matrix-service';

import {
  testRealmURL,
  setupIntegrationTestRealm,
  setupLocalIndexing,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';

import { setupRenderingTest } from '../helpers/setup';

// The mock Matrix client serves media from this host (see its mxcUrlToHttp).
const homeserverOrigin = 'http://mock-server';
const otherHost = 'files.example.test';

module('Integration | matrix-service | media downloads', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });

  let requests: { origin: string; authorization: string | null }[];
  let originalFetch: typeof globalThis.fetch;

  hooks.beforeEach(async function () {
    await setupIntegrationTestRealm({ mockMatrixUtils, contents: {} });
    requests = [];
    originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      let url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin !== homeserverOrigin && url.hostname !== otherHost) {
        return originalFetch(input, init);
      }
      requests.push({
        origin: url.origin,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return new Response('attached file content');
    };
  });

  hooks.afterEach(function () {
    globalThis.fetch = originalFetch;
  });

  test('an attached file downloads only from the homeserver', async function (assert) {
    let matrixService = getService('matrix-service') as MatrixService;
    await matrixService.ready;

    let response = await matrixService.fetchMatrixHostedFile(
      `https://${otherHost}/_matrix/media/v3/download/localhost/attached-file/notes.txt`,
    );
    assert.strictEqual(await response.text(), 'attached file content');

    await assert.rejects(
      matrixService.fetchMatrixHostedFile(`https://${otherHost}/notes.txt`),
      /Not a Matrix media URL/,
      'a url naming no Matrix media item is refused',
    );

    assert.deepEqual(
      requests,
      [
        {
          origin: homeserverOrigin,
          authorization: `Bearer ${matrixService.accessToken}`,
        },
      ],
      'the only request goes to the homeserver, with the access token',
    );
  });
});
