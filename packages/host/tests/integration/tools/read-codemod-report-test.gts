import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import ReadCodemodReportTool from '@cardstack/host/tools/read-codemod-report';

import {
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  setupRealmCacheTeardown,
  withCachedRealmSetup,
  setupRealmServerEndpoints,
} from '../../helpers';
import { setupMockMatrix } from '../../helpers/mock-matrix';
import { setupRenderingTest } from '../../helpers/setup';

module('Integration | tools | read-codemod-report', function (hooks) {
  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });
  setupRealmCacheTeardown(hooks);

  let asked: string[];
  let answer: { status: number; body: unknown };

  setupRealmServerEndpoints(hooks, [
    {
      route: '_codemod-report',
      getResponse: async (request) => {
        asked.push(request.url);
        return new Response(JSON.stringify(answer.body), {
          status: answer.status,
        });
      },
    },
  ]);

  hooks.beforeEach(async function () {
    await withCachedRealmSetup(async () =>
      setupIntegrationTestRealm({ mockMatrixUtils, contents: {} }),
    );
    asked = [];
  });

  async function read(json: Record<string, unknown>) {
    let tool = new ReadCodemodReportTool(
      getService('tool-service').toolContext,
    );
    return (await tool.execute({ json })).json;
  }

  test("reads a realm's report from the realm server", async function (assert) {
    answer = {
      status: 200,
      body: { data: { type: 'codemod-report', attributes: { reverted: [] } } },
    };

    let result = await read({ realm: testRealmURL });

    assert.deepEqual(
      asked.map((url) => new URL(url).searchParams.get('realm')),
      [testRealmURL],
    );
    assert.deepEqual(result, { status: 200, report: { reverted: [] } });
  });

  test('answers a refusal with its status and no report', async function (assert) {
    answer = { status: 403, body: { errors: ['forbidden'] } };

    assert.deepEqual(await read({ realm: testRealmURL }), {
      status: 403,
      report: null,
    });
  });

  test('refuses an input that names no realm', async function (assert) {
    await assert.rejects(read({}), /needs the realm’s URL/);
    assert.strictEqual(asked.length, 0, 'the realm server is never asked');
  });
});
