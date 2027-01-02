import type { NotificationEvent } from '@cardstack/runtime-common/notifications';

// The realm server's stream of what changes in the user's notifications
// (`realm-server/realm-procedures/procedures/notifications.ts`), kept open for
// as long as the tab wants it.

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;
// The realm server says something this often. A stream silent for three times
// that is dead, though the connection may not know it.
const SILENT_AFTER_MS = 45_000;

export interface NotificationStreamEvents {
  /** The realm server is telling this tab from now on: read the list. */
  ready(): void;
  /** Changes may have been missed: read the list again. */
  missed(): void;
  changed(event: NotificationEvent): void;
  /** It can't be reached. It is tried again, and `ready` says when it can. */
  lost(): void;
  /** This realm server keeps no notifications, so it isn't tried again. */
  notServed(): void;
}

interface Options {
  connect(signal: AbortSignal): Promise<Response>;
  on: NotificationStreamEvents;
  signal: AbortSignal;
}

/** Follows the stream, opening it again whenever it ends, until aborted. */
export async function followNotifications({
  connect,
  on,
  signal,
}: Options): Promise<void> {
  let wait = FIRST_WAIT_MS;
  while (!signal.aborted) {
    try {
      let response = await connect(signal);
      if (signal.aborted) {
        return;
      }
      if (response.status === 404) {
        on.notServed();
        return;
      }
      if (!response.ok || !response.body) {
        throw new Error(`the realm server answered ${response.status}`);
      }
      for await (let { name, data } of eventsOf(response.body, signal)) {
        switch (name) {
          case 'ready':
            wait = FIRST_WAIT_MS;
            on.ready();
            break;
          case 'missed':
            on.missed();
            break;
          case 'changed':
            on.changed(JSON.parse(data) as NotificationEvent);
            break;
        }
      }
    } catch (e) {
      if (signal.aborted) {
        return;
      }
      console.warn(`The notification stream broke off: ${e}`);
      on.lost();
    }
    // The realm server ends each stream after a while, too. A random share of
    // the wait keeps tabs from all coming back together.
    await pause(wait * (0.5 + Math.random() / 2), signal);
    wait = Math.min(wait * 2, LONGEST_WAIT_MS);
  }
}

async function* eventsOf(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ name: string; data: string }> {
  let reader = body.getReader();
  let decoder = new TextDecoder();
  let buffer = '';
  let silence: ReturnType<typeof setTimeout> | undefined;
  let stop = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', stop, { once: true });
  try {
    for (;;) {
      let isSilent = false;
      silence = setTimeout(() => {
        isSilent = true;
        stop();
      }, SILENT_AFTER_MS);
      let { done, value } = await reader.read();
      clearTimeout(silence);
      if (isSilent) {
        throw new Error('it went silent');
      }
      if (done) {
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let blocks = buffer.split('\n\n');
      buffer = blocks.pop()!;
      for (let block of blocks) {
        let field = (name: string) =>
          block
            .split('\n')
            .find((line) => line.startsWith(`${name}: `))
            ?.slice(name.length + 2);
        let name = field('event');
        if (name && !signal.aborted) {
          yield { name, data: field('data') ?? '' };
        }
      }
    }
  } finally {
    clearTimeout(silence);
    signal.removeEventListener('abort', stop);
    stop();
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    let timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
