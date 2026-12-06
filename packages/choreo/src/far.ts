/**
 * Far matching — one identity, two regions.
 *
 * A `<Choreo>` is a scene: it reconciles its own participants and nothing else.
 * That is the point of nesting, and it is why an element that leaves one region
 * and appears in another looks like a death and an unrelated birth rather than
 * one continuous flight.
 *
 * Ember Animated calls the two halves `sentSprites` and `receivedSprites` and
 * pairs them at a `farMatch` rendezvous — every animator that is starting this
 * pass parks, they all wake together, and each reads the others' lists. The
 * legacy boxel-motion described this but never built it.
 *
 * The rendezvous here is a barrier in the render pass itself, not a timed one.
 * Every region that will animate this pass announces itself while Glimmer is
 * still rendering (`join`), the first announcement books one post-render
 * callback for all of them, and that callback runs three phases in order:
 *
 *   1. MEASURE — every region builds its changeset. Nobody has run anything,
 *      so nobody's in-flight values are polluting anybody else's measurement.
 *   2. MATCH   — inserted ids are paired against removed ids in OTHER regions.
 *   3. RUN     — every region compiles its own timeline and reads what its
 *                run starts from; then every region plays.
 *
 * All three are synchronous, so no frame is painted between a region measuring
 * and a region pinning its start values. That matters: the whole reason cues
 * pin synchronously is that one frame of the destination layout is visible
 * otherwise, and a barrier that yielded would hand that frame back.
 *
 * The pairing itself is the same shape as the counterpart matching a region
 * already does within itself. The receiving element is the one that flies: it
 * takes the sender's bounds as an `initial` it never had, and the sender is
 * dropped rather than orphaned, because the thing it would animate is already
 * being animated somewhere else.
 *
 * Bounds cross the boundary in PAGE space, which is the only space the two
 * regions agree on — a region-relative measurement means nothing to a region
 * somewhere else on the page.
 */
import { registerBusyProbe } from 'glimmer-motion';

import { mayPair } from './scope.ts';
import type { ChoreoNode, Sprite } from './types.ts';

/** one region's measured pass, waiting for the others before it runs */
export interface Pass {
  /** the region's box as the measure read it, so the finish reads no layout of its own */
  after?: DOMRect;
  claimed: ChoreoNode[];
  host: PassHost;
  inserted: Sprite[];
  kept: Sprite[];
  removed: Sprite[];
  /**
   * the region keeps its run as it is: the pass changed nothing but what is
   * inside something the run is flying (ADR 018 §1.4), decided before
   * anything was released. Its leavers are still here for the match, so a
   * region elsewhere can receive one; nothing of its own is measured or
   * played
   */
  ride?: boolean;
  root: HTMLElement;
  /** and its layout size then, for the same reason */
  rootSize?: { height: number; width: number };
}

export interface PassHost {
  /**
   * a region that freezes what is inside it for the span of its run
   * (`@freeze`): a pass of its that will play holds every region inside it
   */
  freezes?(): boolean;
  /**
   * a pass measured inside a region that is freezing: it plays nothing, and
   * lands what it measured at rest
   */
  holdPass?(pass: Pass): void;
  /** phase 1: snapshot vs. now, into a changeset — no animation started yet */
  measurePass(): Pass | undefined;
  /**
   * phase 3, now that identities have been reconciled: compile and read,
   * writing nothing, and return the writes (the play) — run once every
   * region has read
   */
  planPass(pass: Pass): (() => void) | void;
  /** the nearest element the region scrolls inside, if any */
  scroller?(): HTMLElement | null;
}

/**
 * The roots of the regions freezing right now (`@freeze`): while one's run
 * flies, every region inside it sits its passes out, as `@idle` does, and
 * wakes once the run lands, at rest, with nothing replayed.
 */
const frozen = new Set<HTMLElement>();

/** hold everything inside `root`; returns the release */
export function hold(root: HTMLElement): () => void {
  frozen.add(root);
  return () => {
    frozen.delete(root);
  };
}

/** is `el` inside a region that is freezing (not that region itself)? */
export function isHeld(el: Element): boolean {
  for (const root of frozen) {
    if (root !== el && root.contains(el)) {
      return true;
    }
  }
  return false;
}

const intents = new Set<PassHost>();
let booked = false;
/** a seam for the region to book the callback without far.ts importing the scheduler */
let schedule: (fn: () => void) => void = (fn) => fn();

export function setPassScheduler(fn: (run: () => void) => void) {
  schedule = fn;
}

/**
 * Announce that this region has a pass coming. Called while Glimmer is still
 * rendering, so by the time the barrier runs, every region taking part in this
 * pass is known — which is what lets the match be synchronous.
 */
export function join(host: PassHost) {
  intents.add(host);
  if (!booked) {
    booked = true;
    schedule(runBarrier);
  }
}

export function leave(host: PassHost) {
  intents.delete(host);
}

/** a booked barrier is work outstanding: nothing has measured yet */
registerBusyProbe(() => booked && 'far-match barrier booked');

/**
 * Drop a barrier that will never run. A test torn down between `join` and the
 * post-render callback leaves a destroyed region parked in `intents`, and the
 * next test's first pass would try to measure it. `setupChoreo(hooks)` runs
 * this before and after every test.
 */
export function resetBarrier() {
  intents.clear();
  booked = false;
}

/** mount everything rendered this pass before ANY region measures */
let beforeMeasure: () => void = () => {};
export function setBeforeMeasure(fn: () => void) {
  beforeMeasure = fn;
}

/**
 * SETTLE: state that the pass implies but that is not markup, settled after
 * this pass's mounts and before any region measures. A scroll owner (a list
 * that keeps its scroll at the newest content, or holds a row in place while
 * rows above it change) holds its anchor here: a scroll position is state,
 * so it lands in the same pass as the change that moved it, and every region
 * measures the page as the reader will see it. An element the scroll kept
 * still then reads as not moved and gets no motion; only what really moved
 * on screen does.
 *
 * A settler only runs inside a barrier, and a barrier runs only when a
 * region joins a pass: with no region mounted, every region idle, or motion
 * off, no settler runs. So the owner sets its scroll through its own path as
 * well (on render or on resize, as it would with no Choreo on the page), and
 * the settler only makes that happen before regions measure. State never
 * depends on a settler (ADR 007 §1.1).
 *
 * Settlers run in registration order; one that throws is reported and the
 * pass goes on. Returns the unregister function.
 */
const settlers = new Set<() => void>();
export function registerSettle(fn: () => void): () => void {
  settlers.add(fn);
  return () => {
    settlers.delete(fn);
  };
}

/** which barrier is running: the devtools group one pass's regions by it */
let barriers = 0;
export function currentBarrier(): number {
  return barriers;
}

/** each scroller the barrier holds while its regions measure, with its strut */
const held = new Map<Element, HTMLElement>();

function runBarrier() {
  booked = false;
  barriers++;
  const hosts = [...intents];
  intents.clear();
  beforeMeasure();
  for (const settle of [...settlers]) {
    // a settler is app code: one that throws must not keep the regions that
    // joined this pass from measuring, or they would stay pending for good
    try {
      settle();
    } catch (e) {
      queueMicrotask(() => {
        throw e;
      });
    }
  }
  // A measurement does not move a scroller. To measure, a region puts its
  // run's values back to rest, and a translate that reached past the end of
  // its scroller added to the scroll height. At rest that height is
  // shorter, and the browser clamps a reader at the end to it. Every region
  // would then measure the page at a scroll the reader never chose, and a
  // scroll owner would see a scroll it did not write, with no input and no
  // change in size once the runs stand again, and take it as the reader's.
  // So while the regions measure and their runs stand back up, a strut
  // after the scroller's content holds its scroll height to at least the
  // bottom of the view. Nothing a region measures sits below it. Where the
  // content really got shorter, the browser clamps once the strut is gone,
  // as a change in size.
  const seen = new Set<HTMLElement>();
  for (const host of hosts) {
    const scroller = host.scroller?.();
    if (!scroller || seen.has(scroller)) {
      continue;
    }
    seen.add(scroller);
    const el = strut(scroller);
    if (el) {
      held.set(scroller, el);
    }
  }
  try {
    let passes: Pass[] = [];
    for (const host of hosts) {
      const pass = host.measurePass();
      if (pass) {
        passes.push(pass);
      }
    }
    // a freezing region about to play holds what is inside it from this very
    // pass: a card that mounts with the crossing lands at rest, not on a
    // flight of its own under the one that carries it
    const freezing = passes
      .filter((p) => !p.ride && p.host.freezes?.() && moves(p))
      .map((p) => p.root);
    const inside = (p: Pass) =>
      Boolean(p.host.holdPass) &&
      (isHeld(p.root) ||
        freezing.some((r) => r !== p.root && r.contains(p.root)));
    if (passes.some(inside)) {
      for (const p of passes.filter(inside)) {
        p.host.holdPass!(p);
      }
      passes = passes.filter((p) => !inside(p));
    }
    if (passes.length > 1) {
      match(passes);
    }
    // every region reads before any region writes: a region that read after
    // another's play would lay the whole page out again for its own reads
    const plays = passes.map((pass) => pass.host.planPass(pass));
    for (const play of plays) {
      play?.();
    }
  } finally {
    for (const el of held.values()) {
      el.remove();
    }
    held.clear();
  }
}

/**
 * Takes the hold off a scroller that a region is about to place itself, as a
 * `@route` region places the window before it measures. The region chose
 * that scroll, so nothing is left to keep, and a strut still standing would
 * let it land past the end of the content, where the browser clamps it once
 * the strut is gone.
 */
export function letGo(scroller: Element | null) {
  if (!scroller) {
    return;
  }
  held.get(scroller)?.remove();
  held.delete(scroller);
}

/**
 * A block after the scroller's content that reaches the bottom of its view.
 * Only a scroller laid out in normal flow takes one: there a last block
 * moves nothing above it, where a flex or grid container might align,
 * stretch or wrap its other children around it. A scroller whose own size
 * follows its content, such as a flex item that grows, would change size
 * with the block in, so a strut that moves the scroller's box is taken out
 * again and that scroller is not held. A stylesheet that picks the
 * scroller's children by their place among siblings (`:last-child`,
 * `:nth-last-child()`, `:only-child`) sees the strut as the last child while
 * it stands, and the real last child measures without such a rule. The
 * document's content lies in `<body>`, so when the document scrolls, the
 * strut goes there and `<body>`'s layout is the one that counts. A scroller
 * at the top cannot be clamped, so it needs none.
 */
function strut(scroller: HTMLElement): HTMLElement | undefined {
  if (scroller.scrollTop <= 0) {
    return undefined;
  }
  const parent =
    scroller === document.scrollingElement ? document.body : scroller;
  const { display } = getComputedStyle(parent);
  if (display !== 'block' && display !== 'flow-root') {
    return undefined;
  }
  const { clientWidth, clientHeight } = scroller;
  const el = document.createElement('div');
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = `display:block;height:${scroller.scrollTop + clientHeight}px;margin:0;padding:0;border:0;visibility:hidden;pointer-events:none`;
  parent.appendChild(el);
  if (
    scroller.clientHeight !== clientHeight ||
    scroller.clientWidth !== clientWidth
  ) {
    el.remove();
    return undefined;
  }
  return el;
}

/** a pass that changes what is on screen: something comes, goes or moves */
function moves(pass: Pass): boolean {
  return (
    pass.inserted.length > 0 ||
    pass.removed.length > 0 ||
    pass.kept.some(
      (s) =>
        s.delta !== undefined &&
        (s.delta.x !== 0 ||
          s.delta.y !== 0 ||
          s.delta.width !== 0 ||
          s.delta.height !== 0),
    )
  );
}

const deltaOf = (s: Sprite) =>
  s.initial && s.final
    ? {
        height: s.final.page.height - s.initial.page.height,
        width: s.final.page.width - s.initial.page.width,
        x: s.final.page.x - s.initial.page.x,
        y: s.final.page.y - s.initial.page.y,
      }
    : undefined;

/**
 * Inside something arriving on a flight of its own (a card opening out of
 * a press, or arriving paired with its old face), a participant arrives
 * with it, as one unit (ADR 018 §1.4): it is not paired with its namesake
 * in another region, which would fly it in on a flight of its own, from
 * wherever that region stands, inside the card that is already flying. A
 * card that only appears lets what is in it fly in from elsewhere.
 */
function ridesArrival(s: Sprite, pass: Pass): boolean {
  return pass.inserted.some(
    (o) =>
      o !== s &&
      (o.origin !== undefined || o.counterpart !== undefined) &&
      o.element !== s.element &&
      o.element.contains(s.element),
  );
}

/**
 * Pair an id inserted in one region against the same id removed in another.
 *
 * The receiver becomes a kept sprite carrying the sender as its counterpart —
 * exactly what same-region counterpart matching produces, so every step that
 * already understands `kept` and `counterpart` works across the boundary with
 * no further teaching. The sender is flagged `sent` so its own region knows to
 * let it go quietly instead of playing a removal for it.
 */
function match(passes: Pass[]) {
  for (const pass of passes) {
    for (const s of pass.inserted) {
      if (s.id === null || ridesArrival(s, pass)) {
        continue;
      }
      // A drop under way: the ghost layer's face is where the carried item
      // IS on screen, and it takes precedence over where the item was
      // before the lift, which a same-region counterpart (the held source
      // leaving) would otherwise fly it from (ADR 012 §1.7). The held
      // source is let go quietly instead.
      const ghost = s.counterpart
        ? passes
            .filter((other) => other !== pass)
            .flatMap((other) => other.removed)
            .find((r) => r.role === 'ghost' && r.id === s.id && !r.sent)
        : undefined;
      if (ghost) {
        ghost.sent = true;
        s.counterpart = ghost;
        s.initial = ghost.initial;
        s.delta = deltaOf(s);
        continue;
      }
      if (s.counterpart) {
        continue;
      }
      for (const other of passes) {
        if (other === pass) {
          continue;
        }
        const sender = other.removed.find(
          (r) => r.id === s.id && !r.counterpart && !r.sent && mayPair(r, s),
        );
        if (sender) {
          sender.sent = true;
          s.counterpart = sender;
          s.initial = sender.initial;
          s.type = 'kept';
          s.delta = deltaOf(s);
          break;
        }
      }
    }
  }
}
