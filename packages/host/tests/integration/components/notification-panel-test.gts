import Service from '@ember/service';
import {
  click,
  fillIn,
  render,
  settled,
  triggerKeyEvent,
  waitUntil,
} from '@ember/test-helpers';

import { module, test } from 'qunit';

import type { NotificationThread } from '@cardstack/runtime-common/notifications';

import NotificationBell from '@cardstack/host/components/operator-mode/notifications/bell';
import NotificationPanel from '@cardstack/host/components/operator-mode/notifications/panel';
import ToastArea from '@cardstack/host/components/toast-area';
import type ActionFailuresService from '@cardstack/host/services/action-failures';
import type { Banner } from '@cardstack/host/services/desktop-notifications';
import type NotificationsService from '@cardstack/host/services/notifications';

import { setupFeatureFlag } from '../../helpers/feature-flags';
import { setupRenderingTest } from '../../helpers/setup';
import { TEST_CLOCK_INSTANT } from '../../helpers/test-clock';

import type { ToastStore } from '@cardstack/pretui/components/toaster';

// The instant the suite pins the app's clock to.
const NOW = TEST_CLOCK_INSTANT;
const HOUR = 60 * 60 * 1000;

const KEY: NotificationThread = {
  id: 'key',
  threadKey: 'key',
  priority: 'normal',
  createdAt: NOW,
  readSeq: 0,
  source: 'Team writing key',
  title: 'Team writing key is near its limit',
  detail: '16 of 20 calls used today. Calls pause at 20.',
  kind: 'key-notice',
  status: 'needs-attention',
  level: 'needs-you',
  targetCard: null,
  action: 'adjust-key-limit',
  expiresAt: NOW + 24 * HOUR,
  data: {
    subject: { kind: 'share', id: 'share-1' },
    realm: 'https://example.test/newsletter/',
  },
  lastSeq: 1,
  unread: true,
  snoozedUntil: null,
  lastEventAt: NOW,
  resolvedAt: null,
  resolution: null,
  canUndo: false,
  rev: 1,
};
const UPDATE: NotificationThread = {
  ...KEY,
  id: 'update',
  source: 'Import',
  title: '215 rows became cards',
  detail: null,
  status: 'active',
  level: 'info',
  action: null,
  expiresAt: null,
  data: {},
  lastEventAt: NOW - HOUR,
};

module('Integration | notification panel', function (hooks) {
  setupRenderingTest(hooks);
  setupFeatureFlag(hooks, 'notificationBell');

  let held: Map<string, NotificationThread>;
  let push: (
    thread: NotificationThread,
    entry?: { kind: string; alertReason?: string },
  ) => Promise<void>;
  // Says anything on the stream, or, with nothing, ends it.
  let say: (event?: string, data?: object) => Promise<void>;
  let timesListed: number;
  // What holds back the list the realm server has already read.
  let listHeldBack: Promise<void> | undefined;
  let isUnreachable: boolean;
  let opened: string[];
  // Where the panel led to in the app.
  let visited: string[];
  let originals: Map<string, NotificationThread>;
  // Threads that got a new entry just before the user cleared them.
  let changedMeanwhile: string[];
  let service: NotificationsService;
  let feedback: ToastStore;
  let restored: string[];
  let desktop: {
    permission: NotificationPermission;
    isTabVisible: boolean;
    isAnotherTabVisible: boolean;
    banners: Banner[];
    closed: string[];
  };
  hooks.beforeEach(function () {
    held = new Map([KEY, UPDATE].map((thread) => [thread.id, thread]));
    opened = [];
    visited = [];
    timesListed = 0;
    listHeldBack = undefined;
    isUnreachable = false;
    originals = new Map();
    changedMeanwhile = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    say = async (event, data = {}) => {
      if (event) {
        stream!.enqueue(
          new TextEncoder().encode(
            `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
          ),
        );
      } else {
        stream!.close();
      }
      await new Promise((resolve) => setTimeout(resolve));
      await settled();
    };
    push = async (thread, entry) => {
      held.set(thread.id, thread);
      await say('changed', {
        thread,
        entry: entry && { seq: thread.lastSeq, ...entry },
      });
    };

    // The realm server's side: what `/_live/notifications` answers.
    class RealmServer extends Service {
      url = new URL('https://example.test/');
      async authedFetch(href: string, init: RequestInit) {
        if (isUnreachable) {
          throw new TypeError('no network');
        }
        if (href.endsWith('/_events')) {
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
                void say('ready');
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        let sent = init?.body ? JSON.parse(init.body as string) : {};
        if (href.endsWith('/_clear') || href.endsWith('/_restore')) {
          let ids: string[] =
            sent.ids ?? sent.threads.map((one: { id: string }) => one.id);
          let threads = ids
            .filter((id) => !changedMeanwhile.includes(id))
            .map((id) => {
              let was = held.get(id)!;
              let now: NotificationThread = sent.ids
                ? { ...originals.get(id)!, rev: was.rev + 1 }
                : was.kind === 'approval'
                  ? { ...was, snoozedUntil: sent.until, rev: was.rev + 1 }
                  : {
                      ...was,
                      status: 'resolved',
                      level: 'info',
                      resolvedAt: NOW,
                      canUndo: true,
                      rev: was.rev + 1,
                    };
              if (!sent.ids) {
                originals.set(id, was);
              }
              held.set(id, now);
              return now;
            });
          return Response.json({ threads });
        }
        let [, id, action] = new URL(href).pathname
          .split('/_live/notifications')[1]!
          .split('/');
        if (!id) {
          timesListed++;
          let threads = [...held.values()];
          await listHeldBack;
          return Response.json({ threads });
        }
        let thread = held.get(id)!;
        let body = JSON.parse(init.body as string);
        let changes: Record<string, Partial<NotificationThread>> = {
          read: { unread: false },
          snooze: { snoozedUntil: body.until },
          wake: { snoozedUntil: null },
          resolve: {
            status: 'resolved',
            level: 'info',
            resolvedAt: NOW,
            resolution: 'You resolved this',
            canUndo: true,
          },
          dismiss: {
            status: 'resolved',
            level: 'info',
            resolvedAt: NOW,
            resolution: 'Dismissed',
            canUndo: true,
          },
        };
        if (action === 'resolve' || action === 'dismiss') {
          originals.set(id, thread);
        }
        thread = { ...thread, ...changes[action!], rev: thread.rev + 1 };
        held.set(id, thread);
        return Response.json({ thread });
      }
    }
    class Session extends Service {
      register() {}
    }
    class SecureWindow extends Service {
      open(url: string) {
        opened.push(url);
      }
    }
    this.owner.register('service:realm-server', RealmServer);
    this.owner.register('service:session', Session);
    this.owner.register('service:secure-window', SecureWindow);
    class OperatorModeState extends Service {
      openCardInInteractMode(id: string) {
        visited.push(id);
      }
      openWorkspace(url: string) {
        visited.push(url);
      }
    }
    this.owner.register(
      'service:operator-mode-state-service',
      OperatorModeState,
    );
    desktop = {
      permission: 'granted',
      isTabVisible: true,
      isAnotherTabVisible: false,
      banners: [],
      closed: [],
    };
    // What the browser and its other tabs answer.
    class Desktop extends Service {
      get permission() {
        return desktop.permission;
      }
      get isTabVisible() {
        return desktop.isTabVisible;
      }
      async isAnyTabVisible() {
        return desktop.isTabVisible || desktop.isAnotherTabVisible;
      }
      async show(banner: Banner) {
        desktop.banners.push(banner);
      }
      close(key: string) {
        desktop.closed.push(key);
      }
    }
    this.owner.register('service:desktop-notifications', Desktop);
    restored = [];
    feedback = (
      this.owner.lookup('service:action-failures') as ActionFailuresService
    ).toasts;
    service = this.owner.lookup(
      'service:notifications',
    ) as NotificationsService;
  });

  async function renderClosed() {
    service.sessionStarted();
    await render(
      <template>
        {{#if service.isOn}}<NotificationBell />{{/if}}
        {{#if service.isOpen}}<NotificationPanel />{{/if}}
        <ToastArea />
        <button type='button' data-test-elsewhere>Elsewhere</button>
      </template>,
    );
    await waitUntil(() => timesListed > 0);
    await settled();
  }

  async function choose(label: string) {
    let choices = [...document.querySelectorAll('[role="menuitem"]')].filter(
      (item) => item.textContent?.includes(label),
    );
    await click(choices.at(-1)!);
  }

  async function tab(label: string) {
    let tabs = [
      ...document.querySelectorAll(
        '[data-test-notification-tabs] [role="tab"]',
      ),
    ];
    await click(tabs.find((one) => one.textContent?.trim() === label)!);
  }

  async function show() {
    await renderClosed();
    await click('[data-test-notification-bell]');
  }

  test('a thread already on screen changes in place when it gets worse', async function (assert) {
    await show();
    assert
      .dom('[data-test-notification-section="Worth a look"]')
      .includesText('near its limit');
    assert.dom('[data-test-notification-count="needs-you"]').hasText('1');

    await push({
      ...KEY,
      level: 'urgent',
      title: 'Team writing key is over budget',
      lastSeq: 2,
      rev: 2,
    });
    assert.dom('[data-test-notification]').exists({ count: 1 });
    assert
      .dom('[data-test-notification-section="Stopped"]')
      .includesText('over budget');
    assert.dom('[data-test-notification-count="urgent"]').hasText('1');
    assert
      .dom('[data-test-notification-bell]')
      .hasAria('label', 'Alerts, 1 waiting on you, at least one urgent');

    await push({ ...KEY, title: 'An older change, arriving late', rev: 1 });
    assert.dom('[data-test-notification="key"]').includesText('over budget');
  });

  test('a settled decision shows how it ended, then leaves by itself', async function (assert) {
    await show();
    await click('[data-test-notification-resolve]');
    assert
      .dom('[data-test-notification-note]')
      .includesText('You resolved this');
    assert.dom('[data-test-notification-count]').doesNotExist();
    assert.dom('[data-test-notification-resolve]').doesNotExist();

    await waitUntil(
      () => !document.querySelector('[data-test-notification="key"]'),
      { timeout: 4000 },
    );
    service.showTab('resolved');
    await settled();
    await click('[data-test-notification-toggle]');
    await click('[data-test-notification-open]');
    assert.deepEqual(visited, [KEY.data.realm], 'done, it still leads there');
  });

  test('a snoozed thread waits in its own list until it is woken', async function (assert) {
    await show();
    await click('[data-test-notification-snooze]');
    assert.dom('[data-test-notification="key"]').doesNotExist();
    await tab('Snoozed 1');
    assert
      .dom('[data-test-notification="key"]')
      .includesText('Back tomorrow at 9:00 AM');
    await click('[data-test-notification-toggle]');
    assert.dom('[data-test-notification-open]').exists('it still leads there');
    await click('[data-test-notification-wake]');
    await tab('Alerts');
    assert.dom('[data-test-notification="key"]').exists();
  });

  test('updates fold into one line, and clearing them leaves decisions alone', async function (assert) {
    await show();
    let toggle = '[data-test-notification-updates-toggle]';
    assert.dom(toggle).hasText('1 update, nothing to do');
    assert.dom('[data-test-notification="update"]').doesNotExist();
    await click(toggle);
    assert.dom('[data-test-notification="update"]').includesText('215 rows');

    await click('[data-test-notifications-menu]');
    await choose('Clear updates (1)');
    assert.dom('[data-test-notification-updates]').doesNotExist();
    assert.dom('[data-test-notification="key"]').exists();
  });

  test('updates that unfold at the end of the list are in view', async function (assert) {
    for (let i = 1; i <= 12; i++) {
      held.set(`n${i}`, { ...KEY, id: `n${i}`, title: `Question ${i}` });
    }
    await show();
    let panel = document.querySelector<HTMLElement>(
      '[data-test-notification-panel]',
    )!;
    panel.style.maxHeight = '300px';
    await click('[data-test-notification-updates-toggle]');
    // It may still be moving to its place when the click has settled.
    let update = document.querySelector('[data-test-notification="update"]')!;
    let isInView = () =>
      update.getBoundingClientRect().bottom <=
      panel.getBoundingClientRect().bottom;
    await waitUntil(isInView, { timeoutMessage: 'the update is out of view' });
    assert.true(isInView());
  });

  test('approvals that ask the same thing are one row, one count and one review', async function (assert) {
    for (let [id, title] of [
      ['a', 'Nightly digest'],
      ['b', 'Weekly metrics'],
      ['c', 'Partner sync'],
    ]) {
      held.set(id!, {
        ...KEY,
        id: id!,
        title: `${title} is waiting for your key`,
        source: title!,
        kind: 'approval',
        action: 'review-key-use',
        expiresAt: null,
        data: {
          question: 'same',
          automation: `https://example.test/newsletter/Automation/${id}`,
        },
      });
    }
    await show();
    assert.dom('[data-test-notification-count]').hasText('2');
    let group = '[data-test-notification-section="Waiting for your OK"]';
    assert.dom(`${group} [data-test-notification]`).exists({ count: 1 });
    assert.dom(group).includesText('3 automations are waiting for your key');
    assert
      .dom(`${group} [data-test-notification-resolve]`)
      .doesNotExist('it ends when it is decided');
    await click('[data-test-notification-step]');
    let fragment = decodeURIComponent(new URL(opened[0]!).hash);
    for (let id of ['a', 'b', 'c']) {
      assert.true(
        decodeURIComponent(fragment).includes(`Automation/${id}`),
        id,
      );
    }

    await push({
      ...held.get('a')!,
      status: 'resolved',
      level: 'info',
      rev: 9,
    });
    assert.dom(group).includesText('2 automations are waiting for your key');
  });

  test('one row is open at a time: the most pressing, until the user picks another', async function (assert) {
    for (let i = 1; i <= 4; i++) {
      held.set(`n${i}`, {
        ...KEY,
        id: `n${i}`,
        title: `Question ${i}`,
        level: i === 4 ? 'urgent' : 'needs-you',
        lastEventAt: NOW - i * HOUR,
      });
    }
    await show();
    let open = '[data-test-notification]:has([aria-expanded="true"])';
    assert.dom(open).exists({ count: 1 });
    assert.dom(open).includesText('Question 4', 'the oldest, but urgent');
    assert.true(held.get('n4')!.unread, 'opening by itself reads nothing');

    let second = '[data-test-notification="n2"]';
    await click(`${second} [data-test-notification-toggle]`);
    assert.dom(open).exists({ count: 1 });
    assert.dom(open).includesText('Question 2');
    assert.false(held.get('n2')!.unread);

    await click(
      '[data-test-notification="n1"] [data-test-notification-dismiss]',
    );
    assert
      .dom(open)
      .includesText('Question 2', 'putting another away leaves it open');
    await new Promise((resolve) => setTimeout(resolve, 450));
    await click(`${second} [data-test-notification-resolve]`);
    assert.dom(open).includesText('Question 3', 'then the next one opens');
    await click(
      '[data-test-notification="n3"] [data-test-notification-resolve]',
    );
    assert.notStrictEqual(
      held.get('n3')!.status,
      'resolved',
      'the second half of a double click does nothing',
    );
    await click(
      '[data-test-notification="n3"] [data-test-notification-toggle]',
    );
    assert.dom(open).doesNotExist('it can be closed');
  });

  test('a row opened at the end of the list is in view', async function (assert) {
    for (let i = 1; i <= 12; i++) {
      held.set(`n${i}`, {
        ...KEY,
        id: `n${i}`,
        title: `Question ${i}`,
        lastEventAt: NOW - i * HOUR,
      });
    }
    await show();
    let panel = document.querySelector<HTMLElement>(
      '[data-test-notification-panel]',
    )!;
    panel.style.maxHeight = '300px';
    await click(
      '[data-test-notification="n12"] [data-test-notification-toggle]',
    );
    // It may still be moving to its place when the click has settled.
    let buttons = document.querySelector('[data-test-notification-resolve]')!;
    let isInView = () =>
      buttons.getBoundingClientRect().bottom <=
      panel.getBoundingClientRect().bottom;
    await waitUntil(isInView, {
      timeoutMessage: 'the buttons are out of view',
    });
    assert.true(isInView());
  });

  test('what is at stake shows before a row is opened, and what can wait is one line', async function (assert) {
    held.set('stopped', { ...KEY, id: 'stopped', level: 'urgent' });
    held.set('approval', {
      ...KEY,
      id: 'approval',
      title: 'Digest is waiting for your key',
      detail: 'It would call api.example.test. Nothing runs until you decide.',
      kind: 'approval',
      action: 'review-key-use',
    });
    await show();
    assert
      .dom('[data-test-notification-section="Stopped"] h3')
      .hasText('Stopped', 'each group has its own heading');
    assert
      .dom('[data-test-notification-tabs] [aria-selected="true"]')
      .hasText('Alerts');
    let note = (id: string) =>
      `[data-test-notification="${id}"] [data-test-notification-note]`;
    assert.dom(note('stopped')).doesNotExist('the open row says it in full');
    assert.dom(note('approval')).hasText('It would call api.example.test');
    assert.dom(note('key')).doesNotExist('it can wait');

    await click(
      '[data-test-notification="approval"] [data-test-notification-toggle]',
    );
    assert.dom(note('stopped')).includesText('No calls until');
  });

  test('the same thing happening again is one row, one count and one answer', async function (assert) {
    for (let i = 1; i <= 3; i++) {
      held.set(`f${i}`, {
        ...KEY,
        id: `f${i}`,
        title: 'Invoice Kit failed to build',
        kind: 'system',
        action: null,
        expiresAt: null,
        targetCard: 'https://example.test/kit',
        lastEventAt: NOW + i,
      });
    }
    held.set('elsewhere', {
      ...held.get('f1')!,
      id: 'elsewhere',
      targetCard: 'https://example.test/another-kit',
    });
    await show();
    assert.dom('[data-test-notification-count]').hasText('3');
    assert
      .dom('[data-test-notification-detail]')
      .includesText('It has happened 3 times.');
    await click('[data-test-notification-open]');
    assert.deepEqual(visited, ['https://example.test/kit']);

    if (!service.isOpen) {
      await click('[data-test-notification-bell]');
    }
    await click('[data-test-notification-resolve]');
    assert.deepEqual(
      ['f1', 'f2', 'f3', 'elsewhere'].map((id) => held.get(id)!.status),
      ['resolved', 'resolved', 'resolved', 'needs-attention'],
    );
    await tab('Resolved');
    await click('[data-test-notification-toggle]');
    await click('[data-test-notification-undo]');
    assert.dom('[data-test-notification-count]').hasText('3', 'undone as one');
    await tab('Alerts');
    await new Promise((resolve) => setTimeout(resolve, 450));
    await click('[data-test-notification-resolve]');
    assert.dom('[data-test-notification-count]').hasText('2');
  });

  test('everything up to a level is cleared at once, and Undo puts it back', async function (assert) {
    for (let [id, level] of [
      ['n1', 'needs-you'],
      ['n2', 'needs-you'],
      ['n3', 'needs-you'],
      ['late', 'needs-you'],
      ['u1', 'urgent'],
    ] as const) {
      held.set(id, { ...KEY, id, title: id, level });
    }
    held.set('a', { ...KEY, id: 'a', title: 'a', kind: 'approval' });
    changedMeanwhile = ['late'];
    await show();
    assert.dom('[data-test-notification-count="urgent"]').hasText('7');

    await click('[data-test-notifications-menu]');
    await choose('Clear all but Stopped (7)');
    assert.dom('[data-test-notification-count="urgent"]').hasText('2');
    assert.dom('[data-test-notification="u1"]').exists();
    assert
      .dom('[data-test-notification="late"]')
      .exists('what changed meanwhile stays');
    assert
      .dom('[data-test-notifications-cleared]')
      .doesNotExist('nothing sits over the panel');
    await tab('Resolved');
    assert
      .dom('[data-test-notifications-cleared]')
      .includesText('1 approval waits until tomorrow.');

    await click('[data-test-notifications-undo]');
    assert.dom('[data-test-notification-count="urgent"]').hasText('7');
    assert.dom('[data-test-notifications-cleared]').doesNotExist();
  });

  test('search looks through what was put away too', async function (assert) {
    held.set('old', {
      ...UPDATE,
      id: 'old',
      title: 'Weather key has a higher limit',
      status: 'resolved',
      resolution: 'Limit raised',
    });
    await show();
    await click('[data-test-notification-search-toggle]');
    assert.dom('[data-test-notification-search]').isFocused();
    await fillIn('[data-test-notification-search]', 'key limit');
    await click(
      '[data-test-notification="old"] [data-test-notification-toggle]',
    );
    assert
      .dom('[data-test-notification="old"] [data-test-notification-open]')
      .exists('what is done still leads back');
    assert
      .dom('[data-test-notifications-found]')
      .hasText('2 results, snoozed and resolved included');
    await fillIn('[data-test-notification-search]', 'nothing like it');
    assert.dom('[data-test-notifications-found]').hasText('No matches');
  });

  test('adjusting a limit opens that shared key’s limits and marks the thread read', async function (assert) {
    await show();
    await click('[data-test-notification-step]');
    let url = new URL(opened[0]!);
    assert.true(url.pathname.endsWith('/share-limits'));
    assert.deepEqual(
      Object.fromEntries(new URLSearchParams(url.hash.slice(1))),
      {
        realm: 'https://example.test/newsletter/',
        share: 'share-1',
      },
    );
    assert.false(held.get('key')!.unread);
  });

  test('Escape closes the panel first, wherever focus is, but not from a field', async function (assert) {
    let underneath = 0;
    let onKey = () => underneath++;
    document.addEventListener('keydown', onKey);
    try {
      await show();
      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert.dom('[data-test-notification-panel]').doesNotExist();
      assert.dom('[data-test-notification-bell]').isFocused();
      assert.strictEqual(underneath, 0, 'the card under it hears nothing');

      await click('[data-test-notification-bell]');
      let field = document.createElement('input');
      document.querySelector('#ember-testing')!.append(field);
      await triggerKeyEvent(field, 'keydown', 'Escape');
      field.remove();
      assert.dom('[data-test-notification-panel]').exists();
      assert.strictEqual(underneath, 1);
    } finally {
      document.removeEventListener('keydown', onKey);
    }
  });

  test('focus enters the panel, and stays in it when what had it goes', async function (assert) {
    await show();
    assert.dom('[data-test-notification-panel]').isFocused();
    document
      .querySelector<HTMLElement>('[data-test-notification-resolve]')!
      .focus();
    await click('[data-test-notification-resolve]');
    await waitUntil(
      () =>
        document.activeElement ===
        document.querySelector('[data-test-notification-panel]'),
    );
    assert.dom('[data-test-notification-panel]').isFocused();
  });

  test('dismissing takes a row away at once, and an approval only until tomorrow', async function (assert) {
    held.set('a', { ...KEY, id: 'a', title: 'Digest', kind: 'approval' });
    await show();
    await click(
      '[data-test-notification="key"] [data-test-notification-dismiss]',
    );
    assert.dom('[data-test-notification="key"]').doesNotExist();
    assert.strictEqual(held.get('key')!.resolution, 'Dismissed');
    await new Promise((resolve) => setTimeout(resolve, 450));
    await click(
      '[data-test-notification="a"] [data-test-notification-dismiss]',
    );
    assert.strictEqual(held.get('a')!.status, 'needs-attention');
    assert.true(held.get('a')!.snoozedUntil! > NOW);

    await tab('Resolved');
    assert.dom('[data-test-notification="key"]').includesText('Dismissed');
    await click('[data-test-notification-toggle]');
    assert.dom('[data-test-notification-open]').exists();
    assert.dom('[data-test-notification-undo]').exists();
  });

  test('Undo is on what the user resolved, under Resolved', async function (assert) {
    held.set('raised', {
      ...UPDATE,
      id: 'raised',
      status: 'resolved',
      resolution: 'Limit raised',
    });
    await show();
    await click('[data-test-notification-resolve]');
    assert.dom('[data-test-notification-undo]').doesNotExist();
    await tab('Resolved');
    await click(
      '[data-test-notification="raised"] [data-test-notification-toggle]',
    );
    assert
      .dom('[data-test-notification-undo]')
      .doesNotExist('what ended by itself can’t be undone');
    await click(
      '[data-test-notification="key"] [data-test-notification-toggle]',
    );
    await click('[data-test-notification-undo]');
    assert.dom('[data-test-notification="key"]').doesNotExist();
    await tab('Alerts');
    assert.dom('[data-test-notification="key"]').exists();
  });

  test('an approval comes before what only wants a look', async function (assert) {
    held.set('a', {
      ...KEY,
      id: 'a',
      kind: 'approval',
      lastEventAt: NOW - 5 * HOUR,
    });
    held.set('u', {
      ...KEY,
      id: 'u',
      level: 'urgent',
      lastEventAt: NOW - 9 * HOUR,
    });
    await show();
    assert.deepEqual(
      service.items.map(({ id }) => id),
      ['u', 'a', 'key'],
    );
  });

  test('a click anywhere outside closes the panel, and still does what it was for', async function (assert) {
    let elsewhere = 0;
    await show();
    document
      .querySelector('[data-test-elsewhere]')!
      .addEventListener('click', () => elsewhere++);
    await click('[data-test-notification-dismiss]');
    assert
      .dom('[data-test-notification-panel]')
      .exists('a row that leaves as it is clicked was inside');
    await tab('Resolved');
    assert.dom('[data-test-notification-panel]').exists('so was the menu');

    await click('[data-test-elsewhere]');
    assert.dom('[data-test-notification-panel]').doesNotExist();
    assert.strictEqual(elsewhere, 1);

    await click('[data-test-notification-bell]');
    assert.dom('[data-test-notification-panel]').exists();
    await click('[data-test-notification-bell]');
    assert
      .dom('[data-test-notification-panel]')
      .doesNotExist('the bell closes it once, rather than opening it again');
  });

  test('the tabs are there with nothing in them, and the arrow keys move between them', async function (assert) {
    held.clear();
    await show();
    assert.dom('[data-test-notifications-empty]').hasText('Nothing needs you.');
    assert
      .dom('[data-test-notifications-menu]')
      .doesNotExist('with nothing to clear there is no menu');
    let selected = '[data-test-notification-tabs] [aria-selected="true"]';
    await triggerKeyEvent(selected, 'keydown', 'ArrowRight');
    assert.dom(selected).hasText('Snoozed').isFocused();
    assert.dom('[data-test-notifications-empty]').hasText('Nothing snoozed.');
    await triggerKeyEvent(selected, 'keydown', 'End');
    assert.dom(selected).hasText('Resolved');
    assert
      .dom('[data-test-notifications-empty]')
      .hasText('Nothing resolved yet.');
  });

  test('a mention is an alert like the rest', async function (assert) {
    held.set('m', {
      ...KEY,
      id: 'm',
      kind: 'mention',
      title: 'A teammate asked you about the photo',
      action: null,
    });
    await show();
    assert.dom('[data-test-notification="m"]').includesText('A teammate');
    assert.dom('[data-test-notification-count]').hasText('2');
  });

  test('a row with a next step this app doesn’t know still opens', async function (assert) {
    held.set('key', { ...KEY, action: 'something-from-a-newer-server' });
    await show();
    assert.dom('[data-test-notification-step]').doesNotExist();
    await click('[data-test-notification-open]');
    assert.deepEqual(visited, ['https://example.test/newsletter/']);
  });

  module('the stream', function () {
    test('the list is read again when changes may have been missed, and after a break', async function (assert) {
      await show();
      let before = timesListed;
      held.set('late', { ...KEY, id: 'late', title: 'Came meanwhile' });
      await say('missed');
      assert.strictEqual(timesListed, before + 1);
      assert.dom('[data-test-notification="late"]').exists();

      held.delete('late');
      await say();
      await waitUntil(() => timesListed === before + 2, { timeout: 4000 });
      await settled();
      assert
        .dom('[data-test-notification="late"]')
        .doesNotExist('what the realm server no longer has is gone');
    });

    test('what arrives while the list is on its way stays', async function (assert) {
      await show();
      let before = timesListed;
      let send: () => void;
      listHeldBack = new Promise((resolve) => (send = resolve));
      let telling = say('missed');
      await waitUntil(() => timesListed > before);
      let telling2 = push({ ...KEY, id: 'new', title: 'Came meanwhile' });
      await waitUntil(() =>
        document.querySelector('[data-test-notification="new"]'),
      );
      send!();
      await Promise.all([telling, telling2]);
      assert.dom('[data-test-notification="new"]').exists();
    });

    test('a break says so, and what was there stays until it is back', async function (assert) {
      await show();
      isUnreachable = true;
      await say();
      await waitUntil(
        () => document.querySelector('[data-test-notifications-offline]'),
        { timeout: 4000 },
      );
      assert.dom('[data-test-notification="key"]').exists();
      isUnreachable = false;
      await waitUntil(
        () => !document.querySelector('[data-test-notifications-offline]'),
        { timeout: 6000 },
      );
      assert.dom('[data-test-notification="key"]').exists();
    });

    test('against a realm server that keeps none, there is no bell', async function (assert) {
      let realmServer = this.owner.lookup('service:realm-server') as any;
      realmServer.authedFetch = async () => new Response('', { status: 404 });
      service.sessionStarted();
      await render(
        <template>{{#if service.isOn}}<NotificationBell />{{/if}}</template>,
      );
      await waitUntil(() => !service.isOn);
      await settled();
      assert.dom('[data-test-notification-bell]').doesNotExist();
    });
  });

  test('Escape closes the panel and returns to the bell', async function (assert) {
    await show();
    await triggerKeyEvent('[data-test-notification-open]', 'keydown', 'Escape');
    assert.dom('[data-test-notification-panel]').doesNotExist();
    assert.dom('[data-test-notification-bell]').isFocused();
  });

  module('toasts and banners', function (hooks) {
    setupFeatureFlag(hooks, 'oneToastArea');
    const WARNING = { kind: 'alert', alertReason: 'budget-warning' };
    const OVER: NotificationThread = {
      ...KEY,
      level: 'urgent',
      title: 'Team writing key is over budget',
      lastSeq: 3,
      rev: 3,
    };
    let toast = '[data-test-notification-toast="key"]';

    test('what is already there when the session starts is not news', async function (assert) {
      await renderClosed();
      await push(KEY, WARNING);
      assert.dom('[data-test-notification-toast]').doesNotExist();
      assert.deepEqual(desktop.banners, []);
    });

    test('in a tab on screen it is a toast, which urgent news replaces in place', async function (assert) {
      await renderClosed();
      await push({ ...KEY, lastSeq: 2, rev: 2 }, WARNING);
      assert.dom(toast).includesText('near its limit');
      await push(OVER, WARNING);
      assert.dom('[data-test-notification-toast]').exists({ count: 1 });
      assert.dom(toast).includesText('over budget');
      assert.deepEqual(desktop.banners, []);

      await click('[data-test-pretui-toast-dismiss]');
      assert.dom(toast).doesNotExist();
      assert
        .dom('[data-test-notification-count="urgent"]')
        .exists('closing a toast settles nothing');
    });

    test('later toasts can’t push an urgent one out of sight', async function (assert) {
      await renderClosed();
      await push(OVER, WARNING);
      for (let id of ['a', 'b']) {
        await push(
          { ...KEY, id, title: `Mention ${id}`, kind: 'mention' },
          { kind: 'mention' },
        );
      }
      assert.dom('[data-test-notification-toast]').exists({ count: 2 });
      assert.dom(toast).exists();
      assert.dom('[data-test-toasts-more]').hasText('1 more');
    });

    test('a toast goes when the problem does', async function (assert) {
      await renderClosed();
      await push(OVER, WARNING);
      await push(
        { ...OVER, status: 'resolved', level: 'info', rev: 4 },
        { kind: 'done' },
      );
      assert.dom(toast).doesNotExist();
      assert.true(desktop.closed.includes('key'), 'and so does its banner');
    });

    test('feedback on what the user did shares the place, and unsaved edits never wait', async function (assert) {
      await renderClosed();
      await push(OVER, WARNING);
      for (let id of ['a', 'b']) {
        await push(
          { ...KEY, id, title: id, level: 'urgent' },
          { kind: 'error' },
        );
      }
      feedback.show({ id: 'saved', title: 'Copied', tone: 'success' });
      feedback.show({ id: 'failed', title: 'Delete failed', tone: 'danger' });
      for (let file of ['one', 'two', 'three']) {
        feedback.show({
          id: `discarded-edits:${file}`,
          title: `Boxel discarded your edits to ${file}`,
          duration: 0,
          actionLabel: 'Restore edits',
          onAction: () => restored.push(file),
        });
      }
      await settled();
      let titles = () =>
        [...document.querySelectorAll('[data-test-pretui-toast-item]')].map(
          (item) => item.textContent!.trim().split(/\s+/).slice(0, 5).join(' '),
        );
      assert.deepEqual(
        titles(),
        Array(3).fill('Boxel discarded your edits to'),
      );
      assert.dom('[data-test-toasts-more]').hasText('5 more');
      while (document.querySelector('[data-test-pretui-toast-action]')) {
        await click('[data-test-pretui-toast-action]');
      }
      assert.deepEqual(restored.sort(), ['one', 'three', 'two']);
      assert
        .dom('[data-test-pretui-toast-item]:first-child')
        .includesText('b', 'then what stopped, the newest first');
      assert.dom('[data-test-notification-count]').hasText('3');
    });

    test('with the panel open only feedback shows, and dismissing it leaves the panel open', async function (assert) {
      await renderClosed();
      await click('[data-test-notification-bell]');
      await push(OVER, WARNING);
      feedback.show({ id: 'failed', title: 'Delete failed', tone: 'danger' });
      await settled();
      assert.dom('[data-test-pretui-toast-item]').exists({ count: 1 });
      await click('[data-test-pretui-toast-dismiss]');
      assert.dom('[data-test-pretui-toast-item]').doesNotExist();
      assert.dom('[data-test-notification-panel]').exists();
    });

    test('what a list brings is not news, though it is new to this tab', async function (assert) {
      await renderClosed();
      held.set('late', { ...OVER, id: 'late' });
      await say('missed');
      assert.dom('[data-test-notification-count]').hasText('2');
      assert.dom('[data-test-pretui-toast-item]').doesNotExist();
    });

    test('approvals that ask the same thing are one toast', async function (assert) {
      await renderClosed();
      for (let id of ['a', 'b', 'c']) {
        await push(
          { ...KEY, id, source: id, kind: 'approval', data: { question: 'q' } },
          { kind: 'approval' },
        );
      }
      assert.dom('[data-test-notification-toast]').exists({ count: 1 });
      assert
        .dom('[data-test-notification-toast]')
        .includesText('3 automations are waiting for your key');
      assert.dom('[data-test-toasts-more]').doesNotExist();
    });

    test('nothing pops up over the open panel, or for what needs no one', async function (assert) {
      await renderClosed();
      await push({ ...UPDATE, lastSeq: 2, rev: 2 }, WARNING);
      await push({ ...KEY, lastSeq: 2, rev: 2 }, { kind: 'log' });
      await push(
        { ...KEY, lastSeq: 3, rev: 3, snoozedUntil: NOW + HOUR },
        WARNING,
      );
      assert.dom('[data-test-notification-toast]').doesNotExist();
      await click('[data-test-notification-bell]');
      await push({ ...OVER, lastSeq: 4, rev: 4 }, WARNING);
      await click('[data-test-notification-bell]');
      assert.dom('[data-test-notification-toast]').doesNotExist();
    });

    test('with every tab hidden it is a banner, which alerts again only when things get worse', async function (assert) {
      desktop.isTabVisible = false;
      await renderClosed();
      await push({ ...KEY, lastSeq: 2, rev: 2 }, WARNING);
      await push(OVER, WARNING);
      await push({ ...OVER, lastSeq: 4, rev: 4 }, WARNING);
      assert.deepEqual(
        desktop.banners.map(({ key, title, again }) => ({ key, title, again })),
        [
          { key: 'key', title: KEY.title, again: false },
          { key: 'key', title: OVER.title, again: true },
          { key: 'key', title: OVER.title, again: false },
        ],
      );
      assert.dom('[data-test-notification-toast]').doesNotExist();

      desktop.banners[2]!.onClick();
      await settled();
      assert
        .dom('[data-test-notification="key"] [data-test-notification-toggle]')
        .hasAria('expanded', 'true', 'a click opens the panel at the thread');
      assert.false(held.get('key')!.unread);
    });

    test('a hidden tab leaves it to the one on screen', async function (assert) {
      desktop.isTabVisible = false;
      desktop.isAnotherTabVisible = true;
      await renderClosed();
      await push(OVER, WARNING);
      assert.deepEqual(desktop.banners, []);
      assert.dom('[data-test-notification-toast]').doesNotExist();
    });

    test('without banners, only what is urgent waits for the user’s return', async function (assert) {
      desktop.isTabVisible = false;
      desktop.permission = 'denied';
      await renderClosed();
      await push({ ...KEY, lastSeq: 2, rev: 2 }, WARNING);
      assert.dom(toast).doesNotExist();
      await push(OVER, WARNING);
      assert.dom(toast).includesText('over budget');
      assert.deepEqual(desktop.banners, []);
    });
  });
});
