// Pretui — SplitPanes: panes that share a row or column, with dividers that resize them.
import { isDestroying } from '@ember/destroyable';
import { scheduleOnce } from '@ember/runloop';
import { htmlSafe } from '@ember/template';
import Component from '@glimmer/component';
import { cached, tracked } from '@glimmer/tracking';
import type { WithBoundArgs } from '@glint/template';
import { modifier } from 'ember-modifier';
import {
  defaultLayout,
  dragDivider,
  moveDivider,
  moveDividerToLimit,
  openPane,
  sameLayout,
  stepDivider,
  type PaneConstraints,
} from '../internal/split-layout';

// Percent of the group per arrow key press. Shift moves four steps, as on
// ResizeHandle.
const KEY_STEP = 5;

// A press that moves the pointer less than this is a click, not a drag, so a
// double-click that wobbles still closes a pane. A finger drifts further than
// a mouse during a tap.
const DRAG_THRESHOLD_PX = 4;
const TOUCH_DRAG_THRESHOLD_PX = 10;

function precedes(a: Node, b: Node): boolean {
  return Boolean(a.compareDocumentPosition(b) & a.DOCUMENT_POSITION_FOLLOWING);
}

interface SplitPaneSignature {
  Args: {
    group: SplitPanes;
    /** Starting size, percent of the group. Panes that set none share what
     * the others leave. */
    defaultSize?: number | null;
    /** Smallest size, percent. A collapsible pane closes below it. */
    minSize?: number | null;
    /** Largest size, percent. */
    maxSize?: number | null;
    /** Whether the pane can close to nothing. Default `true`. */
    collapsible?: boolean;
  };
  Blocks: { default: [] };
  Element: HTMLDivElement;
}

class SplitPane extends Component<SplitPaneSignature> {
  element!: HTMLElement;

  get constraints(): PaneConstraints {
    let { collapsible, defaultSize, maxSize, minSize } = this.args;
    return {
      collapsible: collapsible ?? true,
      defaultSize: defaultSize ?? undefined,
      maxSize: maxSize ?? undefined,
      minSize: minSize ?? undefined,
    };
  }
  private get size(): number | undefined {
    return this.args.group.sizeOf(this);
  }
  private get isClosed(): boolean {
    return this.size === 0;
  }
  private get style() {
    // Until the group has laid out its panes, a pane goes by its own default.
    return htmlSafe(`flex-grow: ${this.size ?? this.args.defaultSize ?? 1}`);
  }

  private register = modifier((element: HTMLElement) => {
    let { group } = this.args;
    this.element = element;
    group.addPane(this);
    return () => group.removePane(this);
  });

  <template>
    {{! A closed pane's content is out of sight, so it leaves the tab order. }}
    <div
      class='pretui-split-pane'
      style={{this.style}}
      inert={{this.isClosed}}
      {{this.register}}
      data-test-pretui-split-pane
      ...attributes
    >{{yield}}</div>
    <style scoped>
      @layer PretComponent {
        .pretui-split-pane {
          flex-basis: 0;
          flex-shrink: 1;
          overflow: hidden;
        }
      }
    </style>
  </template>
}

interface SplitHandleSignature {
  Args: { group: SplitPanes };
  Element: HTMLDivElement;
}

class SplitHandle extends Component<SplitHandleSignature> {
  @tracked private element?: HTMLElement;
  @tracked private dragging = false;

  // The pane before the handle, whose size the separator reports.
  private get index(): number | undefined {
    return this.element && this.args.group.paneIndexBefore(this.element);
  }
  // The separator is the line between the panes, so it runs across them.
  private get lineOrientation(): 'vertical' | 'horizontal' {
    return this.args.group.orientation === 'horizontal'
      ? 'vertical'
      : 'horizontal';
  }
  @cached
  private get range() {
    return this.index === undefined
      ? undefined
      : this.args.group.rangeOf(this.index);
  }

  // Which panes beside the handle are closed. With no pane there, reaching
  // over it would cover the next handle.
  private get closedSides(): string | undefined {
    if (this.index === undefined) {
      return undefined;
    }
    let { before, after } = this.args.group.closedBeside(this.index);
    return (
      [before && 'before', after && 'after'].filter(Boolean).join(' ') ||
      undefined
    );
  }

  private interact = modifier((handle: HTMLElement) => {
    this.element = handle;
    // 1 when a move right or down grows the pane before the handle. Read for
    // each gesture, so a `dir` change is honored.
    let direction = () =>
      this.args.group.orientation === 'horizontal' &&
      getComputedStyle(handle).direction === 'rtl'
        ? -1
        : 1;

    // Pointer capture keeps every event of a drag on the handle, so it needs
    // no document listeners, and the handle's cursor holds wherever the
    // pointer goes. Each move applies the total travel from the press, so
    // rounding can't drift. One pointer owns the drag: a second finger
    // neither restarts nor steers it.
    let drag:
      | {
          pointerId: number;
          from: number;
          percentPerPx: number;
          threshold: number;
          move: ReturnType<SplitPanes['startMove']>;
        }
      | undefined;
    let coordOf = (e: PointerEvent) =>
      this.args.group.orientation === 'horizontal' ? e.clientX : e.clientY;
    let release = () => {
      if (this.args.group.draggedHandle === handle) {
        this.args.group.draggedHandle = undefined;
      }
    };
    let end = () => {
      if (this.dragging) {
        drag?.move.end();
      }
      release();
      drag = undefined;
      this.dragging = false;
    };
    let down = (e: PointerEvent) => {
      // A press from the pointer that already owns the drag means its release
      // never arrived, so it starts over.
      if (e.button !== 0 || (drag && drag.pointerId !== e.pointerId)) {
        return;
      }
      end();
      // Two handles dragged at once would each lay out the same panes.
      if (this.args.group.draggedHandle) {
        return;
      }
      // Stops the drag selecting text. That also cancels the press's own
      // focus, so focus moves by hand.
      e.preventDefault();
      handle.focus({ preventScroll: true });
      if (this.index === undefined) {
        return;
      }
      try {
        handle.setPointerCapture(e.pointerId);
      } catch {
        // Only a synthetic event has no active pointer to capture. Its moves
        // are dispatched on the handle anyway.
      }
      let { group } = this.args;
      group.draggedHandle = handle;
      drag = {
        pointerId: e.pointerId,
        from: coordOf(e),
        percentPerPx: (direction() * 100) / group.measurePanes(),
        threshold:
          e.pointerType === 'touch'
            ? TOUCH_DRAG_THRESHOLD_PX
            : DRAG_THRESHOLD_PX,
        move: group.startMove(this.index),
      };
    };
    let move = (e: PointerEvent) => {
      if (drag?.pointerId !== e.pointerId) {
        return;
      }
      // No button held: the release went somewhere else.
      if (e.buttons === 0) {
        end();
        return;
      }
      let travel = coordOf(e) - drag.from;
      if (!this.dragging && Math.abs(travel) < drag.threshold) {
        return;
      }
      this.dragging = true;
      drag.move.to(travel * drag.percentPerPx);
    };
    // Also runs on lostpointercapture, for a drag whose release never reaches
    // the handle.
    let up = (e: PointerEvent) => {
      if (drag?.pointerId === e.pointerId) {
        end();
      }
    };
    let toggle = () => {
      if (this.index !== undefined) {
        this.args.group.toggleEndPane(this.index);
      }
    };
    let key = (e: KeyboardEvent) => {
      // Alt/Ctrl/Meta chords are the browser's and the platform's (Alt+Left
      // is Back).
      if (this.index === undefined || e.altKey || e.ctrlKey || e.metaKey) {
        return;
      }
      let { group } = this.args;
      let [less, more] =
        group.orientation === 'vertical'
          ? ['ArrowUp', 'ArrowDown']
          : ['ArrowLeft', 'ArrowRight'];
      let step = KEY_STEP * (e.shiftKey ? 4 : 1) * direction();
      if (e.key === less) {
        group.moveHandle(this.index, -step);
      } else if (e.key === more) {
        group.moveHandle(this.index, step);
      } else if (e.key === 'Home') {
        group.moveHandleToLimit(this.index, 'start');
      } else if (e.key === 'End') {
        group.moveHandleToLimit(this.index, 'end');
      } else if (e.key === 'Enter') {
        // Holding it down would flip the pane open and closed.
        if (!e.repeat) {
          toggle();
        }
      } else {
        return;
      }
      e.preventDefault();
    };
    handle.addEventListener('pointerdown', down);
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
    handle.addEventListener('lostpointercapture', up);
    handle.addEventListener('dblclick', toggle);
    handle.addEventListener('keydown', key);
    return () => {
      release();
      handle.removeEventListener('pointerdown', down);
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      handle.removeEventListener('lostpointercapture', up);
      handle.removeEventListener('dblclick', toggle);
      handle.removeEventListener('keydown', key);
    };
  });

  <template>
    {{! A focusable separator is an interactive widget (WAI-ARIA window
        splitter). The listeners live in the modifier: no-invalid-interactive
        rejects a template listener on a role it does not know is
        interactive. The role, tab stop, orientation and values come after
        the splat, since the keyboard handling depends on them. }}
    <div
      class='pretui-split-handle'
      aria-label='Resize panes'
      data-dragging={{if this.dragging 'true'}}
      data-closed={{this.closedSides}}
      data-borderless={{unless @group.bordered 'true'}}
      {{this.interact}}
      data-test-pretui-split-handle
      ...attributes
      role='separator'
      tabindex='0'
      aria-orientation={{this.lineOrientation}}
      aria-valuemin={{this.range.min}}
      aria-valuemax={{this.range.max}}
      aria-valuenow={{this.range.now}}
      data-orientation={{this.lineOrientation}}
    ><span class='pretui-split-handle-grip' aria-hidden='true'></span></div>
    <style scoped>
      @layer PretComponent {
        /* A hairline between the panes, with a grip on it. */
        .pretui-split-handle {
          /* Short toward the pane before the handle, whose scrollbar is at
             that edge. With the strip they make a 24px target
             between open panes. */
          --_pretui-split-handle-reach-before: 0.3125rem;
          --_pretui-split-handle-reach-after: 0.6875rem;
          --_pretui-split-handle-line: var(
            --pretui-split-panes-line-color,
            var(--border)
          );
          --_pretui-split-handle-grip: var(
            --pretui-split-panes-handle-color,
            var(--muted-foreground)
          );
          --_pretui-split-handle-active: var(
            --pretui-split-panes-handle-active-color,
            var(--primary-ink)
          );
          /* Longer without the line, which otherwise marks the divider. */
          --_pretui-split-handle-grip-length: 2rem;
          position: relative;
          /* Above the panes' sticky content, or that would cover the hit
             area, and below their dropdowns. */
          z-index: calc(var(--pretui-z-sticky-header, 11) + 1);
          flex-shrink: 0;
          display: grid;
          place-items: center;
          touch-action: none;
          user-select: none;
          -webkit-user-select: none;
        }
        .pretui-split-handle[data-orientation='vertical'] {
          inline-size: var(--pretui-split-panes-handle-size, 0.5rem);
          cursor: col-resize;
        }
        .pretui-split-handle[data-orientation='horizontal'] {
          block-size: var(--pretui-split-panes-handle-size, 0.5rem);
          cursor: row-resize;
        }
        /* Still a 24px target, all of its reach over the open pane. */
        .pretui-split-handle[data-closed='before'] {
          --_pretui-split-handle-reach-after: 1rem;
        }
        /* The hit area reaches over the panes on both sides. */
        .pretui-split-handle::before,
        .pretui-split-handle::after {
          content: '';
          position: absolute;
          inset: 0;
        }
        .pretui-split-handle[data-orientation='vertical']::before {
          inset-inline: calc(-1 * var(--_pretui-split-handle-reach-before))
            calc(-1 * var(--_pretui-split-handle-reach-after));
        }
        .pretui-split-handle[data-orientation='horizontal']::before {
          inset-block: calc(-1 * var(--_pretui-split-handle-reach-before))
            calc(-1 * var(--_pretui-split-handle-reach-after));
        }
        .pretui-split-handle[data-orientation='vertical'][data-closed~='before']::before {
          inset-inline-start: 0;
        }
        .pretui-split-handle[data-orientation='vertical'][data-closed~='after']::before {
          inset-inline-end: 0;
        }
        .pretui-split-handle[data-orientation='horizontal'][data-closed~='before']::before {
          inset-block-start: 0;
        }
        .pretui-split-handle[data-orientation='horizontal'][data-closed~='after']::before {
          inset-block-end: 0;
        }
        .pretui-split-handle::after {
          background-color: var(--_pretui-split-handle-line);
        }
        .pretui-split-handle[data-orientation='vertical']::after {
          inset-inline: calc(50% - 1px) auto;
          inline-size: 1px;
        }
        .pretui-split-handle[data-orientation='horizontal']::after {
          inset-block: calc(50% - 1px) auto;
          block-size: 1px;
        }
        .pretui-split-handle[data-borderless='true'] {
          --_pretui-split-handle-grip-length: 6.25rem;
        }
        /* The grip stays where nothing else would show the divider: beside a
           closed pane, and without a pointer that hovers. :where keeps the
           weight low, so the focus, drag and hover rules below still win. */
        @media (hover: hover) {
          .pretui-split-handle[data-borderless='true']:where(:not([data-closed])) {
            --_pretui-split-handle-grip: transparent;
          }
        }
        .pretui-split-handle[data-borderless='true']::after {
          content: none;
        }
        /* In a short group the grip leaves room for its focus ring. */
        .pretui-split-handle-grip {
          position: relative;
          z-index: 1;
          border-radius: var(--boxel-border-radius-2xs);
          background-color: var(--_pretui-split-handle-grip);
        }
        [data-orientation='vertical'] > .pretui-split-handle-grip {
          inline-size: 0.25rem;
          block-size: min(
            var(--_pretui-split-handle-grip-length),
            100% - 0.5rem
          );
        }
        [data-orientation='horizontal'] > .pretui-split-handle-grip {
          inline-size: min(
            var(--_pretui-split-handle-grip-length),
            100% - 0.5rem
          );
          block-size: 0.25rem;
        }
        .pretui-split-handle:focus-visible {
          outline: none;
        }
        .pretui-split-handle:focus-visible > .pretui-split-handle-grip {
          outline: 2px solid var(--ring);
          outline-offset: 2px;
        }
        /* Beside a closed pane the handle can be at the group's edge, which
           would cut off a ring wider than the strip. */
        .pretui-split-handle[data-closed]:focus-visible
          > .pretui-split-handle-grip {
          outline-offset: 0;
        }
        .pretui-split-handle:focus-visible,
        .pretui-split-handle[data-dragging='true'] {
          --_pretui-split-handle-line: var(--_pretui-split-handle-active);
          --_pretui-split-handle-grip: var(--_pretui-split-handle-active);
        }
        /* A tap on a touch screen leaves :hover stuck until the next tap. */
        @media (hover: hover) {
          .pretui-split-handle:hover {
            --_pretui-split-handle-line: var(--_pretui-split-handle-active);
            --_pretui-split-handle-grip: var(--_pretui-split-handle-active);
          }
        }
        @media (pointer: coarse) {
          .pretui-split-handle {
            --_pretui-split-handle-reach-before: 0.9375rem;
            --_pretui-split-handle-reach-after: 0.9375rem;
          }
          .pretui-split-handle[data-closed='after'] {
            --_pretui-split-handle-reach-before: 1rem;
          }
        }
        /* Forced colors replace backgrounds, which are all that draw these. */
        @media (forced-colors: active) {
          .pretui-split-handle::after,
          .pretui-split-handle-grip {
            background-color: CanvasText;
          }
          .pretui-split-handle:focus-visible > .pretui-split-handle-grip {
            outline-color: Highlight;
          }
        }
      }
    </style>
  </template>
}

export interface SplitPanesSignature {
  Args: {
    /** 'horizontal' (default) lays panes left-to-right */
    orientation?: 'horizontal' | 'vertical';
    /** With two panes, a double-click or Enter on the handle closes the LAST
     * pane instead of the first */
    reverseCollapse?: boolean;
    /** Draws a line and a grip on each handle (default true). `false` leaves
     * out the line, and between open panes shows the grip only on hover,
     * focus or drag, for panes that already look separate. */
    bordered?: boolean;
    /** Receives every pane's size, percent, whenever the layout changes */
    onLayoutChange?: (layout: number[]) => void;
  };
  Blocks: {
    default: [
      WithBoundArgs<typeof SplitPane, 'group'>,
      WithBoundArgs<typeof SplitHandle, 'group'>,
    ];
  };
  Element: HTMLDivElement;
}

export class SplitPanes extends Component<SplitPanesSignature> {
  private registered = new Set<SplitPane>();
  // What a closed pane reopens at.
  private sizesBeforeClosing = new Map<SplitPane, number>();
  // The latest run of arrow steps one way on one handle. Anything else that
  // changes the layout ends it, since `reached` is then no longer the layout.
  private steps?: {
    index: number;
    forward: boolean;
    start: number[];
    reached: number[];
  };
  draggedHandle?: HTMLElement;
  // In document order, and `layout` holds their sizes in the same order.
  @tracked private panes: SplitPane[] = [];
  @tracked private layout: number[] = [];

  get orientation(): 'horizontal' | 'vertical' {
    return this.args.orientation ?? 'horizontal';
  }
  get bordered(): boolean {
    return this.args.bordered ?? true;
  }
  private get constraints(): PaneConstraints[] {
    return this.panes.map((pane) => pane.constraints);
  }

  addPane(pane: SplitPane) {
    this.registered.add(pane);
    scheduleOnce('afterRender', this, this.layOutPanes);
  }
  removePane(pane: SplitPane) {
    this.registered.delete(pane);
    this.sizesBeforeClosing.delete(pane);
    scheduleOnce('afterRender', this, this.layOutPanes);
  }
  private layOutPanes() {
    if (isDestroying(this)) {
      return;
    }
    this.panes = [...this.registered].sort((a, b) =>
      precedes(a.element, b.element) ? -1 : 1,
    );
    this.setLayout(defaultLayout(this.constraints));
  }

  sizeOf(pane: SplitPane): number | undefined {
    return this.layout[this.panes.indexOf(pane)];
  }
  /** The index of the pane before a handle, when it has one on both sides. */
  paneIndexBefore(handle: HTMLElement): number | undefined {
    let before = this.panes.filter((pane) => precedes(pane.element, handle));
    return before.length > 0 && before.length < this.panes.length
      ? before.length - 1
      : undefined;
  }
  closedBeside(index: number): { before: boolean; after: boolean } {
    return {
      before: this.layout[index] === 0,
      after: this.layout[index + 1] === 0,
    };
  }
  rangeOf(index: number): { min: number; max: number; now: number } {
    let { constraints, layout } = this;
    let limit = (toward: 'start' | 'end') =>
      Math.round(
        moveDividerToLimit(layout, constraints, index, toward)[index]!,
      );
    return {
      min: limit('start'),
      max: limit('end'),
      now: Math.round(layout[index]!),
    };
  }

  /** The panes' length along the split, in screen px. */
  measurePanes(): number {
    return this.panes.reduce((sum, { element }) => {
      let { height, width } = element.getBoundingClientRect();
      return sum + (this.orientation === 'horizontal' ? width : height);
    }, 0);
  }
  /** Starts a gesture that moves a handle: `to` puts it `delta` percent from
   * where it is now. A pane added or removed meanwhile ends its effect. */
  startMove(index: number): { to: (delta: number) => void; end: () => void } {
    let { layout: start, panes } = this;
    return {
      to: (delta) => {
        if (this.panes === panes) {
          this.setLayout(dragDivider(start, this.constraints, index, delta));
        }
      },
      end: () => {
        if (this.panes === panes) {
          this.rememberClosed(start);
        }
      },
    };
  }
  private movedBy(index: number, delta: number): number[] {
    let { constraints: panes, layout } = this;
    return moveDivider({ delta, index, layout, panes });
  }
  moveHandle(index: number, delta: number) {
    let forward = delta > 0;
    let { constraints, layout, steps } = this;
    let continues =
      steps?.reached === layout &&
      steps.index === index &&
      steps.forward === forward;
    let start = continues ? steps!.start : layout;
    this.setLayout(stepDivider(layout, constraints, index, delta));
    this.rememberClosed(start);
    this.steps = { index, forward, start, reached: this.layout };
  }
  moveHandleToLimit(index: number, toward: 'start' | 'end') {
    this.resize(
      moveDividerToLimit(this.layout, this.constraints, index, toward),
    );
  }
  /** Closes the first or last pane beside the handle, or reopens it at the
   * size it had, or as near that as the open panes leave room for. A handle
   * between two middle panes does nothing. */
  toggleEndPane(index: number) {
    let last = this.panes.length - 1;
    let isLast =
      index + 1 === last && (index !== 0 || Boolean(this.args.reverseCollapse));
    if (index !== 0 && !isLast) {
      return;
    }
    let end = isLast ? last : 0;
    let towardEnd = isLast ? 1 : -1;
    let size = this.layout[end]!;
    let sizeBefore = this.sizesBeforeClosing.get(this.panes[end]!);
    if (size > 0) {
      let closed = this.movedBy(index, towardEnd * size);
      // A pane that can't close stays as it is.
      if (closed[end] === 0) {
        this.resize(closed);
      }
      return;
    }
    let restored =
      sizeBefore === undefined
        ? undefined
        : this.movedBy(index, -towardEnd * sizeBefore);
    let fits =
      restored?.[end] &&
      restored.every((after, i) => after > 0 || this.layout[i] === 0);
    // Panes whose minimums don't fit together can only take turns, so closing
    // another one is the last resort.
    let opened = fits
      ? restored
      : (openPane(this.layout, this.constraints, end, sizeBefore) ?? restored);
    if (opened) {
      this.resize(opened);
    }
  }

  private resize(next: number[]) {
    let before = this.layout;
    this.setLayout(next);
    this.rememberClosed(before);
  }
  // Only a closed pane keeps a size to reopen at: the one it had before the
  // drag, run of arrow steps, or other gesture that closed it.
  private rememberClosed(before: number[]) {
    this.layout.forEach((size, i) => {
      let pane = this.panes[i]!;
      if (size > 0) {
        this.sizesBeforeClosing.delete(pane);
      } else if (before[i]! > 0) {
        this.sizesBeforeClosing.set(pane, before[i]!);
      }
    });
  }
  private setLayout(next: number[]) {
    if (!sameLayout(this.layout, next)) {
      this.layout = next;
      this.args.onLayoutChange?.([...next]);
    }
  }

  <template>
    <div
      class='pretui-splitpanes'
      data-orientation={{this.orientation}}
      data-test-pretui-split-panes
      ...attributes
    >
      {{yield
        (component SplitPane group=this)
        (component SplitHandle group=this)
      }}
    </div>
    <style scoped>
      @layer PretComponent {
        /* The group fills its host, so the wrapping context needs a height. */
        .pretui-splitpanes {
          display: flex;
          /* Keeps the handles' z-index among the panes. */
          isolation: isolate;
          /* An end handle's hit area mustn't give the page a scrollbar. */
          overflow: clip;
          inline-size: 100%;
          block-size: 100%;
          min-block-size: 0;
        }
        .pretui-splitpanes[data-orientation='vertical'] {
          flex-direction: column;
        }
      }
    </style>
  </template>
}
