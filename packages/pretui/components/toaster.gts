// Pretui — Toaster: the toast HOST the kit never had.
//
// `Toast` in feedback.gts is presentation-only — one card, no stack, no
// queue, no lifecycle. Law 7 named that hole and the React-ecosystem gap doc
// promoted it to the highest-priority item in the catalogue, because every
// agent trained on Sonner or Mantine Notifications reaches for a `<Toaster />`
// and finds nothing to mount.
//
// ── The clock ────────────────────────────────────────────────────────────
//
// The hard part of a toaster is auto-dismiss. Each toast with a duration has
// a `ToastClock`: a countdown held in state and advanced by an owned timer
// that ticks while the toast is on screen and the region is not paused. The
// toast is removed when the countdown reaches zero, whether or not anything
// animates (ADR 007 §1.1). The life bar is a view of the countdown, not the
// mechanism, so a toast ages out the same way in a harness that delivers no
// stylesheet and under reduced motion.
//
// One timer serves the whole region: each tick steps every running clock
// and checks the pause once, in one callback, so the toasts on screen
// re-render together. The timer follows the realm's ownership ruling
// (focus.gts): its `OwnedTimers` set is adopted by the region's modifier and
// released in that modifier's destructor, and the timer runs only while a life
// bar has enrolled its clock. Each bar's modifier enrolls the clock and
// withdraws it in its destructor, so nothing outlives the elements. It is a
// plain `setTimeout` chain, not a runloop timer, so `await settled()` never
// waits on a toast's clock. No wall clock is read — a pause is simply a tick
// that leaves the countdown alone — so the remaining time is never measured
// against `Date.now()` (forbidden — the indexer requires determinism) or
// re-armed. Sonner and Mantine both keep a wall clock and subtract; this never
// needs one.
//
//  * **A tick is a tenth of a second of the page running, not of wall time.**
//    A browser only ever delivers a timer late, so the countdown errs long,
//    never short: a long task on the main thread holds it, and a hidden tab's
//    throttled timers (one a second, or one a minute under Chrome's intensive
//    throttling) slow it to match. With `@pauseWhenHidden={{false}}` a toast
//    in a hidden tab therefore outlasts its duration.
//  * **Pause on hover, pause on focus and pause while hidden** are three
//    tracked flags the region sets from `pointerover`/`pointerleave`,
//    `focusin`/`focusout` and `visibilitychange`. While any applies, a tick
//    leaves the countdown where it is, and the life bar, which renders the
//    countdown, stands still with it. A browser need not send the boundary
//    event that clears a hover or focus flag when the element under the
//    pointer or the focused control is removed, so each tick also checks both
//    flags against the DOM.
//  * **Degradation is safe.** With no stylesheet the bar is invisible and the
//    toast still leaves on time. A toast that vanishes early, or a clock that
//    hangs a suite, is a defect; neither can happen here.
//
// The one thing this costs: there is **no exit animation**. Removal is
// immediate; the survivors reflow with a transition, which is the part a
// reader actually notices.
//
// ── What this fixes relative to Sonner / Mantine / Base UI ───────────────
//
//  1. **Overflow is honest.** Sonner keeps every toast alive and shows three,
//     so the invisible ones age out unseen and are gone by the time they would
//     have surfaced. Here the cap is a real queue: toasts past `@limit` are
//     not rendered, so their clock has not started, and the region says how
//     many are waiting. Mantine queues but never tells you.
//  2. **Dismissal never strands focus.** Dismissing the toast you are focused
//     on moves focus to the next toast's dismiss control, and when the last
//     one goes, back to whatever had focus before you entered the region.
//     Sonner drops focus on the body.
//  3. **A keyboard user can reach a toast at all.** F6 moves focus into the
//     region (the hotkey Base UI ships and almost nobody else does), and F6
//     from inside returns it.
//  4. **Severity picks the live-region politeness**, rather than announcing
//     every toast the same way: `role='alert'` for warning/danger,
//     `role='status'` for the rest.
// 5. **The remaining time is a non-color channel** — the
//     life bar is the only "how long have I got" signal in any of the three.
import AlertCircleIcon from '@cardstack/boxel-icons/alert-circle';
import AlertTriangleIcon from '@cardstack/boxel-icons/alert-triangle';
import CheckIcon from '@cardstack/boxel-icons/check';
import InfoIcon from '@cardstack/boxel-icons/info-circle';
import XIcon from '@cardstack/boxel-icons/x';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { htmlSafe } from '@ember/template';
// type-only gap: 'ember-modifier' resolves at realm runtime; glint cannot see
// it here (accepted parse baseline, same as menu.gts / focus.gts)
import { modifier } from 'ember-modifier';
import { OwnedTimers, listenDocument, listenDocumentCapture } from '../focus';
import { Button } from './button';
import { IconButton } from './icon-button';

// ── The toast model ──────────────────────────────────────────────────────

/** Severity. Drives the tone tokens AND the live-region politeness. */
export type ToastTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger';

/** How urgently a toast is announced; see `ToastItem.priority`. */
export type ToastPriority = 'high' | 'low';

/**
 * Where the stack lives. Logical `start`/`end` rather than physical
 * `left`/`right`, so RTL is free. The React spellings
 * (`bottom-right`, `top-left`, …) are accepted and mapped.
 */
export type ToastPlacement =
  | 'top-start'
  | 'top'
  | 'top-end'
  | 'bottom-start'
  | 'bottom'
  | 'bottom-end';

const PLACEMENT_ALIASES: Record<string, ToastPlacement> = {
  'top-left': 'top-start',
  'top-center': 'top',
  'top-right': 'top-end',
  'bottom-left': 'bottom-start',
  'bottom-center': 'bottom',
  'bottom-right': 'bottom-end',
};

/** One toast. `id` is assigned by `ToastStore`; a controlled caller supplies
 * its own and is responsible for uniqueness. */
export interface ToastItem {
  id: string;
  title: string;
  /** the second line — optional, because most toasts are one line */
  message?: string;
  tone?: ToastTone;
  /**
   * How the toast is announced: `high` interrupts (`role='alert'`), `low`
   * waits for a pause (`role='status'`). The tone decides when this is unset.
   * Setting it is for a toast whose tone says one thing and whose news says
   * another, such as a warning that only follows up on a failure already
   * announced.
   */
  priority?: ToastPriority;
  /** The tone's glyph before the title (a check on success) is how a toast
   * shows its tone, so a toned toast has it unless this is false. The glyph
   * is decorative: the title carries the meaning. A neutral toast has no
   * glyph. */
  icon?: boolean;
  /**
   * Seconds before the toast ages out; `0` makes it sticky. Seconds, not ms,
   * per the kit's duration law — Sonner's `duration: 4000` reads as four
   * thousand of something and every caller has to remember which.
   */
  duration?: number;
  /** false removes the dismiss control; the toast then relies on its clock */
  dismissible?: boolean;
  /** label for a single inline action ("Undo") */
  actionLabel?: string;
  onAction?: () => void;
  /** fired when the toast leaves, however it left */
  onDismiss?: () => void;
}

/** What `ToastStore.show` takes: everything but the id, which it assigns. */
export type ToastInput = Omit<ToastItem, 'id'> & { id?: string };

/**
 * Milliseconds between clock ticks: coarse enough to be cheap, fine enough
 * that the life bar's tick-long glides read as one motion. Every toast in a
 * region ticks on the region's one timer, so a new toast's first tick comes
 * up to one tick early.
 */
export const TOAST_TICK_MS = 100;

/**
 * A toast's remaining time, as state. The life bar renders `nextFraction`,
 * and the toast is removed when `remainingMs` reaches zero. The clock does
 * not know about time; the toaster's ticker advances it.
 */
export class ToastClock {
  @tracked remainingMs: number;

  constructor(readonly totalMs: number) {
    this.remainingMs = totalMs;
  }

  /** 1 when fresh, 0 when spent. */
  get fraction(): number {
    return this.totalMs > 0 ? this.remainingMs / this.totalMs : 0;
  }

  /** The fraction left after the coming tick. The life bar glides here over
   * that tick, so it lands on empty in the tick that removes the toast. */
  get nextFraction(): number {
    return this.totalMs > 0
      ? Math.max(0, this.remainingMs - TOAST_TICK_MS) / this.totalMs
      : 0;
  }

  /** Advances the clock; true once it has run out. */
  tick(ms: number): boolean {
    this.remainingMs = Math.max(0, this.remainingMs - ms);
    return this.remainingMs === 0;
  }
}

/**
 * The imperative half of the API, as an **instantiable store rather than a
 * module singleton**.
 *
 * `toast('Saved')` from a module-level singleton is what the React corpus
 * expects, and it is exactly what a realm must not ship: module-scope mutable
 * state is evaluated by the indexer, shared across every card that imports it,
 * and impossible to reset between tests. One store per consumer keeps the
 * ergonomics (`this.toasts.show({ title: 'Saved' })`) and loses none of them.
 *
 * Ids come from a monotonic counter — `Math.random()` and `Date.now()` are
 * both forbidden, and a counter is the better answer anyway because it is
 * reproducible.
 */
export class ToastStore {
  @tracked items: readonly ToastItem[] = [];
  private seq = 0;

  /** Adds a toast and returns its id. Passing an existing `id` REPLACES that
   * toast in place, which is how a "Saving…" becomes a "Saved" without the
   * stack jumping. */
  show = (input: ToastInput): string => {
    let id = input.id ?? this.nextFreeId();
    let next: ToastItem = { ...input, id };
    let at = this.items.findIndex((item) => item.id === id);
    if (at >= 0) {
      let copy = this.items.slice();
      copy[at] = next;
      this.items = copy;
    } else {
      this.items = [next, ...this.items];
    }
    return id;
  };

  /** Skips any number a caller-supplied id already holds, so an auto id never
   * replaces someone else's toast. */
  private nextFreeId(): string {
    let id: string;
    do {
      id = 'toast-' + ++this.seq;
    } while (this.items.some((item) => item.id === id));
    return id;
  }

  dismiss = (id: string) => {
    let hit = this.items.find((item) => item.id === id);
    if (!hit) {
      return;
    }
    this.items = this.items.filter((item) => item.id !== id);
    hit.onDismiss?.();
  };

  /** Removes everything, firing each toast's own `onDismiss`. */
  clear = () => {
    let all = this.items;
    this.items = [];
    for (let item of all) {
      item.onDismiss?.();
    }
  };
}

// ── Pure helpers, so the queue rules are testable without a DOM ──────────

/** The toasts that get rendered: newest first, capped at `limit`. */
/**
 * The toasts on screen: the OLDEST `limit`, still newest-first. A toast that
 * has been rendered stays rendered until it is dismissed — its clock is
 * running and it may hold focus — so a new arrival past the cap waits rather
 * than pushing a visible toast out.
 */
export function visibleToasts(
  items: readonly ToastItem[],
  limit: number,
): ToastItem[] {
  let cap = Math.max(0, limit);
  return cap === 0 ? [] : items.slice(Math.max(0, items.length - cap));
}

/** How many are waiting behind the cap. Their clocks have not started —
 * that is the whole point of holding them out of the DOM. */
export function queuedCount(
  items: readonly ToastItem[],
  limit: number,
): number {
  return Math.max(0, items.length - Math.max(0, limit));
}

/**
 * Live-region politeness by severity, unless the toast sets `priority`.
 *
 * `alert` interrupts; `status` waits for a pause. A save confirmation that
 * interrupts what someone is reading is a defect, and a failure that waits
 * politely behind three other announcements is a worse one.
 */
export function toastRole(
  tone: ToastTone | undefined,
  priority?: ToastPriority,
): 'alert' | 'status' {
  if (priority) {
    return priority === 'high' ? 'alert' : 'status';
  }
  return tone === 'danger' || tone === 'warning' ? 'alert' : 'status';
}

/** The `aria-live` value matching `toastRole`. Stated explicitly rather than
 * left implicit in the role, because several screen readers have historically
 * mapped bare `role='alert'` inconsistently. */
export function toastLive(
  tone: ToastTone | undefined,
  priority?: ToastPriority,
): 'assertive' | 'polite' {
  return toastRole(tone, priority) === 'alert' ? 'assertive' : 'polite';
}

/** Normalises the React placement spellings onto the house enum. */
export function resolveToastPlacement(
  value: string | undefined,
): ToastPlacement {
  if (!value) {
    return 'bottom-end';
  }
  return (PLACEMENT_ALIASES[value] ?? value) as ToastPlacement;
}

// Danger takes the circled alert, not Alert's X, so it never reads as a
// second dismiss control beside the real one.
const TOAST_ICONS = {
  info: InfoIcon,
  success: CheckIcon,
  warning: AlertTriangleIcon,
  danger: AlertCircleIcon,
};

/** A tone's glyph, shared with Notification; a neutral tone has none. */
export function toneIcon(tone: ToastTone | undefined) {
  return tone && tone !== 'neutral' ? TOAST_ICONS[tone] : undefined;
}

/** The glyph a toast shows, or undefined when it turned it off or is
 * neutral. */
export function toastIcon(item: ToastItem) {
  return item.icon === false ? undefined : toneIcon(item.tone);
}

const FOCUSABLE_IN_TOAST = 'button, a[href], [tabindex]:not([tabindex="-1"])';

export interface ToasterSignature {
  Args: {
    /** the imperative store. Supply this OR @toasts + @onDismiss. */
    store?: ToastStore;
    /** fully controlled list; wins over @store when both are present */
    toasts?: readonly ToastItem[];
    /** required in controlled mode — a host that cannot remove a toast is not
     * controllable, which is the same defect as an overlay with only
     * `@onClose` */
    onDismiss?: (id: string) => void;
    /** where the stack sits (default 'bottom-end') */
    placement?: ToastPlacement;
    /** React alias for @placement */
    position?: string;
    /** how many render at once; the rest queue, unstarted (default 4) */
    limit?: number;
    /** default seconds per toast; a toast's own @duration wins (default 5) */
    duration?: number;
    /** pause every clock while the pointer is over the region (default true) */
    pauseOnHover?: boolean;
    /** pause every clock while focus is inside the region (default true) */
    pauseOnFocus?: boolean;
    /** pause every clock while the tab is hidden (default true). With false,
     * a toast in a hidden tab outlasts its duration, because the browser
     * throttles the timer that counts it down. */
    pauseWhenHidden?: boolean;
    /** the region's accessible name (default 'Notifications') */
    label?: string;
    /** accessible name for the dismiss control (default 'Dismiss') */
    dismissLabel?: string;
    /** F6 moves focus into the region and back out (default true) */
    hotkey?: boolean;
  };
  Blocks: {
    /** render-prop escape hatch: replaces the glyph, title and message,
     * beside the dismiss control. The chrome — region, roles, clock, dismiss,
     * action, focus handling — stays ours. */
    toast: [ToastItem];
    /** extra content under the title and message, inside the toast's live
     * region: a short list of Chips. Ignored when `toast` is given. */
    detail: [ToastItem];
  };
  Element: HTMLElement;
}

export class Toaster extends Component<ToasterSignature> {
  /** Dismiss buttons by toast id, so focus can be handed to a neighbor
   * BEFORE the dismissed toast is torn down. Deliberately not `@tracked`: it
   * is written from inside a modifier body, and a tracked property written
   * where it is also read is a backtracking re-render. */
  private dismissEls = new Map<string, HTMLElement>();
  /** What had focus before it entered the region, so dismissing the last
   * toast can put it back rather than dropping it on the body. */
  private priorFocus: HTMLElement | undefined;
  private regionEl: HTMLElement | undefined;
  /** The innermost element the pointer was last over, from `pointerover`.
   * Checked by `isConnected` alone: `instanceof Node` is not a reliable test
   * in every host (it is false for these elements in the realm test
   * harness). */
  private hoverTarget: Node | null = null;

  /** The clocks of the life bars on screen, each with its toast's id. */
  private running = new Map<ToastClock, string>();
  /** Owned by the region's modifier; holds at most the next tick. */
  private timers = new OwnedTimers();
  private ticker: ReturnType<typeof setTimeout> | undefined;

  @tracked private hidden = false;
  @tracked private hovered = false;
  @tracked private focused = false;

  get items(): readonly ToastItem[] {
    return this.args.toasts ?? this.args.store?.items ?? [];
  }
  get limit(): number {
    return this.args.limit ?? 4;
  }
  get visible(): ToastItem[] {
    return visibleToasts(this.items, this.limit);
  }
  get queued(): number {
    return queuedCount(this.items, this.limit);
  }
  get placement(): ToastPlacement {
    return resolveToastPlacement(this.args.placement ?? this.args.position);
  }
  get regionLabel(): string {
    return this.args.label ?? 'Notifications';
  }
  get dismissLabel(): string {
    return this.args.dismissLabel ?? 'Dismiss';
  }
  /** Every clock in the region stands still while this is true. */
  get paused(): boolean {
    return (
      ((this.args.pauseWhenHidden ?? true) && this.hidden) ||
      ((this.args.pauseOnHover ?? true) && this.hovered) ||
      ((this.args.pauseOnFocus ?? true) && this.focused)
    );
  }
  get pausedAttr(): string | undefined {
    return this.paused ? 'true' : undefined;
  }

  // ── Per-toast reads, invoked from the template ────────────────────────

  toneOf = (item: ToastItem): ToastTone => item.tone ?? 'neutral';
  roleOf = (item: ToastItem): string => toastRole(item.tone, item.priority);
  liveOf = (item: ToastItem): string => toastLive(item.tone, item.priority);
  iconOf = (item: ToastItem) => toastIcon(item);
  isDismissible = (item: ToastItem): boolean => item.dismissible ?? true;

  /** Seconds, resolved against the host default. 0 means sticky. */
  secondsOf = (item: ToastItem): number =>
    item.duration ?? this.args.duration ?? 5;

  hasClock = (item: ToastItem): boolean => this.secondsOf(item) > 0;

  /** One clock per toast object, so a same-id replacement (a new object)
   * starts a fresh one. This map is the only place that rule lives: the bar's
   * style and its modifier both look the clock up here. Not tracked: a clock
   * is created on first read and never replaced. */
  private clocks = new WeakMap<ToastItem, ToastClock>();

  private clockOf(item: ToastItem): ToastClock {
    let clock = this.clocks.get(item);
    if (!clock) {
      let seconds = Math.max(0, Math.min(600, this.secondsOf(item)));
      clock = new ToastClock(seconds * 1000);
      this.clocks.set(item, clock);
    }
    return clock;
  }

  /** The only inline style here: where the countdown will be after the
   * coming tick, and the tick length the bar glides there over. The rest of
   * the toast is tokens. */
  lifeStyle = (item: ToastItem) =>
    htmlSafe(
      '--pretui-toast-remaining: ' +
        this.clockOf(item).nextFraction.toFixed(3) +
        '; --pretui-toast-tick: ' +
        TOAST_TICK_MS +
        'ms',
    );

  // ── Removal ──────────────────────────────────────────────────────────

  private remove(id: string) {
    if (this.args.toasts) {
      this.args.onDismiss?.(id);
      return;
    }
    this.args.store?.dismiss(id);
    this.args.onDismiss?.(id);
  }

  /**
   * Dismissal that hands focus on rather than dropping it.
   *
   * The neighbor is resolved and focused BEFORE the removal, while both
   * elements are still in the tree — the neighbor is a keyed `{{#each}}`
   * entry, so it survives the re-render with focus intact. When nothing is
   * left, focus returns to whatever the reader was doing before F6 or Tab
   * brought them here.
   */
  private dismissAndKeepFocus(id: string) {
    let list = this.visible;
    let at = list.findIndex((item) => item.id === id);
    let neighbor = list[at + 1] ?? list[at - 1];
    let target = neighbor ? this.dismissEls.get(neighbor.id) : undefined;
    let hadFocus =
      !!this.regionEl &&
      !!document.activeElement &&
      this.regionEl.contains(document.activeElement);
    this.remove(id);
    if (!hadFocus) {
      return;
    }
    if (target) {
      target.focus();
    } else {
      this.restorePriorFocus();
    }
  }

  private restorePriorFocus() {
    let previous = this.priorFocus;
    this.priorFocus = undefined;
    if (previous && previous.isConnected) {
      previous.focus();
    }
  }

  onDismissClick = (item: ToastItem) => {
    this.dismissAndKeepFocus(item.id);
  };

  onActionClick = (item: ToastItem) => {
    item.onAction?.();
    this.dismissAndKeepFocus(item.id);
  };

  // ── The clock ────────────────────────────────────────────────────────

  /**
   * Enrolls a life bar's clock with the region's ticker for as long as the
   * bar is rendered. A same-id replacement hands the modifier a new item, so
   * it withdraws the old clock and enrolls the new one.
   */
  agesOut = modifier((_el: HTMLElement, [item]: [ToastItem]) => {
    let clock = this.clockOf(item);
    this.running.set(clock, item.id);
    this.startTicking();
    return () => {
      this.running.delete(clock);
      if (this.running.size === 0) {
        this.timers.cancel(this.ticker);
        this.ticker = undefined;
      }
    };
  });

  /** Schedules the next tick, when a clock is running and none is pending.
   * Inert until the region's modifier has adopted the timers. */
  private startTicking() {
    if (this.ticker === undefined && this.running.size > 0) {
      this.ticker = this.timers.after(TOAST_TICK_MS, this.tick);
    }
  }

  /**
   * The whole auto-dismiss mechanism. Each tick advances every running clock
   * unless the region is paused, and a toast is removed when its clock runs
   * out. The clock, not the bar, decides: nothing here waits on an animation.
   */
  private tick = () => {
    this.ticker = undefined;
    this.dropStaleFocus();
    this.dropStaleHover();
    if (!this.paused) {
      let spent: string[] = [];
      for (let [clock, id] of this.running) {
        if (clock.tick(TOAST_TICK_MS)) {
          // Withdrawn here rather than when its bar is torn down, so a
          // controlled host that keeps the toast is asked once, not every tick.
          this.running.delete(clock);
          spent.push(id);
        }
      }
      for (let id of spent) {
        this.dismissAndKeepFocus(id);
      }
    }
    this.startTicking();
  };

  /**
   * `focused` is cleared by a focusout, and a browser need not fire one when
   * it removes a focused element from the DOM, as when a dismissed toast's
   * focused control goes with no neighbor or prior element to take focus.
   * A flag left set would pause every later clock, so each tick checks it
   * against where focus actually is.
   */
  private dropStaleFocus() {
    if (this.focused && !this.regionEl?.contains(document.activeElement)) {
      this.focused = false;
    }
  }

  /**
   * `hovered` is cleared by a pointerleave, and a browser need not fire one
   * when the element under a resting pointer is removed, as when a toast is
   * dismissed or ages out beneath it; it may wait for the pointer's next move.
   * A flag left set would pause every later clock, so each tick drops it once
   * the element the pointer was over has left the DOM. The next `pointerover`
   * sets it again.
   */
  private dropStaleHover() {
    if (this.hovered && this.hoverTarget?.isConnected === false) {
      this.hovered = false;
      this.hoverTarget = null;
    }
  }

  // ── Element wiring and focus ─────────────────────────────────────────

  captureRegion = modifier((el: HTMLElement) => {
    this.regionEl = el;
    // Modifiers install children first, so on the first render the life bars
    // have already enrolled their clocks; the ticker starts once it is owned.
    this.timers.adopt();
    this.startTicking();
    // A browser may fire a focusout while Glimmer removes a focused dismiss
    // control from the DOM (Chromium does), which is mid-render, and
    // `focused` is state that render reads. The flag is therefore written
    // once the render has finished; the microtask keeps the events' order.
    let setFocused = (value: boolean) => {
      queueMicrotask(() => {
        if (this.regionEl === el && this.focused !== value) {
          this.focused = value;
        }
      });
    };
    let onFocusIn = (event: Event) => {
      let from = (event as FocusEvent).relatedTarget;
      if (from instanceof HTMLElement && !el.contains(from)) {
        this.priorFocus = from;
      }
      setFocused(true);
    };
    let onFocusOut = (event: Event) => {
      let to = (event as FocusEvent).relatedTarget;
      setFocused(to instanceof Node && el.contains(to));
    };
    // `pointerover` rather than `pointerenter`: it bubbles from the element
    // actually under the pointer, which is what `dropStaleHover` watches.
    let onOver = (event: Event) => {
      // A pointer event's target is always the element under the pointer.
      this.hoverTarget = event.target as Node | null;
      if (!this.hovered) {
        this.hovered = true;
      }
    };
    let onLeave = () => {
      this.hoverTarget = null;
      this.hovered = false;
    };
    el.addEventListener('focusin', onFocusIn);
    el.addEventListener('focusout', onFocusOut);
    el.addEventListener('pointerover', onOver);
    el.addEventListener('pointerleave', onLeave);
    return () => {
      el.removeEventListener('focusin', onFocusIn);
      el.removeEventListener('focusout', onFocusOut);
      el.removeEventListener('pointerover', onOver);
      el.removeEventListener('pointerleave', onLeave);
      this.timers.release();
      this.ticker = undefined;
      this.regionEl = undefined;
    };
  });

  captureDismiss = modifier((el: HTMLElement, [id]: [string]) => {
    this.dismissEls.set(id, el);
    return () => {
      if (this.dismissEls.get(id) === el) {
        this.dismissEls.delete(id);
      }
    };
  });

  /**
   * F6 — the only key that reaches a toast without a mouse.
   *
   * A toast is announced and then, in every kit but Base UI, unreachable: it
   * is not in the tab order of the document the reader is working in, and by
   * the time they tab to it, it is gone. F6 is the platform's own "cycle
   * panes" key, so it is the right one to borrow. From inside the region it
   * returns focus where it came from, which is what makes it safe to press.
   */
  onDocumentKey = (event: Event) => {
    if ((this.args.hotkey ?? true) === false) {
      return;
    }
    let ev = event as KeyboardEvent;
    if (ev.key !== 'F6' || this.visible.length === 0) {
      return;
    }
    let region = this.regionEl;
    if (!region) {
      return;
    }
    // Consumed, or a browser that cycles F6 into its own chrome takes focus
    // straight back out of the region.
    ev.preventDefault();
    let active = document.activeElement;
    if (active instanceof HTMLElement && region.contains(active)) {
      this.restorePriorFocus();
      return;
    }
    if (active instanceof HTMLElement) {
      this.priorFocus = active;
    }
    let first = region.querySelector<HTMLElement>(FOCUSABLE_IN_TOAST);
    (first ?? region).focus();
  };

  onVisibility = () => {
    this.hidden = document.visibilityState === 'hidden';
  };

  <template>
    <section
      class='pretui-toaster'
      aria-label={{this.regionLabel}}
      tabindex='-1'
      data-placement={{this.placement}}
      data-paused={{this.pausedAttr}}
      {{this.captureRegion}}
      {{listenDocumentCapture 'keydown' this.onDocumentKey}}
      {{listenDocument 'visibilitychange' this.onVisibility false}}
      data-test-pretui-toaster
      ...attributes
    >
      {{#each this.visible key='id' as |item|}}
        <div
          class='pretui-toast-item'
          role={{this.roleOf item}}
          aria-live={{this.liveOf item}}
          aria-atomic='true'
          data-tone={{this.toneOf item}}
          data-test-pretui-toast-item={{item.id}}
        >
          <div class='pretui-toast-face'>
            <div class='pretui-toast-head'>
              {{#if (has-block 'toast')}}
                <div class='pretui-toast-body'>{{yield item to='toast'}}</div>
              {{else}}
                {{#let (this.iconOf item) as |Icon|}}
                  {{#if Icon}}
                    <span
                      class='pretui-toast-icon'
                      aria-hidden='true'
                      data-test-pretui-toast-icon
                    ><Icon width='1.25rem' height='1.25rem' /></span>
                  {{/if}}
                {{/let}}
                <span
                  class='pretui-toast-title'
                  data-test-pretui-toast-title
                >{{item.title}}</span>
              {{/if}}
            </div>

            {{#unless (has-block 'toast')}}
              {{#if item.message}}
                <span
                  class='pretui-toast-msg'
                  data-test-pretui-toast-message
                >{{item.message}}</span>
              {{/if}}
              {{#if (has-block 'detail')}}
                <div
                  class='pretui-toast-detail'
                  data-test-pretui-toast-detail
                >{{yield item to='detail'}}</div>
              {{/if}}
            {{/unless}}

            {{#if item.actionLabel}}
              <Button
                @tone={{this.toneOf item}}
                @appearance='outlined'
                @shape='pill'
                @size='xs'
                class='pretui-toast-do'
                {{on 'click' (fn this.onActionClick item)}}
                data-test-pretui-toast-action
              >{{item.actionLabel}}</Button>
            {{/if}}

            {{! Last in reading and focus order; the grid places it beside the title. }}
            {{#if (this.isDismissible item)}}
              <IconButton
                @label={{this.dismissLabel}}
                @icon={{XIcon}}
                @iconWidth='1rem'
                @iconHeight='1rem'
                @tone='neutral'
                @appearance='plain'
                @size='xs'
                class='pretui-toast-x'
                {{this.captureDismiss item.id}}
                {{on 'click' (fn this.onDismissClick item)}}
                data-test-pretui-toast-dismiss
              />
            {{/if}}
          </div>

          {{#if (this.hasClock item)}}
            {{!-- The clock runs exactly as long as this bar is rendered: its
                  modifier enrolls the clock with the region's ticker. A
                  same-id replacement (a Saving… that becomes Saved) is a new
                  item object, so it gets a fresh clock, and the bar refills
                  rather than carrying on from the old one's remainder. --}}
            <span
              class='pretui-toast-life'
              aria-hidden='true'
              style={{this.lifeStyle item}}
              {{this.agesOut item}}
              data-test-pretui-toast-life
            ></span>
          {{/if}}
        </div>
      {{/each}}

      {{#if this.queued}}
        <p class='pretui-toaster-more' data-test-pretui-toaster-queued>
          <span class='pretui-toaster-more-n'>+{{this.queued}}</span>
          waiting
        </p>
      {{/if}}
    </section>

    <style scoped>
      @layer PretComponent, PretComposite;
      @layer PretComponent {
        .pretui-toaster {
          /* A toast region must escape every scroll container and every
             overflow-hidden ancestor between it and the viewport, which is the
             one thing absolute and sticky cannot do. Same accepted warning
             overlay.gts carries for Popup and the Popover backdrop. */
          position: fixed;
          z-index: var(--pretui-z-toast, 100);
          display: grid;
          gap: var(--boxel-sp-xs);
          /* fixed, so 100% is the viewport without its scrollbar; the cap
             includes the padding */
          box-sizing: border-box;
          width: min(var(--pretui-toaster-width, 23.75rem), 100%);
          padding: var(--pretui-toaster-padding, var(--boxel-sp));
          pointer-events: none;
          outline: none;
          font-family: var(--font-sans);
        }
        .pretui-toaster > * {
          pointer-events: auto;
        }
        .pretui-toaster[data-placement^='top'] {
          top: 0;
        }
        .pretui-toaster[data-placement^='bottom'] {
          bottom: var(--pretui-toaster-offset-block-end, 0);
        }
        /* Written out rather than as a suffix-match attribute selector: the
           dollar sign it needs counts toward the twelve-metacharacter threshold
           that
           silently kills the lint pass's template extraction, and two extra
           selectors are cheaper than a booby trap for whoever edits this next. */
        .pretui-toaster[data-placement='top-start'],
        .pretui-toaster[data-placement='bottom-start'] {
          inset-inline-start: 0;
        }
        .pretui-toaster[data-placement='top-end'],
        .pretui-toaster[data-placement='bottom-end'] {
          inset-inline-end: var(--pretui-toaster-offset-inline-end, 0px);
          width: min(
            var(--pretui-toaster-width, 23.75rem),
            100% - var(--pretui-toaster-offset-inline-end, 0px)
          );
        }
        .pretui-toaster[data-placement='top'],
        .pretui-toaster[data-placement='bottom'] {
          inset-inline: 0;
          margin-inline: auto;
        }

        .pretui-toast-item {
          /* the header row's height: the dismiss target, and the box the
             glyph and the title's first line center in */
          --_toast-row: 1.5rem;
          --_toast-action-h: 1.5rem;
          /* the hit area the dismiss control grows to on touch */
          --_toast-hit: 2.75rem;
          /* Buttons read a LayoutControl's row height ahead of their own */
          --pretui-row-h: initial;

          position: relative;
          overflow: hidden;
          display: grid;
          /* the page's own surface, set apart by the ring and the shadow (in
             the default dark theme, the AI assistant toast's color); menus
             and popovers keep --popover */
          background-color: var(--background);
          color: var(--foreground);
          border-radius: var(--boxel-border-radius);
          box-shadow:
            0 0 0 1px var(--border),
            var(--shadow-lg);
          /* the edge forced-colors mode keeps, since it drops box-shadow */
          outline: 1px solid transparent;
          outline-offset: -1px;
          font-size: var(--boxel-body-font-size);
          line-height: var(--boxel-body-line-height);
          letter-spacing: var(--boxel-body-letter-spacing);
          opacity: 1;
          translate: 0 0;
          transition: opacity var(--pretui-dur-enter, 220ms) var(--pretui-ease-enter, cubic-bezier(0.23, 1, 0.32, 1)),
            translate var(--pretui-dur-enter, 220ms) var(--pretui-ease-enter, cubic-bezier(0.23, 1, 0.32, 1));
        }
        @starting-style {
          .pretui-toaster[data-placement^='bottom'] .pretui-toast-item {
            opacity: 0;
            translate: 0 0.75rem;
          }
          .pretui-toaster[data-placement^='top'] .pretui-toast-item {
            opacity: 0;
            translate: 0 -0.75rem;
          }
        }

        /* The header row is the glyph and title beside the dismiss control,
           which comes last in the DOM; the message and the action span the
           width below it. */
        .pretui-toast-face {
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto;
          row-gap: var(--boxel-sp-xs);
          padding: var(--boxel-sp);
        }
        .pretui-toast-head {
          grid-row: 1;
          grid-column: 1;
          display: flex;
          align-items: flex-start;
          gap: var(--boxel-sp-xs);
        }
        .pretui-toast-icon {
          flex: none;
          display: grid;
          place-items: center;
          block-size: var(--_toast-row);
          color: var(--pretui-toast-icon-color, var(--pretui-toast-ink));
        }
        .pretui-toast-title,
        .pretui-toast-body {
          flex: 1;
          min-width: 0;
        }
        /* a <:toast> block's content lays out in a row, as the glyph and
           title do */
        .pretui-toast-body {
          display: flex;
          align-items: flex-start;
          gap: var(--boxel-sp-xs);
        }
        .pretui-toast-title {
          /* centers the first line on the row, however the title wraps */
          padding-block: calc((var(--_toast-row) - 1lh) / 2);
          font-weight: 600;
          overflow-wrap: break-word;
        }
        /* Only where a host caps a title's lines. The title stops there with
           an ellipsis; the rest stays in the DOM for assistive tech. The
           space around it is a margin, not padding, so a cut-off title shows
           none of the next line. */
        @container style(--pretui-toast-title-lines) {
          .pretui-toast-title {
            display: -webkit-box;
            -webkit-box-orient: vertical;
            -webkit-line-clamp: var(--pretui-toast-title-lines);
            overflow: hidden;
            padding-block: 0;
            margin-block: max(0px, calc((var(--_toast-row) - 1lh) / 2));
          }
        }
        .pretui-toast-msg {
          grid-column: 1 / -1;
          overflow-wrap: break-word;
        }
        .pretui-toast-detail {
          grid-column: 1 / -1;
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: var(--boxel-sp-3xs);
        }

        /* Tone. The glyph and the action's label and outline paint the
           tone's ink, which holds contrast on the toast's surface, and the
           life bar paints the fill. A neutral toast is genuinely neutral. */
        .pretui-toast-item[data-tone='info'] {
          --pretui-toast-tone: var(--info);
          --pretui-toast-ink: var(--info-ink);
        }
        .pretui-toast-item[data-tone='success'] {
          --pretui-toast-tone: var(--success);
          --pretui-toast-ink: var(--success-ink);
        }
        .pretui-toast-item[data-tone='warning'] {
          --pretui-toast-tone: var(--warning);
          --pretui-toast-ink: var(--warning-ink);
        }
        .pretui-toast-item[data-tone='danger'] {
          --pretui-toast-tone: var(--destructive);
          --pretui-toast-ink: var(--destructive-ink);
        }
        .pretui-toast-item[data-tone='neutral'] {
          --pretui-toast-tone: var(--muted-foreground);
          --pretui-toast-ink: var(--foreground);
        }

        /* The countdown, drawn as the bar's width. Each tick sets the
           fraction the clock will hold after the next tick, and a tick-long
           transition carries the bar there, so the bar starts full, stands
           still when the clock does, and lands on empty in the tick that
           removes the toast. */
        .pretui-toast-life {
          display: block;
          height: 2px;
          transform-origin: left center;
          background: var(--pretui-toast-tone, var(--muted-foreground));
          opacity: 0.55;
          transform: scaleX(var(--pretui-toast-remaining, 1));
          transition: transform var(--pretui-toast-tick, 100ms) linear;
        }
        @starting-style {
          .pretui-toast-life {
            transform: scaleX(1);
          }
        }

        .pretui-toaster-more {
          margin: 0;
          justify-self: end;
          padding: var(--boxel-sp-5xs) var(--boxel-sp-xs);
          border-radius: var(--boxel-border-radius-pill);
          background-color: var(--background);
          color: var(--foreground);
          box-shadow:
            0 0 0 1px var(--border),
            var(--shadow-sm);
          outline: 1px solid transparent;
          outline-offset: -1px;
          font-size: var(--boxel-font-size-xs);
        }
        .pretui-toaster-more-n {
          font-variant-numeric: tabular-nums;
          font-weight: 600;
        }

        /* Touch: the row grows so the dismiss control does. */
        @media (any-pointer: coarse) {
          .pretui-toast-item {
            --_toast-row: 1.75rem;
          }
        }

        /* Reduced motion takes the ENTRANCE, not the life bar. The bar is
           not decoration — it is the toast's remaining time, and WCAG 2.3.3
           exempts motion essential to the information conveyed. */
        @media (prefers-reduced-motion: reduce) {
          .pretui-toast-item {
            transition: none;
          }
        }
      }

      /* The dismiss and action controls are Pret UI buttons, tuned through
         their own knobs. */
      @layer PretComposite {
        .pretui-toast-x {
          --pretui-button-h: var(--_toast-row);
          grid-row: 1;
          grid-column: 2;
          align-self: start;
          margin-inline-start: var(--boxel-sp-xs);
        }
        /* The label and its outline take the tone's ink, the glyph's color
           and the theme's text color for that tone, rather than Button's own
           mix. */
        .pretui-toast-do {
          --pretui-button-fg: var(--pretui-toast-ink);
          --pretui-button-edge: var(--pretui-toast-ink);
          --pretui-size-xs: var(--boxel-ui-label-font-size);
          --pretui-button-h: var(--_toast-action-h);
          --pretui-button-px: var(--boxel-sp-xs);
          grid-column: 1 / -1;
          justify-self: end;
        }
        /* Touch: the dismiss control, a small square, grows its hit area
           to 44px, not its ink. The action is a wide 24px pill that already
           clears the 24px target, and a grown hit area on it would overlap
           the dismiss control's when it sits right under the header. */
        @media (any-pointer: coarse) {
          .pretui-toast-x::after {
            content: '';
            position: absolute;
            inset: 50% auto auto 50%;
            translate: -50% -50%;
            min-inline-size: var(--_toast-hit);
            min-block-size: var(--_toast-hit);
          }
        }
      }
    </style>
  </template>
}
