import type {
  KeyLimitCrossing,
  KeyLimitsChanged,
  LimitSubject,
} from '../key-limits.ts';
import type { NotificationStore } from './store.ts';

// Shows key limit notices as notifications. `key_limit_notices` stays the
// authority on them: each notice recorded there is also added to a thread
// here.
//
// One thread covers one key's budget for one day or month: the warning, the
// budget being used up, and the owner raising it.

const MAX_LABEL = 32;

function threadPrefix(subject: LimitSubject): string {
  return `key-limit:${subject.kind}:${subject.id}:`;
}

function shortName(label: string): string {
  return label.length > MAX_LABEL
    ? `${label.slice(0, MAX_LABEL - 1).trimEnd()}…`
    : label;
}

function calls(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'call' : 'calls'}`;
}

export async function noteKeyLimitCrossing(
  notifications: NotificationStore,
  crossing: KeyLimitCrossing,
): Promise<void> {
  let { subject, period, threshold, budget, used, resetsAt } = crossing;
  let name = shortName(crossing.label);
  let over = threshold === 'budget';
  let when = period === 'day' ? 'today' : 'this month';
  let count = `${used.toLocaleString('en-US')} of ${calls(budget)} used ${when}.`;
  let next = over
    ? 'Calls are paused.'
    : `Calls pause at ${budget.toLocaleString('en-US')}.`;

  for (let { recipient, noticeId } of crossing.told) {
    let owns = recipient === crossing.owner;
    await notifications.append(recipient, {
      threadKey: `${threadPrefix(subject)}${period}:${resetsAt}`,
      dedupeKey: `key-limit-notice:${noticeId}`,
      kind: 'key-notice',
      source: crossing.label,
      title: over ? `${name} is over budget` : `${name} is near its limit`,
      eventKind: 'alert',
      label: over ? 'Reached its limit' : 'Close to its limit',
      detail:
        over && !owns
          ? `${count} ${next} Only the key’s owner can raise it.`
          : `${count} ${next}`,
      // Someone who can't raise the limit is told, not asked.
      status: over || owns ? 'needs-attention' : 'active',
      priority: over ? 'urgent' : 'normal',
      ...(over || owns ? { alertReason: 'budget-warning' as const } : {}),
      ...(owns ? { action: 'adjust-key-limit' } : {}),
      expiresAt: resetsAt * 1000,
      data: { subject, realm: crossing.realmURL, period, budget, used },
    });
  }
}

// A budget its owner raised has made calls available again, so what the open
// threads say no longer holds. The same rule decides which notices the key
// page lists (`listLimitNotices`).
export async function noteKeyLimitsChanged(
  notifications: NotificationStore,
  { subject, limits }: KeyLimitsChanged,
): Promise<void> {
  for (let { userId, thread } of await notifications.withKeyPrefix(
    threadPrefix(subject),
  )) {
    let { period, budget } = thread.data as { period: string; budget: number };
    let inForce = period === 'day' ? limits.dailyBudget : limits.monthlyBudget;
    if (thread.status === 'resolved' || budget >= inForce) {
      continue;
    }
    await notifications.append(userId, {
      threadKey: thread.threadKey,
      title: `${shortName(thread.source ?? 'Your key')} has a higher limit`,
      eventKind: 'done',
      label: `Limit raised to ${calls(inForce)} a ${period}`,
      detail: `It now serves ${calls(inForce)} a ${period}.`,
      action: null,
      status: 'resolved',
    });
  }
}

// A key or share that is gone has no limit to raise.
export async function noteKeyRemoved(
  notifications: NotificationStore,
  subject: LimitSubject,
): Promise<void> {
  for (let { userId, thread } of await notifications.withKeyPrefix(
    threadPrefix(subject),
  )) {
    if (thread.status === 'resolved') {
      continue;
    }
    await notifications.append(userId, {
      threadKey: thread.threadKey,
      title: `${shortName(thread.source ?? 'Your key')} was removed`,
      eventKind: 'done',
      label: 'Removed',
      detail: 'Its limit no longer applies.',
      action: null,
      status: 'resolved',
    });
  }
}
