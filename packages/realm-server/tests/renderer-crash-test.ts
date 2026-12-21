import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { EventEmitter } from 'node:events';
import type { Page } from 'puppeteer';
import {
  isTransientRenderError,
  type RenderError,
} from '@cardstack/runtime-common';
import { BrowserManager } from '../prerender/browser-manager.ts';
import {
  isRendererCrashed,
  pendingCrashWaiters,
  watchRendererCrash,
} from '../prerender/renderer-crash.ts';
import { withTimeout, isRenderError } from '../prerender/utils.ts';

const cardId = 'http://localhost:4201/test/stub-card';

// A tab as `withTimeout` sees it: it emits the page's events, and every page
// read on the timeout path is gated on `!page.isClosed()`.
function fakeTab(): Page & EventEmitter {
  let emitter = new EventEmitter();
  return Object.assign(emitter, {
    url: () => 'http://localhost:4200/render/stub-card/1/opts/html',
    isClosed: () => true,
  }) as unknown as Page & EventEmitter;
}

module(basename(import.meta.filename), function () {
  test('a render whose renderer exits fails at once as a transient, evicting error', async function (assert) {
    let page = fakeTab();
    watchRendererCrash(page);
    let start = Date.now();
    let render = withTimeout(
      page,
      cardId,
      () => new Promise<never>(() => {}),
      30_000,
    );
    setTimeout(() => page.emit('error', new Error('Page crashed!')), 20);
    let result = await render;
    assert.true(
      Date.now() - start < 10_000,
      'failed well before the render timeout',
    );
    assert.true(isRenderError(result), 'a render error');
    let error = result as RenderError;
    assert.strictEqual(error.error.title, 'Renderer crashed');
    assert.strictEqual(error.error.id, cardId);
    assert.true(error.error.rendererCrashed, 'carries the typed marker');
    assert.true(error.evict, 'retires the tab');
    assert.true(
      isTransientRenderError(error.error),
      'classified as the render failing to finish, not a verdict on the card',
    );
  });

  test('a render on a tab whose renderer already exited fails at once', async function (assert) {
    let page = fakeTab();
    watchRendererCrash(page);
    page.emit('error', new Error('Page crashed!'));
    let result = await withTimeout(
      page,
      cardId,
      () => new Promise<never>(() => {}),
      30_000,
    );
    assert.strictEqual((result as RenderError).error.title, 'Renderer crashed');
  });

  test('a render that settles leaves no crash waiter behind', async function (assert) {
    let page = fakeTab();
    watchRendererCrash(page);
    let value = await withTimeout(page, cardId, async () => 'rendered', 30_000);
    assert.strictEqual(value, 'rendered');
    assert.strictEqual(pendingCrashWaiters(page), 0, 'after a finished render');
    await withTimeout(page, cardId, () => new Promise<never>(() => {}), 20);
    assert.strictEqual(
      pendingCrashWaiters(page),
      0,
      'after a timed-out render',
    );
  });

  module('against Chrome', function (hooks) {
    let manager: BrowserManager;

    hooks.beforeEach(function () {
      manager = new BrowserManager();
    });

    hooks.afterEach(async function () {
      await manager.stop();
    });

    // The fake tabs above assume Puppeteer reports a crash as the page's
    // `error` event while a pending call is still waiting, rather than
    // rejecting that call first. This holds the assumption to real Chrome.
    test('a render whose renderer crashes mid-render fails at once', async function (assert) {
      let browser = await manager.getBrowser();
      let context = await browser.createBrowserContext();
      let page = await context.newPage();
      watchRendererCrash(page);
      await page.goto('about:blank');
      let start = Date.now();
      let render = withTimeout(
        page,
        cardId,
        () => page.evaluate(() => new Promise<never>(() => {})),
        30_000,
      );
      let session = await page.createCDPSession();
      // The crash takes the session down with the renderer, so the command
      // never gets an answer.
      void session.send('Page.crash').catch(() => undefined);
      let result = await render;
      assert.true(
        Date.now() - start < 10_000,
        'failed well before the render timeout',
      );
      assert.strictEqual(
        (result as RenderError).error?.title,
        'Renderer crashed',
        'a crashed-renderer error, not a thrown visit failure',
      );
      assert.true(isRendererCrashed(page), 'the crash is remembered');
      let other = await (await browser.createBrowserContext()).newPage();
      assert.strictEqual(
        await other.evaluate(() => 1 + 1),
        2,
        'the browser and other tabs carry on',
      );
    });

    // The restart probe has to reach Chrome itself: Puppeteer caches
    // `browser.version()` after the launch asks for it, and a cached answer
    // would call a hung browser responsive.
    test('the restart probe notices a browser that has stopped answering', async function (assert) {
      await manager.getBrowser();
      assert.true(await manager.answersWithin(5000), 'a running browser');
      let pid = manager.browserPid();
      assert.ok(pid, 'the browser this test launched');
      process.kill(pid!, 'SIGSTOP');
      try {
        assert.false(
          await manager.answersWithin(500),
          'a browser whose process is stopped',
        );
      } finally {
        process.kill(pid!, 'SIGCONT');
      }
    });
  });
});
