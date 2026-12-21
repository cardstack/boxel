import { logger } from '@cardstack/runtime-common';

const log = logger('prerenderer');

export interface PageCreationRecoveryHooks {
  // When the page pool started reporting page creation failing, or
  // undefined while it is making pages. A new value is a new failure, which
  // gets its own refills.
  failingSince: () => number | undefined;
  // Whether recovery must not start: the prerenderer is stopping, or a
  // browser restart is already under way.
  isBlocked: () => boolean;
  // Whether the browser process answers a browser-level CDP call in time.
  browserAnswers: () => Promise<boolean>;
  // Starts another standby refill on the running browser, unless one is
  // already running. Returns whether it started one.
  refill: () => boolean;
  // Restarts the browser, killing a hung one first, and warms a fresh pool.
  restart: () => Promise<void>;
}

export type PageCreationRecoveryOutcome =
  | 'not-failing'
  | 'blocked'
  | 'in-flight'
  | 'refilled'
  | 'refill-running'
  | 'restarted';

// Refills that may start on a browser that answers while page creation stays
// failing. The next recovery restarts the browser instead: it answers CDP,
// but something in it still keeps new pages from being made.
export const REFILLS_BEFORE_RESTART = 3;

// Starts recovery for a page pool that has stopped making pages. The manager
// sends such a server no new work, so no render arrives to fail and restart a
// hung browser: recovery has to come from the server itself. A browser that
// doesn't answer is restarted. One that answers keeps its warm tabs and gets
// another refill, since what fails there may be making new pages (an
// unreachable host, say) rather than the browser; after
// `REFILLS_BEFORE_RESTART` refills that leave page creation failing, it is
// restarted as well. One recovery runs at a time; a call while one is under
// way does nothing, so heartbeats don't stack probes on a hung browser.
export class PageCreationRecovery {
  #inFlight = false;
  // Refills started in the current failure since the browser was last
  // restarted, and the failure they belong to.
  #refills = 0;
  #failure: number | undefined;
  private hooks: PageCreationRecoveryHooks;
  private refillsBeforeRestart: number;

  constructor(
    hooks: PageCreationRecoveryHooks,
    opts?: { refillsBeforeRestart?: number },
  ) {
    this.hooks = hooks;
    this.refillsBeforeRestart =
      opts?.refillsBeforeRestart ?? REFILLS_BEFORE_RESTART;
  }

  async run(): Promise<PageCreationRecoveryOutcome> {
    if (!this.#isFailing()) {
      return 'not-failing';
    }
    if (this.hooks.isBlocked()) {
      return 'blocked';
    }
    if (this.#inFlight) {
      return 'in-flight';
    }
    this.#inFlight = true;
    try {
      let answers = await this.hooks.browserAnswers();
      // The probe can take its whole timeout; the pool may have recovered,
      // or a restart begun, meanwhile.
      if (!this.#isFailing()) {
        return 'not-failing';
      }
      if (this.hooks.isBlocked()) {
        return 'blocked';
      }
      if (answers && this.#refills < this.refillsBeforeRestart) {
        if (!this.hooks.refill()) {
          return 'refill-running';
        }
        this.#refills++;
        return 'refilled';
      }
      log.warn(
        answers
          ? `Page creation is still failing after ${this.#refills} refills on a prerender browser that answers; restarting it`
          : 'Page creation is failing and the prerender browser does not answer; restarting it',
      );
      this.#refills = 0;
      await this.hooks.restart();
      return 'restarted';
    } finally {
      this.#inFlight = false;
    }
  }

  // Reads the pool's failure, starting the refill count over when it is a
  // different one from the last run's.
  #isFailing(): boolean {
    let since = this.hooks.failingSince();
    if (since !== this.#failure) {
      this.#failure = since;
      this.#refills = 0;
    }
    return since !== undefined;
  }
}
