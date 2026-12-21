import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  describeWaitFailure,
  waitForFunctionUntil,
} from '../prerender/utils.ts';
import {
  BROWSER_PROTOCOL_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
} from '../prerender/prerender-constants.ts';
import http from 'http';
import type { AddressInfo } from 'net';
import { Agent } from 'undici';
import {
  dispatcherForRequestTimeout,
  FETCH_DEFAULT_HEADERS_TIMEOUT_MS,
  LONG_REQUEST_AGENT_OPTIONS,
} from '../prerender/command-request-dispatcher.ts';
import { GUARDED_AGENT_TIMEOUTS } from '../lib/outbound/client.ts';

// A command's tab is waited on for as long as its caller allows: for an
// automation run, its time limit. These run against a browser whose protocol
// timeout is shrunk to two seconds, standing in for the deployed one, so a
// wait of a few seconds plays the part of a run of several minutes.
const PROTOCOL_TIMEOUT_MS = 2_000;

module(basename(import.meta.filename), function () {
  module('against Chrome', function (hooks) {
    let browser: Browser | undefined;

    hooks.before(async function () {
      browser = await puppeteer.launch({
        headless: true,
        protocolTimeout: PROTOCOL_TIMEOUT_MS,
        // The sandbox stays on except on a GitHub Actions runner. The runner's
        // Ubuntu kernel blocks unprivileged user namespaces
        // (`kernel.apparmor_restrict_unprivileged_userns`), and no AppArmor
        // profile there grants Chrome `userns`, so Chrome's namespace sandbox
        // dies at startup with "credentials.cc: Permission denied". The page
        // this test loads is blank; no realm content renders in it.
        ...(process.env.GITHUB_ACTIONS === 'true'
          ? { args: ['--no-sandbox'] }
          : {}),
      });
    });

    hooks.after(async function () {
      await browser?.close();
    });

    async function pageAnsweringAfter(ms: number) {
      let page = await browser!.newPage();
      await page.evaluate((delay) => {
        setTimeout(() => ((globalThis as any).answered = 'yes'), delay);
      }, ms);
      return page;
    }

    test('a single wait cannot outlast the protocol timeout', async function (assert) {
      let page = await pageAnsweringAfter(PROTOCOL_TIMEOUT_MS * 2);
      try {
        await page.waitForFunction(
          () => (globalThis as any).answered === 'yes',
          { timeout: PROTOCOL_TIMEOUT_MS * 4 },
        );
        assert.ok(false, 'the wait should have failed');
      } catch (err: any) {
        assert.strictEqual(err.message, 'Waiting failed');
        assert.strictEqual(err.cause?.name, 'ProtocolError');
      } finally {
        await page.close();
      }
    });

    test('waitForFunctionUntil waits past the protocol timeout for the answer', async function (assert) {
      let page = await pageAnsweringAfter(PROTOCOL_TIMEOUT_MS * 2);
      try {
        let handle = await waitForFunctionUntil(
          page,
          () => (globalThis as any).answered,
          {
            timeoutMs: PROTOCOL_TIMEOUT_MS * 4,
            sliceMs: PROTOCOL_TIMEOUT_MS / 2,
          },
        );
        assert.strictEqual(await handle.jsonValue(), 'yes');
        await handle.dispose();
      } finally {
        await page.close();
      }
    });

    test('waitForFunctionUntil ends in a TimeoutError at its own timeout', async function (assert) {
      let page = await pageAnsweringAfter(PROTOCOL_TIMEOUT_MS * 10);
      let started = Date.now();
      try {
        await waitForFunctionUntil(
          page,
          () => (globalThis as any).answered === 'yes',
          {
            timeoutMs: PROTOCOL_TIMEOUT_MS * 1.5,
            sliceMs: PROTOCOL_TIMEOUT_MS / 2,
          },
        );
        assert.ok(false, 'the wait should have timed out');
      } catch (err: any) {
        let elapsed = Date.now() - started;
        assert.strictEqual(err.name, 'TimeoutError');
        assert.true(
          elapsed >= PROTOCOL_TIMEOUT_MS * 1.5,
          `not before its own timeout (${elapsed} ms)`,
        );
        assert.true(
          elapsed < PROTOCOL_TIMEOUT_MS * 3,
          `soon after its own timeout (${elapsed} ms)`,
        );
      } finally {
        await page.close();
      }
    });

    test('waitForFunctionUntil ends at an abort that landed before it started', async function (assert) {
      let page = await pageAnsweringAfter(PROTOCOL_TIMEOUT_MS * 10);
      let controller = new AbortController();
      controller.abort('caller went away');
      let started = Date.now();
      try {
        await waitForFunctionUntil(
          page,
          () => (globalThis as any).answered === 'yes',
          {
            timeoutMs: PROTOCOL_TIMEOUT_MS * 3,
            sliceMs: PROTOCOL_TIMEOUT_MS / 2,
            signal: controller.signal,
          },
        );
        assert.ok(false, 'the wait should have ended at the abort');
      } catch (err) {
        assert.strictEqual(err, 'caller went away', "the signal's reason");
        assert.true(
          Date.now() - started < PROTOCOL_TIMEOUT_MS / 2,
          'without waiting a slice',
        );
      } finally {
        await page.close();
      }
    });

    test('waitForFunctionUntil ends at an abort whose reason is a TimeoutError', async function (assert) {
      let page = await pageAnsweringAfter(PROTOCOL_TIMEOUT_MS * 10);
      let started = Date.now();
      try {
        await waitForFunctionUntil(
          page,
          () => (globalThis as any).answered === 'yes',
          {
            timeoutMs: PROTOCOL_TIMEOUT_MS * 3,
            sliceMs: PROTOCOL_TIMEOUT_MS / 2,
            signal: AbortSignal.timeout(PROTOCOL_TIMEOUT_MS / 4),
          },
        );
        assert.ok(false, 'the wait should have ended at the abort');
      } catch (err: any) {
        assert.strictEqual(err?.name, 'TimeoutError');
        assert.true(
          Date.now() - started < PROTOCOL_TIMEOUT_MS,
          `at the abort, not its own timeout (${Date.now() - started} ms)`,
        );
      } finally {
        await page.close();
      }
    });
  });

  test('a failed wait names what failed it', function (assert) {
    let cause = new Error(
      "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting in launch/connect calls for a higher timeout if needed.",
    );
    cause.name = 'ProtocolError';
    let described = describeWaitFailure(
      new Error('Waiting failed', { cause }),
    ) as Error;
    assert.strictEqual(
      described.message,
      `Waiting failed: ProtocolError: ${cause.message} (the browser's DevTools protocol timeout is ${BROWSER_PROTOCOL_TIMEOUT_MS} ms)`,
    );
    assert.strictEqual(described.cause, cause);

    let timeout = new Error('Waiting failed: 1000ms exceeded');
    timeout.name = 'TimeoutError';
    assert.strictEqual(
      describeWaitFailure(timeout),
      timeout,
      "a wait's own timeout is passed through",
    );
  });

  test('only a request that can outlast fetch’s default header timeout gets the long-request dispatcher', function (assert) {
    assert.strictEqual(
      dispatcherForRequestTimeout(FETCH_DEFAULT_HEADERS_TIMEOUT_MS),
      undefined,
    );
    let longest = MAX_COMMAND_TIMEOUT_MS + 60_000;
    let dispatcher = dispatcherForRequestTimeout(longest);
    assert.ok(dispatcher, 'the longest command request gets one');
    assert.strictEqual(
      dispatcherForRequestTimeout(FETCH_DEFAULT_HEADERS_TIMEOUT_MS + 1),
      dispatcher,
      'every such request shares it',
    );
    assert.deepEqual(
      { ...LONG_REQUEST_AGENT_OPTIONS },
      { headersTimeout: 0 },
      'its header timeout is off, and its body keeps the default timeout',
    );
  });

  test('a long-request agent still fails a body that stalls after its headers', async function (assert) {
    // The agent's options with the body timeout shrunk, so a stall shows in
    // a second rather than five minutes.
    let agent = new Agent({ ...LONG_REQUEST_AGENT_OPTIONS, bodyTimeout: 500 });
    let server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"partial":');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      let { port } = server.address() as AddressInfo;
      let response = await fetch(`http://127.0.0.1:${port}/`, {
        dispatcher: agent,
      } as RequestInit);
      try {
        await response.text();
        assert.ok(false, 'the stalled body should have failed');
      } catch (err: any) {
        let code = err?.cause?.code ?? err?.code;
        assert.strictEqual(code, 'UND_ERR_BODY_TIMEOUT');
      }
    } finally {
      server.closeAllConnections();
      server.close();
      await agent.close();
    }
  });

  test("the outbound client's agent leaves the exchange to its total timeout", function (assert) {
    assert.deepEqual(
      { ...GUARDED_AGENT_TIMEOUTS },
      {
        headersTimeout: 0,
        bodyTimeout: 0,
      },
    );
  });
});
