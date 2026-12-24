// Pretui — Tabs: tablist + yielded or caller-rendered panel. The underline
// is the same SlidingHighlight SegmentedControl wears, in its underline cut.
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { on } from '@ember/modifier';
import { fn } from '@ember/helper';
import { guidFor } from '@ember/object/internals';
import { modifier } from 'ember-modifier';
import { listen, rovingTabindex } from '../focus';
import { slidingHighlight, SlidingHighlight } from './sliding-highlight';
import { emit, firstDefined } from '../pretui-primitives';
import type { SegmentOption } from './segmented-control';

export interface TabsSignature {
  Args: {
    options?: SegmentOption[];
    /** alias — the canonical flat-collection noun */
    items?: SegmentOption[];
    value?: string;
    defaultValue?: string;
    onValueChange?: (value: string) => void;
    /** alias — the HTML/Mantine/Ant notify name */
    onChange?: (value: string) => void;
    /** the tab list's accessible name */
    label?: string;
    /** 'scroll' lets a list that doesn't fit scroll sideways, with an edge
     * fade and the selected tab kept in view; unset, tabs shrink to fit */
    overflow?: 'scroll';
    /** the id of a panel the caller renders elsewhere; every tab's
     * aria-controls points at it, and `tabIdFor` names the tab that labels it.
     * With a block, it names the panel Tabs renders. */
    panelId?: string;
  };
  Blocks: { default: [active: string] };
  Element: HTMLDivElement;
}

interface TabView {
  option: SegmentOption;
  id: string;
  active: boolean;
  /** the list's one tab stop */
  stop: boolean;
}

/** The id Tabs gives the tab for `value`, so a caller-rendered panel can be
 * `aria-labelledby={{tabIdFor panelId activeValue}}`. Whitespace is escaped
 * so a value can't split the IDREF list, and `%` too, so two values never
 * share an id. */
export function tabIdFor(panelId: string, value: string): string {
  let escaped = value.replace(
    /[%\s]/g,
    (c) => `%${c.charCodeAt(0).toString(16)};`,
  );
  return `${panelId}-tab-${escaped}`;
}

const STEP: Record<string, (index: number, count: number) => number> = {
  next: (i, n) => (i + 1) % n,
  previous: (i, n) => (i - 1 + n) % n,
  Home: () => 0,
  End: (_i, n) => n - 1,
};

function stepFor(event: KeyboardEvent, list: HTMLElement) {
  let rtl = getComputedStyle(list).direction === 'rtl';
  switch (event.key) {
    case 'ArrowRight':
      return STEP[rtl ? 'previous' : 'next'];
    case 'ArrowLeft':
      return STEP[rtl ? 'next' : 'previous'];
    default:
      return STEP[event.key];
  }
}

// Scroll mode: keep the selected tab in view, and mark which physical edges
// hide tabs so the CSS fades only those. Scroller has the same edge
// detection but also makes its viewport a Tab stop while it scrolls; a
// tablist must stay out of the Tab order (the active tab is the one stop), so
// Tabs keeps this smaller modifier.
const scrollTabs = modifier(
  (
    list: HTMLElement,
    [enabled, _value, _count]: [boolean, string | undefined, number],
  ) => {
    if (!enabled) {
      return;
    }
    let edges = () => {
      let sl = Math.abs(list.scrollLeft);
      let start = sl > 1;
      let end = sl + list.clientWidth < list.scrollWidth - 1;
      let rtl = getComputedStyle(list).direction === 'rtl';
      list.toggleAttribute('data-fade-left', rtl ? end : start);
      list.toggleAttribute('data-fade-right', rtl ? start : end);
    };
    // keep the selected tab clear of the edge fade; scroll-padding-inline
    // holds the fade width
    let reveal = () => {
      let active = list.querySelector<HTMLElement>('[data-state="active"]');
      if (!active) {
        return;
      }
      let a = active.getBoundingClientRect();
      let l = list.getBoundingClientRect();
      // rects are in viewport px, scrollLeft in the list's own px; they
      // differ under a scaled ancestor
      let scale = l.width / list.offsetWidth || 1;
      let fade =
        (parseFloat(getComputedStyle(list).scrollPaddingInlineStart) || 0) *
        scale;
      if (a.left < l.left + fade) {
        list.scrollLeft -= (l.left + fade - a.left) / scale;
      } else if (a.right > l.right - fade) {
        list.scrollLeft += (a.right - (l.right - fade)) / scale;
      }
    };
    reveal();
    edges();
    let resize =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            reveal();
            edges();
          });
    resize?.observe(list);
    // a web font or a label change resizes the tabs without resizing the list
    for (let tab of list.querySelectorAll('[role="tab"]')) {
      resize?.observe(tab);
    }
    list.addEventListener('scroll', edges, { passive: true });
    return () => {
      resize?.disconnect();
      list.removeEventListener('scroll', edges);
    };
  },
);

// The underline is the same shared primitive the SegmentedControl wears, in
// its `underline` cut: one <SlidingHighlight /> travelling along the rail
// instead of an ::after grown on whichever tab happens to be active. The
// modifier goes on the tablist rather than the outer wrapper so the yielded
// panel's own content can never be mistaken for the active tab.
export class Tabs extends Component<TabsSignature> {
  @tracked internal =
    this.args.defaultValue ??
    (this.args.options ?? this.args.items ?? [])[0]?.value;
  get options(): SegmentOption[] {
    return firstDefined(this.args.options, this.args.items) ?? [];
  }
  get value() {
    return this.args.value ?? this.internal;
  }
  pick = (option: SegmentOption) => {
    if (this.args.value === undefined) {
      this.internal = option.value;
    }
    emit([this.args.onValueChange, this.args.onChange], option.value);
  };
  get scrolls() {
    return this.args.overflow === 'scroll';
  }
  private guid = guidFor(this);
  get panelId() {
    return this.args.panelId || `${this.guid}-panel`;
  }
  // APG Tabs: one tab stop for the whole list, on the active tab, or on the
  // first tab when no option matches the value.
  get tabs(): TabView[] {
    let activeIndex = this.options.findIndex((o) => o.value === this.value);
    let stop = activeIndex === -1 ? 0 : activeIndex;
    return this.options.map((option, index) => ({
      option,
      id: tabIdFor(this.panelId, option.value),
      active: index === activeIndex,
      stop: index === stop,
    }));
  }
  get activeTabId() {
    return this.tabs.find((tab) => tab.active)?.id;
  }
  // Automatic activation: the arrow keys move focus and select together,
  // which APG recommends when every panel renders without a fetch.
  // A modified key is the browser's or the page's (Alt+Left is Back).
  onKeydown = (event: Event) => {
    if (
      !(event instanceof KeyboardEvent) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    let list = event.currentTarget as HTMLElement;
    let step = stepFor(event, list);
    let tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
    let index = tabs.indexOf(event.target as HTMLElement);
    let option = step ? this.options[step(index, tabs.length)] : undefined;
    if (!option || index === -1) {
      return;
    }
    event.preventDefault();
    this.pick(option);
    // A controlled parent may refuse the change; focus stays with the
    // selection rather than landing on a tab that isn't selected.
    if (this.value === option.value) {
      tabs[this.options.indexOf(option)]?.focus();
    }
  };
  <template>
    <div data-test-pretui-tabs ...attributes>
      <div
        class='pretui-tabs'
        role='tablist'
        aria-label={{@label}}
        data-overflow={{@overflow}}
        {{slidingHighlight}}
        {{scrollTabs this.scrolls this.value this.tabs.length}}
        {{listen 'keydown' this.onKeydown}}
        data-test-pretui-tablist
      >
        <SlidingHighlight @variant='underline' @thickness={{2}} @radius={{0}} />
        {{#each this.tabs key='@index' as |tab|}}
          <button
            type='button'
            role='tab'
            id={{tab.id}}
            aria-selected={{if tab.active 'true' 'false'}}
            aria-controls={{if
              (has-block)
              this.panelId
              (if @panelId this.panelId)
            }}
            class='pretui-tab'
            data-state={{if tab.active 'active'}}
            data-test-pretui-tab={{tab.option.value}}
            {{rovingTabindex tab.stop}}
            {{on 'click' (fn this.pick tab.option)}}
          >{{tab.option.label}}</button>
        {{/each}}
      </div>
      {{#if (has-block)}}
        <div
          role='tabpanel'
          id={{this.panelId}}
          aria-labelledby={{this.activeTabId}}
          tabindex='0'
          class='pretui-tabpanel'
          data-test-pretui-tabpanel
        >{{yield this.value}}</div>
      {{/if}}
    </div>
    <style scoped>
      @layer PretComponent {
        /* the 1px rail is an inset shadow, so it stays put while a
           scrolling list moves its tabs */
        .pretui-tabs {
          position: relative;
          display: flex;
          gap: var(--boxel-sp-xs);
          box-shadow: inset 0 -1px var(--border);
          isolation: isolate;
        }
        /* the mask gradient is alpha only; black is not a color here */
        .pretui-tabs[data-overflow='scroll'] {
          --_tabs-fade: var(--pretui-tabs-fade, 1.5rem);
          --_tabs-fade-left: 0px;
          --_tabs-fade-right: 0px;
          overflow-x: auto;
          overflow-y: hidden;
          scroll-padding-inline: var(--_tabs-fade);
          mask-image: linear-gradient(
            to right,
            transparent,
            black var(--_tabs-fade-left),
            black calc(100% - var(--_tabs-fade-right)),
            transparent
          );
        }
        .pretui-tabs[data-overflow='scroll'] .pretui-tab {
          flex-shrink: 0;
        }
        /* a plain vertical wheel can't scroll sideways, so where a mouse may
           be the only way in, a thin scrollbar stays; touch hides it */
        @media (hover: hover) and (pointer: fine) {
          .pretui-tabs[data-overflow='scroll'] {
            scrollbar-width: thin;
          }
        }
        @media not all and (hover: hover) and (pointer: fine) {
          .pretui-tabs[data-overflow='scroll'] {
            scrollbar-width: none;
          }
          .pretui-tabs[data-overflow='scroll']::-webkit-scrollbar {
            display: none;
          }
        }
        /* forced-colors drops box-shadows, so the rail needs a real edge */
        @media (forced-colors: active) {
          .pretui-tabs {
            border-bottom: 1px solid CanvasText;
          }
        }
        .pretui-tabs[data-fade-left] {
          --_tabs-fade-left: var(--_tabs-fade);
        }
        .pretui-tabs[data-fade-right] {
          --_tabs-fade-right: var(--_tabs-fade);
        }
        .pretui-tab {
          position: relative;
          height: 34px;
          padding: 0 var(--boxel-sp-xs);
          border: 0;
          background: none;
          font-family: inherit;
          font-size: var(--text-ui-md, 12.5px);
          font-weight: 500;
          letter-spacing: inherit;
          color: var(--muted-foreground);
          cursor: pointer;
          transition: color 150ms var(--pretui-ease-snap, ease);
        }
        @media (hover: hover) {
          .pretui-tab:hover {
            color: var(--foreground);
          }
        }
        /* inset, so a scrolling list never clips it and nothing moves; the
           host's unlayered button focus rule reads its offset from
           --host-outline-offset. The focused tab drops below the
           SlidingHighlight so the selection underline stays visible over
           the ring. */
        .pretui-tab:focus-visible {
          --host-outline-offset: -2px;
          z-index: -1;
          outline: 2px solid var(--ring);
          outline-offset: -2px;
        }
        .pretui-tab[data-state='active'] {
          color: var(--foreground);
        }
        /* the 2px accent bar is the shared SlidingHighlight in its underline
           cut: bottom edge of the tab box, square ends via a zero radius */
        .pretui-tabpanel {
          padding-top: var(--space-4, 11px);
        }
      }
    </style>
  </template>
}
