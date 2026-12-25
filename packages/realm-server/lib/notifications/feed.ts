import { logger } from '@cardstack/runtime-common';
import type {
  NotificationEvent,
  NotificationThread,
} from '@cardstack/runtime-common/notifications';
import type { NotificationSubscription, PgAdapter } from '@cardstack/postgres';
import {
  NOTIFICATION_CHANGED_CHANNEL,
  type NotificationChanged,
} from './store.ts';

// Tells the tabs this server is connected to that their user's notifications
// changed, whichever server changed them. Nothing is kept: a tab that missed
// something reads the list again.

const log = logger('realm-server:notifications');

export interface NotificationListener {
  changed(event: NotificationEvent): void;
  /** Changes may have been missed, so the list has to be read again. */
  missed(): void;
  /** The server is stopping, and nothing more will come. */
  ended(): void;
}

export interface NotificationFeedDeps {
  dbAdapter: Pick<PgAdapter, 'subscribe'>;
  find: (user: string, id: string) => Promise<NotificationThread | undefined>;
  /** Told of every change, whether or not anyone here follows it. */
  onChange?: () => void;
}

export class NotificationFeed {
  private readonly deps: NotificationFeedDeps;
  private readonly listeners = new Map<string, Set<NotificationListener>>();
  private subscription: NotificationSubscription | undefined;
  // One at a time, so a tab hears of changes in the order they were made.
  private telling: Promise<void> = Promise.resolve();

  constructor(deps: NotificationFeedDeps) {
    this.deps = deps;
  }

  async start(): Promise<void> {
    this.subscription = await this.deps.dbAdapter.subscribe(
      NOTIFICATION_CHANGED_CHANNEL,
      ({ payload }) => {
        this.deps.onChange?.();
        this.telling = this.telling.then(() => this.tell(payload));
      },
      {
        onReconnect: this.tellAllToReadAgain,
      },
    );
    // Tabs can connect before this server hears of changes.
    this.tellAllToReadAgain();
  }

  private tellAllToReadAgain = (): void => {
    for (let listener of this.everyone()) {
      listener.missed();
    }
  };

  /** Follows a user's notifications until the function it answers is called. */
  follow(user: string, listener: NotificationListener): () => void {
    let all = this.listeners.get(user) ?? new Set();
    this.listeners.set(user, all.add(listener));
    return () => {
      all.delete(listener);
      if (all.size === 0 && this.listeners.get(user) === all) {
        this.listeners.delete(user);
      }
    };
  }

  async close(): Promise<void> {
    let listeners = this.everyone();
    this.listeners.clear();
    for (let listener of listeners) {
      listener.ended();
    }
    await this.subscription?.unsubscribe();
    await this.telling;
  }

  private everyone(): NotificationListener[] {
    return [...this.listeners.values()].flatMap((all) => [...all]);
  }

  private async tell(payload: string | undefined): Promise<void> {
    let user: string | undefined;
    try {
      let change = JSON.parse(payload ?? '') as NotificationChanged;
      user = change.user;
      if (!this.listeners.has(user)) {
        return;
      }
      let thread = await this.deps.find(user, change.id);
      if (!thread) {
        return;
      }
      for (let listener of this.listeners.get(user) ?? []) {
        listener.changed({
          thread,
          ...(change.entry ? { entry: change.entry } : {}),
        });
      }
    } catch (error) {
      log.warn(`could not tell tabs about a notification: ${error}`);
      for (let listener of (user && this.listeners.get(user)) || []) {
        listener.missed();
      }
    }
  }
}
