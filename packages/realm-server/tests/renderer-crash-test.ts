import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { EventEmitter } from 'node:events';
import type { Page } from 'puppeteer';
import {
  isTransientRenderError,
  type RenderError,
} from '@cardstack/runtime-common';
import { watchRendererCrash } from '../prerender/renderer-crash.ts';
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

  test('a render that finishes leaves no crash waiter behind', async function (assert) {
    let page = fakeTab();
    watchRendererCrash(page);
    let value = await withTimeout(page, cardId, async () => 'rendered', 30_000);
    assert.strictEqual(value, 'rendered');
    // The tab's renderer exiting afterwards must not touch the settled render.
    page.emit('error', new Error('Page crashed!'));
    assert.strictEqual(page.listenerCount('error'), 1, 'only the pool watcher');
  });
});
