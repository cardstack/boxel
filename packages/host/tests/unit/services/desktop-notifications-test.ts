import { setupTest } from 'ember-qunit';
import { setupWindowMock } from 'ember-window-mock/test-support';
import { module, test } from 'qunit';

import DesktopNotificationsService from '@cardstack/host/services/desktop-notifications';
import type { Banner } from '@cardstack/host/services/desktop-notifications';

// Each instance stands for one Boxel tab: they share this browser's channel,
// lock and storage as real tabs do.
class Tab extends DesktopNotificationsService {
  onScreen = false;
  get isTabVisible() {
    return this.onScreen;
  }
}

module('Unit | Service | desktop-notifications', function (hooks) {
  setupTest(hooks);
  setupWindowMock(hooks);

  let real: typeof Notification;
  let shown: { title: string; options: Record<string, unknown> }[];
  let first: Tab;
  let second: Tab;

  hooks.beforeEach(function () {
    real = globalThis.Notification;
    shown = [];
    class FakeNotification {
      static permission = 'granted';
      static async requestPermission() {
        return 'granted';
      }
      onclick?: () => void;
      constructor(title: string, options: Record<string, unknown>) {
        shown.push({ title, options });
      }
      close() {}
    }
    globalThis.Notification =
      FakeNotification as unknown as typeof Notification;
    this.owner.register('service:first-tab', Tab);
    this.owner.register('service:second-tab', Tab);
    first = this.owner.lookup('service:first-tab') as Tab;
    second = this.owner.lookup('service:second-tab') as Tab;
  });
  hooks.afterEach(function () {
    globalThis.Notification = real;
  });

  function banner(rev: number, again = false): Banner {
    return {
      key: 'key',
      rev,
      title: `Change ${rev}`,
      body: '',
      again,
      onClick() {},
    };
  }

  test('a hidden tab knows whether another is on screen', async function (assert) {
    assert.false(await first.isAnyTabVisible());
    second.onScreen = true;
    assert.true(await first.isAnyTabVisible());
    second.onScreen = false;
    assert.false(await first.isAnyTabVisible());
  });

  test('one tab shows each change, and never an older one after it', async function (assert) {
    await Promise.all([first.show(banner(1)), second.show(banner(1))]);
    assert.strictEqual(shown.length, 1);
    await Promise.all([
      second.show(banner(2, true)),
      first.show(banner(2, true)),
    ]);
    await first.show(banner(1));
    assert.deepEqual(
      shown.map(({ title }) => title),
      ['Change 1', 'Change 2'],
    );
    assert.strictEqual(shown[1]!.options.tag, 'key', 'it takes its place');
    assert.true(shown[1]!.options.renotify);
  });
});
