import type { PgAdapter } from '@cardstack/postgres';
import type { Realm } from '@cardstack/runtime-common';
import type {
  NotificationAppendInput,
  NotificationEntry,
  NotificationThread,
} from '@cardstack/runtime-common/notifications';
import { NotificationFeed, type NotificationListener } from './feed.ts';
import { NotificationFiles } from './realm-files.ts';
import { NotificationStore } from './store.ts';

export type { NotificationListener } from './feed.ts';
export {
  NotificationNotFoundError,
  NotificationUndecidedError,
} from './store.ts';

const ENABLED_VAR = 'NOTIFICATIONS_ENABLED';

/** Whether this server keeps notifications. Off unless it is set to `true`. */
export function readNotificationsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[ENABLED_VAR] === 'true';
}

/**
 * Users' notifications: the working copy in Postgres (`store.ts`), the lasting
 * record in each user's realm (`realm-files.ts`), and the word to their open
 * tabs (`feed.ts`).
 */
export class Notifications {
  readonly store: NotificationStore;
  readonly files: NotificationFiles;
  private readonly feed: NotificationFeed;

  constructor({
    dbAdapter,
    clock,
    ...where
  }: {
    dbAdapter: PgAdapter;
    realmsRootPath: string;
    serverURL: URL;
    realmFor: (url: URL) => Promise<Realm | undefined>;
    /** Pinned in tests (ADR 023). */
    clock?: () => number;
  }) {
    this.store = new NotificationStore(dbAdapter, { clock });
    this.files = new NotificationFiles({
      ...where,
      dbAdapter,
      clock,
      store: this.store,
    });
    this.feed = new NotificationFeed({
      dbAdapter,
      find: (user, id) => this.store.find(user, id),
      onChange: this.files.changed,
    });
  }

  async start(): Promise<void> {
    await this.feed.start();
    this.files.start();
  }

  async close(): Promise<void> {
    await this.feed.close();
    await this.files.close();
  }

  append(
    userId: string,
    input: NotificationAppendInput,
  ): Promise<NotificationThread | undefined> {
    return this.store.append(userId, input);
  }

  /**
   * Every thread of the user's, newest first. None at all may mean Postgres
   * lost them, so the realm is asked once.
   */
  async list(userId: string): Promise<NotificationThread[]> {
    let threads = await this.store.list(userId);
    return threads.length === 0 && (await this.files.rebuild(userId)) > 0
      ? await this.store.list(userId)
      : threads;
  }

  get(
    userId: string,
    id: string,
  ): Promise<{ thread: NotificationThread; entries: NotificationEntry[] }> {
    return this.store.get(userId, id);
  }

  follow(user: string, listener: NotificationListener): () => void {
    return this.feed.follow(user, listener);
  }
}
