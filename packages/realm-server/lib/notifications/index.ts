import type { PgAdapter } from '@cardstack/postgres';
import { logger, type Realm } from '@cardstack/runtime-common';
import type {
  NotificationAppendInput,
  NotificationEntry,
  NotificationThread,
} from '@cardstack/runtime-common/notifications';
import { setKeyApprovalNoticeFollower } from '../automation-key-approval-notices.ts';
import { setKeyLimitFollower } from '../key-limits.ts';
import { readNotificationDemo } from './demo.ts';
import { NotificationFeed, type NotificationListener } from './feed.ts';
import { KeyApprovalNotifications } from './key-approvals.ts';
import {
  noteKeyLimitCrossing,
  noteKeyLimitsChanged,
  noteKeyRemoved,
} from './key-limits.ts';
import { NotificationFiles } from './realm-files.ts';
import { NotificationStore } from './store.ts';

export type { NotificationListener } from './feed.ts';
export {
  NotificationNotFoundError,
  NotificationUndecidedError,
} from './store.ts';

const log = logger('realm-server:notifications');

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
  /** Whether it sends made-up ones when asked (`demo.ts`). */
  readonly sendsDemos: boolean;
  private readonly feed: NotificationFeed;
  private readonly keyApprovals: KeyApprovalNotifications;
  // What senders told of, one at a time: a key's warning before its limit.
  private noting: Promise<void> = Promise.resolve();
  // Whose realm was checked for threads that Postgres has lost.
  private readonly checked = new Set<string>();

  constructor({
    dbAdapter,
    clock,
    env,
    ...where
  }: {
    dbAdapter: PgAdapter;
    realmsRootPath: string;
    serverURL: URL;
    realmFor: (url: URL) => Promise<Realm | undefined>;
    /** Pinned in tests (ADR 023). */
    clock?: () => number;
    env?: Record<string, string | undefined>;
  }) {
    this.sendsDemos = readNotificationDemo(where.serverURL, env);
    this.store = new NotificationStore(dbAdapter, { clock });
    this.files = new NotificationFiles({
      ...where,
      dbAdapter,
      clock,
      store: this.store,
    });
    this.keyApprovals = new KeyApprovalNotifications(dbAdapter, this.store);
    this.feed = new NotificationFeed({
      dbAdapter,
      find: (user, id) => this.store.find(user, id),
      onChange: this.files.changed,
    });
  }

  async start(): Promise<void> {
    await this.feed.start();
    this.files.start();
    setKeyApprovalNoticeFollower((user) => void this.keyApprovals.follow(user));
    setKeyLimitFollower({
      crossed: (crossing) =>
        this.note(() => noteKeyLimitCrossing(this.store, crossing)),
      changed: (change) =>
        this.note(() => noteKeyLimitsChanged(this.store, change)),
      removed: (subject) =>
        this.note(() => noteKeyRemoved(this.store, subject)),
    });
  }

  private note(work: () => Promise<void>): void {
    this.noting = this.noting.then(work).catch((error) => {
      log.warn(`could not add a key limit to a user's notifications: ${error}`);
    });
  }

  /** Settles once what senders told of so far is stored. */
  async settled(): Promise<void> {
    await this.noting;
  }

  async close(): Promise<void> {
    setKeyLimitFollower(undefined);
    setKeyApprovalNoticeFollower(undefined);
    this.keyApprovals.close();
    await this.noting;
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
   * Every thread of the user's, newest first, with what began to wait for them
   * before this server was up. Postgres may have lost some, so the realm is asked
   * for them the first time, and whenever there are none.
   */
  async list(userId: string): Promise<NotificationThread[]> {
    if (
      !this.checked.has(userId) ||
      (await this.store.list(userId)).length === 0
    ) {
      await this.files.rebuild(userId);
      this.checked.add(userId);
    }
    await this.keyApprovals.follow(userId);
    return await this.store.list(userId);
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
