import { registerDestructor } from '@ember/destroyable';
import type Owner from '@ember/owner';
import Service, { service } from '@ember/service';
import { tracked } from '@glimmer/tracking';

import { restartableTask } from 'ember-concurrency';

import { now as currentTime } from '@cardstack/runtime-common';
import {
  NOTIFICATIONS_PATH,
  type NotificationEntry,
  type NotificationEvent,
  type NotificationThread,
} from '@cardstack/runtime-common/notifications';

import ENV from '@cardstack/host/config/environment';

import { followNotifications } from '../lib/notification-stream';
import { pageURL } from '../lib/secure-sign-in';
import { secureWindowURL } from '../lib/secure-window';

import type DesktopNotificationsService from './desktop-notifications';
import type OperatorModeStateService from './operator-mode-state-service';
import type RealmServerService from './realm-server';
import type SecureWindowService from './secure-window';
import type SessionService from './session';
import type { SessionParticipant } from './session';

// How often times, snoozes and budgets that start over are looked at again.
const TICK_MS = 30_000;

// What the senders keep in a thread's `data` for the app to act on.
interface NotificationFacts {
  subject?: { kind: string; id: string };
  realm?: string;
  // An automation that waits for the user to approve its use of their key.
  automation?: string;
  // Threads that ask the same question, which one answer can settle.
  question?: string;
  // Where an automation would send the key, and the workspace it is in.
  calls?: string;
  workspace?: string;
}

export const factsOf = ({ data }: NotificationThread) =>
  data as NotificationFacts;

/** What the panel shows as one row: a thread, or several asking the same. */
export interface NotificationItem {
  id: string;
  threads: NotificationThread[];
}

/** A notification that shows itself (`components/toast-area.gts`). */
export interface NotificationToast {
  // Of the question it asks, so threads that ask the same share one.
  id: string;
  thread: NotificationThread;
}

// Long enough to read how a decision ended.
const SETTLED_STAYS_MS = 2_500;

// Two clicks closer together than this are one double click, whose second half
// must not land on the row that took the first one's place.
const DOUBLE_CLICK_MS = 400;

// Threads that one row stands for: approvals that ask the same question, and
// the same thing having happened again to the same card.
const questionOf = (thread: NotificationThread) => {
  let { id, kind, source, title, targetCard } = thread;
  return (
    factsOf(thread).question ??
    (kind === 'approval' || kind === 'mention' || !targetCard
      ? id
      : ['again', source, title, targetCard].join('|'))
  );
};

const LEVEL_RANK = { info: 0, 'needs-you': 1, urgent: 2 };

// What has stopped comes first, then what can't start without an answer.
export function pressing({ level, kind }: NotificationThread): number {
  return level === 'urgent' ? 2 : kind === 'approval' ? 1 : 0;
}

export type NotificationTab = 'needs' | 'snoozed' | 'resolved';

type ThreadAction = 'read' | 'snooze' | 'wake' | 'resolve' | 'dismiss';

// The user's notifications: a copy of what the realm server holds, kept up to
// date over a stream of its own, and which part of it the panel shows.
export default class NotificationsService
  extends Service
  implements SessionParticipant
{
  @service declare private operatorModeStateService: OperatorModeStateService;
  @service('desktop-notifications')
  declare private desktop: DesktopNotificationsService;
  @service declare private realmServer: RealmServerService;
  @service declare private secureWindow: SecureWindowService;
  @service declare private session: SessionService;

  @tracked isOpen = false;
  @tracked tab: NotificationTab = 'needs';
  @tracked query = '';
  // The row the user opened, or null once they closed it. Until they choose,
  // the first decision is open.
  @tracked private pickedId: string | null | undefined;
  // Whether the realm server can't be reached.
  @tracked isOffline = false;
  // Whether this realm server keeps notifications at all.
  @tracked private isServed = true;
  @tracked now = currentTime();
  // What the user last cleared in one go, to undo in one go.
  @tracked private clearedIds: string[] = [];

  // Both maps are replaced on every change. A TrackedMap doesn't tell a reader
  // of its values that an entry it already had was set again.
  @tracked private threads: ReadonlyMap<string, NotificationThread> = new Map();
  // Decisions settled while the panel showed them. Each stays where it was for
  // a moment, sorted as it was then, so the user sees how it ended.
  @tracked private settled: ReadonlyMap<string, NotificationThread> = new Map();

  /** Urgent first, then newest. */
  @tracked toasts: readonly NotificationToast[] = [];

  // The last entry of each thread this tab has heard of. A list says what is
  // there, not what is new, so nothing in one alerts.
  #heard = new Map<string, number>();
  // Those heard of while a list is on its way, which it may not have yet.
  #arrived = new Set<string>();
  #hasList = false;

  // Which session was asked for, so an answer that arrives after it ended
  // isn't shown to whoever signs in next.
  #generation = 0;

  #following: AbortController | undefined;
  #lastPutAway: { id: string; at: number } | undefined;

  constructor(owner: Owner) {
    super(owner);
    if (!this.isEnabled) {
      return;
    }
    let ticking = setInterval(() => (this.now = currentTime()), TICK_MS);
    registerDestructor(this, () => {
      clearInterval(ticking);
      this.#following?.abort();
    });
    this.session.register(this);
  }

  get isEnabled(): boolean {
    return Boolean(ENV.featureFlags?.notificationBell);
  }

  /** Whether there is a bell to show. */
  get isOn(): boolean {
    return this.isEnabled && this.isServed;
  }

  resetState() {
    this.#generation++;
    this.#following?.abort();
    for (let { id } of this.threads.values()) {
      this.dismissAlerts(id);
    }
    this.#heard.clear();
    this.#hasList = false;
    this.loadTask.cancelAll();
    this.threads = new Map();
    this.settled = new Map();
    this.isOpen = false;
    this.isOffline = false;
    this.clearedIds = [];
    this.showTab('needs');
  }

  // Listens first and reads the list once the realm server says it hears this
  // tab, so a change between the two isn't missed. The same goes for a stream
  // that broke off and was opened again.
  sessionStarted() {
    this.#following?.abort();
    this.#following = new AbortController();
    this.isServed = true;
    let load = () => {
      this.loadTask.perform();
    };
    void followNotifications({
      signal: this.#following.signal,
      connect: (signal) =>
        this.realmServer.authedFetch(this.urlOf('/_events'), {
          signal,
          headers: { Accept: 'text/event-stream' },
        }),
      on: {
        ready: load,
        missed: load,
        changed: (event) => this.hear(event),
        lost: () => (this.isOffline = true),
        notServed: () => (this.isServed = false),
      },
    });
  }

  toggle = () => {
    if (this.isOpen) {
      this.close();
      return;
    }
    this.now = currentTime();
    this.showTab('needs');
    this.isOpen = true;
    this.toasts = [];
  };

  close = () => {
    this.isOpen = false;
    this.settled = new Map();
    this.query = '';
  };

  showTab = (tab: NotificationTab) => {
    this.tab = tab;
    this.query = '';
    this.pickedId = undefined;
    this.settled = new Map();
  };

  // ---- what there is

  isResolved = (thread: NotificationThread): boolean =>
    thread.status === 'resolved' ||
    (thread.expiresAt !== null && thread.expiresAt <= this.now);

  isSnoozed = (thread: NotificationThread): boolean =>
    !this.isResolved(thread) &&
    thread.snoozedUntil !== null &&
    thread.snoozedUntil > this.now;

  isDecision = (thread: NotificationThread): boolean =>
    this.isLive(thread) && thread.level !== 'info';

  private isLive(thread: NotificationThread): boolean {
    return !this.isResolved(thread) && !this.isSnoozed(thread);
  }

  private get newestFirst(): NotificationThread[] {
    return [...this.threads.values()].sort(
      (a, b) => b.lastEventAt - a.lastEventAt,
    );
  }

  /** How many answers are wanted: threads asking the same count as one. */
  get waiting(): number {
    return this.rowsIn(this.newestFirst.filter(this.isDecision));
  }

  get hasApprovals(): boolean {
    return this.newestFirst.some(
      (thread) => this.isDecision(thread) && thread.kind === 'approval',
    );
  }

  get hasUrgent(): boolean {
    return this.newestFirst.some(
      (thread) => this.isDecision(thread) && thread.level === 'urgent',
    );
  }

  get hasUnread(): boolean {
    return this.newestFirst.some(
      (thread) => this.isLive(thread) && thread.unread,
    );
  }

  /** What waits for the user, and what was just settled. */
  get decisions(): NotificationThread[] {
    if (this.query.trim() || this.tab !== 'needs') {
      return [];
    }
    return this.newestFirst
      .filter(
        (thread) => this.isDecision(thread) || this.settled.has(thread.id),
      )
      .sort((a, b) => {
        let [x, y] = [this.sortedAs(a), this.sortedAs(b)];
        return pressing(y) - pressing(x) || y.lastEventAt - x.lastEventAt;
      });
  }

  /** A thread as it was when it took its place: a settled one keeps it. */
  sortedAs = (thread: NotificationThread): NotificationThread =>
    this.settled.get(thread.id) ?? thread;

  /** The decisions, with those that ask the same question as one item. */
  get items(): NotificationItem[] {
    return this.grouped(this.decisions).map((item) => {
      // One of several that was settled leaves the others as the question.
      let open = item.threads.filter(this.isDecision);
      return open.length ? { ...item, threads: open } : item;
    });
  }

  /** The thread with the others that ask the same question. */
  itemOf = (thread: NotificationThread): NotificationItem => {
    let id = questionOf(thread);
    let threads = this.newestFirst.filter(
      (one) => this.isDecision(one) && questionOf(one) === id,
    );
    return { id, threads: threads.length ? threads : [thread] };
  };

  /** How many rows they take: what the user sees, so what is counted. */
  rowsIn = (threads: NotificationThread[]): number =>
    this.grouped(threads).length;

  private grouped(
    threads: NotificationThread[],
    idOf = questionOf,
  ): NotificationItem[] {
    let items = new Map<string, NotificationItem>();
    for (let thread of threads) {
      let id = idOf(thread);
      let item = items.get(id);
      if (item) {
        item.threads.push(thread);
      } else {
        items.set(id, { id, threads: [thread] });
      }
    }
    return [...items.values()];
  }

  /** Live threads that need nothing from the user. */
  get updates(): NotificationThread[] {
    return this.newestFirst.filter(
      (thread) => this.isLive(thread) && thread.level === 'info',
    );
  }

  /** Live updates, with the same thing happening again as one item. */
  get updateItems(): NotificationItem[] {
    return this.grouped(this.updates);
  }

  /** What a search, or a list of what was put away, holds. */
  get lines(): NotificationItem[] {
    return this.query.trim()
      ? this.found.map((thread) => ({ id: thread.id, threads: [thread] }))
      : this.putAwayRows(this.found);
  }

  // The same thing again is one row here too, if it ended the same way. Each
  // approval has an answer of its own.
  private putAwayRows(threads: NotificationThread[]): NotificationItem[] {
    return this.grouped(threads, (thread) =>
      thread.kind === 'approval'
        ? thread.id
        : [questionOf(thread), thread.resolution, thread.canUndo].join('|'),
    );
  }

  /** The row that is open. */
  get openId(): string | undefined {
    if (this.pickedId === null) {
      return undefined;
    }
    let waiting = this.items.filter(({ threads }) =>
      threads.some(this.isDecision),
    );
    let isShown = [...waiting, ...this.updateItems, ...this.lines].some(
      ({ id }) => id === this.pickedId,
    );
    return isShown ? this.pickedId : waiting[0]?.id;
  }

  toggleItem = ({ id, threads }: NotificationItem) => {
    let isOpening = this.openId !== id;
    this.pickedId = isOpening ? id : null;
    if (isOpening) {
      threads.forEach(this.markRead);
    }
  };

  /** How many rows each of the lists of what was put away has. */
  countIn = (tab: 'snoozed' | 'resolved'): number =>
    this.putAwayRows(
      this.newestFirst.filter(
        tab === 'snoozed' ? this.isSnoozed : this.isResolved,
      ),
    ).length;

  private get found(): NotificationThread[] {
    let words = this.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      return this.newestFirst.filter((thread) => {
        let text = [
          thread.source,
          thread.title,
          thread.detail,
          thread.resolution,
        ]
          .join(' ')
          .toLowerCase();
        return words.every((word) => text.includes(word));
      });
    }
    switch (this.tab) {
      case 'needs':
        return [];
      case 'snoozed':
        return this.newestFirst.filter(this.isSnoozed);
      case 'resolved':
        return this.newestFirst.filter(this.isResolved);
    }
  }

  // ---- what the user does

  markRead = (thread: NotificationThread) => {
    if (thread.unread) {
      this.change(thread, 'read', { seq: thread.lastSeq });
    }
  };

  markAllRead = () => {
    for (let thread of this.newestFirst) {
      if (this.isLive(thread)) {
        this.markRead(thread);
      }
    }
  };

  // Whether this click is the user's own, rather than the second half of a
  // double click on the row that was there. Then the next row opens.
  private putAway({ id }: NotificationItem) {
    let at = performance.now();
    let last = this.#lastPutAway;
    if (last && last.id !== id && at - last.at < DOUBLE_CLICK_MS) {
      return false;
    }
    this.#lastPutAway = { id, at };
    // Only the open row hands over to the next: putting another away leaves the
    // user where they are.
    if (this.isOpen && this.openId === id) {
      let { items } = this;
      let index = items.findIndex((item) => item.id === id);
      this.pickedId = index < 0 ? null : items[index + 1]?.id;
    }
    return true;
  }

  /** Until 9:00 tomorrow morning, the user's time. */
  snooze = (item: NotificationItem) => {
    let { threads } = item;
    if (this.putAway(item)) {
      for (let thread of threads) {
        this.change(thread, 'snooze', { until: this.tomorrowMorning });
      }
    }
  };

  private get tomorrowMorning(): number {
    let until = new Date(this.now);
    until.setDate(until.getDate() + 1);
    until.setHours(9, 0, 0, 0);
    return until.getTime();
  }

  wake = ({ threads }: NotificationItem) => {
    for (let thread of threads) {
      this.change(thread, 'wake');
    }
  };

  resolve = (item: NotificationItem) => {
    let { threads } = item;
    if (this.putAway(item)) {
      for (let thread of threads) {
        this.change(thread, 'resolve');
      }
    }
  };

  /**
   * Out of the way, with nothing said about whether it was dealt with. An
   * approval still waits for its answer, so it only leaves until tomorrow.
   */
  dismiss = (item: NotificationItem) => {
    if (item.threads.some(({ kind }) => kind === 'approval')) {
      this.snooze(item);
    } else if (this.putAway(item)) {
      for (let thread of item.threads) {
        this.change(thread, 'dismiss');
      }
    }
  };

  /** Every live thread up to a level, the least pressing first. */
  upTo(level: NotificationThread['level']): NotificationThread[] {
    return this.newestFirst.filter(
      (thread) =>
        this.isLive(thread) && LEVEL_RANK[thread.level] <= LEVEL_RANK[level],
    );
  }

  /**
   * Puts them all away at once. An approval still waits for its decision, so
   * it is snoozed until tomorrow instead.
   */
  clear = async (threads: NotificationThread[]) => {
    if (threads.length === 0) {
      return;
    }
    let until = this.tomorrowMorning;
    let snoozes = (thread: NotificationThread) =>
      thread.kind === 'approval' && this.isDecision(thread);
    let shown = threads.map((thread) => ({
      ...thread,
      ...(snoozes(thread)
        ? this.expected('snooze', { until })
        : { ...this.expected('dismiss', {}), unread: false }),
    }));
    this.clearedIds = threads.map(({ id }) => id);
    await this.changeMany('_clear', threads, shown, {
      threads: threads.map(({ id, lastSeq }) => ({ id, seq: lastSeq })),
      until,
    });
  };

  /** What is still put away of what was last cleared in one go. */
  get lastCleared(): { rows: number; approvals: number } | undefined {
    let threads = this.clearedIds.flatMap((id) => this.threads.get(id) ?? []);
    let rows = this.rowsIn(threads.filter(({ canUndo }) => canUndo));
    let approvals = threads.filter(this.isSnoozed).length;
    return rows || approvals ? { rows, approvals } : undefined;
  }

  undo = (item: NotificationItem) =>
    this.restore(item.threads.map(({ id }) => id));

  undoClear = async () => {
    let ids = this.clearedIds;
    this.clearedIds = [];
    await this.restore(ids);
  };

  private restore(ids: string[]) {
    return this.changeMany('_restore', [], [], { ids });
  }

  /**
   * Goes to what the notification is about, whether or not it is settled: its
   * card, else the workspace it happened in, else the user's keys.
   */
  open = (thread: NotificationThread) => {
    this.markRead(thread);
    let { targetCard } = thread;
    let { realm } = factsOf(thread);
    if (!targetCard && !realm) {
      this.secureWindow.open(pageURL('keys').href);
      return;
    }
    this.dismissToast(questionOf(thread));
    if (targetCard) {
      this.operatorModeStateService.openCardInInteractMode(targetCard);
    } else {
      this.operatorModeStateService.openWorkspace(realm!);
    }
    // With no room beside it, the panel would cover the place it led to.
    if (window.matchMedia('(max-width: 60rem)').matches) {
      this.close();
    }
  };

  // Key approvals are given in the secure window, never in the app (ADR 039
  // §1.3). Its page takes several automations of one workspace at once.
  reviewKeyUse = (threads: NotificationThread[]) => {
    let automations = threads.flatMap(
      (thread) => factsOf(thread).automation ?? [],
    );
    if (automations.length === 0) {
      this.secureWindow.open(pageURL('keys').href);
      return;
    }
    threads.forEach(this.markRead);
    this.secureWindow.open(secureWindowURL({ mode: 'approve', automations }));
  };

  shareKey = (thread: NotificationThread) => {
    let { realm } = factsOf(thread);
    if (realm) {
      this.markRead(thread);
      this.secureWindow.open(secureWindowURL({ mode: 'share-key', realm }));
    }
  };

  adjustLimit = (thread: NotificationThread) => {
    let { subject, realm } = factsOf(thread);
    if (subject?.kind !== 'share' || !realm) {
      this.secureWindow.open(pageURL('keys').href);
      return;
    }
    this.markRead(thread);
    this.secureWindow.open(
      secureWindowURL({ mode: 'share-limits', realm, share: subject.id }),
    );
  };

  // ---- alerting

  dismissToast = (id: string) => {
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
  };

  private dismissAlerts(id: string) {
    if (this.toasts.some(({ thread }) => thread.id === id)) {
      this.toasts = this.toasts.filter(({ thread }) => thread.id !== id);
    }
    if (this.isAlerting) {
      this.desktop.close(id);
    }
  }

  private get isAlerting(): boolean {
    return Boolean(ENV.featureFlags?.oneToastArea);
  }

  private mayAlert(thread: NotificationThread): boolean {
    return this.isDecision(thread) && thread.unread;
  }

  private hear({ thread, entry }: NotificationEvent) {
    let before = this.threads.get(thread.id);
    let isNews =
      this.#hasList && entry && entry.seq > (this.#heard.get(thread.id) ?? 0);
    this.receive(thread);
    if (isNews && this.isAlerting) {
      void this.alert(thread, entry!, before);
    }
  }

  // A toast in a tab that is on screen, a banner when no tab is.
  private async alert(
    thread: NotificationThread,
    entry: Pick<NotificationEntry, 'kind' | 'alertReason'>,
    before: NotificationThread | undefined,
  ) {
    let isWorthIt =
      ['error', 'approval', 'mention'].includes(entry.kind) ||
      (entry.kind === 'alert' && entry.alertReason === 'budget-warning');
    if (!isWorthIt || !this.mayAlert(thread)) {
      return;
    }
    // What holds something up until it is answered.
    let isPressing = thread.level === 'urgent' || entry.kind === 'approval';
    if (!this.desktop.isTabVisible) {
      if (await this.desktop.isAnyTabVisible()) {
        return;
      }
      // Read, settled or added to while the other tabs were asked.
      let held = this.threads.get(thread.id);
      if (held?.lastSeq !== thread.lastSeq || !this.mayAlert(held)) {
        return;
      }
      if (this.desktop.permission === 'granted') {
        await this.desktop.show({
          key: thread.id,
          rev: thread.rev,
          title: thread.title,
          body: thread.detail ?? '',
          again:
            !before ||
            this.isResolved(before) ||
            LEVEL_RANK[thread.level] > LEVEL_RANK[before.level],
          onClick: () => this.show(thread.id),
        });
        return;
      }
      // With no banner to show, what is pressing waits here for the user.
      if (!isPressing) {
        return;
      }
    }
    if (this.isOpen) {
      return;
    }
    let id = questionOf(thread);
    // Urgent ones first, so what came after can't push one out of sight.
    this.toasts = [
      { id, thread },
      ...this.toasts.filter((toast) => toast.id !== id),
    ].sort(
      (a, b) =>
        Number(b.thread.level === 'urgent') -
        Number(a.thread.level === 'urgent'),
    );
  }

  /** Opens the panel at one thread. */
  private show(id: string) {
    this.now = currentTime();
    this.showTab('needs');
    this.isOpen = true;
    this.toasts = [];
    let thread = this.threads.get(id);
    if (thread) {
      this.pickedId = questionOf(thread);
      this.markRead(thread);
    }
  }

  // ---- keeping up

  // As `change`, for many. What is cleared leaves at once, rather than each
  // staying where it was with its stamp.
  private async changeMany(
    path: '_clear' | '_restore',
    before: NotificationThread[],
    shown: NotificationThread[],
    body: object,
  ) {
    let generation = this.#generation;
    let set = (threads: NotificationThread[]) => {
      let next = new Map(this.threads);
      let settled = new Map(this.settled);
      for (let thread of threads) {
        next.set(thread.id, thread);
        settled.delete(thread.id);
      }
      this.threads = next;
      this.settled = settled;
    };
    set(shown);
    for (let { id } of shown) {
      this.dismissAlerts(id);
    }
    try {
      let { threads } = await this.ask<{ threads: NotificationThread[] }>(
        `/${path}`,
        { method: 'POST', body: JSON.stringify(body) },
      );
      if (generation !== this.#generation) {
        return;
      }
      this.isOffline = false;
      let changed = new Set(threads.map(({ id }) => id));
      // What the realm server left as it was, since it had changed.
      set(
        before.filter(
          ({ id }) => !changed.has(id) && shown.includes(this.threads.get(id)!),
        ),
      );
      set(
        threads.filter(
          ({ id, rev }) => (this.threads.get(id)?.rev ?? 0) <= rev,
        ),
      );
    } catch (e) {
      if (generation === this.#generation) {
        this.isOffline = true;
        set(before.filter(({ id }) => shown.includes(this.threads.get(id)!)));
      }
      console.warn(`Could not change the notifications: ${e}`);
    }
  }

  private expected(
    action: ThreadAction,
    { until }: { until?: number },
  ): Partial<NotificationThread> {
    switch (action) {
      case 'read':
        return { unread: false };
      case 'snooze':
        return { snoozedUntil: until };
      case 'wake':
        return { snoozedUntil: null };
      case 'resolve':
        return {
          status: 'resolved',
          level: 'info',
          resolvedAt: currentTime(),
          resolution: 'You resolved this',
          canUndo: true,
        };
      case 'dismiss':
        return {
          ...this.expected('resolve', {}),
          unread: false,
          resolution: 'Dismissed',
        };
    }
  }

  // A settled decision leaves the panel, unless it left already or was asked
  // and settled again since.
  private leave(held: NotificationThread) {
    if (
      !this.isDestroying &&
      !this.isDestroyed &&
      this.settled.get(held.id) === held
    ) {
      this.settled = new Map(
        [...this.settled].filter(([id]) => id !== held.id),
      );
    }
  }

  private put(thread: NotificationThread, { stays = true } = {}) {
    let settled = new Map(this.settled);
    let held = this.threads.get(thread.id);
    if (!this.isResolved(thread)) {
      settled.delete(thread.id);
    } else if (stays && held && this.isOpen && this.isDecision(held)) {
      settled.set(thread.id, held);
      setTimeout(() => this.leave(held), SETTLED_STAYS_MS);
    }
    this.settled = settled;
    this.threads = new Map(this.threads).set(thread.id, thread);
    if (!this.mayAlert(thread)) {
      this.dismissAlerts(thread.id);
    }
  }

  private receive(...arrived: NotificationThread[]) {
    for (let thread of arrived) {
      this.#arrived.add(thread.id);
      this.#heard.set(
        thread.id,
        Math.max(thread.lastSeq, this.#heard.get(thread.id) ?? 0),
      );
      let held = this.threads.get(thread.id);
      if (!held || held.rev < thread.rev) {
        this.put(thread);
      }
    }
  }

  private urlOf(path: string): string {
    return new URL(
      `${NOTIFICATIONS_PATH.slice(1)}${path}`,
      this.realmServer.url,
    ).href;
  }

  private async ask<T>(path: string, init?: RequestInit): Promise<T> {
    let response = await this.realmServer.authedFetch(this.urlOf(path), {
      ...init,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });
    if (!response.ok) {
      throw new Error(`the realm server answered ${response.status}`);
    }
    return (await response.json()) as T;
  }

  // Shows the change at once. The realm server's answer, or its event, then
  // takes its place; if it can't be made, what was there comes back.
  private async change(
    before: NotificationThread,
    action: ThreadAction,
    body: { seq?: number; until?: number } = {},
  ) {
    let { id } = before;
    let generation = this.#generation;
    let shown: NotificationThread = {
      ...before,
      ...this.expected(action, body),
    };
    // One that was dismissed leaves at once: there is no outcome to read.
    this.put(shown, { stays: action !== 'dismiss' });
    try {
      let { thread } = await this.ask<{ thread: NotificationThread }>(
        `/${id}/${action}`,
        { method: 'POST', body: JSON.stringify(body) },
      );
      if (generation === this.#generation) {
        this.isOffline = false;
        this.receive(thread);
      }
    } catch (e) {
      if (generation === this.#generation) {
        this.isOffline = true;
        if (this.threads.get(id) === shown) {
          this.settled = new Map([...this.settled].filter(([k]) => k !== id));
          this.threads = new Map(this.threads).set(id, before);
        }
      }
      console.warn(`Could not ${action} a notification: ${e}`);
    }
  }

  private loadTask = restartableTask(async () => {
    let generation = this.#generation;
    this.#arrived.clear();
    try {
      let { threads } = await this.ask<{ threads: NotificationThread[] }>('');
      if (generation !== this.#generation) {
        return;
      }
      this.isOffline = false;
      let known = new Set([
        ...this.#arrived,
        ...threads.map((thread) => thread.id),
      ]);
      this.threads = new Map([...this.threads].filter(([id]) => known.has(id)));
      this.receive(...threads);
      this.#hasList = true;
    } catch (e) {
      if (generation === this.#generation) {
        this.isOffline = true;
      }
      console.warn(`Could not read the notifications: ${e}`);
    }
  });
}

declare module '@ember/service' {
  interface Registry {
    notifications: NotificationsService;
  }
}
