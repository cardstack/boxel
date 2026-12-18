import { begin, end, _getCurrentRunLoop } from '@ember/runloop';

// The reads one index event starts are applied together, in one render pass.
//
// An event can name a hundred cards a page shows (every row a dashboard
// holds), and the store reads each of them. Each read's answer arrives on its
// own, and applying it dirties what the page renders, so the page renders
// once per card: a hundred passes over the whole page for one event, each
// with its layout reads and the motion barrier that runs after a render.
// Several such events a second keep a slow browser busy for minutes.
//
// So the reads started in one task (one event's, one search answer's, or the
// follow-up reads a gathering's own reads start as they finish, which all
// run in the microtasks after one run loop ends) form a gathering. A read
// that has its document waits at the gathering until the rest of it have
// theirs, or until `GATHER_MS` has passed since the first one did, and then
// those that are ready apply inside one run loop, which renders once when it
// ends. A read that fails, or ends without applying anything, leaves the
// gathering so the rest do not wait for it.
//
// Gatherings apply one at a time, since an open run loop has to be the one
// ended. The loop is held open at most `RUN_LOOP_MS`: applying a document can
// wait on a module or a linked card, and while the loop is open nothing else
// on the page renders. Past that the loop is ended and the reads still
// applying finish outside it, as every read did before.

export const GATHER_MS = 500;
export const RUN_LOOP_MS = 250;

type SlotState = 'reading' | 'arrived' | 'applying' | 'finished';

export interface EventReadSlot {
  // The read has its document. Resolves when it may apply it: true, or false
  // when the read was given up (its task was cancelled) while it waited.
  arrive(): Promise<boolean>;
  // The read is over, however it ended. Called once, from a `finally`.
  finish(): void;
}

class Slot implements EventReadSlot {
  state: SlotState = 'reading';
  #release: ((go: boolean) => void) | undefined;
  onApplied: (() => void) | undefined;
  private gathering: Gathering;

  constructor(gathering: Gathering) {
    this.gathering = gathering;
  }

  arrive(): Promise<boolean> {
    if (this.state !== 'reading') {
      return Promise.resolve(this.state !== 'finished');
    }
    this.state = 'arrived';
    let released = new Promise<boolean>((resolve) => {
      this.#release = resolve;
    });
    this.gathering.arrived(this);
    return released;
  }

  release() {
    this.state = 'applying';
    this.#release?.(true);
    this.#release = undefined;
  }

  finish() {
    let was = this.state;
    if (was === 'finished') {
      return;
    }
    this.state = 'finished';
    if (was === 'arrived') {
      // Given up while waiting: let the read go on, to stop short of applying.
      this.#release?.(false);
      this.#release = undefined;
    }
    if (was === 'applying') {
      this.onApplied?.();
    } else {
      this.gathering.left(this);
    }
  }
}

class Gathering {
  #slots = new Set<Slot>();
  #ready: Slot[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  private batcher: EventReadBatcher;

  constructor(batcher: EventReadBatcher) {
    this.batcher = batcher;
  }

  join(): Slot {
    let slot = new Slot(this);
    this.#slots.add(slot);
    return slot;
  }

  arrived(slot: Slot) {
    this.#ready.push(slot);
    this.#check();
  }

  left(slot: Slot) {
    let index = this.#ready.indexOf(slot);
    if (index !== -1) {
      this.#ready.splice(index, 1);
    }
    this.#check();
  }

  #check() {
    if (this.#ready.length === 0) {
      return;
    }
    let stillReading = [...this.#slots].some(
      (slot) => slot.state === 'reading',
    );
    if (!stillReading) {
      this.#flush();
      return;
    }
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.#flush();
    }, GATHER_MS);
  }

  #flush() {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    let ready = this.#ready;
    this.#ready = [];
    if (ready.length > 0) {
      this.batcher.apply(ready);
    }
  }
}

export class EventReadBatcher {
  #open: Gathering | undefined;
  #chain: Promise<void> = Promise.resolve();
  #applied = 0;

  // How many gatherings have been applied: one run loop, and so one render
  // pass, each. For tests and diagnostics.
  get appliedBatches() {
    return this.#applied;
  }

  // A slot for a read starting now. Reads joined in the same task, microtasks
  // included, share a gathering.
  join(): EventReadSlot {
    if (!this.#open) {
      let gathering = new Gathering(this);
      this.#open = gathering;
      setTimeout(() => {
        if (this.#open === gathering) {
          this.#open = undefined;
        }
      }, 0);
    }
    return this.#open.join();
  }

  apply(slots: Slot[]) {
    this.#chain = this.#chain.then(() => this.#applyInOneLoop(slots));
  }

  #applyInOneLoop(slots: Slot[]): Promise<void> {
    let applying = new Set(slots.filter((slot) => slot.state === 'arrived'));
    if (applying.size === 0) {
      return Promise.resolve();
    }
    this.#applied++;
    return new Promise<void>((resolve) => {
      begin();
      let loop = _getCurrentRunLoop();
      let closed = false;
      let close = () => {
        if (closed) {
          return;
        }
        closed = true;
        clearTimeout(cap);
        endLoop(loop);
        resolve();
      };
      let cap = setTimeout(close, RUN_LOOP_MS);
      for (let slot of applying) {
        slot.onApplied = () => {
          applying.delete(slot);
          if (applying.size === 0) {
            close();
          }
        };
        slot.release();
      }
    });
  }
}

// Ends the run loop `begin` opened, once it is the current one again. Nothing
// else holds a loop open across a turn, so it is; but ending another's loop
// would flush it early and leave this one open, so this checks.
function endLoop(loop: ReturnType<typeof _getCurrentRunLoop>, tries = 0) {
  let current = _getCurrentRunLoop();
  if (!current) {
    // Ended already.
    return;
  }
  if (current === loop || tries >= 10) {
    try {
      end();
    } catch (err) {
      console.error('error ending the run loop of an event read batch', err);
    }
    return;
  }
  setTimeout(() => endLoop(loop, tries + 1), 0);
}
