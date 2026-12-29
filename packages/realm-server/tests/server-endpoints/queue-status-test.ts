import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { Test, SuperTest } from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { insertJob, setupPermissionedRealmCached } from '../helpers/index.ts';
import { monitoringAuthToken } from '../../utils/monitoring.ts';
import '@cardstack/runtime-common/helpers/code-equality-assertion';

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('Realm Server Endpoints (not specific to one realm)', function () {
    module('_queue-status', function (hooks) {
      let request: SuperTest<Test>;
      let dbAdapter: PgAdapter;

      function onRealmSetup(args: {
        request: SuperTest<Test>;
        dbAdapter: PgAdapter;
      }) {
        request = args.request;
        dbAdapter = args.dbAdapter;
      }

      setupPermissionedRealmCached(hooks, {
        fixture: 'blank',
        permissions: {
          '*': ['read', 'write'],
        },
        onRealmSetup,
      });

      test('returns 200 with JSON-API doc', async function (assert) {
        await insertJob(dbAdapter, {
          job_type: 'test-job',
        });
        // Not counted: only the shadow-index lane claims it.
        await insertJob(dbAdapter, {
          job_type: 'shadow_index',
        });
        await insertJob(dbAdapter, {
          job_type: 'test-job',
          status: 'resolved',
          finished_at: new Date().toISOString(),
        });
        let response = await request.get('/_queue-status');
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        response = await request
          .get('/_queue-status')
          .set('Authorization', `Bearer no-good`);
        assert.strictEqual(response.status, 401, 'HTTP 401 status');
        const REALM_SERVER_SECRET_SEED = "mum's the word";
        response = await request
          .get('/_queue-status')
          .set(
            'Authorization',
            `Bearer ${await monitoringAuthToken(REALM_SERVER_SECRET_SEED)}`,
          );
        assert.strictEqual(response.status, 200, 'HTTP 200 status');
        let json = response.body;
        assert.deepEqual(json, {
          data: {
            type: 'queue-status',
            id: 'queue-status',
            attributes: {
              pending: 1,
            },
          },
        });
      });
    });
  });
});
