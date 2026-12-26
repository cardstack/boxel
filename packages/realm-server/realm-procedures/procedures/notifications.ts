// The signed-in user's own notifications, as procedures: the work of
// `/_live/notifications` and what is under it, whose codecs are in
// `handlers/handle-notifications.ts`. Every read and change is limited to the
// caller's threads: another user's is answered as one that isn't there. No
// procedure starts a thread. Only the realm server's own code does.

import { defineProcedure } from '@cardstack/runtime-common/realm-procedures/contract';
import type { Refusal } from '@cardstack/runtime-common/realm-procedures/refusal';
import type { UserRequester } from '@cardstack/runtime-common/realm-procedures/requester';
import type {
  NotificationEntry,
  NotificationEvent,
  NotificationThread,
} from '@cardstack/runtime-common/notifications';
import type { AnswerSink } from '../../lib/answer-sink.ts';
import {
  NotificationNotFoundError,
  NotificationUndecidedError,
  type Notifications,
} from '../../lib/notifications/index.ts';
import {
  DEMO_SAMPLES,
  isDemoSample,
  sendDemo,
} from '../../lib/notifications/demo.ts';
import type { ServerDescriptor, ServerProcedure } from '../procedure.ts';
import { conflict, invalidInput, notFound } from '../work-refusals.ts';

const MAX_SNOOZE_MS = 365 * 24 * 60 * 60 * 1000;
/** The most threads one clear or restore takes. */
export const MAX_AT_ONCE = 1000;

// Says the stream is alive, to the proxies between it and the tab.
const KEEPALIVE_MS = 15_000;
// A tab connects again after this long, which checks its session again.
const FOLLOW_FOR_MS = 30 * 60_000;
// A tab this far behind is cut off, and reads the list again.
const STALLED_AFTER_MS = 10_000;

interface Host {
  notifications?: Notifications;
}

const posture = { callers: 'user', ownSessionOnly: true } as const;

const reads = <N extends string>(name: N) =>
  ({
    name,
    level: 'read',
    target: 'caller',
    posture,
  }) as const satisfies ServerDescriptor<'user'>;
const writes = <N extends string>(name: N) =>
  ({
    name,
    level: 'write',
    target: 'caller',
    posture,
  }) as const satisfies ServerDescriptor<'user'>;

const isSnoozeTime = (until: unknown): until is number =>
  Number.isSafeInteger(until) &&
  (until as number) > Date.now() &&
  (until as number) <= Date.now() + MAX_SNOOZE_MS;

// The routes are there only when the notifications are.
function of({ notifications }: Host): Notifications {
  if (!notifications) {
    throw new Error('notifications are off on this server');
  }
  return notifications;
}

async function orRefuse<T>(
  requester: UserRequester,
  work: () => Promise<T>,
): Promise<T | Refusal> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof NotificationNotFoundError) {
      return notFound(requester, error.message);
    }
    if (error instanceof NotificationUndecidedError) {
      return conflict(requester, error.message);
    }
    throw error;
  }
}

export const listNotifications: ServerProcedure<
  Record<string, never>,
  { threads: NotificationThread[] },
  'user',
  Host
> = defineProcedure(
  reads('listNotifications'),
  async (_input, { requester }, host) => ({
    threads: await of(host).list(requester.bearer),
  }),
);

export const showNotification: ServerProcedure<
  { id: string },
  { thread: NotificationThread; entries: NotificationEntry[] },
  'user',
  Host
> = defineProcedure(
  reads('showNotification'),
  async ({ id }, { requester }, host) =>
    orRefuse(requester, () => of(host).get(requester.bearer, id)),
);

export interface ChangeNotificationInput {
  id: string;
  action: string;
  // The last entry the user was shown, for `read`.
  seq?: unknown;
  // When it comes back, for `snooze`, in milliseconds.
  until?: unknown;
}

export const changeNotification: ServerProcedure<
  ChangeNotificationInput,
  { thread: NotificationThread },
  'user',
  Host
> = defineProcedure(
  writes('changeNotification'),
  async ({ id, action, seq, until }, { requester }, host) => {
    let { store } = of(host);
    let user = requester.bearer;
    let answer = (work: () => Promise<NotificationThread>) =>
      orRefuse(requester, async () => ({ thread: await work() }));
    switch (action) {
      case 'read':
        return seq !== undefined && !Number.isSafeInteger(seq)
          ? invalidInput(requester, '"seq" is a whole number')
          : answer(() => store.markRead(user, id, seq as number | undefined));
      case 'unread':
        return answer(() => store.markUnread(user, id));
      case 'snooze':
        return isSnoozeTime(until)
          ? answer(() => store.snooze(user, id, until))
          : invalidInput(
              requester,
              '"until" is a time within the next year, in milliseconds',
            );
      case 'wake':
        return answer(() => store.wake(user, id));
      case 'resolve':
        return answer(() => store.resolve(user, id));
      case 'dismiss':
        return answer(() => store.dismiss(user, id));
      default:
        return notFound(requester, 'no such action');
    }
  },
);

const isListOf = <T>(
  value: unknown,
  isOne: (one: any) => boolean,
): value is T[] =>
  Array.isArray(value) && value.length <= MAX_AT_ONCE && value.every(isOne);

/**
 * Puts away each thread that is still as the user saw it (`seq`, its last
 * entry then). An approval is snoozed until `until` instead. Answers the
 * threads it changed.
 */
export const clearNotifications: ServerProcedure<
  { threads?: unknown; until?: unknown },
  { threads: NotificationThread[] },
  'user',
  Host
> = defineProcedure(
  writes('clearNotifications'),
  async ({ threads, until }, { requester }, host) =>
    isListOf<{ id: string; seq: number }>(
      threads,
      (one) => typeof one?.id === 'string' && Number.isSafeInteger(one?.seq),
    ) && isSnoozeTime(until)
      ? {
          threads: await of(host).store.clear(requester.bearer, threads, until),
        }
      : invalidInput(
          requester,
          `"threads" lists at most ${MAX_AT_ONCE} of { id, seq }, and "until" is a time within the next year`,
        ),
);

/** Puts back what the user settled or cleared, unless it changed since. */
export const restoreNotifications: ServerProcedure<
  { ids?: unknown },
  { threads: NotificationThread[] },
  'user',
  Host
> = defineProcedure(
  writes('restoreNotifications'),
  async ({ ids }, { requester }, host) =>
    isListOf<string>(ids, (one) => typeof one === 'string')
      ? { threads: await of(host).store.restore(requester.bearer, ids) }
      : invalidInput(
          requester,
          `"ids" lists at most ${MAX_AT_ONCE} notifications`,
        ),
);

/**
 * Sends the caller made-up notifications of their own. Its route is there only
 * on a local server that was started with the setting
 * (`lib/notifications/demo.ts`).
 */
export const sendDemoNotifications: ServerProcedure<
  { sample?: unknown },
  { threads: NotificationThread[] },
  'user',
  Host
> = defineProcedure(
  writes('sendDemoNotifications'),
  async ({ sample }, { requester }, host) =>
    isDemoSample(sample)
      ? {
          threads: await sendDemo(
            of(host).store,
            requester.bearer,
            sample,
            Date.now(),
          ),
        }
      : invalidInput(
          requester,
          `"sample" is one of ${DEMO_SAMPLES.join(', ')}`,
        ),
);

/**
 * Tells a tab what changes, for as long as it stays. It says `ready` once it
 * is listening: a tab that then reads the list has missed nothing. `missed`
 * asks it to read the list again.
 */
export const followNotifications: ServerProcedure<
  { sink: AnswerSink },
  undefined,
  'user',
  Host
> = defineProcedure(
  reads('followNotifications'),
  async ({ sink }, { requester }, host) => {
    sink.head(200, '', {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      // Has a proxy pass each event on as it comes.
      'x-accel-buffering': 'no',
    });
    await new Promise<void>((done) => {
      let send = (text: string) =>
        void sink.write(text, STALLED_AFTER_MS).then((outcome) => {
          if (outcome === 'stalled') {
            sink.reset(new Error('the tab stopped reading its notifications'));
            stop();
          }
        });
      let tell = (name: string, data: object) =>
        send(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      let unfollow = of(host).follow(requester.bearer, {
        changed: (event: NotificationEvent) => tell('changed', event),
        missed: () => tell('missed', {}),
        ended: () => stop(),
      });
      let alive = setInterval(() => send(': alive\n\n'), KEEPALIVE_MS);
      let end = setTimeout(() => stop(), FOLLOW_FOR_MS);
      let stop = () => {
        clearInterval(alive);
        clearTimeout(end);
        sink.gone.removeEventListener('abort', stop);
        unfollow();
        done();
      };
      if (sink.gone.aborted) {
        stop();
        return;
      }
      sink.gone.addEventListener('abort', stop, { once: true });
      tell('ready', {});
    });
    return undefined;
  },
);
