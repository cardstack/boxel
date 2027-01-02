import type {
  NotificationAppendInput,
  NotificationThread,
} from '@cardstack/runtime-common/notifications';
import type { NotificationStore } from './store.ts';

// Made-up notifications for the Notification Lab
// (`experiments-realm/notification-lab.gts`), sent the way a real one is: into
// the store, and from there to the user's realm and open tabs. For local
// development only.

const ENABLED_VAR = 'NOTIFICATION_DEMO';

/**
 * Whether this server sends made-up notifications on request. Only when it is
 * asked to, and only when it is served on this machine: a deployed server that
 * is started with the setting all the same doesn't.
 */
export function readNotificationDemo(
  serverURL: URL,
  env: Record<string, string | undefined> = process.env,
): boolean {
  let { hostname } = serverURL;
  let isLocal =
    ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ||
    hostname.endsWith('.localhost');
  return env[ENABLED_VAR] === 'true' && isLocal;
}

const PREFIX = 'demo:';
const MINUTE = 60_000;

type Sample = Omit<NotificationAppendInput, 'threadKey'>;

const stopped: Sample = {
  kind: 'key-notice',
  source: 'Newsletter key',
  title: 'Newsletter key is over budget',
  detail: '50 of 50 calls used today. Calls are paused until the count resets.',
  eventKind: 'error',
  label: 'Over budget',
  status: 'needs-attention',
  priority: 'urgent',
  action: 'adjust-key-limit',
};

const nearLimit: Sample = {
  kind: 'key-notice',
  source: 'Weather key',
  title: 'Weather key is near its limit',
  detail: '41 of 50 calls used today. Calls pause at 50.',
  eventKind: 'alert',
  alertReason: 'budget-warning',
  label: 'Close to its limit',
  status: 'needs-attention',
  // A thread keeps what an entry leaves out, and this one may have been urgent.
  priority: 'normal',
  action: 'adjust-key-limit',
};

// It names no automation, so its Review has no key to approve.
const approval: Sample = {
  kind: 'approval',
  source: 'Story digest',
  title: 'Story digest is waiting for your key',
  detail:
    'It would call api.example.com with it. Nothing runs until you decide.',
  eventKind: 'approval',
  label: 'Waiting for your key',
  status: 'needs-attention',
  action: 'review-key-use',
};

const update: Sample = {
  kind: 'system',
  source: 'Subscriber import',
  title: '215 rows became cards',
  detail: 'Every row of the file was read.',
  eventKind: 'done',
  label: 'Finished',
  status: 'active',
};

const long: Sample = {
  kind: 'system',
  source: 'Import',
  title:
    'The import of Quarterly subscriber feedback with comments, translations and attachments finished with 3 errors',
  detail:
    'Of 215 rows, 212 became cards. The other 3 name a country that is not in the list of countries: "Republic of Somewhere-with-a-long-name". Correct them in the file and import it again, or add the country to the list. Rows that became cards are not imported twice, so the file can be used as it is. Nothing else in the workspace was changed.',
  eventKind: 'error',
  label: 'Finished with errors',
  status: 'needs-attention',
};

/** The notifications each button of the lab asks for. */
export const DEMO_SAMPLES = [
  'urgent',
  'needs-you',
  'approval',
  'update',
  'long',
  'several',
  'flood',
  'worse',
  'settle',
  'twice',
  'expires',
  'clear',
] as const;
export type DemoSample = (typeof DEMO_SAMPLES)[number];

export const isDemoSample = (value: unknown): value is DemoSample =>
  DEMO_SAMPLES.includes(value as DemoSample);

/** Sends one of them to the user, and answers the threads it changed. */
export async function sendDemo(
  store: NotificationStore,
  userId: string,
  sample: DemoSample,
  now: number,
): Promise<NotificationThread[]> {
  let send = async (key: string, input: Sample) => {
    let thread = await store.append(userId, {
      threadKey: `${PREFIX}${key}`,
      ...input,
    });
    return thread ? [thread] : [];
  };
  let open = async () =>
    (await store.list(userId)).filter(
      ({ threadKey, status }) =>
        threadKey.startsWith(PREFIX) && status !== 'resolved',
    );
  let end = async (threads: NotificationThread[], label: string) => {
    let ended: NotificationThread[] = [];
    for (let { threadKey } of threads) {
      ended.push(
        ...(await send(threadKey.slice(PREFIX.length), {
          eventKind: 'done',
          label,
          status: 'resolved',
          action: null,
        })),
      );
    }
    return ended;
  };

  switch (sample) {
    case 'urgent':
      return await send('urgent', stopped);
    case 'needs-you':
      return await send('key', nearLimit);
    case 'approval':
      return await send('approval', approval);
    case 'update':
      return await send('update', update);
    case 'long':
      return await send('long', long);
    case 'several':
      return [
        ...(await send('update', update)),
        ...(await send('key', nearLimit)),
        ...(await send('approval', approval)),
        ...(await send('urgent', stopped)),
      ];
    case 'flood': {
      let sent: NotificationThread[] = [];
      for (let i = 1; i <= 40; i++) {
        let [name, input] =
          i % 10 === 0
            ? ['urgent', stopped]
            : i % 3 === 0
              ? ['update', update]
              : ['key', nearLimit];
        sent.push(
          ...(await send(`flood:${i}`, {
            ...input,
            source: `Sample ${i}`,
            title: `Sample ${i}: ${name === 'update' ? 'import finished' : name === 'key' ? 'key near its limit' : 'key over budget'}`,
          })),
        );
      }
      return sent;
    }
    // The same key, later: its thread changes rather than a second one coming.
    case 'worse':
      return await send('key', {
        ...stopped,
        source: 'Weather key',
        title: 'Weather key is over budget',
      });
    case 'settle':
      return await end((await open()).slice(0, 1), 'It sorted itself out');
    // One event, told of twice, as a sender that retries does.
    case 'twice': {
      let once: Sample = { ...long, title: 'An import failed once' };
      once.dedupeKey = 'the-same-event';
      return [...(await send('twice', once)), ...(await send('twice', once))];
    }
    case 'expires':
      return await send('expires', {
        ...nearLimit,
        source: 'Map key',
        title: 'Map key is near its limit',
        detail: '18 of 20 calls used. The count starts over in a minute.',
        expiresAt: now + MINUTE,
      });
    case 'clear':
      return await end(await open(), 'Cleared by the Notification Lab');
  }
}
