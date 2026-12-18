import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { createServer, request as httpRequest, type Server } from 'http';
import type { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import Koa from 'koa';
import { httpLogging } from '../middleware/index.ts';
import {
  logLinesDuring,
  withLogDefinition,
  type CapturedLogLine,
} from './helpers/log-capture.ts';

// The request log writes a closing line for every request, whether the
// response ends or its connection closes first.

const BODY = 'some text';

module(basename(import.meta.filename), function (hooks) {
  let server: Server | undefined;
  let ended: PassThrough | undefined;
  let release: (() => void) | undefined;

  hooks.afterEach(async function () {
    ended?.end();
    ended = undefined;
    release?.();
    release = undefined;
    if (server) {
      let closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    }
  });

  // Serves BODY with its Content-Length. With `endBody` false, the body
  // stream never ends, so the response can't finish and the client has every
  // declared byte before the server ends it.
  async function startServer(endBody: boolean): Promise<number> {
    let app = new Koa();
    app.use(httpLogging);
    app.use(async (ctxt) => {
      let body = new PassThrough();
      body.write(BODY);
      if (endBody) {
        body.end();
      } else {
        ended = body;
      }
      ctxt.status = 200;
      ctxt.type = 'text/plain';
      ctxt.length = Buffer.byteLength(BODY);
      ctxt.body = body;
    });
    server = createServer(app.callback());
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    return (server.address() as AddressInfo).port;
  }

  // Sends a GET and resolves with the body once every declared byte has
  // arrived. With `hangUp`, the client then closes its connection without
  // waiting for the response to end.
  function get(port: number, hangUp: boolean): Promise<string> {
    return new Promise((resolve, reject) => {
      let client = httpRequest({ port, path: '/file.txt' }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
          if (hangUp && text.length >= BODY.length) {
            client.destroy();
            resolve(text);
          }
        });
        response.on('end', () => resolve(text));
      });
      client.on('error', (error) => {
        if (!hangUp) {
          reject(error);
        }
      });
      client.end();
    });
  }

  async function closingLine(lines: CapturedLogLine[]): Promise<string> {
    let deadline = Date.now() + 5000;
    for (;;) {
      let line = lines.find((l) => l.message.startsWith('-->'));
      if (line) {
        return line.message;
      }
      if (Date.now() > deadline) {
        return '<no closing line>';
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  test('a response that ends gets a closing line with no mark', async function (assert) {
    let port = await startServer(true);
    let message = '';
    await withLogDefinition('realm:requests', 'info', () =>
      logLinesDuring(['realm:requests'], async (lines) => {
        assert.strictEqual(await get(port, false), BODY);
        message = await closingLine(lines);
      }),
    );
    assert.ok(
      /^--> GET .*\/file\.txt: 200 dur=\d+ms$/.test(message),
      `closing line: ${message}`,
    );
  });

  test('a connection that closes before the response ends gets a closing line marked aborted', async function (assert) {
    let port = await startServer(false);
    let message = '';
    await withLogDefinition('realm:requests', 'info', () =>
      logLinesDuring(['realm:requests'], async (lines) => {
        assert.strictEqual(await get(port, true), BODY);
        message = await closingLine(lines);
      }),
    );
    assert.ok(
      /^--> GET .*\/file\.txt: 200 dur=\d+ms aborted$/.test(message),
      `closing line: ${message}`,
    );
  });

  test('a connection that closes before the handler responds gets a closing line with no status', async function (assert) {
    let app = new Koa();
    app.use(httpLogging);
    let holding!: () => void;
    let held = new Promise<void>((resolve) => (holding = resolve));
    app.use(async (ctxt) => {
      await new Promise<void>((resolve) => {
        release = resolve;
        holding();
      });
      ctxt.status = 200;
      ctxt.body = BODY;
    });
    server = createServer(app.callback());
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    let { port } = server.address() as AddressInfo;

    let message = '';
    await withLogDefinition('realm:requests', 'info', () =>
      logLinesDuring(['realm:requests'], async (lines) => {
        let client = httpRequest({ port, path: '/slow' });
        client.on('error', () => {});
        client.end();
        await held;
        client.destroy();
        message = await closingLine(lines);
      }),
    );
    assert.ok(
      /^--> GET .*\/slow: 000 dur=\d+ms aborted$/.test(message),
      `closing line: ${message}`,
    );
  });
});
