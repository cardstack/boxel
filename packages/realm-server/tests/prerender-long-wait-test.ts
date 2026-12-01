import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  CHROME_NO_SANDBOX_ARGS,
  chromeSandboxEnabled,
} from '@cardstack/runtime-common/chrome-sandbox';
import {
  describeWaitFailure,
  waitForFunctionUntil,
} from '../prerender/utils.ts';
import {
  BROWSER_PROTOCOL_TIMEOUT_MS,
  MAX_COMMAND_TIMEOUT_MS,
} from '../prerender/prerender-constants.ts';
import {
  dispatcherForRequestTimeout,
  FETCH_DEFAULT_HEADERS_TIMEOUT_MS,
} from '../prerender/command-request-dispatcher.ts';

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
        ...(chromeSandboxEnabled()
          ? {}
          : { args: [...CHROME_NO_SANDBOX_ARGS] }),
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

  test('only a request that can outlast fetch’s default timeouts gets the long-request dispatcher', function (assert) {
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
  });
});
