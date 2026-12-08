// Pretui — proof for the toast host (feedback-toaster.gts).
//
// Two halves, and the split is the same one menubar.test.gts uses:
//
//  1. **The queue and politeness rules as pure functions.** `visibleToasts`,
//     `queuedCount`, `toastRole`, `toastLive` and `resolveToastPlacement` take
//     data and return data, so the cap, the queue and the severity mapping are
//     driven directly rather than inferred from a rendered stack.
//
//  2. **Render proof** for the parts only a browser settles: the region's
//     role and name, the per-toast roles, the cap, the queue indicator, the
//     dismiss path, and — the one that matters most — that dismissing a
//     focused toast hands focus on rather than dropping it on the body.
//
// **Auto-dismiss is tested with the stylesheet absent.** `boxel test` stamps
// the scoped-CSS attribute while delivering no stylesheet, so nothing here
// animates — which is exactly the condition the clock has to survive (ADR 007
// §1.1): a timed toast leaves when its countdown runs out, and a paused region
// holds it, with no animation involved. Durations in these tests are a few
// tenths of a second, so each one costs a handful of ticks.
//
// Run with `boxel test` from this directory; deployment leaves `*.test.gts`
// off the realm.
import { module, test } from 'qunit';
import { render, click, focus, settled, triggerEvent, triggerKeyEvent, waitUntil } from '@ember/test-helpers';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import { DEMOS_TOASTER } from './components/toaster.usage';
import { eq } from './helpers';
import { tracked } from '@glimmer/tracking';
import { Chip } from './components/chip';
import { Toaster, ToastStore, queuedCount, resolveToastPlacement, toastLive, toastRole, visibleToasts } from './components/toaster';
import type { ToastItem } from './components/toaster';

function fixture(n: number): ToastItem[] {
  let out: ToastItem[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ id: 't' + i, title: 'Toast ' + i });
  }
  return out;
}

// ── 1. The rules, as data ────────────────────────────────────────────────

module('Pretui | toaster | rules', function () {
  test('the cap renders the oldest, newest-first, and queues the rest', function (assert) {
    let items = fixture(6);
    assert.deepEqual(
      visibleToasts(items, 3).map((t) => t.id),
      ['t3', 't4', 't5'],
      'the three that arrived first render; newer ones wait',
    );
    assert.strictEqual(queuedCount(items, 3), 3, 'three wait behind the cap');
    assert.strictEqual(
      queuedCount(items, 10),
      0,
      'a cap above the count queues nothing',
    );
    assert.strictEqual(
      visibleToasts(items, 0).length,
      0,
      'a cap of zero renders nothing rather than throwing',
    );
    assert.strictEqual(
      queuedCount(items, -4),
      6,
      'a negative cap is clamped, not trusted',
    );
  });

  test('severity picks the live-region politeness', function (assert) {
    assert.strictEqual(toastRole('danger'), 'alert', 'danger interrupts');
    assert.strictEqual(toastRole('warning'), 'alert', 'so does warning');
    assert.strictEqual(toastRole('success'), 'status', 'success waits');
    assert.strictEqual(toastRole('info'), 'status', 'info waits');
    assert.strictEqual(toastRole(undefined), 'status', 'and so does the default');

    assert.strictEqual(toastLive('danger'), 'assertive', 'alert is assertive');
    assert.strictEqual(toastLive('info'), 'polite', 'status is polite');
  });

  test('a priority overrides what the severity would pick', function (assert) {
    assert.strictEqual(
      toastRole('warning', 'low'),
      'status',
      'a low-priority warning waits',
    );
    assert.strictEqual(toastLive('warning', 'low'), 'polite');
    assert.strictEqual(
      toastRole('success', 'high'),
      'alert',
      'a high-priority success interrupts',
    );
    assert.strictEqual(toastLive('success', 'high'), 'assertive');
    assert.strictEqual(
      toastRole('danger', undefined),
      'alert',
      'no priority leaves the severity to choose',
    );
  });

  test('React placement spellings map onto the logical enum', function (assert) {
    assert.strictEqual(resolveToastPlacement('bottom-right'), 'bottom-end');
    assert.strictEqual(resolveToastPlacement('top-left'), 'top-start');
    assert.strictEqual(resolveToastPlacement('top-center'), 'top');
    assert.strictEqual(
      resolveToastPlacement('bottom-start'),
      'bottom-start',
      'a house value passes through untouched',
    );
    assert.strictEqual(
      resolveToastPlacement(undefined),
      'bottom-end',
      'and the default is the Sonner corner',
    );
  });
});

// ── 2. The store ─────────────────────────────────────────────────────────

module('Pretui | toaster | store', function () {
  test('show adds newest-first and returns a stable id', function (assert) {
    let store = new ToastStore();
    let first = store.show({ title: 'One' });
    let second = store.show({ title: 'Two' });
    assert.notStrictEqual(first, second, 'ids do not collide');
    assert.deepEqual(
      store.items.map((t) => t.title),
      ['Two', 'One'],
      'the newest toast is at the head',
    );
  });

  test('an auto id skips one a caller already supplied', function (assert) {
    let store = new ToastStore();
    store.show({ id: 'toast-1', title: 'Supplied' });
    let auto = store.show({ title: 'Auto' });
    assert.notStrictEqual(auto, 'toast-1', 'the generated id is a fresh one');
    assert.deepEqual(
      store.items.map((t) => t.title),
      ['Auto', 'Supplied'],
      'both toasts are in the stack',
    );
  });

  test('showing an existing id replaces in place rather than reordering', function (assert) {
    let store = new ToastStore();
    store.show({ id: 'job', title: 'Saving…' });
    store.show({ title: 'Something else' });
    store.show({ id: 'job', title: 'Saved', tone: 'success' });
    assert.deepEqual(
      store.items.map((t) => t.title),
      ['Something else', 'Saved'],
      'the updated toast keeps its position in the stack',
    );
    assert.strictEqual(store.items.length, 2, 'and does not duplicate');
  });

  test('dismiss and clear fire each onDismiss exactly once', function (assert) {
    let store = new ToastStore();
    let gone: string[] = [];
    let a = store.show({ title: 'A', onDismiss: () => gone.push('A') });
    store.show({ title: 'B', onDismiss: () => gone.push('B') });

    store.dismiss(a);
    store.dismiss(a);
    assert.deepEqual(gone, ['A'], 'dismissing twice notifies once');

    store.clear();
    assert.deepEqual(gone, ['A', 'B'], 'clear notifies the survivors');
    assert.strictEqual(store.items.length, 0, 'and empties the store');
  });
});

// ── 3. Render proof ──────────────────────────────────────────────────────

class Host {
  @tracked store = new ToastStore();
}

module('Pretui | toaster | render', function (hooks) {
  setupCardTest(hooks);

  test('the region is a named landmark and each toast carries its own role', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'ok', title: 'Saved', tone: 'success' });
    store.show({ id: 'bad', title: 'Failed', tone: 'danger' });

    await render(<template><Toaster @store={{store}} /></template>);

    let region = document.querySelector('[data-test-pretui-toaster]');
    assert.ok(region, 'the region renders');
    assert.strictEqual(
      region?.tagName,
      'SECTION',
      'a named <section> is a region landmark, so F6 has something to land on',
    );
    assert.strictEqual(
      region?.getAttribute('aria-label'),
      'Notifications',
      'with a default accessible name',
    );

    let ok = region?.querySelector('[data-test-pretui-toast-item="ok"]');
    let bad = region?.querySelector('[data-test-pretui-toast-item="bad"]');
    assert.strictEqual(ok?.getAttribute('role'), 'status', 'success is polite');
    assert.strictEqual(
      ok?.getAttribute('aria-live'),
      'polite',
      'and says so explicitly',
    );
    assert.strictEqual(
      bad?.getAttribute('role'),
      'alert',
      'danger interrupts',
    );
    assert.strictEqual(bad?.getAttribute('aria-live'), 'assertive');
    assert.strictEqual(
      bad?.getAttribute('data-tone'),
      'danger',
      'and reflects its tone for styling',
    );
  });

  test("a toast's priority sets its role over its tone", async function (assert) {
    let store = new ToastStore();
    store.show({
      id: 'follow-up',
      title: 'Could not copy',
      tone: 'warning',
      priority: 'low',
    });

    await render(<template><Toaster @store={{store}} /></template>);

    let toast = document.querySelector(
      '[data-test-pretui-toast-item="follow-up"]',
    );
    assert.strictEqual(toast?.getAttribute('role'), 'status', 'it waits');
    assert.strictEqual(toast?.getAttribute('aria-live'), 'polite');
    assert.strictEqual(
      toast?.getAttribute('data-tone'),
      'warning',
      'and still looks like a warning',
    );
  });

  test('a toned toast shows a decorative tone glyph unless it turns it off', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'ok', title: 'Added to cart', tone: 'success' });
    store.show({ id: 'plain', title: 'Saved', tone: 'success', icon: false, duration: 0 });
    store.show({ id: 'calm', title: 'Draft', tone: 'neutral', icon: true, duration: 0 });

    await render(<template><Toaster @store={{store}} /></template>);

    let glyph = document.querySelector(
      '[data-test-pretui-toast-item="ok"] [data-test-pretui-toast-icon]',
    );
    assert.ok(glyph, 'a success toast shows its glyph by default');
    assert.strictEqual(
      glyph?.getAttribute('aria-hidden'),
      'true',
      'the glyph is hidden from assistive tech; the title carries the meaning',
    );
    assert.notOk(
      document.querySelector(
        '[data-test-pretui-toast-item="plain"] [data-test-pretui-toast-icon]',
      ),
      'a toast with icon: false has no glyph',
    );
    assert.notOk(
      document.querySelector(
        '[data-test-pretui-toast-item="calm"] [data-test-pretui-toast-icon]',
      ),
      'a neutral toast has no glyph even when it opts in',
    );
  });

  test('the cap renders a slice and announces the queue', async function (assert) {
    let store = new ToastStore();
    for (let i = 0; i < 5; i++) {
      store.show({ id: 'q' + i, title: 'Toast ' + i });
    }

    await render(<template><Toaster @store={{store}} @limit={{2}} /></template>);

    let region = document.querySelector('[data-test-pretui-toaster]');
    assert.strictEqual(
      region?.querySelectorAll('[data-test-pretui-toast-item]').length,
      2,
      'only the cap is in the DOM',
    );
    assert.ok(
      region?.querySelector('[data-test-pretui-toaster-queued]'),
      'and the overflow is stated rather than silently dropped',
    );
    assert.notOk(
      region?.querySelector('[data-test-pretui-toast-item="q4"]'),
      'a queued toast has no element, so its clock has not started',
    );
  });

  test('a toast already on screen stays when more arrive past the cap', async function (assert) {
    let store = new ToastStore();
    await render(<template><Toaster @store={{store}} @limit={{2}} /></template>);
    store.show({ id: 'first', title: 'First', duration: 0 });
    await settled();
    let first = document.querySelector('[data-test-pretui-toast-item="first"]');
    assert.ok(first, 'the first toast renders');
    store.show({ id: 'second', title: 'Second', duration: 0 });
    store.show({ id: 'third', title: 'Third', duration: 0 });
    await settled();
    assert.strictEqual(
      document.querySelector('[data-test-pretui-toast-item="first"]'),
      first,
      'the same element, never pushed out and re-mounted',
    );
    assert.notOk(document.querySelector('[data-test-pretui-toast-item="third"]'), 'the newest waits');
  });

  test('replacing a toast by id restarts its clock', async function (assert) {
    let store = new ToastStore();
    await render(<template><Toaster @store={{store}} /></template>);
    let remaining = () =>
      Number(
        (
          document.querySelector(
            '[data-test-pretui-toast-item="save"] [data-test-pretui-toast-life]',
          ) as HTMLElement | null
        )?.style.getPropertyValue('--pretui-toast-remaining'),
      );
    store.show({ id: 'save', title: 'Saving…', duration: 3 });
    await waitUntil(() => remaining() < 0.9, {
      timeout: 3000,
      timeoutMessage: 'the first clock never ran',
    });
    // The longest allowed clock, so the ticks before the read cannot move
    // its three-decimal fraction off full.
    store.show({ id: 'save', title: 'Saved', duration: 600 });
    await settled();
    assert.dom('[data-test-pretui-toast-item="save"]').includesText('Saved');
    assert.strictEqual(remaining(), 1, 'the replacement counts down from full, not from the old remainder');
  });

  test('a detail block draws chips after the title, and a same-id replace updates them in place', async function (assert) {
    let store = new ToastStore();
    await render(
      <template>
        <Toaster @store={{store}}>
          <:detail as |item|>
            {{#if (eq item.id 'waiting')}}
              <Chip @label={{item.message}} />
            {{/if}}
          </:detail>
        </Toaster>
      </template>,
    );
    store.show({ id: 'waiting', title: 'Not in the shop yet', message: 'A', duration: 0 });
    await settled();
    let node = document.querySelector('[data-test-pretui-toast-item="waiting"]') as HTMLElement;
    assert.dom('[data-test-pretui-toast-detail]', node).includesText('A');
    assert.dom('[data-test-pretui-toast-title]', node).hasText('Not in the shop yet');
    let title = node.querySelector('[data-test-pretui-toast-title]') as HTMLElement;
    let detail = node.querySelector('[data-test-pretui-toast-detail]') as HTMLElement;
    assert.ok(title.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING, 'the title comes before the chips in the live region');
    store.show({ id: 'waiting', title: 'Not in the shop yet', message: 'B', duration: 0 });
    await settled();
    assert.strictEqual(document.querySelector('[data-test-pretui-toast-item="waiting"]'), node, 'the toast element is reused, so it does not pop again');
    assert.dom('[data-test-pretui-toast-detail]', node).includesText('B');
  });

  test('the life bar starts full and a sticky toast has none', async function (assert) {
    let store = new ToastStore();
    // The longest allowed clock: a few ticks before the assertion cannot
    // move the three-decimal fraction, so it reads as full on a slow runner.
    store.show({ id: 'timed', title: 'Timed', duration: 600 });
    store.show({ id: 'sticky', title: 'Sticky', duration: 0 });

    await render(<template><Toaster @store={{store}} /></template>);

    let region = document.querySelector('[data-test-pretui-toaster]');
    let timed = region?.querySelector(
      '[data-test-pretui-toast-item="timed"]',
    ) as HTMLElement | null;
    let sticky = region?.querySelector(
      '[data-test-pretui-toast-item="sticky"]',
    ) as HTMLElement | null;

    let bar = timed?.querySelector('[data-test-pretui-toast-life]') as HTMLElement | null;
    assert.ok(bar, 'a timed toast has a clock element to age out on');
    assert.strictEqual(
      bar?.style.getPropertyValue('--pretui-toast-remaining').trim(),
      '1.000',
      'the bar is drawn from the countdown, which starts full',
    );
    assert.notOk(
      sticky?.querySelector('[data-test-pretui-toast-life]'),
      'a sticky toast has none, so nothing can ever remove it but a dismissal',
    );
  });

  test('a timed toast leaves when its clock runs out, with no animation to wait for', async function (assert) {
    let store = new ToastStore();
    let gone = 0;
    store.show({ id: 'brief', title: 'Brief', duration: 0.2, onDismiss: () => gone++ });

    await render(<template><Toaster @store={{store}} /></template>);
    assert.ok(
      document.querySelector('[data-test-pretui-toast-item="brief"]'),
      'the toast renders',
    );

    await waitUntil(
      () => !document.querySelector('[data-test-pretui-toast-item="brief"]'),
      { timeout: 3000, timeoutMessage: 'the toast never aged out' },
    );
    assert.strictEqual(gone, 1, 'onDismiss fired once, from the clock');
    assert.strictEqual(store.items.length, 0, 'and the store is empty');
  });

  test('the pointer over the region holds every clock; leaving lets them run', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'held', title: 'Held', duration: 0.3 });

    await render(<template><Toaster @store={{store}} /></template>);
    let region = document.querySelector('[data-test-pretui-toaster]') as HTMLElement;
    let bar = () =>
      document.querySelector(
        '[data-test-pretui-toast-item="held"] [data-test-pretui-toast-life]',
      ) as HTMLElement | null;

    await triggerEvent('[data-test-pretui-toast-item="held"]', 'pointerover');
    assert.strictEqual(region.getAttribute('data-paused'), 'true', 'the region reports the pause');
    let remaining = bar()?.style.getPropertyValue('--pretui-toast-remaining');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(bar(), 'well past its duration, the toast is still there');
    assert.strictEqual(
      bar()?.style.getPropertyValue('--pretui-toast-remaining'),
      remaining,
      'and its countdown has not moved',
    );

    await triggerEvent(region, 'pointerleave');
    assert.notOk(region.hasAttribute('data-paused'), 'the pause lifts');
    await waitUntil(() => !bar(), { timeout: 3000, timeoutMessage: 'the toast never resumed' });
    assert.ok(true, 'the clock ran out once the pointer left');
  });

  test('a hover pause whose element left the DOM does not hold the clocks', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'under', title: 'Under the pointer', duration: 30 });

    await render(<template><Toaster @store={{store}} /></template>);
    let region = document.querySelector('[data-test-pretui-toaster]') as HTMLElement;

    await triggerEvent('[data-test-pretui-toast-item="under"] [data-test-pretui-toast-dismiss]', 'pointerover');
    assert.strictEqual(region.getAttribute('data-paused'), 'true', 'the pointer pauses');

    // The toast under a resting pointer goes, and the browser sends no
    // pointerleave until the pointer moves again.
    store.dismiss('under');
    store.show({ id: 'next', title: 'Next', duration: 0.2 });
    await waitUntil(
      () => !document.querySelector('[data-test-pretui-toast-item="next"]'),
      { timeout: 3000, timeoutMessage: 'the stale hover pause held the clock' },
    );
    assert.notOk(region.hasAttribute('data-paused'), 'the pause lifted once its element had gone');
  });

  test('the life bar lands on empty as the toast leaves', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'brief', title: 'Brief', duration: 0.3 });

    await render(<template><Toaster @store={{store}} /></template>);
    let bar = () =>
      document.querySelector(
        '[data-test-pretui-toast-item="brief"] [data-test-pretui-toast-life]',
      ) as HTMLElement | null;

    await waitUntil(
      () => bar()?.style.getPropertyValue('--pretui-toast-remaining') === '0.000',
      { timeout: 3000, timeoutMessage: 'the bar never headed for empty' },
    );
    assert.ok(bar(), 'the bar heads for empty while the toast is still up');
    await waitUntil(() => !bar(), { timeout: 3000, timeoutMessage: 'the toast never aged out' });
    assert.ok(true, 'and the toast leaves on the next tick, as the bar lands');
  });

  test('focus inside the region pauses the clocks until it leaves', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'f', title: 'Focused', duration: 30 });

    await render(<template>
      <button type='button' data-test-outside>outside</button>
      <Toaster @store={{store}} />
    </template>);

    let region = document.querySelector('[data-test-pretui-toaster]') as HTMLElement;
    let dismiss = region.querySelector('[data-test-pretui-toast-dismiss]') as HTMLElement;
    let outside = document.querySelector('[data-test-outside]') as HTMLElement;

    await focus(dismiss);
    assert.strictEqual(region.getAttribute('data-paused'), 'true', 'focus within pauses');
    await focus(outside);
    assert.notOk(region.hasAttribute('data-paused'), 'focus leaving resumes');
  });

  test('a focus pause that no focusout cleared does not hold the clocks', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'first', title: 'First', duration: 30 });

    await render(<template><Toaster @store={{store}} /></template>);
    let region = document.querySelector('[data-test-pretui-toaster]') as HTMLElement;
    let dismiss = region.querySelector('[data-test-pretui-toast-dismiss]') as HTMLElement;

    await focus(dismiss);
    assert.strictEqual(region.getAttribute('data-paused'), 'true', 'focus within pauses');

    // Stands in for a browser that takes focus off a control without
    // delivering a focusout to the region.
    dismiss.addEventListener('focusout', (event) => event.stopPropagation());
    dismiss.blur();

    store.show({ id: 'next', title: 'Next', duration: 0.2 });
    await waitUntil(
      () => !document.querySelector('[data-test-pretui-toast-item="next"]'),
      { timeout: 3000, timeoutMessage: 'the stale focus pause held the clock' },
    );
    assert.notOk(region.hasAttribute('data-paused'), 'the pause lifted once focus had left');
  });

  test('dismissing removes the toast and fires its callback', async function (assert) {
    let store = new ToastStore();
    let gone = 0;
    store.show({ id: 'x', title: 'Bye', onDismiss: () => gone++ });
    let host = new Host();
    host.store = store;

    await render(<template><Toaster @store={{host.store}} /></template>);

    let region = document.querySelector('[data-test-pretui-toaster]');
    let button = region?.querySelector(
      '[data-test-pretui-toast-dismiss]',
    ) as HTMLElement;
    assert.strictEqual(
      button.getAttribute('aria-label'),
      'Dismiss',
      'the icon-only control has a required accessible name',
    );

    await click(button);
    assert.strictEqual(gone, 1, 'onDismiss fired once');
    assert.strictEqual(
      document.querySelectorAll('[data-test-pretui-toast-item]').length,
      0,
      'and the toast is gone',
    );
  });

  test('dismissing a focused toast hands focus to its neighbor, then back out', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'a', title: 'A' });
    store.show({ id: 'b', title: 'B' });

    await render(<template>
      <button type='button' data-test-outside>outside</button>
      <Toaster @store={{store}} />
    </template>);

    let outside = document.querySelector('[data-test-outside]') as HTMLElement;
    await focus(outside);

    let region = document.querySelector('[data-test-pretui-toaster]');
    let buttons = region?.querySelectorAll(
      '[data-test-pretui-toast-dismiss]',
    ) as NodeListOf<HTMLElement>;
    assert.strictEqual(buttons.length, 2, 'both toasts are dismissible');

    await focus(buttons[0]);
    await click(buttons[0]);

    let remaining = document.querySelectorAll(
      '[data-test-pretui-toast-dismiss]',
    ) as NodeListOf<HTMLElement>;
    assert.strictEqual(remaining.length, 1, 'one toast left');
    assert.strictEqual(
      document.activeElement,
      remaining[0],
      'focus moved to the surviving toast rather than onto the body',
    );

    await click(remaining[0]);
    assert.strictEqual(
      document.activeElement,
      outside,
      'and the last dismissal returns focus to where it came from',
    );
  });

  test('F6 moves focus into the region and F6 again returns it', async function (assert) {
    let store = new ToastStore();
    store.show({ id: 'a', title: 'A' });

    await render(<template>
      <button type='button' data-test-outside>outside</button>
      <Toaster @store={{store}} />
    </template>);

    let outside = document.querySelector('[data-test-outside]') as HTMLElement;
    await focus(outside);

    let f6 = new KeyboardEvent('keydown', {
      key: 'F6',
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(f6);
    assert.true(
      f6.defaultPrevented,
      'the toaster consumes F6 so the browser does not move focus again',
    );
    let inside = document.querySelector(
      '[data-test-pretui-toast-dismiss]',
    ) as HTMLElement;
    assert.strictEqual(
      document.activeElement,
      inside,
      'F6 reaches a toast that is otherwise outside the working tab order',
    );

    await triggerKeyEvent(document, 'keydown', 'F6');
    assert.strictEqual(
      document.activeElement,
      outside,
      'and F6 from inside is a safe way back',
    );
  });

  test('a toast reads glyph, title, message, action, dismiss, so F6 lands on its action', async function (assert) {
    let store = new ToastStore();
    store.show({
      id: 'f',
      title: 'Unpin failed',
      message: 'The realm did not answer.',
      tone: 'danger',
      actionLabel: 'Try again',
      onAction: () => {},
      duration: 0,
    });

    await render(<template><Toaster @store={{store}} /></template>);

    let item = document.querySelector('[data-test-pretui-toast-item="f"]') as HTMLElement;
    let all = Array.from(item.querySelectorAll('*'));
    let positions = ['icon', 'title', 'message', 'action', 'dismiss'].map((part) =>
      all.indexOf(item.querySelector(`[data-test-pretui-toast-${part}]`) as Element),
    );
    assert.notOk(positions.includes(-1), 'every part renders');
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
      'each part follows the one before it, with the dismiss control last',
    );

    await triggerKeyEvent(document, 'keydown', 'F6');
    assert.strictEqual(
      document.activeElement,
      item.querySelector('[data-test-pretui-toast-action]'),
      'F6 reaches the action first, so Enter runs it',
    );
  });

  test('an action fires and dismisses; a controlled host is asked rather than told', async function (assert) {
    let acted = 0;
    let removed: string[] = [];
    let items: ToastItem[] = [
      { id: 'u', title: 'Archived', actionLabel: 'Undo', onAction: () => acted++ },
    ];
    let onDismiss = (id: string) => removed.push(id);

    await render(<template>
      <Toaster @toasts={{items}} @onDismiss={{onDismiss}} />
    </template>);

    let doIt = document.querySelector(
      '[data-test-pretui-toast-action]',
    ) as HTMLElement;
    await click(doIt);

    assert.strictEqual(acted, 1, 'the action ran');
    assert.deepEqual(
      removed,
      ['u'],
      'and the controlled host was asked to remove it rather than the component removing it itself',
    );
    assert.strictEqual(
      document.querySelectorAll('[data-test-pretui-toast-item]').length,
      1,
      'the toast is still there, because in controlled mode the parent owns the list',
    );
  });
});

// ── Usage pages ──────────────────────────────────────────────────────────
//
// The demo registry is what the gallery mounts. Rendering each page here is
// the cheap standing regression for it: a usage page that throws takes the
// whole gallery down, and it does so at a point far from the edit that caused
// it.

/* eslint-disable @typescript-eslint/no-explicit-any -- a DEMOS_* registry is
   Record<string, unknown> by contract; the gallery casts it the same way. */
const PAGES: Record<string, any> = DEMOS_TOASTER as Record<string, any>;

module('Pretui | Toaster | usage page', function (hooks) {
  setupCardTest(hooks);

  test('the Toaster usage page renders', async function (assert) {
    let Page = PAGES['Toaster'];
    assert.ok(Page, 'the page is in the registry');
    await render(<template><Page /></template>);
    assert.dom('[data-test-pretui-usage]').exists('the page mounted');
  });
});
