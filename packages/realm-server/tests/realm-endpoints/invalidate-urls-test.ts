import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { SuperTest, Test } from 'supertest';
import type { Realm } from '@cardstack/runtime-common';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { createJWT, setupPermissionedRealmCached } from '../helpers/index.ts';
import type { PgAdapter as TestPgAdapter } from '@cardstack/postgres';

module(`realm-endpoints/${basename(import.meta.filename)}`, function () {
  module('Realm-specific Endpoints | POST _invalidate', function (hooks) {
    let testRealm: Realm;
    let request: SuperTest<Test>;
    let dbAdapter: TestPgAdapter;

    function onRealmSetup(args: {
      testRealm: Realm;
      request: SuperTest<Test>;
      dbAdapter: TestPgAdapter;
    }) {
      testRealm = args.testRealm;
      request = args.request;
      dbAdapter = args.dbAdapter;
    }

    setupPermissionedRealmCached(hooks, {
      fixture: 'simple',
      permissions: {
        writer: ['read', 'write'],
        reader: ['read'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup,
    });

    async function aKnownIndexedURL(): Promise<string> {
      let rows = (await dbAdapter.execute(
        `SELECT url
         FROM boxel_index
         WHERE realm_url = $1
         ORDER BY url
         LIMIT 1`,
        { bind: [testRealm.url] },
      )) as { url: string }[];
      if (!rows[0]?.url) {
        throw new Error('expected at least one indexed row in test realm');
      }
      return rows[0].url;
    }

    test('returns 401 without JWT for private realm', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: [`${testRealm.url}mango`],
            },
          },
        });

      assert.strictEqual(response.status, 401, 'HTTP 401 status');
    });

    test('returns 403 for user without write access', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'reader', ['read'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: [`${testRealm.url}mango`],
            },
          },
        });

      assert.strictEqual(response.status, 403, 'HTTP 403 status');
    });

    test('returns 400 for malformed JSON body', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send('{ nope');

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('returns 400 when urls attribute is missing', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {},
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('returns 400 for a JSON null body', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send('null');

      assert.strictEqual(
        response.status,
        400,
        `HTTP 400 status: ${response.text}`,
      );
      assert.strictEqual(
        response.body.errors[0].message,
        'The request body was missing urls',
      );
    });

    test('returns 400 when urls attribute is not an array', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: `${testRealm.url}mango`,
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('returns 400 when urls contains an invalid URL string', async function (assert) {
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: ['not-a-valid-url'],
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');
    });

    test('returns 400 and does not process when any url is out of realm', async function (assert) {
      let initialVersionRows = (await dbAdapter.execute(
        `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
        { bind: [testRealm.url] },
      )) as { current_generation: number }[];

      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: [
                `${testRealm.url}mango`,
                'https://example.com/not-this-realm/person.gts',
              ],
            },
          },
        });

      assert.strictEqual(response.status, 400, 'HTTP 400 status');

      let currentVersionRows = (await dbAdapter.execute(
        `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
        { bind: [testRealm.url] },
      )) as { current_generation: number }[];
      assert.strictEqual(
        currentVersionRows[0]?.current_generation,
        initialVersionRows[0]?.current_generation,
        'failed validation does not commit a new index version',
      );
    });

    test('returns 204 and accepts missing urls as pass-through invalidation seeds', async function (assert) {
      let indexedURL = await aKnownIndexedURL();
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: [indexedURL, `${testRealm.url}does-not-exist`],
            },
          },
        });

      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let rows = (await dbAdapter.execute(
        `SELECT type, generation
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2`,
        { bind: [testRealm.url, indexedURL] },
      )) as { type: 'instance' | 'file'; generation: number }[];
      assert.true(rows.length > 0, 'target url still has indexed rows');
      assert.true(
        rows.every((row) => row.generation === 2),
        'target url rows were updated to the new index version by invalidation',
      );
    });

    test("invalidating a card's id does not index a file at that id", async function (assert) {
      // The realm serves a card's id by redirecting to the card's `.json`;
      // nothing is on disk at the id itself, so the index holds no file there.
      let cardId = `${testRealm.url}person-1`;
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: { urls: [cardId] },
          },
        });

      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let rowsAtCardId = (await dbAdapter.execute(
        `SELECT type
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2
           AND is_deleted IS NOT TRUE`,
        { bind: [testRealm.url, cardId] },
      )) as { type: string }[];
      assert.deepEqual(rowsAtCardId, [], 'no row is indexed at the card id');

      let cardRows = (await dbAdapter.execute(
        `SELECT type, has_error
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2
           AND is_deleted IS NOT TRUE
         ORDER BY type`,
        { bind: [testRealm.url, `${cardId}.json`] },
      )) as { type: string; has_error: boolean }[];
      assert.deepEqual(
        cardRows,
        [
          { type: 'file', has_error: false },
          { type: 'instance', has_error: false },
        ],
        "the card's own file and instance rows are unchanged",
      );
    });

    test("invalidating a card's id removes a file row indexed at that id", async function (assert) {
      // A file row at the card's id: the card's own file row, copied to the
      // id, which is the row the index holds once something has recorded the
      // card's bytes there.
      let cardId = `${testRealm.url}person-1`;
      await dbAdapter.execute(
        `INSERT INTO boxel_index
         SELECT (jsonb_populate_record(
           null::boxel_index,
           to_jsonb(b) || jsonb_build_object('url', $2::text, 'file_alias', $2::text)
         )).*
         FROM boxel_index b
         WHERE b.realm_url = $3
           AND b.url = $1
           AND b.type = 'file'`,
        { bind: [`${cardId}.json`, cardId, testRealm.url] },
      );
      let seeded = (await dbAdapter.execute(
        `SELECT type FROM boxel_index WHERE realm_url = $1 AND url = $2`,
        { bind: [testRealm.url, cardId] },
      )) as { type: string }[];
      assert.deepEqual(
        seeded,
        [{ type: 'file' }],
        'a file row is at the card id',
      );

      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: { urls: [cardId] },
          },
        });

      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let rowsAtCardId = (await dbAdapter.execute(
        `SELECT type
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2
           AND is_deleted IS NOT TRUE`,
        { bind: [testRealm.url, cardId] },
      )) as { type: string }[];
      assert.deepEqual(rowsAtCardId, [], 'the file row at the card id is gone');
    });

    test('returns 204 and silently deduplicates urls', async function (assert) {
      let indexedURL = await aKnownIndexedURL();
      let response = await request
        .post('/_invalidate')
        .set('Accept', SupportedMimeType.JSONAPI)
        .set('Content-Type', SupportedMimeType.JSONAPI)
        .set(
          'Authorization',
          `Bearer ${createJWT(testRealm, 'writer', ['read', 'write'])}`,
        )
        .send({
          data: {
            type: 'invalidation-request',
            attributes: {
              urls: [indexedURL, indexedURL],
            },
          },
        });

      assert.strictEqual(response.status, 204, 'HTTP 204 status');

      let targetRows = (await dbAdapter.execute(
        `SELECT generation
         FROM boxel_index
         WHERE realm_url = $1
           AND url = $2`,
        { bind: [testRealm.url, indexedURL] },
      )) as { generation: number }[];
      assert.true(targetRows.length > 0, 'target url still has indexed rows');
      assert.true(
        targetRows.every((row) => row.generation === 2),
        'deduped request still invalidates the target url',
      );

      let versionRows = (await dbAdapter.execute(
        `SELECT current_generation FROM realm_generations WHERE realm_url = $1`,
        { bind: [testRealm.url] },
      )) as { current_generation: number }[];
      assert.strictEqual(
        versionRows[0]?.current_generation,
        2,
        'deduped request advances index version once',
      );
    });
  });
});
