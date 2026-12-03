import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import { guidFor } from '@ember/object/internals';
import { next } from '@ember/runloop';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Button } from '@cardstack/pretui/components/button';
import { Tooltip } from '@cardstack/pretui/components/tooltip';
import {
  PointerTrack,
  safeEdgeFor,
  tracksPointer,
} from '@cardstack/pretui/focus';
import { not } from '@cardstack/pretui/helpers';
import { restartableTask, timeout } from 'ember-concurrency';
import { modifier } from 'ember-modifier';

import { cn, cssVar, eq } from '@cardstack/boxel-ui/helpers';

import type DashboardSections from './sections';
import type { DashboardSection } from './sections';

// How long the pointer rests on an entry before its flyout opens, so a sweep
// across the rail opens nothing; how long a hover-opened flyout outlasts the
// pointer leaving the rail; and how long a switch to another entry waits
// while the pointer is still traveling into the open flyout.
const HOVER_OPEN_DELAY_MS = 200;
const HOVER_CLOSE_DELAY_MS = 300;
const AIM_DELAY_MS = 300;

// Hover opens flyouts for a mouse alone. A finger enters an entry as it
// presses, so its hover would open the flyout the same press's click then
// toggles; pens are left out with it.
function isMouse(event: Event) {
  return (event as PointerEvent).pointerType === 'mouse';
}

interface Signature {
  Element: HTMLElement;
  Args: {
    sections: DashboardSections;
  };
}

// The dashboard's section rail: one icon per registered section, in page
// order, named on hover by its flyout's header, or by a tooltip when it has
// no flyout, and by a tooltip on keyboard focus. An entry jumps to its
// section and is marked while that section is being read; resting the mouse
// on one or pressing it opens its flyout.
export default class SectionRail extends Component<Signature> {
  @tracked private openId: string | null = null;
  // A flyout hover opened follows the pointer to other entries and closes
  // when it leaves the rail. A press (on its entry or inside it), or focus
  // inside it as the pointer leaves, pins it: hover then leaves it alone, as
  // it does a flyout a click or a key opened, until it is dismissed.
  private hoverOpened = false;
  private track = new PointerTrack();

  private flyoutId = (id: string) => `${guidFor(this)}-${id}-flyout`;
  private flyoutTitleId = (id: string) => `${guidFor(this)}-${id}-flyout-title`;

  private get flyoutOpen() {
    return Boolean(this.openId);
  }

  private get currentId() {
    return this.args.sections.currentId;
  }

  private railElement: HTMLElement | null = null;
  private flyoutElement: HTMLElement | null = null;

  // A flyout opened by hover or a tap leaves focus on the page, so Escape is
  // heard from anywhere, and a press outside the rail closes an open flyout.
  // Escape is heard in the capture phase, ahead of the page's other Escape
  // handlers, so the one press it takes reaches none of them. These live on
  // the rail, not the flyout: switching flyouts installs the next one before
  // the last one's teardown runs, which would remove the shared listeners.
  private captureRail = modifier((element: HTMLElement) => {
    this.railElement = element;
    document.addEventListener('keydown', this.onKeydown, true);
    document.addEventListener('pointerdown', this.onPointerDown);
    return () => {
      document.removeEventListener('keydown', this.onKeydown, true);
      document.removeEventListener('pointerdown', this.onPointerDown);
      this.railElement = null;
    };
  });

  private captureFlyout = modifier((element: HTMLElement) => {
    this.flyoutElement = element;
    return () => {
      if (this.flyoutElement === element) {
        this.flyoutElement = null;
      }
    };
  });

  // A delayed open can land after its section unregistered; that opens nothing.
  private show(section: DashboardSection | null, byHover: boolean) {
    let listed =
      section && this.args.sections.sections.includes(section) ? section : null;
    this.openId = listed?.flyout ? listed.id : null;
    this.hoverOpened = byHover && Boolean(this.openId);
  }

  // A flyout that holds focus stays put under hover, which would otherwise
  // remove the focused element with it.
  private flyoutHoldsFocus() {
    return Boolean(this.flyoutElement?.contains(document.activeElement));
  }

  private intentTask = restartableTask(
    async (delay: number, run: () => void) => {
      await timeout(delay);
      run();
    },
  );

  private isAimingAtOpenFlyout() {
    if (!this.flyoutElement) {
      return false;
    }
    this.track.edge = safeEdgeFor(
      this.flyoutElement.getBoundingClientRect(),
      'right',
    );
    return this.track.travellingToSubmenu;
  }

  // A pointer traveling into the open flyout may cross other entries on its
  // way; the switch to one waits while the pointer keeps moving, so a pointer
  // that comes to rest on it switches after all. The browser reports entering
  // an entry ahead of the move that crossed into it, so a wait doesn't count
  // that one move as the pointer moving on; a later wait counts every move.
  private switchTo(section: DashboardSection, restingAt?: number) {
    if (!this.hoverOpened || this.flyoutHoldsFocus()) {
      return;
    }
    let movedOn = restingAt === undefined || this.track.stamp > restingAt;
    if (movedOn && this.isAimingAtOpenFlyout()) {
      let stamp = this.track.stamp + (restingAt === undefined ? 1 : 0);
      this.intentTask.perform(AIM_DELAY_MS, () =>
        this.switchTo(section, stamp),
      );
      return;
    }
    this.show(section, true);
  }

  // With no flyout open, resting on an entry opens its flyout; with one hover
  // opened, moving to another entry switches to its flyout.
  @action private hoverEntry(section: DashboardSection, event: Event) {
    if (!isMouse(event)) {
      return;
    }
    // A drag across the rail opens nothing.
    if ((event as PointerEvent).buttons !== 0) {
      return;
    }
    this.intentTask.cancelAll();
    // A flyout whose section unregistered while open is gone already.
    let openId = this.openId;
    if (openId && !this.args.sections.sections.some((s) => s.id === openId)) {
      this.show(null, false);
    }
    if (this.openId === section.id) {
      return;
    }
    if (this.openId) {
      if (this.hoverOpened) {
        this.switchTo(section);
      }
    } else if (section.flyout) {
      this.intentTask.perform(HOVER_OPEN_DELAY_MS, () =>
        this.show(section, true),
      );
    }
  }

  @action private leaveEntry(event: Event) {
    if (isMouse(event)) {
      this.intentTask.cancelAll();
    }
  }

  // The flyouts sit inside the rail, so the pointer leaves the rail only
  // once it is off both the entries and the open flyout.
  @action private leaveRail(event: Event) {
    if (isMouse(event) && this.hoverOpened) {
      this.intentTask.perform(HOVER_CLOSE_DELAY_MS, () => {
        if (!this.hoverOpened) {
          return;
        }
        if (this.flyoutHoldsFocus()) {
          this.hoverOpened = false;
        } else {
          this.show(null, false);
        }
      });
    }
  }

  @action private enterRail(event: Event) {
    if (isMouse(event)) {
      this.intentTask.cancelAll();
    }
  }

  @action private onPointerDown(event: Event) {
    let target = event.target as Node;
    if (this.flyoutElement?.contains(target)) {
      this.intentTask.cancelAll();
      this.hoverOpened = false;
    } else if (this.openId && !this.railElement?.contains(target)) {
      this.closeFlyout();
    }
  }

  // Focus leaving the rail closes its flyout. Focus can leave in the middle
  // of a render (a pick inside a flyout removes the focused row), so it waits
  // for the next run loop.
  @action private onFocusOut(event: Event) {
    let { currentTarget, relatedTarget } = event as FocusEvent;
    if ((currentTarget as HTMLElement).contains(relatedTarget as Node)) {
      return;
    }
    next(() => {
      if (this.isDestroying || this.isDestroyed) {
        return;
      }
      // A click on a part of the rail that takes no focus blurs it too; the
      // pointer still over the rail keeps it.
      if (this.railElement?.matches(':hover')) {
        return;
      }
      this.intentTask.cancelAll();
      this.show(null, false);
    });
  }

  @action private onKeydown(event: Event) {
    if ((event as KeyboardEvent).key !== 'Escape') {
      return;
    }
    this.intentTask.cancelAll();
    if (!this.openId) {
      return;
    }
    event.stopPropagation();
    this.closeFlyout();
  }

  // A press jumps to the section and toggles its flyout. A pointer's click on
  // the entry whose flyout hover opened keeps it, past the pointer leaving
  // the rail; a key's click, which has no detail count, closes it.
  @action private jumpTo(section: DashboardSection, event: Event) {
    this.intentTask.cancelAll();
    let keep =
      this.hoverOpened &&
      this.openId === section.id &&
      (event as MouseEvent).detail > 0;
    this.show(keep || this.openId !== section.id ? section : null, false);
    this.args.sections.scrollTo(section.id);
  }

  @action private showSection(section: DashboardSection) {
    this.args.sections.scrollTo(section.id);
  }

  // Focus inside the flyout would be lost with it, so it goes back to the
  // flyout's entry first.
  @action private closeFlyout() {
    this.intentTask.cancelAll();
    if (this.openId && this.flyoutElement?.contains(document.activeElement)) {
      this.railElement
        ?.querySelector<HTMLElement>(
          `[data-section-rail-entry="${this.openId}"]`,
        )
        ?.focus();
    }
    this.show(null, false);
  }

  <template>
    <nav
      class={{cn 'section-rail' has-flyout=this.flyoutOpen}}
      aria-label='Dashboard sections'
      data-theme='dark'
      style={{cssVar _rail-count=@sections.sections.length}}
      {{this.captureRail}}
      {{tracksPointer this.track}}
      {{on 'pointerenter' this.enterRail}}
      {{on 'pointerleave' this.leaveRail}}
      {{on 'focusout' this.onFocusOut}}
      data-test-section-rail
      ...attributes
    >
      {{#each @sections.sections key='id' as |section index|}}
        {{#let
          (eq this.currentId section.id) (eq this.openId section.id)
          as |isCurrent isOpen|
        }}
          <div
            class='rail-item'
            style={{cssVar _rail-item-index=index}}
            {{on 'pointerenter' (fn this.hoverEntry section)}}
            {{on 'pointerleave' this.leaveEntry}}
            data-test-section-rail-item={{section.id}}
          >
            {{! On an entry with a flyout, keyboard focus alone shows the
                tooltip: hover opens the flyout, whose header names the
                section. Hidden while a flyout is open, which covers where the
                tooltips below it would show. }}
            <Tooltip
              @content={{section.label}}
              @side='right'
              @labels={{true}}
              @hover={{not section.flyout}}
              @disabled={{this.flyoutOpen}}
            >
              <Button
                class={{cn 'rail-button' is-current=isCurrent}}
                @tone={{if isOpen 'neutral' (if isCurrent 'primary' 'neutral')}}
                @appearance={{if isOpen 'filled' 'plain'}}
                @icon={{section.icon}}
                aria-current={{if isCurrent 'location'}}
                aria-expanded={{if section.flyout (if isOpen 'true' 'false')}}
                aria-controls={{if isOpen (this.flyoutId section.id)}}
                data-section-rail-entry={{section.id}}
                {{on 'click' (fn this.jumpTo section)}}
                data-test-section-rail-entry={{section.id}}
              />
            </Tooltip>
            {{#if isOpen}}
              {{#if section.flyout}}
                <div class='flyout'>
                  <div
                    id={{this.flyoutId section.id}}
                    class='flyout-panel'
                    role='group'
                    aria-labelledby={{this.flyoutTitleId section.id}}
                    {{this.captureFlyout}}
                    data-test-section-rail-flyout={{section.id}}
                  >
                    <section.flyout
                      @close={{this.closeFlyout}}
                      @titleId={{this.flyoutTitleId section.id}}
                      @showSection={{fn this.showSection section}}
                    />
                  </div>
                </div>
              {{/if}}
            {{/if}}
          </div>
        {{/let}}
      {{/each}}
    </nav>

    <style scoped>
      /* How faded in the open flyout is, 0 to 1. Registered so it
         interpolates; unregistered (an older browser), the flyout appears
         halfway through the fade, without fading. */
      @property --_host-section-rail-flyout-in {
        syntax: '<number>';
        inherits: true;
        initial-value: 1;
      }
      .section-rail {
        --_rail-pad: var(--boxel-sp-4xs);
        --_rail-width: calc(
          var(--container-button-size) + 2 * var(--_rail-pad) + 2px
        );
        --_rail-radius: var(--boxel-border-radius-lg);
        --_rail-glass: color-mix(
          in oklch,
          var(--host-dashboard-background) 72%,
          transparent
        );
        --_rail-ring: color-mix(
          in oklch,
          var(--boxel-highlight) 70%,
          transparent
        );
        --_rail-shadow: color-mix(in oklch, var(--boxel-dark) 45%, transparent);
        --_rail-ease: cubic-bezier(0.2, 0.8, 0.2, 1);
        --_rail-flyout-fade: 100ms;
        /* Read by the flyout too, which must fit between them. */
        --_rail-gap: var(--boxel-sp-4xs);
        --_rail-top: calc(
          var(--operator-mode-top-bar-item-height) + 2 *
            var(--operator-mode-spacing)
        );
        --_rail-bottom: calc(
          var(--operator-mode-bottom-bar-item-height) + 2 *
            var(--operator-mode-spacing)
        );
        /* A short window shrinks the entries until they fit between the bars,
           down to a 24px target. */
        --_rail-entry-size: max(
          1.5rem,
          min(
            var(--container-button-size),
            (
                100dvh - var(--_rail-top) - var(--_rail-bottom) - 2 *
                  var(--_rail-pad) - 2px - (var(--_rail-count) - 1) *
                  var(--_rail-gap)
              ) /
              var(--_rail-count)
          )
        );

        /* Centered on the column the wordmark already stands in, below the
           top bar, as tall as its entries and never past the bottom bar. */
        position: absolute;
        top: var(--_rail-top);
        max-height: calc(100% - var(--_rail-top) - var(--_rail-bottom));
        left: calc(var(--operator-mode-spacing) - var(--_rail-pad));
        z-index: var(--host-dashboard-rail-z-index);
        display: flex;
        flex-direction: column;
        gap: var(--_rail-gap);
        box-sizing: border-box;
        width: var(--_rail-width);
        padding: var(--_rail-pad);
        border: 1px solid var(--boxel-light-10);
        border-radius: calc(var(--_rail-radius) + var(--_rail-pad));
        background-color: var(--_rail-glass);
        backdrop-filter: blur(1.125rem) saturate(140%);
        box-shadow:
          0 1.5rem 3rem var(--_rail-shadow),
          inset 0 1px 0 var(--boxel-light-10);
        color: var(--foreground);
      }

      .rail-item {
        position: relative;
      }
      .rail-button {
        --pretui-button-h: var(--_rail-entry-size);
        --pretui-button-px: 0;
        --pretui-button-radius: var(--_rail-radius);
        --pretui-button-min-w: var(--container-button-size);
      }
      /* The section being read. The filled wordmark above already says which
         screen this is, so the rail marks its section with a ring, never a
         second fill; an open entry's fill is the neutral one. */
      .rail-button.is-current {
        box-shadow: inset 0 0 0 1.5px var(--_rail-ring);
      }
      .flyout {
        /* The viewport, not a container: the rail stands outside the
           dashboard. A phone leaves the flyout the width past the rail. */
        --_flyout-width: min(
          20rem,
          100vw - var(--_rail-width) + var(--_rail-pad) - var(--boxel-sp-sm) -
            2 * var(--operator-mode-spacing)
        );
        /* No taller than the room from its entry down to the bottom bar,
           since the main panel clips whatever runs past the viewport. */
        --_flyout-max-height: min(
          26rem,
          100dvh - var(--_rail-top) - var(--_rail-bottom) -
            var(--_rail-item-index) *
            (var(--_rail-entry-size) + var(--_rail-gap))
        );
        position: absolute;
        top: calc(-1 * var(--_rail-pad));
        left: 100%;
        padding-left: var(--boxel-sp-sm);
        opacity: var(--_host-section-rail-flyout-in);
      }
      .flyout-panel {
        /* The width a flyout's content lays out in; a row that must fill it
           exactly, as a truncating name does, reads it. */
        --section-rail-flyout-content-width: calc(
          var(--_flyout-width) - 2 * var(--boxel-sp-xs) - 2px
        );
        width: var(--_flyout-width);
        max-height: var(--_flyout-max-height);
        overflow-y: auto;
        overscroll-behavior: contain;
        box-sizing: border-box;
        padding: var(--boxel-sp-xs);
        border: 1px solid var(--boxel-light-10);
        border-radius: var(--boxel-border-radius-xl);
        background-color: var(--boxel-700);
        box-shadow: 0 1.5rem 3.5rem var(--_rail-shadow);
        color: var(--foreground);
      }
      /* A flyout fades in on the rail, which stays while flyouts switch, so
         the fade plays when the first one opens and never on a switch. */
      .section-rail.has-flyout {
        animation: flyout-in var(--_rail-flyout-fade) var(--_rail-ease);
      }
      @keyframes flyout-in {
        from {
          --_host-section-rail-flyout-in: 0;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .section-rail.has-flyout {
          animation: none;
        }
      }
    </style>
  </template>
}
