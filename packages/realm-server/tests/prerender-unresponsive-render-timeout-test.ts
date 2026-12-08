import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import type { RenderError } from '@cardstack/runtime-common';
import { PagePool } from '../prerender/page-pool.ts';
import { RenderRunner } from '../prerender/render-runner.ts';
import {
  UnresponsiveTabTracker,
  type UnresponsiveTabReport,
} from '../prerender/unresponsive-tab-tracker.ts';

// A render whose tab stops answering CDP must give its tab back on a Node
// clock: the render timeout, then the bounded hang diagnostics, then the
// eviction that retires the tab. Nothing on that path may wait for the wedged
// renderer to answer, because every CDP call against it waits out the
// protocol timeout — minutes — and the render holds its tab lease all the
// while.
//
// The stub tab here answers normally until the render starts, then stops
// answering everything: `page.evaluate` and every CDP session command hang
// forever. That is the shape a renderer pegged by the card it is rendering
// presents to the prerender server.

// The route names a render transitions to. The evaluates before the
// transition — session setup, the visit's host-capabilities read and its card
// source stash — answer normally.
const RENDER_ROUTES = new Set([
  'module',
  'render.html',
  'render.meta',
  'render.icon',
  'render.file-extract',
]);

type StubTab = {
  pageId?: string;
  closed: boolean;
};

// `wedgeOn`: what stops answering once the render transitions to its route.
//   'everything' — the renderer is pegged: evaluates and CDP commands hang.
//   'render'     — only the render itself never settles; the thread is free.
function makeBrowserStub(wedgeOn: 'everything' | 'render') {
  let tabs: StubTab[] = [];
  let browser = {
    async createBrowserContext() {
      let contextTabs: StubTab[] = [];
      let context: any = {
        async close() {
          for (let tab of contextTabs) {
            tab.closed = true;
          }
        },
        async newPage() {
          let tab: StubTab = { closed: false };
          let wedged = false;
          let never = () => new Promise<never>(() => {});
          let page: any = {
            async goto() {
              return undefined;
            },
            async waitForFunction() {
              return true;
            },
            async evaluate(_fn: unknown, ...args: any[]) {
              if (wedged) {
                return never();
              }
              // `transitionTo(page, <route>, …)` starts the render.
              if (RENDER_ROUTES.has(args[0])) {
                if (wedgeOn === 'everything') {
                  wedged = true;
                }
                return never();
              }
              return undefined;
            },
            async createCDPSession() {
              return {
                send: async () => (wedged ? never() : {}),
                once() {},
                on() {},
                off() {},
                async detach() {},
              };
            },
            isClosed() {
              return tab.closed;
            },
            async close() {
              tab.closed = true;
            },
            browserContext() {
              return context;
            },
            on() {},
            off() {},
            removeAllListeners() {},
          };
          tabs.push(tab);
          contextTabs.push(tab);
          return page;
        },
      };
      return context;
    },
  };
  return {
    manager: {
      async getBrowser() {
        return browser as any;
      },
      async cleanupUserDataDirs() {},
    },
    tabs,
  };
}

const ENV_KEYS = [
  'PRERENDER_PAGE_POOL_MIN',
  'PRERENDER_PAGE_POOL_MAX',
  'PRERENDER_PAGE_POOL_INITIAL',
  'PRERENDER_AFFINITY_TAB_MAX',
  'PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX',
  'PRERENDER_HIGH_PRIORITY_THRESHOLD',
  'PRERENDER_AFFINITY_FILE_CONCURRENCY',
  'PRERENDER_POOL_IDLE_CONTRACTION_MS',
  'PRERENDER_SHARED_CONTEXT_CAP',
  'PRERENDER_TAB_HEALTH_PROBE_MS',
  'PRERENDER_PROFILE_AFFINITY',
  'PRERENDER_V8_PROF',
  'RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS',
];

// Long enough for the 2 s responsiveness probe to land, so the timeout's
// diagnostics say whether the tab was answering; short of the captures that
// follow it, so a tab that never answers runs the budget out.
const DIAGNOSTICS_BUDGET_MS = 3000;
const RENDER_TIMEOUT_MS = 200;
// Scheduling slack on top of the render timeout and the diagnostics budget.
const MARGIN_MS = 1500;

module(basename(import.meta.filename), function (hooks) {
  let pools: PagePool[] = [];
  let savedEnv: Record<string, string | undefined> = {};

  hooks.beforeEach(() => {
    for (let key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.PRERENDER_PAGE_POOL_MIN = '1';
    process.env.PRERENDER_PAGE_POOL_MAX = '2';
    process.env.PRERENDER_AFFINITY_TAB_MAX = '1';
    process.env.RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS = String(
      DIAGNOSTICS_BUDGET_MS,
    );
  });

  hooks.afterEach(async () => {
    for (let pool of pools.splice(0)) {
      try {
        await pool.closeAll();
      } catch {
        // best-effort
      }
    }
    for (let key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    savedEnv = {};
  });

  function setup(
    wedgeOn: 'everything' | 'render',
    opts: { fileAdmission?: boolean } = {},
  ) {
    let { manager, tabs } = makeBrowserStub(wedgeOn);
    let pool = new PagePool({
      maxPages: 2,
      serverURL: 'http://localhost',
      browserManager: manager as any,
      boxelHostURL: 'http://localhost:4200',
      standbyTimeoutMs: 500,
      disableFileAdmission: !opts.fileAdmission,
      tabHealthProbeMs: 50,
    });
    pools.push(pool);
    let reports: UnresponsiveTabReport[] = [];
    let runner = new RenderRunner({
      pagePool: pool,
      boxelHostURL: 'http://localhost:4200',
      onUnresponsiveTab: (report) => reports.push(report),
    });
    return { pool, runner, tabs, reports };
  }

  function renderModule(runner: RenderRunner) {
    return runner.prerenderModuleAttempt({
      affinityType: 'user',
      affinityValue: 'wedged-user',
      realm: 'http://localhost:4201/wedged/',
      url: 'http://localhost:4201/wedged/pegged.gts',
      auth: '{}',
      opts: { timeoutMs: RENDER_TIMEOUT_MS },
    });
  }

  // A visit that hands the card's source along, so the render stashes it on
  // the tab before rendering and clears it again in the visit's `finally`.
  function renderVisitWithStash(runner: RenderRunner) {
    return runner.prerenderVisitAttempt({
      affinityType: 'user',
      affinityValue: 'wedged-user',
      realm: 'http://localhost:4201/wedged/',
      url: 'http://localhost:4201/wedged/pegged.json',
      auth: '{}',
      renderOptions: { cardRender: true },
      cardSource: {
        source: '{"data":{}}',
        realmURL: 'http://localhost:4201/wedged/',
        lastModified: 0,
      },
      opts: { timeoutMs: RENDER_TIMEOUT_MS },
    });
  }

  async function waitFor(condition: () => boolean, label: string) {
    let deadline = Date.now() + 2000;
    while (!condition()) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for: ${label}`);
      }
      await new Promise<void>((r) => setTimeout(r, 5));
    }
  }

  test('a render whose tab stops answering CDP gives its tab back within the deadline', async function (assert) {
    let { pool, runner, tabs, reports } = setup('everything');
    await pool.warmStandbys();

    let startedAt = Date.now();
    let { response, pool: poolInfo } = await renderModule(runner);
    let elapsedMs = Date.now() - startedAt;

    assert.strictEqual(
      response.error?.error.title,
      'Render timeout',
      'the render reports a timeout',
    );
    assert.true(
      elapsedMs < RENDER_TIMEOUT_MS + DIAGNOSTICS_BUDGET_MS + MARGIN_MS,
      `the render returned within its timeout plus the diagnostics budget (took ${elapsedMs}ms)`,
    );
    assert.true(poolInfo.evicted, 'the timed-out tab was evicted');
    assert.false(
      (response.error as RenderError | undefined)?.diagnostics
        ?.mainThreadResponsive,
      'the diagnostics record that the tab had stopped answering',
    );

    let wedgedTab = tabs[0];
    await waitFor(() => wedgedTab.closed, 'the wedged tab to close');
    assert.true(wedgedTab.closed, 'the wedged tab was retired');

    let next = await pool.getPage('user:wedged-user', 'module');
    assert.notStrictEqual(
      next.pageId,
      poolInfo.pageId,
      'the next render of the affinity runs on a fresh tab',
    );
    next.release();

    assert.deepEqual(
      reports,
      [{ affinityKey: 'user:wedged-user', browserUnresponsive: false }],
      'the unresponsive tab was reported to the browser-recycle decision',
    );
  });

  // A visit that stashed render data clears it from the tab once it ends.
  // On a tab that stopped answering, that cleanup would wait as long as any
  // other CDP call, so it must not run on a tab the timeout evicted.
  test('a visit whose tab stops answering CDP gives its tab back within the deadline', async function (assert) {
    let { pool, runner, tabs } = setup('everything');
    await pool.warmStandbys();

    let startedAt = Date.now();
    let { response, pool: poolInfo } = await renderVisitWithStash(runner);
    let elapsedMs = Date.now() - startedAt;

    assert.strictEqual(
      response.card?.error?.error.title,
      'Render timeout',
      'the card render reports a timeout',
    );
    assert.true(
      elapsedMs < RENDER_TIMEOUT_MS + DIAGNOSTICS_BUDGET_MS + MARGIN_MS,
      `the visit returned within its timeout plus the diagnostics budget (took ${elapsedMs}ms)`,
    );
    assert.true(poolInfo.evicted, 'the timed-out tab was evicted');
    let wedgedTab = tabs[0];
    await waitFor(() => wedgedTab.closed, 'the wedged tab to close');
    assert.true(wedgedTab.closed, 'the wedged tab was retired');
  });

  test('a render that times out on a tab that still answers is not reported as unresponsive', async function (assert) {
    let { pool, runner, reports } = setup('render');
    await pool.warmStandbys();

    let { response, pool: poolInfo } = await renderModule(runner);

    assert.strictEqual(
      response.error?.error.title,
      'Render timeout',
      'the render reports a timeout',
    );
    assert.true(poolInfo.evicted, 'the timed-out tab is still evicted');
    assert.true(
      (response.error as RenderError | undefined)?.diagnostics
        ?.mainThreadResponsive,
      'the diagnostics record that the tab was answering',
    );
    assert.deepEqual(reports, [], 'nothing was reported');
  });

  // A fixed pool of 4 tabs with 3 per affinity, which admits 2 file renders of
  // the affinity at a time and leaves tabs to spare once the timed-out tab is
  // gone. Returns whether a second file render of the affinity was admitted
  // while a first one held its tab.
  async function secondFileRenderAdmitted(pool: PagePool) {
    let first = await pool.getPage('user:wedged-user', 'file');
    let secondAdmitted = false;
    let second = pool.getPage('user:wedged-user', 'file').then((lease) => {
      secondAdmitted = true;
      return lease;
    });
    // Long enough for a render with a free admission slot to get its tab.
    await new Promise((resolve) => setTimeout(resolve, 200));
    let admittedWhileFirstRan = secondAdmitted;
    first.release();
    (await second).release();
    return admittedWhileFirstRan;
  }

  function useAdmissionPool() {
    process.env.PRERENDER_PAGE_POOL_MIN = '4';
    process.env.PRERENDER_PAGE_POOL_MAX = '4';
    process.env.PRERENDER_AFFINITY_TAB_MAX = '3';
  }

  test("a visit that times out on a tab that still answers lowers its realm's file admission", async function (assert) {
    useAdmissionPool();
    let { pool, runner } = setup('render', { fileAdmission: true });
    await pool.warmStandbys();

    let { pool: poolInfo } = await renderVisitWithStash(runner);
    assert.true(poolInfo.timedOut, 'the visit timed out');

    assert.false(
      await secondFileRenderAdmitted(pool),
      'a second render of the affinity waits while the first runs',
    );
  });

  test("a visit that times out on a tab that stopped answering leaves its realm's file admission alone", async function (assert) {
    useAdmissionPool();
    let { pool, runner } = setup('everything', { fileAdmission: true });
    await pool.warmStandbys();

    let { pool: poolInfo } = await renderVisitWithStash(runner);
    assert.true(poolInfo.timedOut, 'the visit timed out');

    assert.true(
      await secondFileRenderAdmitted(pool),
      'a second render of the affinity runs beside the first',
    );
  });

  module('UnresponsiveTabTracker', function () {
    function trackerAt(clock: { now: number }) {
      return new UnresponsiveTabTracker({
        realmThreshold: 3,
        attachThreshold: 2,
        windowMs: 1000,
        minRecycleIntervalMs: 5000,
        now: () => clock.now,
      });
    }

    test('one realm timing out repeatedly never calls for a browser check', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      for (let i = 0; i < 10; i++) {
        clock.now += 10;
        assert.strictEqual(
          tracker.record({ affinityKey: 'A', browserUnresponsive: false }),
          null,
          `timeout ${i + 1} in the same realm`,
        );
      }
    });

    test('distinct realms going unresponsive within the window call for a browser check', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      assert.strictEqual(
        tracker.record({ affinityKey: 'A', browserUnresponsive: false }),
        null,
      );
      clock.now = 400;
      assert.strictEqual(
        tracker.record({ affinityKey: 'B', browserUnresponsive: false }),
        null,
      );
      clock.now = 800;
      let reason = tracker.record({
        affinityKey: 'C',
        browserUnresponsive: false,
      });
      assert.ok(reason, 'the third distinct realm calls for a check');
      assert.ok(reason?.includes('A, B, C'), `names the realms: ${reason}`);
      assert.strictEqual(
        tracker.recycleCount,
        0,
        'a check is not counted as a recycle',
      );
    });

    test('realms seen outside the window do not count', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      tracker.record({ affinityKey: 'A', browserUnresponsive: false });
      clock.now = 600;
      tracker.record({ affinityKey: 'B', browserUnresponsive: false });
      clock.now = 1500;
      assert.strictEqual(
        tracker.record({ affinityKey: 'C', browserUnresponsive: false }),
        null,
        'A aged out of the window',
      );
    });

    // One realm's affinities, one per render session: the indexer's
    // realm-authority session, a signed-in user and an anonymous visitor.
    const REALM_SESSIONS = [
      'realm:https://pegged.example/realm/#authority:@indexer:localhost',
      'realm:https://pegged.example/realm/#@someone:localhost',
      'realm:https://pegged.example/realm/#anonymous',
    ];

    test('every session of one realm going unresponsive counts as one realm', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      for (let affinityKey of REALM_SESSIONS) {
        clock.now += 10;
        assert.strictEqual(
          tracker.record({ affinityKey, browserUnresponsive: false }),
          null,
          `timeout on ${affinityKey}`,
        );
      }
    });

    test('one timed-out attach is not enough; one in a second realm within the window calls for a check', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      assert.strictEqual(
        tracker.record({ affinityKey: 'A', browserUnresponsive: true }),
        null,
        'a single timed-out attach does not call for a check',
      );
      clock.now = 500;
      let reason = tracker.record({
        affinityKey: 'B',
        browserUnresponsive: true,
      });
      assert.ok(reason, 'a second realm does');
      assert.ok(reason?.includes('CDP session attach'), `says why: ${reason}`);
    });

    test('timed-out attaches in one realm never call for a check, across its sessions', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      for (let i = 0; i < 3; i++) {
        for (let affinityKey of REALM_SESSIONS) {
          clock.now += 10;
          assert.strictEqual(
            tracker.record({ affinityKey, browserUnresponsive: true }),
            null,
            `timed-out attach ${i + 1} on ${affinityKey}`,
          );
        }
      }
    });

    test('checks are suppressed for the minimum interval after a recycle', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      let wedgeThree = (prefix: string) => {
        let reason: string | null = null;
        for (let key of ['A', 'B', 'C']) {
          reason = tracker.record({
            affinityKey: `${prefix}${key}`,
            browserUnresponsive: false,
          });
        }
        return reason;
      };
      assert.ok(wedgeThree('first-'), 'the first burst calls for a check');
      tracker.recordRecycle();
      clock.now = 2000;
      assert.strictEqual(
        wedgeThree('second-'),
        null,
        'a second burst inside the interval does not',
      );
      clock.now = 5500;
      assert.ok(wedgeThree('third-'), 'one after the interval does');
      tracker.recordRecycle();
      assert.strictEqual(tracker.recycleCount, 2, 'two recycles counted');
    });

    test('a check that finds the browser answering leaves the next burst free to call for another', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      for (let key of ['A', 'B', 'C']) {
        tracker.record({ affinityKey: key, browserUnresponsive: false });
      }
      // The browser answered: the counted tabs are retired, nothing restarts.
      tracker.reset();
      clock.now = 100;
      assert.strictEqual(
        tracker.record({ affinityKey: 'D', browserUnresponsive: false }),
        null,
        'the realms counted before the check are forgotten',
      );
      tracker.record({ affinityKey: 'E', browserUnresponsive: false });
      assert.ok(
        tracker.record({ affinityKey: 'F', browserUnresponsive: false }),
        'a fresh burst calls for a check inside what would be the interval after a recycle',
      );
      assert.strictEqual(tracker.recycleCount, 0, 'no recycle counted');
    });

    test('reset forgets the realms counted so far', function (assert) {
      let clock = { now: 0 };
      let tracker = trackerAt(clock);
      tracker.record({ affinityKey: 'A', browserUnresponsive: false });
      tracker.record({ affinityKey: 'B', browserUnresponsive: false });
      tracker.reset();
      assert.strictEqual(
        tracker.record({ affinityKey: 'C', browserUnresponsive: false }),
        null,
      );
    });
  });
});
