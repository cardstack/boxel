import { logger } from '@cardstack/runtime-common';

const log = logger('prerenderer');

export interface PageCreationRecoveryHooks {
  // Whether the page pool still reports page creation failing.
  isFailing: () => boolean;
  // Whether recovery must not start: the prerenderer is stopping, or a
  // browser restart is already under way.
  isBlocked: () => boolean;
  // Whether the browser process answers a browser-level CDP call in time.
  browserAnswers: () => Promise<boolean>;
  // Starts another standby refill on the running browser.
  refill: () => void;
  // Restarts the browser, killing a hung one first, and warms a fresh pool.
  restart: () => Promise<void>;
}

export type PageCreationRecoveryOutcome =
  | 'not-failing'
  | 'blocked'
  | 'in-flight'
  | 'refilled'
  | 'restarted';

// Starts recovery for a page pool that has stopped making pages. The manager
// sends such a server no new work, so no render arrives to fail and restart a
// hung browser: recovery has to come from the server itself. A browser that
// doesn't answer is restarted. One that answers keeps its warm tabs and gets
// another refill, since what fails there is making new pages (an unreachable
// host, say), not the browser. One recovery runs at a time; a call while one
// is under way does nothing, so heartbeats don't stack probes on a hung
// browser.
export class PageCreationRecovery {
  #inFlight = false;
  private hooks: PageCreationRecoveryHooks;

  constructor(hooks: PageCreationRecoveryHooks) {
    this.hooks = hooks;
  }

  async run(): Promise<PageCreationRecoveryOutcome> {
    if (!this.hooks.isFailing()) {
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
      if (!this.hooks.isFailing()) {
        return 'not-failing';
      }
      if (this.hooks.isBlocked()) {
        return 'blocked';
      }
      if (answers) {
        this.hooks.refill();
        return 'refilled';
      }
      log.warn(
        'Page creation is failing and the prerender browser does not answer; restarting it',
      );
      await this.hooks.restart();
      return 'restarted';
    } finally {
      this.#inFlight = false;
    }
  }
}
