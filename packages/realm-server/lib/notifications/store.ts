import crypto from 'node:crypto';
import {
  param,
  query,
  type DBAdapter,
  type Expression,
  type Querier,
} from '@cardstack/runtime-common';
import {
  applyEntry,
  applyReceipt,
  notificationAt,
  type NotificationAppendInput,
  type NotificationChanges,
  type NotificationEntry,
  type NotificationReceipt,
  type NotificationState,
  type NotificationThread,
} from '@cardstack/runtime-common/notifications';

// Users' notifications in Postgres, which every realm server shares: what the
// app is shown, and what still has to be written to each user's notifications
// realm, the lasting record (`realm-files.ts`).
//
// Every change is one line added to a thread's log. The line, the state it
// leaves and the word to the other servers commit together.

export const NOTIFICATION_CHANGED_CHANNEL = 'notification_changed';

const DAY_MS = 24 * 60 * 60 * 1000;
// Resolved threads that never needed the user are deleted after this long.
const KEEP_RESOLVED_UPDATES_MS = 30 * DAY_MS;

/** What one server tells the others. */
export interface NotificationChanged {
  id: string;
  user: string;
  entry?: Pick<NotificationEntry, 'seq' | 'kind' | 'alertReason'>;
}

export class NotificationNotFoundError extends Error {
  constructor() {
    super('no such notification');
    this.name = 'NotificationNotFoundError';
  }
}

/** An approval ends when it is decided, not by being put away. */
export class NotificationUndecidedError extends Error {
  constructor() {
    super('this waits for a decision; it can be snoozed, not resolved');
    this.name = 'NotificationUndecidedError';
  }
}

// A receipt before the thread it joins has numbered and dated it.
type Unnumbered<T> = T extends unknown ? Omit<T, 'rev' | 'at'> : never;
type NewReceipt = Unnumbered<NotificationReceipt>;

export class NotificationStore {
  private readonly dbAdapter: DBAdapter;
  private readonly clock: () => number;

  constructor(
    dbAdapter: DBAdapter,
    /** Pinned in tests (ADR 023). */
    { clock = Date.now }: { clock?: () => number } = {},
  ) {
    this.dbAdapter = dbAdapter;
    this.clock = clock;
  }

  /**
   * Adds an entry to the user's thread, starting the thread if there is none.
   * Answers undefined when the entry's `dedupeKey` was already recorded: then
   * nothing is stored and nothing is sent.
   */
  async append(
    userId: string,
    {
      threadKey,
      dedupeKey,
      eventKind,
      label,
      alertReason,
      ...changes
    }: NotificationAppendInput,
  ): Promise<NotificationThread | undefined> {
    return await this.dbAdapter.withTransaction(async (tx) => {
      // Two first entries of one thread would each start it.
      await tx([
        'SELECT pg_advisory_xact_lock(hashtextextended(',
        param(`notification|${userId}|${threadKey}`),
        ', 0))',
      ]);
      let [row] = await tx([
        'SELECT state FROM notification_threads WHERE user_id =',
        param(userId),
        'AND thread_key =',
        param(threadKey),
        'AND NOT is_removed FOR UPDATE',
      ]);
      let state = row?.state as unknown as NotificationState | undefined;
      if (state && dedupeKey) {
        let [seen] = await tx([
          'SELECT 1 AS seen FROM notification_log WHERE thread_id =',
          param(state.id),
          '::uuid AND dedupe_key =',
          param(dedupeKey),
        ]);
        if (seen) {
          return undefined;
        }
      }
      let entry: NotificationEntry = {
        rev: (state?.rev ?? 0) + 1,
        seq: (state?.lastSeq ?? 0) + 1,
        at: this.clock(),
        threadKey,
        kind: eventKind,
        label,
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(alertReason ? { alertReason } : {}),
        changes: changes satisfies NotificationChanges,
      };
      let next = applyEntry(state?.id ?? crypto.randomUUID(), state, entry);
      return await this.save(tx, userId, next, entry);
    });
  }

  /** Every thread of the user's, newest first. */
  async list(userId: string): Promise<NotificationThread[]> {
    await this.removeOldUpdates(userId);
    let rows = await query(this.dbAdapter, [
      'SELECT state FROM notification_threads WHERE user_id =',
      param(userId),
      `AND NOT is_removed ORDER BY (state->>'lastEventAt')::bigint DESC, id`,
    ]);
    return rows.map((row) => this.shown(row));
  }

  async get(
    userId: string,
    id: string,
  ): Promise<{ thread: NotificationThread; entries: NotificationEntry[] }> {
    let [row] = await query(this.dbAdapter, this.threadQuery(userId, id));
    if (!row) {
      throw new NotificationNotFoundError();
    }
    let lines = await this.log(id);
    return {
      thread: this.shown(row),
      entries: lines.filter((line) => 'changes' in line),
    };
  }

  /** The threads whose key starts with `prefix`: one user's, or everyone's. */
  async withKeyPrefix(
    prefix: string,
    userId?: string,
  ): Promise<{ userId: string; thread: NotificationThread }[]> {
    let rows = await query(this.dbAdapter, [
      'SELECT user_id, state FROM notification_threads WHERE thread_key LIKE',
      param(`${prefix.replace(/[\\%_]/g, '\\$&')}%`),
      'AND NOT is_removed',
      ...(userId === undefined ? [] : ['AND user_id =', param(userId)]),
    ]);
    return rows.map((row) => ({
      userId: String(row.user_id),
      thread: this.shown(row),
    }));
  }

  /** Marks it read up to `seq`. An older mark that arrives late does nothing. */
  async markRead(
    userId: string,
    id: string,
    seq?: number,
  ): Promise<NotificationThread> {
    return await this.act(userId, id, (state) => {
      let upTo = Math.min(seq ?? state.lastSeq, state.lastSeq);
      return upTo > state.readSeq ||
        (upTo === state.readSeq && state.markedUnread)
        ? { action: 'read', seq: upTo }
        : undefined;
    });
  }

  async markUnread(userId: string, id: string): Promise<NotificationThread> {
    return await this.act(userId, id, () => ({ action: 'unread' }));
  }

  async snooze(
    userId: string,
    id: string,
    until: number,
  ): Promise<NotificationThread> {
    return await this.act(userId, id, () => ({ action: 'snooze', until }));
  }

  async wake(userId: string, id: string): Promise<NotificationThread> {
    return await this.act(userId, id, () => ({ action: 'wake' }));
  }

  async resolve(userId: string, id: string): Promise<NotificationThread> {
    return await this.settle(userId, id, 'resolve');
  }

  /** Puts it away without saying whether it was dealt with, or mattered. */
  async dismiss(userId: string, id: string): Promise<NotificationThread> {
    return await this.settle(userId, id, 'dismiss');
  }

  private async settle(
    userId: string,
    id: string,
    action: 'resolve' | 'dismiss',
  ): Promise<NotificationThread> {
    return await this.act(userId, id, (state) => {
      let { status } = notificationAt(state, this.clock());
      if (status === 'resolved') {
        return undefined;
      }
      if (state.kind === 'approval' && status === 'needs-attention') {
        throw new NotificationUndecidedError();
      }
      return { action };
    });
  }

  /**
   * Dismisses many at once, each only while its last entry is still the one the
   * user was shown. An approval that waits for a decision can't be put away,
   * so it is snoozed until `until`. Answers the threads it changed.
   */
  async clear(
    userId: string,
    shown: { id: string; seq: number }[],
    until: number,
  ): Promise<NotificationThread[]> {
    let seqs = new Map(shown.map(({ id, seq }) => [id, seq]));
    return await this.actOnMany(userId, [...seqs.keys()], (state) => {
      let { status } = notificationAt(state, this.clock());
      if (status === 'resolved' || state.lastSeq !== seqs.get(state.id)) {
        return undefined;
      }
      return state.kind === 'approval' && status === 'needs-attention'
        ? { action: 'snooze', until }
        : { action: 'dismiss' };
    });
  }

  /** Puts back what the user settled or cleared, unless it changed since. */
  async restore(userId: string, ids: string[]): Promise<NotificationThread[]> {
    return await this.actOnMany(userId, ids, (state) => {
      if (state.before) {
        return { action: 'undo' };
      }
      return state.snoozedUntil !== null && state.status !== 'resolved'
        ? { action: 'wake' }
        : undefined;
    });
  }

  /** A thread's log, in order. */
  async log(id: string): Promise<(NotificationEntry | NotificationReceipt)[]> {
    let rows = await query(this.dbAdapter, [
      'SELECT line FROM notification_log WHERE thread_id =',
      param(id),
      '::uuid ORDER BY rev',
    ]);
    return rows.map(
      (row) => row.line as unknown as NotificationEntry | NotificationReceipt,
    );
  }

  /** One thread for whoever is following it; undefined once it is gone. */
  async find(
    userId: string,
    id: string,
  ): Promise<NotificationThread | undefined> {
    let [row] = await query(this.dbAdapter, this.threadQuery(userId, id));
    return row && this.shown(row);
  }

  private shown(row: Record<string, unknown>): NotificationThread {
    return notificationAt(row.state as NotificationState, this.clock());
  }

  private threadQuery(userId: string, id: string): Expression {
    return [
      'SELECT state FROM notification_threads WHERE user_id =',
      param(userId),
      'AND id::text =',
      param(id),
      'AND NOT is_removed',
    ];
  }

  // Adds what the user did to one thread, or nothing when `decide` answers
  // undefined, and answers the thread as it then is.
  private async act(
    userId: string,
    id: string,
    decide: (state: NotificationState) => NewReceipt | undefined,
  ): Promise<NotificationThread> {
    return await this.dbAdapter.withTransaction(async (tx) => {
      let [row] = await tx([...this.threadQuery(userId, id), 'FOR UPDATE']);
      if (!row) {
        throw new NotificationNotFoundError();
      }
      return (await this.receive(tx, userId, row, decide)) ?? this.shown(row);
    });
  }

  private async actOnMany(
    userId: string,
    ids: string[],
    decide: (state: NotificationState) => NewReceipt | undefined,
  ): Promise<NotificationThread[]> {
    return await this.dbAdapter.withTransaction(async (tx) => {
      // In one order, so two of these can't each hold what the other wants.
      let rows = await tx([
        'SELECT state FROM notification_threads WHERE user_id =',
        param(userId),
        'AND NOT is_removed AND id::text IN (SELECT jsonb_array_elements_text(',
        param(JSON.stringify(ids)),
        '::jsonb)) ORDER BY id FOR UPDATE',
      ]);
      let changed: NotificationThread[] = [];
      for (let row of rows) {
        let thread = await this.receive(tx, userId, row, decide);
        if (thread) {
          changed.push(thread);
        }
      }
      return changed;
    });
  }

  private async receive(
    tx: Querier,
    userId: string,
    row: Record<string, unknown>,
    decide: (state: NotificationState) => NewReceipt | undefined,
  ): Promise<NotificationThread | undefined> {
    let state = row.state as NotificationState;
    let action = decide(state);
    if (!action) {
      return undefined;
    }
    let receipt = {
      rev: state.rev + 1,
      at: this.clock(),
      ...action,
    } as NotificationReceipt;
    return await this.save(tx, userId, applyReceipt(state, receipt), receipt);
  }

  private async save(
    tx: Querier,
    userId: string,
    state: NotificationState,
    line: NotificationEntry | NotificationReceipt,
  ): Promise<NotificationThread> {
    await tx([
      'INSERT INTO notification_threads (id, user_id, thread_key, state, rev, unwritten_since) VALUES (',
      param(state.id),
      '::uuid,',
      param(userId),
      ',',
      param(state.threadKey),
      ',',
      param(JSON.stringify(state)),
      '::jsonb,',
      param(state.rev),
      ', to_timestamp(',
      param(this.clock() / 1000),
      ')) ON CONFLICT (id) DO UPDATE SET state = excluded.state, rev = excluded.rev, unwritten_since = LEAST(notification_threads.unwritten_since, excluded.unwritten_since)',
    ]);
    await tx([
      'INSERT INTO notification_log (thread_id, rev, line, dedupe_key) VALUES (',
      param(state.id),
      '::uuid,',
      param(line.rev),
      ',',
      param(JSON.stringify(line)),
      '::jsonb,',
      param(('dedupeKey' in line && line.dedupeKey) || null),
      ')',
    ]);
    let changed: NotificationChanged = {
      id: state.id,
      user: userId,
      ...('changes' in line
        ? {
            entry: {
              seq: line.seq,
              kind: line.kind,
              ...(line.alertReason ? { alertReason: line.alertReason } : {}),
            },
          }
        : {}),
    };
    await tx([
      'SELECT pg_notify(',
      param(NOTIFICATION_CHANGED_CHANNEL),
      ',',
      param(JSON.stringify(changed)),
      ')',
    ]);
    return notificationAt(state, this.clock());
  }

  // Marked rather than deleted, so their files go too. Left behind, they would
  // come back with the next rebuild.
  private async removeOldUpdates(userId: string): Promise<void> {
    await query(this.dbAdapter, [
      'UPDATE notification_threads SET is_removed = true, unwritten_since = LEAST(unwritten_since, to_timestamp(',
      param(this.clock() / 1000),
      ')) WHERE user_id =',
      param(userId),
      // One whose time ran out has no `resolvedAt` in its state.
      `AND NOT is_removed AND state->>'neededUser' = 'false'
       AND LEAST((state->>'resolvedAt')::bigint, (state->>'expiresAt')::bigint) <`,
      param(this.clock() - KEEP_RESOLVED_UPDATES_MS),
    ]);
  }
}
