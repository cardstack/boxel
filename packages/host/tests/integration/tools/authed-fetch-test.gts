import { getOwner } from '@ember/owner';
import type { RenderingTestContext } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import type NetworkService from '@cardstack/host/services/network';
import RealmService from '@cardstack/host/services/realm';
import AuthedFetchTool from '@cardstack/host/tools/authed-fetch';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRealmInfo,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  setupRealmServerEndpoints,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

let mockFetchResponse: {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

class StubRealmService extends RealmService {
  get defaultReadableRealm() {
    return {
      path: testRealmURL,
      info: testRealmInfo,
    };
  }
}

module('Integration | tools | authed-fetch', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmServerEndpoints(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(function (this: RenderingTestContext) {
    getOwner(this)!.register('service:realm', StubRealmService);
  });

  setupRealmCacheTeardown(hooks);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({
        mockMatrixUtils,
        contents: {},
      }),
    );
  });

  let lastRequest: { url: string; options?: RequestInit } | undefined;

  hooks.beforeEach(function () {
    lastRequest = undefined;
    let networkService = getService('network') as NetworkService;
    Object.defineProperty(networkService, 'authedFetch', {
      get() {
        return async (
          url: string,
          options?: RequestInit,
        ): Promise<typeof mockFetchResponse> => {
          lastRequest = { url, options };
          return mockFetchResponse;
        };
      },
      configurable: true,
    });
  });

  test('returns ok, status, and body for a successful JSON response', async function (assert) {
    mockFetchResponse = {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: 'hello' }),
    };
    let toolService = getService('tool-service');
    let command = new AuthedFetchTool(toolService.toolContext);
    let result = await command.execute({
      url: 'https://example.com/api/resource',
    });
    assert.true(result.ok);
    assert.strictEqual(result.status, 200);
    assert.deepEqual(result.body, { data: 'hello' });
  });

  test('returns ok=false for a failed response', async function (assert) {
    mockFetchResponse = {
      ok: false,
      status: 404,
      text: async () => 'not found',
    };
    let toolService = getService('tool-service');
    let command = new AuthedFetchTool(toolService.toolContext);
    let result = await command.execute({
      url: 'https://example.com/api/missing',
    });
    assert.false(result.ok);
    assert.strictEqual(result.status, 404);
    assert.deepEqual(result.body, {});
  });

  test('sends a body with its content type', async function (assert) {
    mockFetchResponse = {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { id: 'card' } }),
    };
    let toolService = getService('tool-service');
    let command = new AuthedFetchTool(toolService.toolContext);
    let body = JSON.stringify({
      data: { type: 'card', attributes: { caps: { monthlyCredits: 120 } } },
    });
    let result = await command.execute({
      url: 'https://example.com/api/card',
      method: 'PATCH',
      acceptHeader: 'application/vnd.card+json',
      contentType: 'application/vnd.card+json',
      body,
    });
    assert.true(result.ok);
    assert.strictEqual(lastRequest?.options?.method, 'PATCH');
    assert.strictEqual(lastRequest?.options?.body, body);
    assert.deepEqual(lastRequest?.options?.headers, {
      Accept: 'application/vnd.card+json',
      'Content-Type': 'application/vnd.card+json',
    });
  });

  test('a request without a body sends no body and no content type', async function (assert) {
    mockFetchResponse = {
      ok: true,
      status: 200,
      text: async () => '{}',
    };
    let toolService = getService('tool-service');
    let command = new AuthedFetchTool(toolService.toolContext);
    await command.execute({
      url: 'https://example.com/api/resource',
      contentType: 'application/json',
    });
    let sentBody = Object.prototype.hasOwnProperty.call(
      lastRequest?.options ?? {},
      'body',
    );
    assert.false(sentBody, 'no body is sent');
    assert.deepEqual(lastRequest?.options?.headers, {});
  });
});
