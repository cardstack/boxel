import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Koa from 'koa';
import Router from '@koa/router';
import supertest from 'supertest';
import type { PgAdapter } from '@cardstack/postgres';
import { VirtualNetwork } from '@cardstack/runtime-common';
import {
  NOTIFICATIONS_PATH,
  type NotificationThread,
} from '@cardstack/runtime-common/notifications';
import { addNotificationRoutes } from '../handlers/handle-notifications.ts';
import {
  Notifications,
  readNotificationsEnabled,
} from '../lib/notifications/index.ts';
import {
  DEMO_SAMPLES,
  readNotificationDemo,
} from '../lib/notifications/demo.ts';
import { createJWT } from '../utils/jwt.ts';
import { closeServer, realmSecretSeed, setupDB } from './helpers/index.ts';

const MAYA = '@maya:localhost';
const JONAS = '@jonas:localhost';
const DAY = 24 * 60 * 60 * 1000;

module(basename(import.meta.filename), function (hooks) {
  let notifications: Notifications;
  let server: http.Server;
  let db: PgAdapter;

  setupDB(hooks, {
    beforeEach: async (dbAdapter) => {
      db = dbAdapter;
      notifications = new Notifications({
        dbAdapter,
        realmsRootPath: '/nowhere',
        serverURL: new URL('http://127.0.0.1:4299/'),
        // These tests are about the routes, not the realm's files.
        realmFor: async () => undefined,
      });
      await notifications.start();
      let router = new Router();
      addNotificationRoutes(router, {
        dbAdapter,
        realmSecretSeed,
        notifications,
        matrixServerName: 'localhost',
        serverURL: 'http://127.0.0.1:4299/',
        virtualNetwork: new VirtualNetwork(),
      });
      let app = new Koa();
      app.use(router.routes());
      server = http.createServer(app.callback()).listen(0, '127.0.0.1');
    },
    afterEach: async () => {
      await notifications.close();
      server.closeAllConnections();
      await closeServer(server);
    },
  });

  const as = (user: string) =>
    `Bearer ${createJWT({ user, sessionRoom: '!room' }, realmSecretSeed)}`;
  const get = (path = '', user = MAYA) =>
    supertest(server)
      .get(`${NOTIFICATIONS_PATH}${path}`)
      .set('Authorization', as(user));
  const post = (path: string, body: object = {}, user = MAYA) =>
    supertest(server)
      .post(`${NOTIFICATIONS_PATH}${path}`)
      .set('Authorization', as(user))
      .send(body);
  const add = async (more: object = {}) =>
    (await notifications.append(MAYA, {
      threadKey: 'key:1',
      title: 'Weather key is near its limit',
      eventKind: 'alert',
      label: 'Close to its limit',
      status: 'needs-attention',
      ...more,
    }))!;

  test('they are for someone signed in, and only their own', async function (assert) {
    let { id } = await add();
    await supertest(server).get(NOTIFICATIONS_PATH).expect(401);
    let { body } = await get().expect(200);
    assert.deepEqual(
      body.threads.map((thread: NotificationThread) => thread.id),
      [id],
    );
    let theirs = await get('', JONAS).expect(200);
    assert.deepEqual(theirs.body.threads, []);
    await get(`/${id}`, JONAS).expect(404);
    await post(`/${id}/resolve`, {}, JONAS).expect(404);
    let shown = await get(`/${id}`).expect(200);
    assert.strictEqual(shown.body.entries[0].label, 'Close to its limit');
  });

  test('each action answers the thread as it then is', async function (assert) {
    let { id } = await add();
    let thread = async (path: string, body?: object) =>
      (await post(`/${id}/${path}`, body).expect(200)).body.thread;
    assert.false((await thread('read', { seq: 1 })).unread);
    assert.true((await thread('unread')).unread);
    let until = Date.now() + DAY;
    assert.strictEqual((await thread('snooze', { until })).snoozedUntil, until);
    assert.strictEqual((await thread('wake')).snoozedUntil, null);
    assert.strictEqual((await thread('dismiss')).resolution, 'Dismissed');
    let { body } = await post('/_restore', { ids: [id] }).expect(200);
    assert.strictEqual(body.threads[0].status, 'needs-attention');
    let cleared = await post('/_clear', {
      threads: [{ id, seq: 1 }],
      until,
    }).expect(200);
    assert.strictEqual(cleared.body.threads[0].status, 'resolved');
  });

  test('what makes no sense is refused', async function (assert) {
    let { id } = await add();
    for (let [path, body] of [
      [`/${id}/read`, { seq: 'one' }],
      [`/${id}/snooze`, {}],
      [`/${id}/snooze`, { until: Date.now() - 1 }],
      [`/${id}/snooze`, { until: Date.now() + 400 * DAY }],
      ['/_clear', { threads: [{ id }], until: Date.now() + DAY }],
      ['/_restore', { ids: id }],
      ['/_restore', { ids: Array(1001).fill(id) }],
      [`/${id}/read`, { padding: 'x'.repeat(2000) }],
    ] as [string, object][]) {
      let { status } = await post(path, body);
      assert.strictEqual(
        status,
        400,
        `${path} ${JSON.stringify(body).slice(0, 60)}`,
      );
    }
    await post(`/${id}/burn`).expect(404);

    let approval = await add({ threadKey: 'approval', kind: 'approval' });
    await post(`/${approval.id}/resolve`).expect(409);
    await post(`/${approval.id}/dismiss`).expect(409);
  });

  test('a tab is told what changes, once it is listening', async function (assert) {
    let { port } = server.address() as AddressInfo;
    let abort = new AbortController();
    let response = await fetch(
      `http://127.0.0.1:${port}${NOTIFICATIONS_PATH}/_events`,
      { headers: { Authorization: as(MAYA) }, signal: abort.signal },
    );
    assert.strictEqual(
      response.headers.get('content-type'),
      'text/event-stream',
    );
    let reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    let text = '';
    let until = async (part: string) => {
      while (!text.includes(part)) {
        let { done, value } = await reader.read();
        if (done) {
          throw new Error(`the stream ended before ${part}: ${text}`);
        }
        text += value;
      }
    };
    await until('event: ready');
    await notifications.append(JONAS, {
      threadKey: 'jonas',
      eventKind: 'log',
      label: 'Not for Maya',
    });
    let { id } = await add();
    await until('event: changed');
    await until('\n\n');
    await until(id);
    assert.true(text.includes('"kind":"alert"'), 'what was added is named');
    assert.false(text.includes('Not for Maya'));

    // The server lets go of a stream when it stops, so it can stop.
    await notifications.close();
    let ended = false;
    while (!ended) {
      ended = (await reader.read()).done;
    }
    assert.true(ended);
    abort.abort();
  });

  test('they are off unless the server is told otherwise', function (assert) {
    assert.false(readNotificationsEnabled({}));
    assert.false(readNotificationsEnabled({ NOTIFICATIONS_ENABLED: '1' }));
    assert.true(readNotificationsEnabled({ NOTIFICATIONS_ENABLED: 'true' }));
  });

  module('the demo', function () {
    const demo = (sample: string, user = MAYA) =>
      post('/_demo', { sample }, user);

    test('isn’t there unless the server was started with it', async function (assert) {
      assert.false(notifications.sendsDemos);
      let { status } = await demo('urgent');
      assert.strictEqual(status, 404);
      assert.deepEqual(await notifications.list(MAYA), []);
    });

    test('a server that isn’t on this machine has none, whatever it is started with', function (assert) {
      let has = (url: string, value?: string) =>
        readNotificationDemo(new URL(url), { NOTIFICATION_DEMO: value });
      assert.true(has('https://localhost:4201/', 'true'));
      assert.true(has('https://realm-server.mine.localhost/', 'true'));
      assert.false(has('https://localhost:4201/'));
      assert.false(has('https://localhost:4201/', 'yes'));
      assert.false(has('https://realms.example.com/', 'true'));
      assert.false(has('https://localhost.example.com/', 'true'));
    });
  });

  module('with the demo on', function (hooks) {
    let demoServer: http.Server;

    hooks.beforeEach(function () {
      let router = new Router();
      addNotificationRoutes(router, {
        dbAdapter: db,
        realmSecretSeed,
        notifications: new Notifications({
          dbAdapter: db,
          realmsRootPath: '/nowhere',
          serverURL: new URL('http://127.0.0.1:4299/'),
          realmFor: async () => undefined,
          env: { NOTIFICATION_DEMO: 'true' },
        }),
        matrixServerName: 'localhost',
        serverURL: 'http://127.0.0.1:4299/',
        virtualNetwork: new VirtualNetwork(),
      });
      let app = new Koa();
      app.use(router.routes());
      demoServer = http.createServer(app.callback()).listen(0, '127.0.0.1');
    });
    hooks.afterEach(async function () {
      await closeServer(demoServer);
    });

    const demo = (sample: unknown, user?: string) => {
      let request = supertest(demoServer).post(`${NOTIFICATIONS_PATH}/_demo`);
      return (user ? request.set('Authorization', as(user)) : request).send({
        sample,
      });
    };
    const threads = (user: string) => notifications.store.list(user);

    test('each sample goes to the caller alone, and is cleared again', async function (assert) {
      await demo('several').expect(401);
      await demo('everything', MAYA).expect(400);
      await notifications.append(MAYA, {
        threadKey: 'real',
        eventKind: 'error',
        label: 'A real one',
        status: 'needs-attention',
      });
      for (let sample of DEMO_SAMPLES) {
        await demo(sample, MAYA).expect(200);
      }
      let mine = await threads(MAYA);
      assert.true(mine.length > 40);
      assert.deepEqual(
        mine.filter((one) => one.status !== 'resolved').map((one) => one.title),
        ['A real one'],
        'clearing leaves what the lab didn’t make',
      );
      assert.deepEqual(await threads(JONAS), []);
    });

    test('its approval names no automation, so there is no key to approve', async function (assert) {
      await demo('approval', MAYA).expect(200);
      let [approval] = await threads(MAYA);
      assert.strictEqual(approval.kind, 'approval');
      assert.deepEqual(approval.data, {});
    });

    test('making it worse changes its thread, and one event told of twice is one entry', async function (assert) {
      await demo('needs-you', MAYA).expect(200);
      await demo('worse', MAYA).expect(200);
      let [key, ...others] = await threads(MAYA);
      assert.deepEqual(others, []);
      assert.strictEqual(key.level, 'urgent');
      assert.strictEqual(key.lastSeq, 2);
      let { body } = await demo('twice', MAYA).expect(200);
      assert.strictEqual(body.threads.length, 1);
    });
  });
});
