import type { TemplateOnlyComponent } from '@ember/component/template-only';
import {
  click,
  find,
  findAll,
  focus,
  rerender,
  settled,
  triggerEvent,
  triggerKeyEvent,
  waitUntil,
} from '@ember/test-helpers';

import GlimmerComponent from '@glimmer/component';

import { module, test } from 'qunit';

import { IconPlus } from '@cardstack/boxel-ui/icons';

import SectionRail from '@cardstack/host/components/operator-mode/dashboard/section-rail';
import DashboardSections, {
  type DashboardSection,
  type SectionFlyoutSignature,
} from '@cardstack/host/components/operator-mode/dashboard/sections';

import { renderComponent } from '../../helpers/render-component';
import { setupRenderingTest } from '../../helpers/setup';

const RAIL = '[data-test-section-rail]';
const SHELF_ITEM = '[data-test-section-rail-item="shelf"]';
const NOTES_ITEM = '[data-test-section-rail-item="notes"]';

// Dispatched as a browser does, without settling, so a test can step inside
// the rail's hover delays: enter and leave don't bubble.
function pointer(
  selector: string,
  type: 'pointerenter' | 'pointerleave',
  init: PointerEventInit = {},
) {
  find(selector)!.dispatchEvent(
    new PointerEvent(type, { pointerType: 'mouse', ...init }),
  );
}

function move(clientX: number, clientY: number) {
  document.dispatchEvent(
    new PointerEvent('pointermove', {
      pointerType: 'mouse',
      clientX,
      clientY,
    }),
  );
}

const ShelfFlyout: TemplateOnlyComponent<SectionFlyoutSignature> = <template>
  <span id={{@titleId}}>Shelf picks</span>
</template>;

const RowFlyout: TemplateOnlyComponent<SectionFlyoutSignature> = <template>
  <span id={{@titleId}}>Picks</span>
  <button type='button' data-test-flyout-row>Pick</button>
</template>;

module('Integration | section-rail', function (hooks) {
  setupRenderingTest(hooks);

  test('lists sections in page order, each named by its tooltip, and names a flyout by its title', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          {{! Registered in the reverse of page order. }}
          <section {{sections.register notes}} data-test-notes></section>
          <section {{sections.register shelf}} data-test-shelf></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    assert.deepEqual(
      findAll('[data-test-section-rail-entry]').map((el) =>
        el.getAttribute('data-test-section-rail-entry'),
      ),
      ['notes', 'shelf'],
      'entries follow the page',
    );
    assert
      .dom(
        '[data-test-section-rail-item="shelf"] [data-test-pretui-tooltip] [role="tooltip"]',
      )
      .hasText('Shelf');
    assert
      .dom('[data-test-section-rail-entry="shelf"]')
      .hasAttribute(
        'aria-labelledby',
        find('[data-test-section-rail-item="shelf"] [role="tooltip"]')!.id,
        'the tooltip names the icon',
      );
    assert
      .dom('[data-test-section-rail-item="notes"] [role="tooltip"]')
      .hasText('Notes');
    assert
      .dom('[data-test-section-rail-entry="notes"]')
      .hasAttribute('aria-current', 'location', 'the first section is current');

    await focus('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('focus alone leaves the flyout closed');

    // As a browser does for Enter on a button: the key, then its click.
    await triggerKeyEvent(
      '[data-test-section-rail-entry="shelf"]',
      'keydown',
      'Enter',
    );
    await click('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-entry="shelf"]')
      .hasAttribute('aria-expanded', 'true');
    let flyout = find('[data-test-section-rail-flyout="shelf"]')!;
    let title = document.getElementById(
      flyout.getAttribute('aria-labelledby')!,
    );
    assert.strictEqual(title?.textContent, 'Shelf picks');

    await triggerKeyEvent(
      '[data-test-section-rail-entry="shelf"]',
      'keydown',
      'Enter',
    );
    await click('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('pressing Enter again closes it');
    assert
      .dom('[data-test-section-rail-entry="shelf"]')
      .hasAttribute('aria-expanded', 'false');
  });

  test('resting the mouse on an entry opens its flyout and hides its tooltip, and leaves focus where it was', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    const SHELF_TIP =
      '[data-test-section-rail-item="shelf"] [data-test-pretui-tooltip]';
    const NOTES_TIP =
      '[data-test-section-rail-item="notes"] [data-test-pretui-tooltip]';

    await triggerEvent(SHELF_TIP, 'mouseenter');
    pointer(SHELF_ITEM, 'pointerenter');
    await rerender();
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('the flyout waits for the pointer to rest');
    assert
      .dom(`${SHELF_TIP} [role="tooltip"]`)
      .hasAttribute(
        'data-open',
        'true',
        'the tooltip names the entry meanwhile',
      );

    await settled();
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();
    assert
      .dom(`${SHELF_TIP} [role="tooltip"]`)
      .doesNotHaveAttribute('data-open', 'the flyout names it instead');
    assert
      .dom('[data-test-section-rail-entry="shelf"]')
      .isNotFocused('hover moves no focus');

    // A press inside pins the flyout, so it stays as the mouse moves on.
    await triggerEvent(
      '[data-test-section-rail-flyout="shelf"]',
      'pointerdown',
      {
        pointerType: 'mouse',
      },
    );
    pointer(SHELF_ITEM, 'pointerleave');
    await triggerEvent(SHELF_TIP, 'mouseleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await triggerEvent(NOTES_TIP, 'mouseenter');
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .doesNotHaveAttribute(
        'data-open',
        'no tooltip shows over the open flyout',
      );

    await triggerKeyEvent(document.body, 'keydown', 'Escape');
    assert.dom('[data-test-section-rail-flyout]').doesNotExist();
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .doesNotHaveAttribute(
        'data-open',
        'nor, after Escape, on the entry the mouse rests on',
      );
    await focus('[data-test-section-rail-entry="shelf"]');
    assert
      .dom(`${SHELF_TIP} [role="tooltip"]`)
      .hasAttribute(
        'data-open',
        'true',
        'other tooltips come back once it closes',
      );

    await click('[data-test-section-rail-entry="shelf"]');
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();
    await triggerKeyEvent(document.body, 'keydown', 'Escape');
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .doesNotHaveAttribute('data-open');
    await focus('[data-test-section-rail-entry="notes"]');
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .hasAttribute(
        'data-open',
        'true',
        'keyboard focus names that entry all the same',
      );
    await focus('[data-test-section-rail-entry="shelf"]');

    pointer(NOTES_ITEM, 'pointerleave');
    await triggerEvent(NOTES_TIP, 'mouseleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await triggerEvent(NOTES_TIP, 'mouseenter');
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .hasAttribute(
        'data-open',
        'true',
        'its tooltip shows again once the mouse leaves and comes back',
      );

    pointer(NOTES_ITEM, 'pointerleave');
    await triggerEvent(NOTES_TIP, 'mouseleave');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await triggerEvent(NOTES_TIP, 'mouseenter');
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('moving to an entry with no flyout closes it');
    assert
      .dom(`${NOTES_TIP} [role="tooltip"]`)
      .hasAttribute('data-open', 'true', 'and that entry is named');
  });

  test('a sweep across the rail opens nothing, and neither do touch or a pen', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    pointer(RAIL, 'pointerenter');
    pointer(SHELF_ITEM, 'pointerenter');
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    pointer(NOTES_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await settled();
    assert.dom('[data-test-section-rail-flyout]').doesNotExist('a sweep');

    pointer(SHELF_ITEM, 'pointerenter', { pointerType: 'touch' });
    await settled();
    assert.dom('[data-test-section-rail-flyout]').doesNotExist('a touch');

    pointer(SHELF_ITEM, 'pointerenter', { pointerType: 'pen' });
    await settled();
    assert.dom('[data-test-section-rail-flyout]').doesNotExist('a pen');

    await click('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('its tap still opens the flyout');
  });

  test('the mouse moving to another entry switches flyouts, unless it is on its way into the open flyout', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();

    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await settled();
    assert.dom('[data-test-section-rail-flyout="notes"]').exists();
    assert.dom('[data-test-section-rail-flyout="shelf"]').doesNotExist();

    pointer(NOTES_ITEM, 'pointerleave');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();

    // A path straight at the middle of the flyout's near edge, which holds at
    // any scale the test container is drawn at.
    let flyout = find(
      '[data-test-section-rail-flyout="shelf"]',
    )!.getBoundingClientRect();
    let middle = flyout.top + flyout.height / 2;
    let aimFrom = (distance: number) =>
      move(flyout.left - distance, middle - distance / 10);

    // In a browser's order: the entry is entered ahead of the move that
    // crossed into it.
    aimFrom(50);
    aimFrom(40);
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    aimFrom(20);
    aimFrom(10);
    // Rendered without waiting out the switch's delay.
    await rerender();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('the flyout holds while the pointer crosses another entry');
    assert.dom('[data-test-section-rail-flyout="notes"]').doesNotExist();

    pointer(NOTES_ITEM, 'pointerleave');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('crossing an entry on the way into the flyout keeps it');
    assert.dom('[data-test-section-rail-flyout="notes"]').doesNotExist();

    aimFrom(50);
    aimFrom(40);
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    aimFrom(20);
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="notes"]')
      .exists('a pointer that stops short on an entry switches to it');

    await click('[data-test-section-rail-entry="notes"]', { detail: 1 });
    assert
      .dom('[data-test-section-rail-flyout="notes"]')
      .exists('a pointer press on the entry hover switched to keeps it open');
  });

  test('a flyout hover opened closes once the pointer leaves the rail and its flyout, and a press keeps it open', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    pointer(RAIL, 'pointerenter');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    assert.dom('[data-test-section-rail-flyout="shelf"]').exists();

    pointer(SHELF_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    pointer(RAIL, 'pointerenter');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('coming back within the grace period keeps it');

    pointer(RAIL, 'pointerleave');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('leaving the rail closes it');

    pointer(RAIL, 'pointerenter');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    await click('[data-test-section-rail-entry="shelf"]', { detail: 1 });
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a pointer press on its entry keeps it open');

    pointer(SHELF_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a pressed flyout outlasts the pointer leaving');

    await click('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('the next press closes it');

    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    // As a browser does for Enter on a button: the key, then its click.
    await triggerKeyEvent(
      '[data-test-section-rail-entry="shelf"]',
      'keydown',
      'Enter',
    );
    await click('[data-test-section-rail-entry="shelf"]');
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('Enter closes a flyout hover opened');

    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    await triggerEvent(
      '[data-test-section-rail-flyout="shelf"]',
      'pointerdown',
    );
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a press inside it keeps it past the pointer leaving');
    await click('[data-test-section-rail-entry="shelf"]', { detail: 1 });
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('and then a press on its entry closes it');

    pointer(SHELF_ITEM, 'pointerenter', { buttons: 1 });
    await settled();
    assert
      .dom('[data-test-section-rail-flyout]')
      .doesNotExist('a drag across the entry opens nothing');

    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await triggerEvent(
      '[data-test-section-rail-flyout="shelf"]',
      'pointerdown',
      {
        pointerType: 'touch',
      },
    );
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a press inside it during the grace period keeps it');
  });

  test('hover leaves a flyout a click or a key opened in place, and only a press switches it', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    await click('[data-test-section-rail-entry="shelf"]', { detail: 1 });
    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a clicked flyout stays under the pointer moving on');
    assert.dom('[data-test-section-rail-flyout="notes"]').doesNotExist();

    pointer(NOTES_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('and past the pointer leaving the rail');

    await click('[data-test-section-rail-entry="notes"]', { detail: 1 });
    assert
      .dom('[data-test-section-rail-flyout="notes"]')
      .exists('a press on another entry switches it');
    assert.dom('[data-test-section-rail-flyout="shelf"]').doesNotExist();

    await triggerKeyEvent(document.body, 'keydown', 'Escape');
    await focus('[data-test-section-rail-entry="shelf"]');
    await triggerKeyEvent(
      '[data-test-section-rail-entry="shelf"]',
      'keydown',
      'Enter',
    );
    await click('[data-test-section-rail-entry="shelf"]');
    pointer(RAIL, 'pointerenter');
    pointer(NOTES_ITEM, 'pointerenter');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('a flyout Enter opened stays under a passing pointer');
    assert.dom('[data-test-section-rail-flyout="notes"]').doesNotExist();
  });

  test('a hover-opened flyout that holds focus stays open, and hover moves nothing out from under it', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: RowFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
      flyout: RowFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    pointer(RAIL, 'pointerenter');
    pointer(SHELF_ITEM, 'pointerenter');
    await settled();
    await focus(
      '[data-test-section-rail-flyout="shelf"] [data-test-flyout-row]',
    );

    pointer(SHELF_ITEM, 'pointerleave');
    pointer(NOTES_ITEM, 'pointerenter');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"]')
      .exists('another entry does not switch it away');

    pointer(NOTES_ITEM, 'pointerleave');
    pointer(RAIL, 'pointerleave');
    await settled();
    assert
      .dom('[data-test-section-rail-flyout="shelf"] [data-test-flyout-row]')
      .isFocused('leaving the rail does not close it');
  });

  test('a press on another entry switches flyouts, and a press outside the rail closes it', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <section {{sections.register notes}}></section>
          <SectionRail @sections={{sections}} />
          <div data-test-outside></div>
        </template>
      },
    );

    await click('[data-test-section-rail-entry="shelf"]');
    await click('[data-test-section-rail-entry="notes"]');
    assert.dom('[data-test-section-rail-flyout="notes"]').exists();
    assert.dom('[data-test-section-rail-flyout="shelf"]').doesNotExist();

    await triggerEvent('[data-test-outside]', 'pointerdown');
    assert.dom('[data-test-section-rail-flyout]').doesNotExist();
  });

  test('Escape that closes a flyout reaches no other listener on the page', async function (assert) {
    let sections = new DashboardSections();
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
      flyout: ShelfFlyout,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <section {{sections.register shelf}}></section>
          <SectionRail @sections={{sections}} />
        </template>
      },
    );

    let heard = 0;
    let listener = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        heard++;
      }
    };
    document.addEventListener('keydown', listener);
    try {
      await click('[data-test-section-rail-entry="shelf"]');
      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert.dom('[data-test-section-rail-flyout]').doesNotExist();
      assert.strictEqual(heard, 0, 'the page never hears it');

      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert.strictEqual(heard, 1, 'with no flyout open, Escape goes on');

      pointer(SHELF_ITEM, 'pointerenter');
      await settled();
      assert.dom('[data-test-section-rail-flyout="shelf"]').exists();
      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert
        .dom('[data-test-section-rail-flyout]')
        .doesNotExist('Escape closes a flyout hover opened, too');
      assert.strictEqual(heard, 1, 'before the page hears it');

      pointer(SHELF_ITEM, 'pointerleave');
      pointer(SHELF_ITEM, 'pointerenter');
      await triggerKeyEvent(document.body, 'keydown', 'Escape');
      assert
        .dom('[data-test-section-rail-flyout]')
        .doesNotExist('Escape during the wait cancels the open');
      assert.strictEqual(heard, 2, 'and goes on to the page');
    } finally {
      document.removeEventListener('keydown', listener);
    }
  });

  test('marks the section being read as the page scrolls, and holds a jumped-to section until the user scrolls', async function (assert) {
    let sections = new DashboardSections();
    let intro: DashboardSection = {
      id: 'intro',
      label: 'Intro',
      icon: IconPlus,
    };
    let shelf: DashboardSection = {
      id: 'shelf',
      label: 'Shelf',
      icon: IconPlus,
    };
    let notes: DashboardSection = {
      id: 'notes',
      label: 'Notes',
      icon: IconPlus,
    };

    await renderComponent(
      class TestDriver extends GlimmerComponent {
        <template>
          <div class='scroller' {{sections.trackScroller}} data-test-scroller>
            {{! Ahead of the page, as the dashboard's frosted band is. }}
            <div></div>
            <div>
              <section
                class='tall'
                {{sections.register intro}}
                data-test-intro
              ></section>
              <section
                class='tall'
                {{sections.register shelf}}
                data-test-shelf
              ></section>
              {{! Too short to reach the reading line, even at the bottom. }}
              <section class='short' {{sections.register notes}}></section>
            </div>
          </div>
          <SectionRail @sections={{sections}} />
          <style scoped>
            .scroller {
              position: relative;
              height: 10rem;
              overflow-y: auto;
            }
            .tall {
              height: 20rem;
            }
            .short {
              height: 2rem;
            }
          </style>
        </template>
      },
    );

    let scroller = find('[data-test-scroller]') as HTMLElement;
    let scrollTo = async (top: number) => {
      scroller.scrollTop = top;
      await triggerEvent(scroller, 'scroll');
    };
    let current = () =>
      find(
        '[data-test-section-rail-entry][aria-current="location"]',
      )?.getAttribute('data-test-section-rail-entry');
    let maxScrollTop = scroller.scrollHeight - scroller.clientHeight;

    assert.strictEqual(current(), 'intro', 'the top of the page is the first');

    await scrollTo((find('[data-test-shelf]') as HTMLElement).offsetTop);
    assert.strictEqual(current(), 'shelf', 'past the reading line');

    await scrollTo(maxScrollTop);
    assert.strictEqual(
      current(),
      'notes',
      'the bottom of the page is the last',
    );

    await scrollTo(0);
    assert.strictEqual(current(), 'intro');

    await click('[data-test-section-rail-entry="notes"]');
    assert.strictEqual(current(), 'notes', 'a jump marks its section at once');
    await waitUntil(() => scroller.scrollTop >= maxScrollTop - 1, {
      timeout: 5000,
    });

    await scrollTo(0);
    assert.strictEqual(
      current(),
      'notes',
      'a scroll the user did not make keeps the jumped-to section',
    );

    await triggerEvent(scroller, 'wheel');
    assert.strictEqual(
      current(),
      'intro',
      'a scroll by hand hands the section back to the scroll-spy',
    );

    // The reading line sits in the intro, short of the shelf.
    await scrollTo((find('[data-test-shelf]') as HTMLElement).offsetTop / 2);
    assert.strictEqual(current(), 'intro');
    // The intro shrinks and pulls the shelf up past the reading line, with
    // no scroll.
    (find('[data-test-intro]') as HTMLElement).style.height = '5rem';
    await waitUntil(() => current() === 'shelf', { timeout: 2000 });
    assert.strictEqual(current(), 'shelf', 'a section resizing moves the mark');
  });
});
