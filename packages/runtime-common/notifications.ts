// A user's notifications, as the realm server keeps them and the app shows
// them (docs/adr/draft-keep-notifications-as-cards.md).
//
// A notification is a thread: one piece of work, and everything that happened
// to it. It is worked out by replaying its log, one line at a time, so the
// realm server and a rebuild from the realm's files can't disagree. A line is
// an entry, which is something that happened, or a receipt, which is something
// the user did about it.

export const NOTIFICATIONS_PATH = '/_live/notifications';

export type NotificationKind =
  | 'automation'
  | 'approval'
  | 'mention'
  | 'key-notice'
  | 'system'
  | 'card-activity';
export type NotificationStatus = 'active' | 'needs-attention' | 'resolved';
export type NotificationPriority = 'low' | 'normal' | 'high' | 'urgent';
export type NotificationLevel = 'info' | 'needs-you' | 'urgent';
export type NotificationEntryKind =
  | 'step'
  | 'log'
  | 'alert'
  | 'approval'
  | 'mention'
  | 'done'
  | 'error';

/** What an entry may change about its thread. What it leaves out stays. */
export interface NotificationChanges {
  // What the thread is about, as a name: "Team writing key".
  source?: string;
  title?: string;
  detail?: string;
  kind?: NotificationKind;
  status?: NotificationStatus;
  priority?: NotificationPriority;
  targetCard?: string;
  // What the user can do besides opening it; null when there is no longer
  // anything.
  action?: string | null;
  // When what the thread says stops being true. It then reads as resolved.
  expiresAt?: number;
  // Facts the sender needs to find or close its thread again.
  data?: Record<string, unknown>;
}

export interface NotificationAppendInput extends NotificationChanges {
  threadKey: string;
  // The same key twice in one thread is recorded once.
  dedupeKey?: string;
  eventKind: NotificationEntryKind;
  label: string;
  // Lets an `alert` interrupt.
  alertReason?: 'budget-warning';
}

export interface NotificationEntry {
  // Counts every line of the thread, of either kind, so it orders them.
  rev: number;
  // Counts entries alone. Read marks are kept in these.
  seq: number;
  at: number;
  threadKey: string;
  kind: NotificationEntryKind;
  label: string;
  dedupeKey?: string;
  alertReason?: 'budget-warning';
  changes: NotificationChanges;
}

export type NotificationReceipt = { rev: number; at: number } & (
  | { action: 'read'; seq: number }
  | { action: 'snooze'; until: number }
  | { action: 'unread' | 'wake' | 'resolve' | 'dismiss' | 'undo' }
);

/** A thread as its log leaves it, whatever the time is. */
export interface NotificationState {
  id: string;
  threadKey: string;
  source: string | null;
  title: string;
  detail: string | null;
  kind: NotificationKind;
  status: NotificationStatus;
  priority: NotificationPriority;
  targetCard: string | null;
  action: string | null;
  expiresAt: number | null;
  data: Record<string, unknown>;
  lastSeq: number;
  readSeq: number;
  markedUnread: boolean;
  // Whether it ever needed the user, which is what keeps it for good.
  neededUser: boolean;
  snoozedUntil: number | null;
  createdAt: number;
  lastEventAt: number;
  resolvedAt: number | null;
  // How it ended.
  resolution: string | null;
  // What it was before the user settled it, so that can be taken back.
  before: Pick<
    NotificationState,
    'status' | 'lastEventAt' | 'readSeq' | 'markedUnread'
  > | null;
  rev: number;
}

/** A thread as the app is given it. */
export interface NotificationThread extends Omit<
  NotificationState,
  'markedUnread' | 'neededUser' | 'before'
> {
  level: NotificationLevel;
  unread: boolean;
  canUndo: boolean;
}

/** What the stream sends: the whole thread, and what was added, if anything. */
export interface NotificationEvent {
  thread: NotificationThread;
  // Absent when only the user's own marks changed.
  entry?: Pick<NotificationEntry, 'seq' | 'kind' | 'alertReason'>;
}

const LEVEL_RANK: Record<NotificationLevel, number> = {
  info: 0,
  'needs-you': 1,
  urgent: 2,
};

export function notificationLevel({
  status,
  priority,
}: Pick<NotificationState, 'status' | 'priority'>): NotificationLevel {
  if (status !== 'needs-attention') {
    return 'info';
  }
  return priority === 'urgent' ? 'urgent' : 'needs-you';
}

export function applyEntry(
  id: string,
  state: NotificationState | undefined,
  entry: NotificationEntry,
): NotificationState {
  let { changes } = entry;
  let status = changes.status ?? state?.status ?? 'active';
  let priority = changes.priority ?? state?.priority ?? 'normal';
  let level = notificationLevel({ status, priority });
  let before = state ? notificationLevel(state) : 'info';
  return {
    id,
    threadKey: entry.threadKey,
    source: changes.source ?? state?.source ?? null,
    title: changes.title ?? state?.title ?? entry.label,
    detail: changes.detail ?? state?.detail ?? null,
    kind: changes.kind ?? state?.kind ?? 'system',
    status,
    priority,
    targetCard: changes.targetCard ?? state?.targetCard ?? null,
    action:
      changes.action === undefined ? (state?.action ?? null) : changes.action,
    expiresAt: changes.expiresAt ?? state?.expiresAt ?? null,
    data: changes.data ?? state?.data ?? {},
    lastSeq: entry.seq,
    readSeq: state?.readSeq ?? 0,
    markedUnread: state?.markedUnread ?? false,
    neededUser: Boolean(state?.neededUser) || level !== 'info',
    // A snooze was for what the thread said then, not for something worse.
    snoozedUntil:
      LEVEL_RANK[level] > LEVEL_RANK[before]
        ? null
        : (state?.snoozedUntil ?? null),
    createdAt: state?.createdAt ?? entry.at,
    lastEventAt: entry.at,
    resolvedAt: status === 'resolved' ? entry.at : null,
    resolution: status === 'resolved' ? entry.label : null,
    before: null,
    rev: entry.rev,
  };
}

export function applyReceipt(
  state: NotificationState,
  receipt: NotificationReceipt,
): NotificationState {
  let next = { ...state, rev: receipt.rev };
  switch (receipt.action) {
    case 'read':
      // Only ever forward: a late, older mark changes nothing.
      return {
        ...next,
        readSeq: Math.max(state.readSeq, receipt.seq),
        markedUnread: receipt.seq < state.readSeq && state.markedUnread,
      };
    case 'unread':
      return { ...next, markedUnread: true };
    case 'snooze':
      return { ...next, snoozedUntil: receipt.until };
    case 'wake':
      return { ...next, snoozedUntil: null };
    case 'resolve':
    case 'dismiss':
      return {
        ...next,
        status: 'resolved',
        lastEventAt: receipt.at,
        // Their own doing isn't news to them.
        readSeq: state.lastSeq,
        markedUnread: false,
        resolvedAt: receipt.at,
        resolution:
          receipt.action === 'dismiss' ? 'Dismissed' : 'You resolved this',
        before: {
          status: state.status,
          lastEventAt: state.lastEventAt,
          readSeq: state.readSeq,
          markedUnread: state.markedUnread,
        },
      };
    case 'undo':
      return {
        ...next,
        ...state.before,
        resolvedAt: null,
        resolution: null,
        before: null,
      };
  }
}

/** A thread from the two logs kept of it, in whatever order they are given. */
export function replayNotification(
  id: string,
  entries: NotificationEntry[],
  receipts: NotificationReceipt[],
): NotificationState | undefined {
  let state: NotificationState | undefined;
  for (let line of [...entries, ...receipts].sort((a, b) => a.rev - b.rev)) {
    if ('changes' in line) {
      state = applyEntry(id, state, line);
    } else if (state) {
      state = applyReceipt(state, line);
    }
  }
  return state;
}

/** The thread at a time: one past its `expiresAt` reads as resolved. */
export function notificationAt(
  state: NotificationState,
  now: number,
): NotificationThread {
  let { markedUnread, neededUser: _, before, ...thread } = state;
  let expired =
    state.status !== 'resolved' &&
    state.expiresAt !== null &&
    state.expiresAt <= now;
  let status = expired ? 'resolved' : state.status;
  return {
    ...thread,
    status,
    level: notificationLevel({ status, priority: state.priority }),
    unread: state.lastSeq > state.readSeq || markedUnread,
    resolvedAt: expired ? state.expiresAt : state.resolvedAt,
    resolution: expired ? 'Its time ran out' : state.resolution,
    canUndo: !expired && state.status === 'resolved' && before !== null,
  };
}
