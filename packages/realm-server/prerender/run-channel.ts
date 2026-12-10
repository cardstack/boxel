import { logger } from '@cardstack/runtime-common';
import { RUN_CHANNEL_GLOBAL } from '@cardstack/runtime-common/command-request-storage';
import type { JSHandle, Page } from 'puppeteer';

const log = logger('prerenderer');

// The host's run channel in each tab, held as a handle to the host's own
// object (ADR 025 §1.4). The host offers it as a global while it boots; the
// pool takes it and deletes the global once the tab reaches the standby
// route, before the tab loads any card module. Page code a run loads can
// write the page and its storage, and never sees the channel, so an
// automation run's request goes in through it, and how the run's script
// ended comes out through it.
//
// A call through a handle runs in the page, as a call to the host's object
// with plain values: it reads none of the page's globals.

const channels = new WeakMap<Page, JSHandle>();

// Takes the tab's run channel from the global the host offered it under,
// and removes the global. A host that offers none leaves the tab without a
// channel, and the tab runs no automation.
export async function takeRunChannel(page: Page): Promise<void> {
  if (typeof page.evaluateHandle !== 'function') {
    return;
  }
  try {
    let handle: JSHandle = await page.evaluateHandle((name: string) => {
      let global = globalThis as unknown as Record<string, unknown>;
      let channel = global[name];
      delete global[name];
      return channel ?? null;
    }, RUN_CHANNEL_GLOBAL);
    if (
      (await handle.evaluate((channel: unknown) => channel === null)) === true
    ) {
      await handle.dispose();
      log.warn("the tab's host offered no run channel; it runs no automation");
      return;
    }
    channels.set(page, handle);
  } catch (e) {
    log.warn("couldn't take the tab's run channel; it runs no automation", e);
  }
}

export function hasRunChannel(page: Page): boolean {
  return channels.has(page);
}

// Hands the host the run's request. False when the tab has no channel, or
// the call failed, in which case the host has no request to run.
export async function deliverRunRequest(
  page: Page,
  requestId: string,
  nonce: string,
  request: unknown,
): Promise<boolean> {
  let channel = channels.get(page);
  if (!channel) {
    return false;
  }
  try {
    await channel.evaluate(
      (host, id, runNonce, runRequest) =>
        (
          host as unknown as {
            deliver(id: string, nonce: string, request: unknown): void;
          }
        ).deliver(id, runNonce, runRequest),
      requestId,
      nonce,
      request,
    );
    return true;
  } catch (e) {
    log.warn("couldn't deliver the run's request through its tab's channel", e);
    dropRunChannel(page);
    return false;
  }
}

// A channel whose call failed points at a context the tab no longer has (page
// code reloaded it, or the page crashed), and no call through it will work
// again. Dropping it sends the tab's next run down the no-channel path, which
// retires the tab.
function dropRunChannel(page: Page) {
  let handle = channels.get(page);
  channels.delete(page);
  void handle?.dispose().catch(() => undefined);
}

// How the run delivered under `requestId` ended its script, as the host's
// automation tool reported it: `complete` or `waiting`, each with every
// write the run made staged, or null when the tool reported neither. Read
// once: the host forgets the report as it answers.
export async function readRunEnd(
  page: Page,
  requestId: string,
): Promise<'complete' | 'waiting' | null> {
  let channel = channels.get(page);
  if (!channel) {
    return null;
  }
  try {
    let end = await channel.evaluate(
      (host: unknown, id: string) =>
        (host as { ended(requestId: string): unknown }).ended(id),
      requestId,
    );
    return end === 'complete' || end === 'waiting' ? end : null;
  } catch (e) {
    log.warn("couldn't read how the run ended from its tab's channel", e);
    dropRunChannel(page);
    return null;
  }
}
