import QUnit from 'qunit';
const { module, test } = QUnit;
import * as Sentry from '@sentry/node';
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { basename, join } from 'path';
import Koa from 'koa';
import { WORKER_REQUEST_SIGNATURE_HEADER } from '@cardstack/runtime-common/worker-request';
import { DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER } from '@cardstack/runtime-common/user-delegated-realm-server-session';
import {
  isCredentialHeader,
  keepMethodAndPathOnlyForEveryRequest,
  registerSecureOriginHost,
  scrubRequestTelemetry,
  withCredentialHeadersMasked,
} from '../lib/request-telemetry.ts';
import { httpLogging } from '../middleware/index.ts';
import {
  startSentryCapture,
  type SentryCapture,
} from './helpers/sentry-capture.ts';
import { logLinesDuring, withLogDefinition } from './helpers/log-capture.ts';

const execFileAsync = promisify(execFile);

// Loads what a deployed process loads at startup, in its order, then reports
// an error during a request and prints the events Sentry would send.
const REPORT_AN_ERROR_AS_DEPLOYED = `
  await import('./instrument.ts');
  await import('@cardstack/postgres');
  let Sentry = await import('@sentry/node');
  let { createRequire } = await import('node:module');
  let http = createRequire(process.cwd() + '/')('http');
  let events = [];
  Sentry.getClient().getTransport().send = async ([, items]) => {
    for (let [header, payload] of items) {
      if (header.type === 'event') events.push(payload);
    }
    return {};
  };
  let server = http.createServer((_req, res) => {
    Sentry.captureException(new Error('handler failed'));
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await fetch('http://127.0.0.1:' + server.address().port + '/test/card', {
    headers: {
      authorization: 'Bearer session-token-91b7c2',
      cookie: 'session=cookie-marker-5fa0e8',
      'x-boxel-client-request-id': 'request-id-kept',
    },
  });
  await Sentry.flush(5000);
  console.log('EVENTS ' + JSON.stringify(events));
  process.exit(0);
`;

module(basename(import.meta.filename), function () {
  // Sentry starts once per process, from the environment, so this needs a
  // process of its own.
  test('a process that also loads @cardstack/postgres keeps credentials out of its events', async function (assert) {
    let { stdout } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '--eval', REPORT_AN_ERROR_AS_DEPLOYED],
      {
        cwd: join(import.meta.dirname, '..'),
        env: {
          ...process.env,
          REALM_SENTRY_DSN: 'https://public@sentry.example.invalid/1',
        },
      },
    );
    let events =
      stdout.split('\n').find((line) => line.startsWith('EVENTS ')) ?? '';
    assert.true(
      events.includes('request-id-kept'),
      'the event carries the request',
    );
    assert.false(
      events.includes('session-token-91b7c2'),
      'the Authorization header is not in the event',
    );
    assert.false(
      events.includes('cookie-marker-5fa0e8'),
      'the cookie is not in the event',
    );
  });

  module('an event raised during an ordinary request', function (hooks) {
    let sentry: SentryCapture | undefined;
    let server: http.Server | undefined;

    hooks.afterEach(async function () {
      await sentry?.stop();
      sentry = undefined;
      await new Promise<void>((resolve) => {
        if (server) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      });
      server = undefined;
    });

    // A server whose one handler reads the body and then reports an error,
    // as a realm-server handler that fails does.
    async function startFailingServer(): Promise<string> {
      // Awaits the body the way a Koa handler does, so the error is raised in
      // the request's async context rather than in an emitter callback.
      server = http.createServer(async (req, res) => {
        let body = '';
        await new Promise<void>((resolve) => {
          req.on('data', (chunk) => (body += chunk));
          req.on('end', () => resolve());
        });
        Sentry.captureException(new Error('handler failed'));
        res.statusCode = 500;
        res.end();
      });
      await new Promise<void>((resolve) => server!.listen(0, resolve));
      return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    test('keeps its request context apart from the Authorization header and cookies', async function (assert) {
      sentry = startSentryCapture({ tracing: false, incomingRequests: true });
      let origin = await startFailingServer();
      let response = await fetch(`${origin}/test/card?filter=kept`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer session-token-3e8f51',
          cookie: 'session=cookie-marker-c27d04',
          'content-type': 'application/json',
          'x-boxel-client-request-id': 'request-id-kept',
        },
        body: JSON.stringify({ attributes: { title: 'body-kept' } }),
      });
      let sent = await sentry.flushed();
      let events = await sentry.flushedEvents();

      assert.strictEqual(response.status, 500);
      assert.strictEqual(events.length, 1, 'the error reached Sentry');
      let recorded = events[0].request as {
        method?: string;
        url?: string;
        query_string?: unknown;
        data?: unknown;
        headers?: Record<string, string>;
        cookies?: unknown;
      };
      assert.strictEqual(recorded.method, 'POST');
      assert.strictEqual(new URL(recorded.url!).pathname, '/test/card');
      assert.true(
        JSON.stringify(recorded.query_string).includes('filter=kept'),
        'the query string is kept',
      );
      assert.true(
        JSON.stringify(recorded.data).includes('body-kept'),
        'the body is kept',
      );
      assert.strictEqual(
        recorded.headers?.['x-boxel-client-request-id'],
        'request-id-kept',
        'other headers are kept',
      );
      assert.false(
        'authorization' in (recorded.headers ?? {}),
        'the Authorization header is dropped',
      );
      assert.false(
        'cookie' in (recorded.headers ?? {}),
        'the Cookie header is dropped',
      );
      assert.false('cookies' in recorded, 'the parsed cookies are dropped');
      assert.false(
        sent.includes('session-token-3e8f51'),
        'no envelope carries the session token',
      );
      assert.false(
        sent.includes('cookie-marker-c27d04'),
        'no envelope carries the cookie',
      );
    });

    for (let path of [
      '/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      test(`drops the caller's address headers on ${path}`, async function (assert) {
        sentry = startSentryCapture({ tracing: false, incomingRequests: true });
        let origin = await startFailingServer();
        await fetch(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'x-forwarded-for': '203.0.113.29, 198.51.100.61',
            'x-real-ip': '198.51.100.61',
            'x-boxel-client-ip': '192.0.2.44',
            'x-boxel-client-request-id': 'request-id-kept-5d70a3',
          },
          body: '{}',
        });
        let sent = await sentry.flushed();
        let events = await sentry.flushedEvents();

        assert.strictEqual(events.length, 1, 'the error reached Sentry');
        let headers = (events[0].request?.headers ?? {}) as Record<
          string,
          string
        >;
        assert.strictEqual(
          headers['x-boxel-client-request-id'],
          'request-id-kept-5d70a3',
          'other headers are kept',
        );
        for (let name of [
          'x-forwarded-for',
          'x-real-ip',
          'x-boxel-client-ip',
        ]) {
          assert.false(name in headers, `${name} is dropped`);
        }
        for (let address of ['203.0.113.29', '198.51.100.61', '192.0.2.44']) {
          assert.false(
            sent.includes(address),
            `no envelope carries ${address}`,
          );
        }
      });
    }
  });

  module(
    'an event raised in a process that keeps only the method and path of every request',
    function (hooks) {
      let sentry: SentryCapture | undefined;
      let server: http.Server | undefined;

      hooks.beforeEach(function () {
        keepMethodAndPathOnlyForEveryRequest();
      });

      hooks.afterEach(async function () {
        keepMethodAndPathOnlyForEveryRequest(false);
        await sentry?.stop();
        sentry = undefined;
        await new Promise<void>((resolve) => {
          if (server) {
            server.close(() => resolve());
          } else {
            resolve();
          }
        });
        server = undefined;
      });

      test('keeps no body, query string or headers from a render request that carries realm sessions', async function (assert) {
        sentry = startSentryCapture({ tracing: false, incomingRequests: true });
        server = http.createServer(async (req, res) => {
          await new Promise<void>((resolve) => {
            req.on('data', () => undefined);
            req.on('end', () => resolve());
          });
          Sentry.captureException(new Error('render failed'));
          res.statusCode = 500;
          res.end();
        });
        await new Promise<void>((resolve) => server!.listen(0, resolve));
        let origin = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

        let response = await fetch(
          `${origin}/prerender-visit?debug=query-marker-5d1e`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-boxel-client-request-id': 'header-marker-91c4',
            },
            body: JSON.stringify({
              data: {
                attributes: {
                  url: 'https://realm.telemetry.test/card',
                  auth: '{"https://realm.telemetry.test/":"realm-session-7a20f3"}',
                },
              },
            }),
          },
        );
        let sent = await sentry.flushed();
        let events = await sentry.flushedEvents();

        assert.strictEqual(response.status, 500);
        assert.strictEqual(events.length, 1, 'the error reached Sentry');
        assert.deepEqual(events[0].request as unknown, {
          method: 'POST',
          url: `${origin}/prerender-visit`,
        });
        for (let marker of [
          'realm-session-7a20f3',
          'query-marker-5d1e',
          'header-marker-91c4',
        ]) {
          assert.false(sent.includes(marker), `no envelope carries ${marker}`);
        }
      });

      test('a breadcrumb loses the query string of every URL it names', function (assert) {
        let event = scrubRequestTelemetry({
          breadcrumbs: [
            {
              message:
                '<-- POST */* https://prerender.telemetry.test/prerender-visit?debug=query-marker-5d1e [job: 1]',
            },
            {
              message: 'rendering /render/card?nonce=query-marker-2b8c',
            },
            {
              message: 'module request',
              data: { note: 'GET /prerender-module?q=query-marker-c41a' },
            },
          ],
        });
        assert.deepEqual(event.breadcrumbs as unknown, [
          {
            message:
              '<-- POST */* https://prerender.telemetry.test/prerender-visit [job: 1]',
          },
          { message: 'rendering /render/card' },
          {
            message: 'module request',
            data: { note: 'GET /prerender-module' },
          },
        ]);
      });

      test("a breadcrumb loses the realm sessions in the prerender server's reproduce line", function (assert) {
        let event = scrubRequestTelemetry({
          breadcrumbs: [
            {
              message:
                'manually visit prerendered url https://realm.telemetry.test/card at: https://host.telemetry.test/render/x/1/%7B%7D/html/isolated/0 with boxel-session = {"https://realm.telemetry.test/":"realm-session-e83d"}',
            },
          ],
        });
        let message = event.breadcrumbs?.[0].message ?? '';
        assert.false(
          message.includes('realm-session-e83d'),
          'the session is gone',
        );
        assert.true(
          message.endsWith('with boxel-session = REDACTED'),
          'the line says where the session was',
        );
      });

      test('applies to every route until it is turned off', function (assert) {
        let request = {
          method: 'POST',
          url: 'https://prerender.telemetry.test/release-batch?a=b',
          headers: { host: 'prerender.telemetry.test' },
          data: '{"batchId":"b1"}',
        };
        assert.deepEqual(
          scrubRequestTelemetry({ request }).request as unknown,
          {
            method: 'POST',
            url: 'https://prerender.telemetry.test/release-batch',
          },
        );

        keepMethodAndPathOnlyForEveryRequest(false);
        let kept = scrubRequestTelemetry({ request }).request as {
          data?: unknown;
        };
        assert.strictEqual(
          kept.data,
          '{"batchId":"b1"}',
          'an ordinary route keeps its body again',
        );
      });
    },
  );

  module('the request log at debug', function (hooks) {
    let sentry: SentryCapture | undefined;
    let server: http.Server | undefined;

    hooks.afterEach(async function () {
      await sentry?.stop();
      sentry = undefined;
      await new Promise<void>((resolve) => {
        if (server) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      });
      server = undefined;
    });

    // A server running the request log, whose handler reports an error once
    // the response has finished. The request log writes its header line when
    // the response finishes, so an event raised after that, still within the
    // request, carries the line as a breadcrumb.
    async function startLoggedServer(): Promise<string> {
      let app = new Koa();
      app.use(httpLogging);
      app.use(async (ctxt) => {
        ctxt.res.on('finish', () => {
          Sentry.captureException(new Error('failed after the response'));
        });
        ctxt.status = 200;
        ctxt.body = 'ok';
      });
      server = http.createServer(app.callback());
      await new Promise<void>((resolve) => server!.listen(0, resolve));
      return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    const credentials = {
      authorization: 'Bearer session-jwt-91d4c7',
      'proxy-authorization': 'Basic proxy-credential-0b6e2f',
      cookie: 'session=cookie-marker-5a7f13',
      'set-cookie': 'session=set-cookie-marker-e40c88',
      [WORKER_REQUEST_SIGNATURE_HEADER]: 'worker-signature-6c2d90',
      [DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER]:
        'delegation-signature-3f81ab',
      'stripe-signature': 't=1,v1=stripe-signature-8d0e47',
      'x-hub-signature-256': 'sha256=webhook-signature-a19c5e',
    };

    test('keeps credential header values out of the log and Sentry', async function (assert) {
      sentry = startSentryCapture({ tracing: false, incomingRequests: true });
      let origin = await startLoggedServer();
      let response: Response | undefined;
      let lines = await withLogDefinition('realm:requests', 'debug', () =>
        logLinesDuring(['realm:requests'], async () => {
          response = await fetch(`${origin}/test/card`, {
            headers: {
              ...credentials,
              'x-boxel-client-request-id': 'request-id-kept-72e9d5',
            },
          });
          await response.text();
        }),
      );
      let sent = await sentry.flushed();
      let events = await sentry.flushedEvents();

      assert.strictEqual(response!.status, 200);
      let headerLine = lines.find(
        (line) =>
          line.level === 'debug' &&
          line.message.includes('request-id-kept-72e9d5'),
      );
      assert.ok(headerLine, 'the debug line lists the request headers');
      let logged = JSON.parse(headerLine!.message) as Record<string, string>;
      for (let name of Object.keys(credentials)) {
        assert.strictEqual(
          logged[name],
          'REDACTED',
          `the debug line names ${name} with its value masked`,
        );
      }
      assert.strictEqual(
        logged['x-boxel-client-request-id'],
        'request-id-kept-72e9d5',
        'the debug line keeps the other headers',
      );

      assert.strictEqual(events.length, 1, 'the error reached Sentry');
      let breadcrumbs = (events[0].breadcrumbs ?? []) as { message?: string }[];
      assert.true(
        breadcrumbs.some((crumb) =>
          crumb.message?.includes('"x-boxel-client-request-id"'),
        ),
        'precondition: the event carries the debug line as a breadcrumb',
      );
      for (let [name, value] of Object.entries(credentials)) {
        let secret = value.split(/[ =]/).pop()!;
        assert.false(
          lines.some((line) => line.message.includes(secret)),
          `no log line carries the ${name} value`,
        );
        assert.false(
          sent.includes(secret),
          `no envelope carries the ${name} value`,
        );
      }
    });

    // A system-key route's or a platform secrets route's body carries a value,
    // and a key route's body a key's value or a key write ticket, so each is
    // logged as a proxy route is.
    // A key route takes nothing in its query string, so whatever a client put
    // there stays out of the log too.
    for (let [route, path] of [
      ['a proxy route', '/_request-forward'],
      [
        'a system-key route',
        '/_system-keys/6c1f3f8e-4a0e-4b9e-9a51-3c1d2b7a9e10',
      ],
      [
        'a platform secrets route',
        '/_platform-secrets/openrouter-batch-webhook-signing',
      ],
      [
        'a key route',
        '/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11?ticket=ticket-marker-61c2ae',
      ],
      ['the key write tickets route', '/_key-write-tickets'],
    ]) {
      test(`lists only header names on ${route}`, async function (assert) {
        sentry = startSentryCapture({ tracing: false, incomingRequests: true });
        let origin = await startLoggedServer();
        let response: Response | undefined;
        let lines = await withLogDefinition('realm:requests', 'debug', () =>
          logLinesDuring(['realm:requests'], async () => {
            response = await fetch(`${origin}${path}`, {
              method: 'POST',
              headers: {
                authorization: 'Bearer session-jwt-0c5f72',
                'x-boxel-client-request-id': 'request-id-unlisted-4be1d8',
                referer: 'https://app.telemetry.test/referer-marker-97a3c0/',
              },
              body: '{}',
            });
            await response.text();
          }),
        );
        let sent = await sentry.flushed();
        let events = await sentry.flushedEvents();

        assert.strictEqual(response!.status, 200);
        let headerLine = lines.find(
          (line) =>
            line.level === 'debug' &&
            line.message.includes('x-boxel-client-request-id'),
        );
        assert.ok(headerLine, 'the debug line lists the header names');
        let logged = JSON.parse(headerLine!.message) as unknown;
        assert.true(Array.isArray(logged), 'the debug line is a list of names');
        assert.true(
          (logged as string[]).includes('authorization'),
          'the Authorization header is named',
        );
        assert.strictEqual(events.length, 1, 'the error reached Sentry');
        for (let value of [
          'session-jwt-0c5f72',
          'request-id-unlisted-4be1d8',
          'referer-marker-97a3c0',
          ...(path.includes('?') ? [path.split('?')[1]] : []),
        ]) {
          assert.false(
            lines.some((line) => line.message.includes(value)),
            `no log line carries ${value}`,
          );
          assert.false(sent.includes(value), `no envelope carries ${value}`);
        }
      });
    }

    // A network can be worked out from an address, so nothing sent to Sentry
    // about a request to an OAuth route carries the caller's: not its request
    // context, not the debug header line kept as a breadcrumb, and not its
    // transaction. The log line itself keeps what the caller sent.
    const addressHeaders = {
      'x-forwarded-for': '203.0.113.41, 198.51.100.73',
      'x-real-ip': '198.51.100.73',
      'x-boxel-client-ip': '192.0.2.58',
    };
    const addresses = ['203.0.113.41', '198.51.100.73', '192.0.2.58'];

    for (let path of [
      '/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      test(`keeps the caller's address out of the debug line's breadcrumb on ${path}`, async function (assert) {
        sentry = startSentryCapture({ tracing: false, incomingRequests: true });
        let origin = await startLoggedServer();
        let response: Response | undefined;
        let lines = await withLogDefinition('realm:requests', 'debug', () =>
          logLinesDuring(['realm:requests'], async () => {
            response = await fetch(`${origin}${path}`, {
              headers: {
                ...addressHeaders,
                'x-boxel-client-request-id': 'request-id-kept-0e4b19',
              },
            });
            await response.text();
          }),
        );
        let sent = await sentry.flushed();
        let events = await sentry.flushedEvents();

        assert.strictEqual(response!.status, 200);
        let headerLine = lines.find(
          (line) =>
            line.level === 'debug' &&
            line.message.includes('request-id-kept-0e4b19'),
        );
        assert.ok(headerLine, 'the debug line lists the request headers');
        assert.strictEqual(
          (JSON.parse(headerLine!.message) as Record<string, string>)[
            'x-real-ip'
          ],
          '198.51.100.73',
          'the debug line keeps the address the caller sent',
        );

        assert.strictEqual(events.length, 1, 'the error reached Sentry');
        let breadcrumbs = (events[0].breadcrumbs ?? []) as {
          message?: string;
        }[];
        assert.true(
          breadcrumbs.some((crumb) =>
            crumb.message?.includes('"x-real-ip":"REDACTED"'),
          ),
          'the debug line kept as a breadcrumb has the address masked',
        );
        for (let address of addresses) {
          assert.false(
            sent.includes(address),
            `no envelope carries ${address}`,
          );
        }
      });

      test(`keeps the caller's address out of a transaction on ${path}`, async function (assert) {
        sentry = startSentryCapture({ tracing: true, incomingRequests: true });
        let origin = await startLoggedServer();
        let response = await fetch(`${origin}${path}`, {
          headers: addressHeaders,
        });
        await response.text();
        let transactions = await sentry.flushedTransactions();

        assert.strictEqual(response.status, 200);
        assert.true(
          transactions.length > 0,
          'precondition: the request was recorded as a transaction',
        );
        let recorded = JSON.stringify(transactions);
        for (let address of addresses) {
          assert.false(
            recorded.includes(address),
            `no transaction carries ${address}`,
          );
        }
      });
    }
  });

  module('a transaction for an ordinary request', function (hooks) {
    let sentry: SentryCapture | undefined;
    let server: http.Server | undefined;

    hooks.afterEach(async function () {
      await sentry?.stop();
      sentry = undefined;
      await new Promise<void>((resolve) => {
        if (server) {
          server.close(() => resolve());
        } else {
          resolve();
        }
      });
      server = undefined;
    });

    test('masks a token query parameter in its span data and keeps its route, method, status and timing', async function (assert) {
      sentry = startSentryCapture({ tracing: true, incomingRequests: true });
      server = http.createServer((_req, res) => {
        res.statusCode = 200;
        res.end('ok');
      });
      await new Promise<void>((resolve) => server!.listen(0, resolve));
      let origin = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
      let token = 'session-jwt-marker-61b0d2';
      let response = await fetch(
        `${origin}/_download-realm?realm=kept&token=${token}`,
      );
      await response.text();
      let sent = await sentry.flushed();
      let transactions = await sentry.flushedTransactions();

      assert.strictEqual(response.status, 200);
      let transaction = transactions.find(
        (t) => t.transaction === 'GET /_download-realm',
      );
      assert.ok(transaction, 'the request was recorded as a transaction');
      let contexts = transaction!.contexts as {
        trace: { data: Record<string, unknown>; status?: string };
        response?: { status_code?: number };
      };
      let data = contexts.trace.data;
      assert.strictEqual(data['http.method'], 'GET', 'the method is kept');
      assert.strictEqual(
        data['http.target'],
        '/_download-realm?realm=kept&token=REDACTED',
        'the target keeps its query with the token masked',
      );
      assert.strictEqual(
        data['http.url'],
        `${origin}/_download-realm?realm=kept&token=REDACTED`,
        'the URL keeps its query with the token masked',
      );
      assert.strictEqual(
        data['http.query'],
        'realm=kept&token=REDACTED',
        'the query keeps its other parameters',
      );
      assert.strictEqual(
        contexts.response?.status_code,
        200,
        'the status is kept',
      );
      assert.strictEqual(typeof transaction!.start_timestamp, 'number');
      assert.strictEqual(typeof transaction!.timestamp, 'number');
      assert.false(sent.includes(token), 'no envelope carries the token');
    });
  });

  module('scrubRequestTelemetry', function () {
    test('signature, token, secret and API-key headers are credential headers', function (assert) {
      assert.true(isCredentialHeader(WORKER_REQUEST_SIGNATURE_HEADER));
      assert.true(
        isCredentialHeader(DELEGATED_USER_REALM_SESSION_SIGNATURE_HEADER),
      );
      assert.true(isCredentialHeader('Set-Cookie'));
      assert.true(isCredentialHeader('Stripe-Signature'));
      assert.true(isCredentialHeader('X-Hub-Signature-256'));
      assert.true(isCredentialHeader('X-Gitlab-Token'));
      assert.true(isCredentialHeader('X-Api-Key'));
      assert.false(isCredentialHeader('x-boxel-client-request-id'));
      assert.false(isCredentialHeader('x-boxel-assume-user'));
    });

    test('a header dump keeps every header name and masks only the credential values', function (assert) {
      assert.deepEqual(
        withCredentialHeadersMasked({
          authorization: 'Bearer session-jwt',
          cookie: 'a=b',
          'x-hub-signature-256': 'sha256=abc',
          accept: 'application/json',
          'x-boxel-client-request-id': 'req-1',
          'set-cookie': ['a=b', 'c=d'],
        }),
        {
          authorization: 'REDACTED',
          cookie: 'REDACTED',
          'x-hub-signature-256': 'REDACTED',
          accept: 'application/json',
          'x-boxel-client-request-id': 'req-1',
          'set-cookie': 'REDACTED',
        },
      );
    });

    test('a proxy route is recognised with a trailing slash', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'POST',
          url: 'https://app.telemetry.test/_openrouter/chat/completions/?a=b',
          headers: { host: 'app.telemetry.test' },
          data: '{"messages":[]}',
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'POST',
        url: 'https://app.telemetry.test/_openrouter/chat/completions/',
      });
    });

    test('a system-key or platform secrets route, and anything beneath it, keeps only its method and path', function (assert) {
      for (let url of [
        'https://app.telemetry.test/_system-keys',
        'https://app.telemetry.test/_System-Keys/0b6f6d55-6f39-4b4e-9d5e-0c3c35d1a0e1',
        'https://app.telemetry.test/_platform-secrets',
        'https://app.telemetry.test/_platform-secrets/openrouter-batch-webhook-signing',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url,
            headers: { host: 'app.telemetry.test', accept: '*/*' },
            data: '{"value":"sk-system-value"}',
          },
        });
        assert.deepEqual(event.request as unknown, { method: 'POST', url });
      }
      let neighbour = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/_system-keys-elsewhere',
          query_string: 'a=b',
        },
      });
      assert.strictEqual(
        (neighbour.request as { query_string?: unknown }).query_string,
        'a=b',
        'a path that only starts with the route keeps its context',
      );
    });

    test('/mcp keeps no body, whatever its case or trailing slash and with a relative URL, and keeps the rest of its request context', function (assert) {
      for (let url of [
        'https://app.telemetry.test/mcp',
        'https://app.telemetry.test/MCP/',
        '/mcp',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url,
            query_string: 'a=b',
            headers: {
              host: 'app.telemetry.test',
              accept: 'application/json, text/event-stream',
              authorization: 'Bearer a',
            },
            data: '{"method":"tools/call","params":{"arguments":{"card":"secret plans"}}}',
          },
        });
        assert.deepEqual(event.request as unknown, {
          method: 'POST',
          url,
          query_string: 'a=b',
          headers: {
            host: 'app.telemetry.test',
            accept: 'application/json, text/event-stream',
          },
        });
      }
      let neighbour = scrubRequestTelemetry({
        request: {
          method: 'POST',
          url: 'https://app.telemetry.test/mcp-notes/card',
          data: '{"note":"kept"}',
        },
      });
      assert.strictEqual(
        (neighbour.request as { data?: unknown }).data,
        '{"note":"kept"}',
        'a path that only starts with /mcp keeps its body',
      );
    });

    test('a path that only starts with a proxy route keeps its context', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/_request-forward-status',
          query_string: 'a=b',
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'GET',
        url: 'https://app.telemetry.test/_request-forward-status',
        query_string: 'a=b',
      });
    });

    test('credential headers are dropped whatever their case', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/test/card',
          headers: {
            Authorization: 'Bearer a',
            'Proxy-Authorization': 'Basic b',
            Cookie: 'c=d',
            Accept: 'application/json',
          },
          cookies: { c: 'd' },
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'GET',
        url: 'https://app.telemetry.test/test/card',
        headers: { Accept: 'application/json' },
      });
    });

    test('a proxy route is recognised whatever its case', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'POST',
          url: 'https://app.telemetry.test/_Request-Forward?a=b',
          headers: { authorization: 'Bearer a', accept: '*/*' },
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'POST',
        url: 'https://app.telemetry.test/_Request-Forward',
      });
    });

    test('a token query parameter is masked on an ordinary route', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/_download-realm?realm=r&token=session-jwt',
          query_string: 'realm=r&token=session-jwt',
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'GET',
        url: 'https://app.telemetry.test/_download-realm?realm=r&token=REDACTED',
        query_string: 'realm=r&token=REDACTED',
      });
    });

    test('an OAuth access token in a form-encoded body is masked, and no other body is changed', function (assert) {
      let form = 'note=kept&access_token=body-token-marker';
      for (let [contentType, data] of [
        ['application/x-www-form-urlencoded', form],
        ['Application/X-WWW-Form-Urlencoded ; charset=utf-8', form],
        [undefined, { note: 'kept', access_token: 'body-token-marker' }],
      ] as const) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url: 'https://app.telemetry.test/my-realm/card',
            ...(contentType
              ? { headers: { 'content-type': contentType } }
              : {}),
            data,
          },
        });
        let recorded = JSON.stringify(event);
        assert.false(
          recorded.includes('body-token-marker'),
          `no token in ${contentType ?? 'recorded fields'}`,
        );
        assert.true(recorded.includes('note'), 'the rest stays');
      }
      for (let [contentType, data] of [
        ['application/json', '{"access_token":"kept-json","note":"a b"}'],
        ['text/plain', 'a note & more&access_token=kept-text'],
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url: 'https://app.telemetry.test/_search',
            headers: { 'content-type': contentType },
            data,
          },
        });
        assert.strictEqual(
          (event.request as { data?: unknown }).data,
          data,
          `a ${contentType} body is left exactly as recorded`,
        );
      }
    });

    test("an event masks the app page's login token", function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/?operatorModeState=kept&loginToken=handed-over',
          query_string: 'operatorModeState=kept&loginToken=handed-over',
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'GET',
        url: 'https://app.telemetry.test/?operatorModeState=kept&loginToken=REDACTED',
        query_string: 'operatorModeState=kept&loginToken=REDACTED',
      });
    });

    test("a breadcrumb loses a proxy route's query string", function (assert) {
      let line =
        '<-- POST */* https://app.telemetry.test/_request-forward/?caller=marker [job: 1]';
      let event = scrubRequestTelemetry({
        breadcrumbs: [
          {
            message: line,
            data: { arguments: [line], logger: 'console' },
          },
          { message: 'GET https://app.telemetry.test/test/card?filter=kept' },
        ],
      });
      let scrubbed =
        '<-- POST */* https://app.telemetry.test/_request-forward/ [job: 1]';
      assert.deepEqual(event.breadcrumbs, [
        {
          message: scrubbed,
          data: { arguments: [scrubbed], logger: 'console' },
        },
        { message: 'GET https://app.telemetry.test/test/card?filter=kept' },
      ]);
    });

    test('a key route keeps only its method and path, whatever its case and however deep', function (assert) {
      for (let url of [
        'https://app.telemetry.test/_user-keys',
        'https://app.telemetry.test/_user-keys/',
        'https://app.telemetry.test/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11',
        'https://app.telemetry.test/_USER-KEYS/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11',
        'https://app.telemetry.test/_key-write-tickets',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url: `${url}?a=b`,
            headers: {
              host: 'app.telemetry.test',
              'x-other': 'kept elsewhere',
            },
            data: '{"data":{"attributes":{"value":"sk-value-marker"}},"meta":{"ticket":"ticket-marker"}}',
            query_string: 'a=b',
          },
        });
        assert.deepEqual(
          event.request as unknown,
          { method: 'POST', url },
          `${url} keeps only its method and path`,
        );
      }
    });

    test("the OAuth provider's routes keep only their method and path", function (assert) {
      for (let url of [
        'https://app.telemetry.test/_oauth-provider/token',
        'https://app.telemetry.test/_oauth-provider/auth',
        'https://app.telemetry.test/_OAUTH-PROVIDER/token',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url: `${url}?code=code-marker&code_verifier=verifier-marker`,
            headers: { host: 'app.telemetry.test' },
            data: 'grant_type=refresh_token&refresh_token=refresh-marker',
            query_string: 'code=code-marker&code_verifier=verifier-marker',
          },
        });
        assert.deepEqual(
          event.request as unknown,
          { method: 'POST', url },
          `${url} keeps only its method and path`,
        );
      }
    });

    test('a path that only starts with a key route keeps its context', function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'GET',
          url: 'https://app.telemetry.test/_user-keys-status',
          query_string: 'a=b',
        },
      });
      assert.deepEqual(event.request as unknown, {
        method: 'GET',
        url: 'https://app.telemetry.test/_user-keys-status',
        query_string: 'a=b',
      });
    });

    test("a breadcrumb loses a key route's query string", function (assert) {
      let event = scrubRequestTelemetry({
        breadcrumbs: [
          {
            message:
              '<-- GET */* https://app.telemetry.test/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11?ticket=ticket-marker',
          },
          {
            message:
              '<-- POST */* https://app.telemetry.test/_KEY-WRITE-TICKETS?value=value-marker [job: 1]',
          },
        ],
      });
      assert.deepEqual(
        event.breadcrumbs?.map((breadcrumb) => breadcrumb.message),
        [
          '<-- GET */* https://app.telemetry.test/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11',
          '<-- POST */* https://app.telemetry.test/_KEY-WRITE-TICKETS [job: 1]',
        ],
      );
    });

    test("a transaction for a key route keeps only the origin and path of its spans' URLs", function (assert) {
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: {
              'http.host': 'app.telemetry.test',
              'http.url':
                'https://app.telemetry.test/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11?ticket=ticket-marker',
              'http.target':
                '/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11?ticket=ticket-marker',
              'http.query': 'ticket=ticket-marker',
            },
          },
        },
        spans: [
          {
            data: {
              'http.url':
                'https://app.telemetry.test/_KEY-WRITE-TICKETS?value=value-marker',
            },
          },
        ],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.host': 'app.telemetry.test',
        'http.url':
          'https://app.telemetry.test/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11',
        'http.target': '/_user-keys/3f0e8f4a-8d6b-4c55-9b6f-0d7e0c3f9a11',
      });
      assert.deepEqual(event.spans[0].data as unknown, {
        'http.url': 'https://app.telemetry.test/_KEY-WRITE-TICKETS',
      });
    });

    test("a transaction for an OAuth provider route keeps no address of the caller's in its spans", function (assert) {
      let addresses = {
        'http.client_ip': '203.0.113.7',
        'client.address': '203.0.113.7',
        'net.peer.ip': '198.51.100.9',
        'net.sock.peer.addr': '198.51.100.9',
        'network.peer.address': '198.51.100.9',
      };
      let event = scrubRequestTelemetry({
        type: 'transaction',
        transaction: 'POST /_oauth-provider/token',
        contexts: {
          trace: {
            data: {
              'sentry.op': 'http.server',
              'http.method': 'POST',
              'http.host': 'app.telemetry.test',
              'http.url': 'https://app.telemetry.test/_oauth-provider/token',
              'http.status_code': 200,
              ...addresses,
            },
          },
        },
        spans: [{ data: { 'sentry.op': 'db', ...addresses } }],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'sentry.op': 'http.server',
        'http.method': 'POST',
        'http.host': 'app.telemetry.test',
        'http.url': 'https://app.telemetry.test/_oauth-provider/token',
        'http.status_code': 200,
      });
      assert.deepEqual(event.spans[0].data as unknown, { 'sentry.op': 'db' });
    });

    test('an OAuth route drops the address headers whatever its case, and keeps the rest of its request context', function (assert) {
      for (let path of [
        '/mcp',
        '/MCP/',
        '/.well-known/oauth-authorization-server',
        '/.well-known/OAuth-Protected-Resource/mcp',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            method: 'POST',
            url: `https://app.telemetry.test${path}?cursor=kept`,
            headers: {
              'X-Forwarded-For': '203.0.113.7',
              Forwarded: 'for=203.0.113.7',
              'cf-connecting-ip': '203.0.113.7',
              'x-boxel-client-ip': '203.0.113.7',
              'user-agent': 'agent-kept',
            },
          },
        });
        assert.deepEqual(
          event.request as unknown,
          {
            method: 'POST',
            url: `https://app.telemetry.test${path}?cursor=kept`,
            headers: { 'user-agent': 'agent-kept' },
          },
          path,
        );
      }
    });

    test('a route that only starts with an OAuth route keeps the address headers', function (assert) {
      for (let path of [
        '/mcp-tools',
        '/.well-known/oauth-other',
        '/test/card',
      ]) {
        let event = scrubRequestTelemetry({
          request: {
            url: `https://app.telemetry.test${path}`,
            headers: { 'x-forwarded-for': '203.0.113.7' },
          },
        });
        assert.deepEqual(
          event.request?.headers,
          { 'x-forwarded-for': '203.0.113.7' },
          path,
        );
      }
    });

    test("a transaction for an OAuth route keeps no address in its spans, and keeps its URLs' query", function (assert) {
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: {
              'http.url': 'https://app.telemetry.test/mcp?session=kept',
              'http.target': '/mcp?session=kept',
              'http.client_ip': '203.0.113.7',
              'net.peer.ip': '198.51.100.9',
            },
          },
        },
        spans: [{ data: { 'sentry.op': 'db', 'net.peer.ip': '198.51.100.9' } }],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.url': 'https://app.telemetry.test/mcp?session=kept',
        'http.target': '/mcp?session=kept',
      });
      assert.deepEqual(event.spans[0].data as unknown, { 'sentry.op': 'db' });
    });

    test("a breadcrumb of a request to an OAuth route has the address headers' values masked", function (assert) {
      let headerLine = JSON.stringify({
        host: 'app.telemetry.test',
        'x-forwarded-for': '203.0.113.7, 198.51.100.9',
        'x-real-ip': ['198.51.100.9'],
        'x-boxel-client-ip': '203.0.113.7',
        'user-agent': 'agent-kept',
      });
      let event = scrubRequestTelemetry({
        request: { url: 'https://app.telemetry.test/mcp' },
        breadcrumbs: [
          { message: headerLine, data: { arguments: [headerLine] } },
        ],
      });
      let expected = JSON.stringify({
        host: 'app.telemetry.test',
        'x-forwarded-for': 'REDACTED',
        'x-real-ip': 'REDACTED',
        'x-boxel-client-ip': 'REDACTED',
        'user-agent': 'agent-kept',
      });
      assert.deepEqual(event.breadcrumbs, [
        { message: expected, data: { arguments: [expected] } },
      ]);
    });

    test('an event with no request context masks the address headers after a request log line that names an OAuth route', function (assert) {
      let headerLine = JSON.stringify({
        'x-forwarded-for': '203.0.113.7',
        'user-agent': 'agent-kept',
      });
      let masked = JSON.stringify({
        'x-forwarded-for': 'REDACTED',
        'user-agent': 'agent-kept',
      });
      let event = scrubRequestTelemetry({
        breadcrumbs: [
          {
            message:
              '--> GET */* https://app.telemetry.test/test/card: 200 dur=2ms',
          },
          { message: headerLine },
          {
            message:
              '--> POST application/json, text/event-stream https://app.telemetry.test/mcp: 200 dur=3ms',
          },
          { message: headerLine },
        ],
      });
      assert.deepEqual(
        event.breadcrumbs?.map((crumb) => crumb.message),
        [
          '--> GET */* https://app.telemetry.test/test/card: 200 dur=2ms',
          headerLine,
          '--> POST application/json, text/event-stream https://app.telemetry.test/mcp: 200 dur=3ms',
          masked,
        ],
      );
    });

    test("the request log line names the request's own URL, not one the caller put in its Accept header or query string", function (assert) {
      let headerLine = JSON.stringify({ 'x-forwarded-for': '203.0.113.7' });
      let masked = JSON.stringify({ 'x-forwarded-for': 'REDACTED' });
      for (let [line, expected] of [
        [
          '--> POST https://elsewhere.telemetry.test/y https://app.telemetry.test/mcp: 200 dur=1ms',
          masked,
        ],
        [
          '<-- POST https://elsewhere.telemetry.test/y https://app.telemetry.test:4201/mcp [job: 12.3] corr=abc-1',
          masked,
        ],
        [
          '--> GET https://elsewhere.telemetry.test/y https://app.telemetry.test/_oauth-provider/auth: 302 corr=abc-1 dur=1ms',
          masked,
        ],
        [
          '--> GET */* https://app.telemetry.test/test/card?next=https://app.telemetry.test/mcp: 200 dur=1ms',
          headerLine,
        ],
      ]) {
        let event = scrubRequestTelemetry({
          breadcrumbs: [{ message: line }, { message: headerLine }],
        });
        assert.strictEqual(event.breadcrumbs?.[1]?.message, expected, line);
      }
    });

    test("a transaction for a proxy route keeps only the origin and path of its spans' URLs", function (assert) {
      let event = scrubRequestTelemetry({
        type: 'transaction',
        transaction: 'POST /_request-forward',
        contexts: {
          trace: {
            data: {
              'sentry.op': 'http.server',
              'http.method': 'POST',
              'http.host': 'app.telemetry.test',
              'http.url':
                'https://app.telemetry.test/_request-forward?caller=marker#part',
              'http.target': '/_request-forward?caller=marker#part',
              'http.query': 'caller=marker',
              'http.fragment': 'part',
              url: 'https://app.telemetry.test/_request-forward',
              'http.status_code': 200,
            },
          },
        },
        spans: [
          {
            data: {
              'sentry.op': 'http.client',
              'url.full': 'https://vendor.telemetry.test/v1?key=marker',
              'url.query': '?key=marker',
            },
          },
        ],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'sentry.op': 'http.server',
        'http.method': 'POST',
        'http.host': 'app.telemetry.test',
        'http.url': 'https://app.telemetry.test/_request-forward',
        'http.target': '/_request-forward',
        url: 'https://app.telemetry.test/_request-forward',
        'http.status_code': 200,
      });
      assert.deepEqual(event.spans[0].data as unknown, {
        'sentry.op': 'http.client',
        'url.full': 'https://vendor.telemetry.test/v1',
      });
      assert.strictEqual(event.transaction, 'POST /_request-forward');
    });

    test("a transaction for the secure origin keeps only the origin and path of its spans' URLs", function (assert) {
      registerSecureOriginHost('secure.telemetry.test');
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: {
              'http.host': 'secure.telemetry.test:443',
              'http.url': 'https://secure.telemetry.test/login?next=marker',
              'http.target': '/login?next=marker',
              'http.query': 'next=marker',
            },
          },
        },
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.host': 'secure.telemetry.test:443',
        'http.url': 'https://secure.telemetry.test/login',
        'http.target': '/login',
      });
    });

    test('a transaction for an ordinary route masks a token query parameter in its spans', function (assert) {
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: {
              'http.url':
                'https://app.telemetry.test/_download-realm?realm=r&token=session-jwt',
              'http.target': '/_download-realm?realm=r&token=session-jwt#top',
              'http.query': 'realm=r&token=session-jwt',
              'http.fragment': 'top',
            },
          },
        },
        spans: [
          {
            data: {
              'url.full':
                'https://other.telemetry.test/capture?token=capture-token',
              'url.query': '?token=capture-token&size=1',
            },
          },
          { description: 'a span with no data' },
        ],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.url':
          'https://app.telemetry.test/_download-realm?realm=r&token=REDACTED',
        'http.target': '/_download-realm?realm=r&token=REDACTED#top',
        'http.query': 'realm=r&token=REDACTED',
        'http.fragment': 'top',
      });
      assert.deepEqual(event.spans as unknown, [
        {
          data: {
            'url.full': 'https://other.telemetry.test/capture?token=REDACTED',
            'url.query': '?token=REDACTED&size=1',
          },
        },
        { description: 'a span with no data' },
      ]);
    });

    test("a child span whose own URL is a proxy route keeps only that URL's origin and path", function (assert) {
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: { 'http.url': 'https://app.telemetry.test/test/card?a=b' },
          },
        },
        spans: [
          {
            data: {
              'http.url':
                'https://app.telemetry.test/_openrouter/chat/completions?caller=marker',
              'http.query': 'caller=marker',
            },
          },
        ],
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.url': 'https://app.telemetry.test/test/card?a=b',
      });
      assert.deepEqual(event.spans[0].data as unknown, {
        'http.url': 'https://app.telemetry.test/_openrouter/chat/completions',
      });
    });

    test("a span attribute outside the URL attributes loses a proxy route's query string", function (assert) {
      let event = scrubRequestTelemetry({
        contexts: {
          trace: {
            data: {
              'http.url': 'https://app.telemetry.test/test/card',
              'custom.line':
                'POST https://app.telemetry.test/_request-forward?caller=marker',
            },
          },
        },
      });
      assert.deepEqual(event.contexts.trace.data as unknown, {
        'http.url': 'https://app.telemetry.test/test/card',
        'custom.line': 'POST https://app.telemetry.test/_request-forward',
      });
    });

    test("an outgoing request's breadcrumb masks a token in its URL attributes", function (assert) {
      let event = scrubRequestTelemetry({
        breadcrumbs: [
          {
            data: {
              url: 'https://other.telemetry.test/capture',
              'http.method': 'GET',
              'http.query': '?token=capture-token&size=1',
              status_code: 200,
            },
          },
        ],
      });
      assert.deepEqual(event.breadcrumbs[0].data as unknown, {
        url: 'https://other.telemetry.test/capture',
        'http.method': 'GET',
        'http.query': '?token=REDACTED&size=1',
        status_code: 200,
      });
    });

    test("an outgoing request's breadcrumb during a proxy route request keeps no query string", function (assert) {
      let event = scrubRequestTelemetry({
        request: {
          method: 'POST',
          url: 'https://app.telemetry.test/_request-forward',
        },
        breadcrumbs: [
          {
            data: {
              url: 'https://other.telemetry.test/lookup',
              'http.query': '?id=caller-marker',
              'http.fragment': 'part',
            },
          },
        ],
      });
      assert.deepEqual(event.breadcrumbs[0].data as unknown, {
        url: 'https://other.telemetry.test/lookup',
      });
    });

    test('an event with no request is left alone', function (assert) {
      let event: { message: string; request?: undefined } = {
        message: 'no request',
      };
      assert.deepEqual(scrubRequestTelemetry(event), { message: 'no request' });
    });
  });
});
