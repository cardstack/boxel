import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { logger } from '@cardstack/runtime-common';
import {
  setupDB,
  setupSimpleRealmServerTemplate,
  startSimpleRealmServer,
  closeServer,
  realmSecretSeed,
} from './helpers/index.ts';
import type { RealmServerTokenClaim } from '../utils/jwt.ts';
import { createJWT as createRealmServerJWT } from '../utils/jwt.ts';
import type { SuperTest, Test } from 'supertest';
import supertest from 'supertest';
import type { RealmHttpServer as Server } from '../server.ts';

const AUTHED_USER = 'matrix-user-id';

// Collect the JSON lines the handler emits on the boxel:client-perf channel
// while `fn` runs. The handler and this test share the same named-logger
// singleton, so overriding its methodFactory taps exactly its output.
async function withPerfLogCapture(
  fn: (captured: string[]) => Promise<void>,
): Promise<void> {
  let perfLog = logger('boxel:client-perf');
  let captured: string[] = [];
  let originalFactory = perfLog.methodFactory;
  let originalLevel = perfLog.getLevel();
  perfLog.methodFactory = (methodName, level, loggerName) => {
    let raw = originalFactory(methodName, level, loggerName);
    return (...args) => {
      if (methodName === 'info' && typeof args[0] === 'string') {
        captured.push(args[0]);
      }
      raw(...args);
    };
  };
  perfLog.setLevel('info'); // rebuild the method bindings with the tap installed
  try {
    await fn(captured);
  } finally {
    perfLog.methodFactory = originalFactory;
    perfLog.setLevel(originalLevel);
  }
}

function perfLines(captured: string[]): Record<string, any>[] {
  return captured
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, any>;
      } catch {
        return null;
      }
    })
    .filter(
      (o): o is Record<string, any> =>
        o != null && o.channel === 'boxel:client-perf',
    );
}

module(basename(import.meta.filename), function () {
  module('client telemetry endpoint', function (hooks) {
    let testRealmServer: Server;
    let request: SuperTest<Test>;
    let token: RealmServerTokenClaim;

    async function stop() {
      await closeServer(testRealmServer);
    }

    let templateDatabase = setupSimpleRealmServerTemplate(hooks);

    setupDB(hooks, {
      templateDatabase,
      beforeEach: async (dbAdapter, publisher, runner) => {
        testRealmServer = await startSimpleRealmServer({
          dbAdapter,
          publisher,
          runner,
        });
        request = supertest(testRealmServer);
        token = { user: AUTHED_USER, sessionRoom: 'test-session' };
      },
      afterEach: stop,
    });

    function post(opts?: { authed?: boolean; authorization?: string }) {
      let builder = request
        .post('/_client-telemetry')
        .set('Content-Type', 'application/json');
      if (opts?.authorization) {
        builder = builder.set('Authorization', opts.authorization);
      } else if (opts?.authed !== false) {
        builder = builder.set(
          'Authorization',
          `Bearer ${createRealmServerJWT(token, realmSecretSeed)}`,
        );
      }
      return builder;
    }

    test('accepts a beacon without a session, attributes it to nobody, and keeps it off the host', async function (assert) {
      await withPerfLogCapture(async (captured) => {
        let response = await post({ authed: false }).send(
          JSON.stringify({
            matrix_user_id: '@someone-else:evil',
            client_app: 'host',
            events: [{ event_type: 'page-load', page: 'sign-in' }],
          }),
        );
        assert.strictEqual(response.status, 204, 'the beacon is accepted');
        let lines = perfLines(captured);
        assert.strictEqual(lines.length, 1, 'its event is emitted');
        assert.strictEqual(
          lines[0].matrix_user_id,
          null,
          'the self-reported user is not believed without a session',
        );
        assert.strictEqual(
          lines[0].client_app,
          'secure-origin',
          'only the secure origin beacons without a session, whatever the batch names',
        );
      });
    });

    test('treats a beacon with a session the server does not honour as anonymous', async function (assert) {
      await withPerfLogCapture(async (captured) => {
        let response = await post({
          authorization: `Bearer ${createRealmServerJWT(token, 'not-the-seed')}`,
        }).send(
          JSON.stringify({
            matrix_user_id: AUTHED_USER,
            agent_id: '7f3c2a1e-0b4d-4c9a-8e21-5d6f7a8b9c0d',
            browser: 'chrome',
            events: [{ event_type: 'keepalive' }],
          }),
        );
        assert.strictEqual(response.status, 204, 'the beacon is accepted');
        let lines = perfLines(captured);
        assert.strictEqual(lines.length, 1, 'its event is emitted');
        assert.strictEqual(
          lines[0].matrix_user_id,
          null,
          'a forged session attributes the beacon to nobody',
        );
        assert.deepEqual(
          [lines[0].agent_id, lines[0].browser],
          [null, null],
          'a beacon without a session names no tab',
        );
      });
    });

    test('rate limits the events of beacons without a session by network', async function (assert) {
      let body = JSON.stringify({
        events: Array.from({ length: 100 }, () => ({
          event_type: 'keepalive',
        })),
      });
      // The bucket refills while the batches are sent, so count what is
      // admitted before the first refusal rather than expecting the refusal at
      // an exact position.
      let admitted = 0;
      let refused;
      for (let i = 0; i < 20 && !refused; i++) {
        let response = await post({ authed: false }).send(body);
        if (response.status === 204) {
          admitted++;
        } else {
          refused = response;
        }
      }
      assert.true(
        admitted >= 6,
        `a burst of 600 events is admitted (${admitted} batches of 100)`,
      );
      assert.strictEqual(refused?.status, 429, 'then a batch is refused');
      assert.ok(refused?.headers['retry-after'], 'with a Retry-After');
      let authed = await post().send(body);
      assert.strictEqual(
        authed.status,
        204,
        'a beacon with a session is not counted against the network',
      );
    });

    test('names the app each line came from', async function (assert) {
      await withPerfLogCapture(async (captured) => {
        for (let clientApp of ['secure-origin', undefined, 'something-else']) {
          await post().send(
            JSON.stringify({
              ...(clientApp ? { client_app: clientApp } : {}),
              events: [{ event_type: 'keepalive', client_app: 'forged' }],
            }),
          );
        }
        assert.deepEqual(
          perfLines(captured).map((l) => l.client_app),
          ['secure-origin', 'host', 'host'],
          'the batch names its app; none, or an unknown one, is the host',
        );
      });
    });

    test('accepts a batch and emits one line per event', async function (assert) {
      await withPerfLogCapture(async (captured) => {
        let response = await post().send(
          JSON.stringify({
            session_id: 'sess-1',
            agent_id: '7f3c2a1e-0b4d-4c9a-8e21-5d6f7a8b9c0d',
            browser: 'safari',
            env: 'test',
            events: [
              { event_type: 'card-load', card_id: 'a', settle_ms: 5 },
              { event_type: 'wedge', blocked_ms: 10, agent_id: 'forged' },
            ],
          }),
        );
        assert.strictEqual(response.status, 204, 'a valid batch returns 204');
        let lines = perfLines(captured);
        assert.strictEqual(lines.length, 2, 'one JSON line per event');
        assert.deepEqual(
          lines.map((l) => l.event_type).sort(),
          ['card-load', 'wedge'],
          'both event types were emitted',
        );
        assert.true(
          lines.every((l) => l.session_id === 'sess-1'),
          'the envelope session id is stamped on each line',
        );
        assert.deepEqual(
          lines.map((l) => [l.agent_id, l.browser]),
          [
            ['7f3c2a1e-0b4d-4c9a-8e21-5d6f7a8b9c0d', 'safari'],
            ['7f3c2a1e-0b4d-4c9a-8e21-5d6f7a8b9c0d', 'safari'],
          ],
          'the envelope agent id and browser are stamped on each line, over an event of its own',
        );

        await post().send(
          JSON.stringify({
            agent_id: 'not an id <script>',
            browser: 'x'.repeat(65),
            events: [{ event_type: 'keepalive' }],
          }),
        );
        let [last] = perfLines(captured).slice(-1);
        assert.deepEqual(
          [last.agent_id, last.browser],
          [null, null],
          'an agent id or browser not shaped like one is dropped',
        );
      });
    });

    test('applies the authenticated user over a spoofed one and cannot be forced to forge the channel', async function (assert) {
      await withPerfLogCapture(async (captured) => {
        let response = await post().send(
          JSON.stringify({
            // Client-supplied envelope claiming to be someone else.
            matrix_user_id: '@attacker:evil',
            channel: 'forged-channel',
            events: [
              {
                event_type: 'wedge',
                // A per-event field trying to overwrite the trusted envelope.
                channel: 'forged-channel',
                matrix_user_id: '@attacker:evil',
                blocked_ms: 1,
              },
            ],
          }),
        );
        assert.strictEqual(response.status, 204);
        let lines = perfLines(captured);
        assert.strictEqual(lines.length, 1, 'one line emitted');
        assert.strictEqual(
          lines[0].matrix_user_id,
          AUTHED_USER,
          'the JWT-authenticated user wins over the client-supplied id',
        );
        assert.strictEqual(
          lines[0].channel,
          'boxel:client-perf',
          'the trusted channel cannot be overwritten by a per-event field',
        );
      });
    });

    test('rejects a beacon with no declared length', async function (assert) {
      // An empty body carries Content-Length: 0, which must not slip past the
      // pre-read size gate as a zero-length payload.
      let response = await post();
      assert.strictEqual(response.status, 411, 'a length is required');
    });

    test('rejects an oversized beacon before parsing', async function (assert) {
      let response = await post().send(
        JSON.stringify({ events: [], pad: 'x'.repeat(300 * 1024) }),
      );
      assert.strictEqual(
        response.status,
        413,
        'a declared length over the cap is rejected',
      );
    });

    test('rejects malformed JSON', async function (assert) {
      let response = await post().send('{ not valid json ');
      assert.strictEqual(response.status, 400, 'unparseable body is a 400');
    });

    test('rejects a body without an events array', async function (assert) {
      let response = await post().send(JSON.stringify({ session_id: 'x' }));
      assert.strictEqual(
        response.status,
        400,
        'a missing events array is a 400',
      );
    });

    test('rejects a batch over the event-count cap', async function (assert) {
      let events = Array.from({ length: 501 }, () => ({
        event_type: 'keepalive',
      }));
      let response = await post().send(JSON.stringify({ events }));
      assert.strictEqual(
        response.status,
        400,
        'too many events in one batch is a 400',
      );
    });
  });
});
