import QUnit from 'qunit';
const { module, test } = QUnit;
import sinon from 'sinon';
import { basename, join } from 'path';
import { readFile } from 'fs/promises';
import type { Test, SuperTest } from 'supertest';
import type { DirResult } from 'tmp';
import {
  computeContentHash,
  param,
  query,
  systemInitiatedPrerenderHtmlPriority,
  systemInitiatedPriority,
  type Realm,
} from '@cardstack/runtime-common';
import { PgQueuePublisher, type PgAdapter } from '@cardstack/postgres';
import type { RealmHttpServer as Server } from '../../server.ts';
import {
  realmSecretSeed,
  setupPermissionedRealmCached,
  setupMatrixRoom,
  testRealmHref,
  testRealmURL,
  waitForRealmEvent,
} from '../helpers/index.ts';
import {
  BROADCAST_REALM_EVENT,
  REWRITE_REALM_FILES,
  WORKER_REQUEST_SIGNATURE_HEADER,
  WORKER_REQUEST_TIMESTAMP_HEADER,
  workerRequestSignature,
} from '@cardstack/runtime-common/worker-request';

function signedPost(
  request: SuperTest<Test>,
  rawBody: string,
  opts: {
    timestamp?: number;
    secret?: string;
    signature?: string;
    omitTimestamp?: boolean;
    omitSignature?: boolean;
    contentType?: string;
  } = {},
) {
  let timestamp = String(opts.timestamp ?? Date.now());
  let signature =
    opts.signature ??
    workerRequestSignature(opts.secret ?? realmSecretSeed, timestamp, rawBody);
  let req = request
    .post('/_worker-request')
    .set('Content-Type', opts.contentType ?? 'application/json');
  if (!opts.omitTimestamp) {
    req = req.set(WORKER_REQUEST_TIMESTAMP_HEADER, timestamp);
  }
  if (!opts.omitSignature) {
    req = req.set(WORKER_REQUEST_SIGNATURE_HEADER, signature);
  }
  return req.send(rawBody);
}

function broadcastBody(event: unknown): string {
  return JSON.stringify({ type: BROADCAST_REALM_EVENT, payload: event });
}

function rewriteBody(
  files: unknown,
  realmURL: unknown = testRealmHref,
): string {
  return JSON.stringify({
    type: REWRITE_REALM_FILES,
    payload: { realmURL, files },
  });
}

module(`server-endpoints/${basename(import.meta.filename)}`, function () {
  module('POST /_worker-request', function (hooks) {
    let testRealm: Realm;
    let testRealmHttpServer: Server;
    let serverRequest: SuperTest<Test>;
    let dir: DirResult;
    let dbAdapter: PgAdapter;

    function onRealmSetup(args: {
      testRealm: Realm;
      testRealmHttpServer: Server;
      request: SuperTest<Test>;
      dir: DirResult;
      dbAdapter: PgAdapter;
    }) {
      testRealm = args.testRealm;
      testRealmHttpServer = args.testRealmHttpServer;
      serverRequest = args.request;
      dir = args.dir;
      dbAdapter = args.dbAdapter;
    }

    function getRealmSetup() {
      return {
        testRealm,
        testRealmHttpServer,
        request: serverRequest,
        serverRequest,
        dir,
        dbAdapter,
      };
    }

    setupPermissionedRealmCached(hooks, {
      fixture: 'simple',
      realmURL: testRealmURL,
      subscribeToRealmEvents: true,
      permissions: {
        '*': ['read'],
        '@node-test_realm:localhost': ['read', 'realm-owner'],
      },
      onRealmSetup,
    });

    let { getMessagesSince } = setupMatrixRoom(hooks, getRealmSetup);

    test('broadcasts a worker-originated realm event to subscribed hosts', async function (assert) {
      let clientRequestId = `worker-request-test-${Date.now()}`;
      let event = {
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [`${testRealmHref}person.gts`],
        clientRequestId,
        realmURL: testRealmHref,
      };
      let since = Date.now();

      let response = await signedPost(serverRequest, broadcastBody(event));
      assert.strictEqual(response.status, 200, 'HTTP 200');
      assert.deepEqual(response.body, { ok: true }, 'endpoint reports ok');

      let realmEvent = await waitForRealmEvent(getMessagesSince, since, {
        predicate: (e) =>
          e.content.eventName === 'index' &&
          (e.content as any).clientRequestId === clientRequestId,
        timeoutMessage:
          'timed out waiting for the worker-originated realm event to reach the matrix room',
      });
      assert.strictEqual(
        (realmEvent.content as any).indexType,
        'incremental',
        'event carries the indexType from the worker',
      );
      assert.deepEqual(
        (realmEvent.content as any).invalidations,
        [`${testRealmHref}person.gts`],
        'event carries the invalidations from the worker',
      );
      assert.strictEqual(
        realmEvent.content.realmURL,
        testRealmHref,
        'event is stamped with the resolved realm url',
      );

      // A single POST produces a single broadcast (no per-replica fan-out).
      let messages = await getMessagesSince(since);
      let matching = messages.filter(
        (m) => (m.content as any)?.clientRequestId === clientRequestId,
      );
      assert.strictEqual(
        matching.length,
        1,
        'one POST broadcasts the event once',
      );
    });

    test('canonicalizes the realmURL — a trailing-slash-less realm still resolves', async function (assert) {
      let clientRequestId = `worker-request-canon-${Date.now()}`;
      let event = {
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [],
        clientRequestId,
        realmURL: testRealmHref.replace(/\/$/, ''), // drop the trailing slash
      };
      let since = Date.now();

      let response = await signedPost(serverRequest, broadcastBody(event));
      assert.strictEqual(response.status, 200, 'HTTP 200');

      let realmEvent = await waitForRealmEvent(getMessagesSince, since, {
        predicate: (e) =>
          (e.content as any).clientRequestId === clientRequestId,
        timeoutMessage: 'timed out waiting for the canonicalized realm event',
      });
      assert.strictEqual(
        realmEvent.content.realmURL,
        testRealmHref,
        'event is stamped with the canonical realm url',
      );
    });

    test('rejects a request with no signature or timestamp (401)', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: testRealmHref,
        }),
        { omitSignature: true, omitTimestamp: true },
      );
      assert.strictEqual(response.status, 401, 'HTTP 401');
    });

    test('rejects a request with an invalid signature (401)', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: testRealmHref,
        }),
        { signature: 'deadbeef'.repeat(8) },
      );
      assert.strictEqual(response.status, 401, 'HTTP 401');
    });

    test('rejects a request signed with the wrong secret (401)', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: testRealmHref,
        }),
        { secret: 'not-the-shared-secret' },
      );
      assert.strictEqual(response.status, 401, 'HTTP 401');
    });

    test('rejects a stale timestamp outside the ±60s window (401)', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: testRealmHref,
        }),
        { timestamp: Date.now() - 61_000 },
      );
      assert.strictEqual(response.status, 401, 'HTTP 401');
    });

    test('returns 404 for a realm not hosted on this server', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: 'http://127.0.0.1:9999/does-not-exist/',
        }),
      );
      assert.strictEqual(response.status, 404, 'HTTP 404');
    });

    test('reads a signed body sent as octet-stream once, for the signature and the work alike', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({
          eventName: 'index',
          indexType: 'incremental',
          invalidations: [],
          realmURL: 'http://127.0.0.1:9999/does-not-exist/',
        }),
        { contentType: 'application/octet-stream' },
      );
      assert.strictEqual(
        response.status,
        404,
        'the work parsed the body the signature was checked over',
      );
    });

    test('returns 400 for an unknown worker request type', async function (assert) {
      let response = await signedPost(
        serverRequest,
        JSON.stringify({ type: 'not-a-real-type', payload: {} }),
      );
      assert.strictEqual(response.status, 400, 'HTTP 400');
    });

    test('returns 400 for a broadcast payload missing the realmURL', async function (assert) {
      let response = await signedPost(
        serverRequest,
        broadcastBody({ eventName: 'index' }),
      );
      assert.strictEqual(response.status, 400, 'HTTP 400');
    });

    module('rewrite-realm-files', function (hooks) {
      let moduleSource: string;
      let instance: string;

      hooks.beforeEach(async function () {
        await query(dbAdapter, [
          'INSERT INTO realm_registry (url, kind, disk_id, owner_username, pinned) VALUES (',
          param(testRealmHref),
          ", 'source', 'test', '@node-test_realm:localhost', false) ON CONFLICT (url) DO NOTHING",
        ]);
        moduleSource = await stored('person.gts');
        instance = await stored('person-1.json');
      });

      async function stored(path: string): Promise<string> {
        return await readFile(
          join(dir.name, 'realm_server_1', 'test', path),
          'utf8',
        );
      }

      function rewriteOf(path: string, base: string, content: string) {
        return { path, content, baseContentHash: computeContentHash(base) };
      }

      // The realm's jobs of one type queued after job `since`.
      async function jobsSince(since: number, jobType: string) {
        return await query(dbAdapter, [
          'SELECT priority, concurrency_group, initiated_by FROM jobs WHERE id >',
          param(since),
          'AND job_type =',
          param(jobType),
          "AND args->>'realmURL' =",
          param(testRealmHref),
          'ORDER BY id',
        ]);
      }

      async function lastJob(): Promise<number> {
        let [row] = await query(dbAdapter, [
          'SELECT coalesce(max(id), 0)::int AS id FROM jobs',
        ]);
        return Number(row.id);
      }

      test('rewrites the files, and indexes and renders them at the system tier, announcing nothing', async function (assert) {
        await testRealm.indexing();
        let since = await lastJob();
        let sentAt = Date.now();
        let newSource = `// rewritten\n${moduleSource}`;
        let newInstance = instance.replace('Mango', 'Van Gogh');

        let response = await signedPost(
          serverRequest,
          rewriteBody([
            rewriteOf('person.gts', moduleSource, newSource),
            rewriteOf('person-1.json', instance, newInstance),
          ]),
        );

        assert.strictEqual(response.status, 200, response.text);
        assert.deepEqual(response.body, {
          kind: 'rewritten',
          written: [
            { path: 'person.gts', contentHash: computeContentHash(newSource) },
            {
              path: 'person-1.json',
              contentHash: computeContentHash(newInstance),
            },
          ],
          alreadyApplied: [],
          conflicts: [],
        });
        assert.strictEqual(await stored('person.gts'), newSource);
        assert.strictEqual(
          await stored('person-1.json'),
          newInstance,
          'the bytes are stored as sent',
        );

        await testRealm.indexing();
        let passes = await jobsSince(since, 'incremental-index');
        assert.true(passes.length > 0, 'an index pass was queued');
        for (let pass of passes) {
          assert.strictEqual(pass.priority, systemInitiatedPriority);
          assert.deepEqual(pass.initiated_by, ['boxel-system']);
          assert.true(
            String(pass.concurrency_group).startsWith(
              `indexing:${testRealmHref}#user:boxel-system`,
            ),
            `in the platform's own lane: ${String(pass.concurrency_group)}`,
          );
        }
        let renders = await jobsSince(since, 'prerender_html');
        assert.true(renders.length > 0, 'a render was queued');
        for (let render of renders) {
          assert.strictEqual(
            render.priority,
            systemInitiatedPrerenderHtmlPriority,
          );
        }
        let [row] = await query(dbAdapter, [
          'SELECT search_doc FROM boxel_index WHERE url =',
          param(`${testRealmHref}person-1.json`),
          "AND type = 'instance'",
        ]);
        assert.strictEqual(
          (row.search_doc as Record<string, unknown>).firstName,
          'Van Gogh',
          'the pass indexed what was written',
        );

        // An event sent now arrives after any the rewrite sent.
        let marker = `after-the-rewrite-${Date.now()}`;
        await signedPost(
          serverRequest,
          broadcastBody({
            eventName: 'index',
            indexType: 'incremental',
            invalidations: [],
            clientRequestId: marker,
            realmURL: testRealmHref,
          }),
        );
        await waitForRealmEvent(getMessagesSince, sentAt, {
          predicate: (e) => (e.content as any).clientRequestId === marker,
          timeoutMessage: 'timed out waiting for the marker event',
        });
        assert.deepEqual(
          (await getMessagesSince(sentAt))
            .filter((m) => (m.content as any)?.realmURL === testRealmHref)
            .map((m) => (m.content as any).clientRequestId),
          [marker],
          'the marker is the only event',
        );
      });

      test('sending a rewrite again queues the index pass the first attempt failed to, and only then', async function (assert) {
        await testRealm.indexing();
        let since = await lastJob();
        let body = rewriteBody([
          rewriteOf(
            'person-1.json',
            instance,
            instance.replace('Mango', 'Van Gogh'),
          ),
        ]);

        let publish = sinon
          .stub(PgQueuePublisher.prototype, 'publish')
          .rejects(new Error('the queue is unavailable'));
        try {
          let failed = await signedPost(serverRequest, body);
          assert.strictEqual(failed.status, 500, failed.text);
        } finally {
          publish.restore();
        }
        assert.true(
          (await stored('person-1.json')).includes('Van Gogh'),
          'the file landed',
        );
        assert.deepEqual(
          await jobsSince(since, 'incremental-index'),
          [],
          'with no pass to index it',
        );

        let again = await signedPost(serverRequest, body);
        assert.deepEqual(again.body, {
          kind: 'rewritten',
          written: [],
          alreadyApplied: ['person-1.json'],
          conflicts: [],
        });
        await testRealm.indexing();
        let passes = await jobsSince(since, 'incremental-index');
        assert.deepEqual(
          passes.map(({ priority, initiated_by }) => ({
            priority,
            initiated_by,
          })),
          [
            {
              priority: systemInitiatedPriority,
              initiated_by: ['boxel-system'],
            },
          ],
        );

        await signedPost(serverRequest, body);
        await testRealm.indexing();
        assert.strictEqual(
          (await jobsSince(since, 'incremental-index')).length,
          1,
          'an indexed file is not indexed again',
        );
      });

      test('an archived realm refuses, with the reason, and writes nothing', async function (assert) {
        await query(dbAdapter, [
          'INSERT INTO realm_metadata (url, archived_at) VALUES (',
          param(testRealmHref),
          ', NOW()) ON CONFLICT (url) DO UPDATE SET archived_at = NOW()',
        ]);
        let response = await signedPost(
          serverRequest,
          rewriteBody([rewriteOf('person-1.json', instance, '{}')]),
        );
        assert.strictEqual(response.status, 403);
        assert.deepEqual(response.body, {
          kind: 'refused',
          code: 'archived',
          message: `${testRealmHref} is archived`,
        });
        assert.strictEqual(await stored('person-1.json'), instance);
      });

      test('a request that is unsigned, or signed with another secret, writes nothing', async function (assert) {
        let body = rewriteBody([rewriteOf('person-1.json', instance, '{}')]);
        for (let opts of [
          { omitSignature: true, omitTimestamp: true },
          { signature: 'deadbeef'.repeat(8) },
          { secret: 'not-the-shared-secret' },
          { timestamp: Date.now() - 61_000 },
        ]) {
          let response = await signedPost(serverRequest, body, opts);
          assert.strictEqual(response.status, 401, JSON.stringify(opts));
        }
        assert.strictEqual(await stored('person-1.json'), instance);
      });

      test('a rewrite that can’t be made is refused with a code that says why', async function (assert) {
        let good = rewriteOf('person-1.json', instance, '{}');
        for (let [body, status, code] of [
          [rewriteBody([good], `${testRealmHref}nowhere/`), 404, 'not-found'],
          [rewriteBody([good], 'not a url'), 400, 'invalid-input'],
          [rewriteBody('person-1.json'), 400, 'invalid-input'],
          [
            rewriteBody([{ path: 'person-1.json', content: '{}' }]),
            400,
            'invalid-input',
          ],
          [rewriteBody([good, good]), 422, 'unprocessable'],
        ] as [string, number, string][]) {
          let response = await signedPost(serverRequest, body);
          assert.strictEqual(response.status, status, response.text);
          assert.strictEqual(response.body.kind, 'refused');
          assert.strictEqual(response.body.code, code);
          assert.ok(response.body.message);
        }
        assert.strictEqual(await stored('person-1.json'), instance);
      });
    });

    test('returns 400 for a body that is not valid JSON', async function (assert) {
      let response = await signedPost(serverRequest, 'this is not json');
      assert.strictEqual(response.status, 400, 'HTTP 400');
    });
  });
});
