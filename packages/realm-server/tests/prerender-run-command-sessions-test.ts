import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { inMemorySessionsGlobal } from '@cardstack/runtime-common/in-memory-sessions';
import {
  COMMAND_REQUEST_STORAGE_KEY_PREFIX,
  COMMAND_REQUEST_TTL_MS,
  commandRequestId,
} from '@cardstack/runtime-common/command-request-storage';
import { PagePool } from '../prerender/page-pool.ts';
import { RenderRunner } from '../prerender/render-runner.ts';
import { toAffinityKey } from '../prerender/affinity.ts';
import { PrerenderCancelledError } from '../prerender/prerender-cancel.ts';

// How a run-command attempt hands its tab the command's sessions, and what
// becomes of a tab whose command never answers. Every command's sessions go
// to the tab in the page's memory only (an automation run's token, and any
// other command's sessions), and the host drops them as the command answers;
// a command that doesn't answer may still be running with them, so its tab is
// closed rather than returned to the pool. A run's affinity holds one tab, so a run waits behind another run of the
// same realm and identity, no longer than its `tabWaitMs`.
//
// The stub tab records every evaluate and, unless a test gives the page an
// answer, never settles the command runner's wait, so a command times out.
// Its host offers a run channel, as the host app does as it boots, unless a
// test says it offers none. The channel records what is delivered through it,
// and answers how a run ended once the test reports it, as the host's does:
// keyed by the run's request, read once, and dropped by the next delivery.

type StubTab = {
  closed: boolean;
  evaluates: unknown[][];
  evaluateFns: unknown[];
  // The requests delivered through the tab's run channel.
  delivered: unknown[][];
  // How the host reported each run's script ended, by the run's request id.
  ended: Map<string, 'complete' | 'waiting'>;
};

// What the page shows as a command's answer, as the command runner's wait
// reads it.
type PageAnswer = {
  status: 'ready' | 'error' | 'unusable';
  domError: string | null;
  cardResultString: string | null;
};

function makeBrowserStub({ runChannel = true }: { runChannel?: boolean } = {}) {
  let tabs: StubTab[] = [];
  // A test that sets `answer` has every command's page answer with it. One
  // that sets `channelGone` has every call through a run channel fail, as
  // it does once page code reloads the tab.
  let control: {
    answer?: (tab: StubTab) => PageAnswer;
    channelGone?: boolean;
  } = {};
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
          let tab: StubTab = {
            closed: false,
            evaluates: [],
            evaluateFns: [],
            delivered: [],
            ended: new Map(),
          };
          let channel = runChannel
            ? {
                deliver(...args: unknown[]) {
                  if (control.channelGone) {
                    throw new Error('Execution context was destroyed');
                  }
                  tab.ended.clear();
                  tab.delivered.push(args);
                },
                ended(requestId: string) {
                  if (control.channelGone) {
                    throw new Error('Execution context was destroyed');
                  }
                  let end = tab.ended.get(requestId) ?? null;
                  tab.ended.delete(requestId);
                  return end;
                },
              }
            : null;
          let page: any = {
            async goto() {
              return undefined;
            },
            url() {
              return 'http://localhost:4200/';
            },
            async waitForFunction(_fn: unknown, opts?: { timeout?: number }) {
              // The pool's own readiness waits pass no timeout; the command
              // runner's wait passes one, and sees its container only when a
              // test gives the page an answer.
              if (opts?.timeout === undefined) {
                return true;
              }
              if (control.answer) {
                let answer = control.answer(tab);
                return {
                  async jsonValue() {
                    return answer;
                  },
                  async dispose() {},
                };
              }
              return new Promise<never>(() => {});
            },
            async evaluateHandle() {
              // The pool takes the channel the host offered as it booted.
              return {
                async evaluate(
                  fn: (...args: unknown[]) => unknown,
                  ...args: unknown[]
                ) {
                  return fn(channel, ...args);
                },
                async dispose() {},
              };
            },
            async evaluate(fn: unknown, ...args: unknown[]) {
              // As a real page does, a closed tab evaluates nothing, so an
              // evaluate recorded here ran before the tab closed.
              if (tab.closed) {
                throw new Error('Protocol error: Target closed');
              }
              tab.evaluates.push(args);
              tab.evaluateFns.push(fn);
              return undefined;
            },
            async createCDPSession() {
              return {
                send: async () => ({}),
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
    control,
  };
}

// A token is read here only for its claims, never verified.
function token(claims: Record<string, unknown>): string {
  let encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`;
}

const REALM = 'http://localhost:4201/run-sessions/';
const OTHER_REALM = 'http://localhost:4201/run-sessions-other/';
const USER = '@run-sessions-user:localhost';

const ENV_KEYS = [
  'PRERENDER_PAGE_POOL_MIN',
  'PRERENDER_PAGE_POOL_MAX',
  'PRERENDER_PAGE_POOL_INITIAL',
  'PRERENDER_AFFINITY_TAB_MAX',
  'PRERENDER_PAGE_POOL_HIGH_PRIORITY_MAX',
  'PRERENDER_HIGH_PRIORITY_THRESHOLD',
  'PRERENDER_POOL_IDLE_CONTRACTION_MS',
  'PRERENDER_SHARED_CONTEXT_CAP',
  'PRERENDER_TAB_HEALTH_PROBE_MS',
  'RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS',
];

const COMMAND_TIMEOUT_MS = 200;

// A timer can fire a millisecond or so before `Date.now()` shows its full
// delay passed, so a wait measured that way can read just under its limit.
const TIMER_SLACK_MS = 5;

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
    process.env.RENDER_TIMEOUT_DIAGNOSTICS_BUDGET_MS = '200';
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

  async function setup(options?: {
    renderSemaphore?: {
      acquire(signal?: AbortSignal, priority?: number): Promise<() => void>;
    };
    runChannel?: boolean;
  }) {
    let { manager, tabs, control } = makeBrowserStub({
      runChannel: options?.runChannel,
    });
    let pool = new PagePool({
      ...(options?.renderSemaphore
        ? { renderSemaphore: options.renderSemaphore }
        : {}),
      maxPages: 2,
      serverURL: 'http://localhost',
      browserManager: manager as any,
      boxelHostURL: 'http://localhost:4200',
      standbyTimeoutMs: 500,
      disableFileAdmission: true,
      tabHealthProbeMs: 50,
    });
    pools.push(pool);
    let runner = new RenderRunner({
      pagePool: pool,
      boxelHostURL: 'http://localhost:4200',
      // The stub tab has no standby route to reset to, so a reset would
      // always fail and retire the tab. The post-render reset has its own
      // browser tests; these are about which tabs a timeout closes.
      postRenderResetMs: 0,
    });
    await pool.warmStandbys();
    return { runner, tabs, pool, control };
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

  // The evaluate that hands the tab its sessions: the first one whose first
  // argument is the command's auth.
  function sessionsHandoff(tabs: StubTab[], auth: string) {
    for (let tab of tabs) {
      let args = tab.evaluates.find((evaluateArgs) => evaluateArgs[0] === auth);
      if (args) {
        return {
          tab,
          sessionsGlobal: args[1],
          args,
          fn: tab.evaluateFns[tab.evaluates.indexOf(args)] as (
            ...args: unknown[]
          ) => void,
        };
      }
    }
    return undefined;
  }

  test("an automation run's sessions go to its tab in memory, and a run that never answers loses its tab", async function (assert) {
    let { runner, tabs } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM, run: 'run-1' }),
    });

    let { response, pool } = await runner.runCommandAttempt({
      affinityType: 'realm',
      affinityValue: REALM,
      auth,
      command: '@cardstack/boxel-host/tools/run-automation/default',
      opts: { timeoutMs: COMMAND_TIMEOUT_MS },
    });

    assert.strictEqual(response.status, 'unusable', 'the run never answered');
    let handoff = sessionsHandoff(tabs, auth);
    assert.strictEqual(
      handoff?.sessionsGlobal,
      inMemorySessionsGlobal,
      'the sessions went to the tab in memory, on the global the host reads them from',
    );
    assert.true(pool.evicted, "the run's tab was evicted");
    await waitFor(() => handoff?.tab.closed === true, "the run's tab to close");
    assert.true(handoff?.tab.closed, "the run's tab was closed");
    // The run's request holds its script. It goes to the host through the
    // tab's run channel, never into the storage the tab's browser context
    // keeps past the tab, where page code could rewrite it.
    assert.strictEqual(
      handoff?.args[3],
      null,
      "the run's request was not stored",
    );
    assert.strictEqual(
      handoff?.tab.delivered.length,
      1,
      "the run's request went through the tab's run channel",
    );
    assert.strictEqual(
      (handoff?.tab.delivered[0]?.[2] as { command?: string } | undefined)
        ?.command,
      '@cardstack/boxel-host/tools/run-automation/default',
    );
  });

  test("a run's answer says how its script ended only as the host reported it through the tab's run channel", async function (assert) {
    let { runner, control } = await setup();
    let answerOf = (state: 'complete' | 'waiting') =>
      JSON.stringify({
        data: { type: 'card', attributes: { json: { state } } },
      });
    let run = async (id: string) =>
      await runner.runCommandAttempt({
        affinityType: 'realm',
        affinityValue: REALM,
        auth: JSON.stringify({
          [REALM]: token({ user: USER, realm: REALM, run: id }),
        }),
        command: '@cardstack/boxel-host/tools/run-automation/default',
        opts: { timeoutMs: COMMAND_TIMEOUT_MS },
      });

    // Page code in the run's tab writes the result element while the script
    // runs: the page shows `complete`, and the host has reported nothing.
    control.answer = () => ({
      status: 'ready',
      domError: null,
      cardResultString: answerOf('complete'),
    });
    let forged = await run('run-forged');
    assert.strictEqual(forged.response.status, 'ready');
    assert.strictEqual(
      forged.response.cardResultString,
      answerOf('complete'),
      'the page answered complete',
    );
    assert.strictEqual(
      forged.response.scriptEnded,
      undefined,
      "the answer doesn't say how the script ended",
    );

    // The host's automation tool reports how the run it was armed for ended,
    // under that run's request, before the page answers.
    for (let end of ['complete', 'waiting'] as const) {
      control.answer = (tab) => {
        let [requestId] = tab.delivered[tab.delivered.length - 1] as [string];
        tab.ended.set(requestId, end);
        return {
          status: 'ready',
          domError: null,
          cardResultString: answerOf(end),
        };
      };
      let reported = await run(`run-${end}`);
      assert.strictEqual(
        reported.response.scriptEnded,
        end,
        `the answer says the script ended ${end}`,
      );
    }
  });

  test('a report of how one run ended never answers for the next run in its tab', async function (assert) {
    let { runner, control, tabs } = await setup();
    let run = async (id: string) =>
      await runner.runCommandAttempt({
        affinityType: 'realm',
        affinityValue: REALM,
        auth: JSON.stringify({
          [REALM]: token({ user: USER, realm: REALM, run: id }),
        }),
        command: '@cardstack/boxel-host/tools/run-automation/default',
        opts: { timeoutMs: COMMAND_TIMEOUT_MS },
      });

    // The first run's tool reports that its script finished, and page code
    // then writes an error as the page's answer.
    control.answer = (tab) => {
      let [requestId] = tab.delivered[tab.delivered.length - 1] as [string];
      tab.ended.set(requestId, 'complete');
      return { status: 'error', domError: 'forged', cardResultString: null };
    };
    let first = await run('run-first');
    assert.strictEqual(first.response.status, 'error');
    let tab = tabs.find((t) => t.delivered.length > 0)!;
    assert.strictEqual(
      tab.ended.size,
      0,
      'the attempt read its own report although the page answered an error',
    );

    // The first run's tool reports again, after its attempt read the channel.
    let [firstRequestId] = tab.delivered[0] as [string];
    tab.ended.set(firstRequestId, 'complete');

    // Page code forges the second run's `complete` while its script runs.
    control.answer = () => ({
      status: 'ready',
      domError: null,
      cardResultString: JSON.stringify({
        data: { type: 'card', attributes: { json: { state: 'complete' } } },
      }),
    });
    let second = await run('run-second');
    assert.strictEqual(
      tab.delivered.length,
      2,
      'both runs went through the same tab',
    );
    assert.notStrictEqual(
      tab.delivered[1]?.[0],
      firstRequestId,
      'each run has a request of its own',
    );
    assert.strictEqual(
      second.response.scriptEnded,
      undefined,
      "the first run's report doesn't say how the second run's script ended",
    );
  });

  test("a tab whose host offered no run channel runs no automation, the run's token never reaches it, and the tab is retired", async function (assert) {
    let { runner, tabs } = await setup({ runChannel: false });
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM, run: 'run-1' }),
    });
    let run = async () =>
      await runner.runCommandAttempt({
        affinityType: 'realm',
        affinityValue: REALM,
        auth,
        command: '@cardstack/boxel-host/tools/run-automation/default',
        opts: { timeoutMs: COMMAND_TIMEOUT_MS },
      });

    let first = await run();
    assert.strictEqual(first.response.status, 'error');
    assert.true(
      first.response.error?.includes('no run channel'),
      `the answer says why: ${first.response.error}`,
    );
    assert.notOk(first.response.scriptEnded);
    assert.strictEqual(
      sessionsHandoff(tabs, auth),
      undefined,
      "the run's token never reached the tab",
    );

    let second = await run();
    assert.notStrictEqual(
      second.pool.pageId,
      first.pool.pageId,
      'the next run gets a tab other than the one without a channel',
    );
  });

  test('a tab whose run channel stopped answering is dropped from runs, and the next run gets a fresh tab', async function (assert) {
    let { runner, control, tabs } = await setup();
    let run = async (id: string) =>
      await runner.runCommandAttempt({
        affinityType: 'realm',
        affinityValue: REALM,
        auth: JSON.stringify({
          [REALM]: token({ user: USER, realm: REALM, run: id }),
        }),
        command: '@cardstack/boxel-host/tools/run-automation/default',
        opts: { timeoutMs: COMMAND_TIMEOUT_MS },
      });
    let complete = JSON.stringify({
      data: { type: 'card', attributes: { json: { state: 'complete' } } },
    });

    // Page code reloads the tab while the run's script runs: the channel's
    // context is gone by the time the page answers.
    control.answer = () => {
      control.channelGone = true;
      return { status: 'ready', domError: null, cardResultString: complete };
    };
    let first = await run('run-reloaded');
    assert.strictEqual(first.response.status, 'ready');
    assert.strictEqual(
      first.response.scriptEnded,
      undefined,
      "the run's end couldn't be read, so the answer doesn't say it",
    );

    control.channelGone = false;
    let second = await run('run-after-reload');
    assert.strictEqual(second.pool.pageId, first.pool.pageId);
    assert.true(
      second.response.error?.includes('no run channel'),
      `the next run in that tab runs no automation: ${second.response.error}`,
    );

    let third = await run('run-on-a-fresh-tab');
    assert.notStrictEqual(
      third.pool.pageId,
      first.pool.pageId,
      'the run after it gets a fresh tab',
    );
    assert.strictEqual(
      tabs.filter((tab) => tab.delivered.length > 0).length,
      2,
      "the fresh tab's channel takes the run's request",
    );
  });

  test('a stored request is cleared only once it is too old to read, and an attempt whose command never answered removes its own', async function (assert) {
    let { runner, tabs } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM }),
    });
    await runner.runCommandAttempt({
      affinityType: 'user',
      affinityValue: USER,
      auth,
      command: '@cardstack/boxel-host/tools/some-command/default',
      commandInput: { json: { code: 'x'.repeat(10) } },
      opts: { timeoutMs: COMMAND_TIMEOUT_MS },
    });
    let handoff = sessionsHandoff(tabs, auth)!;

    // Run the handoff as the tab does, against a storage this context's
    // tabs share: a request a closed tab left behind, a request another tab
    // stored a moment ago and hasn't read yet, and the tab's own storage.
    let now = Date.now();
    let abandoned = `${COMMAND_REQUEST_STORAGE_KEY_PREFIX}${commandRequestId(
      now - COMMAND_REQUEST_TTL_MS - 60_000,
      'closed-tab',
    )}`;
    let otherTabs = `${COMMAND_REQUEST_STORAGE_KEY_PREFIX}${commandRequestId(
      now,
      'other-tab',
    )}`;
    let stored = new Map<string, string>([
      [abandoned, 'x'.repeat(1000)],
      [otherTabs, '{"command":"other"}'],
      ['boxel-recent-files', '[]'],
    ]);
    let storage = {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    };
    let global = globalThis as Record<string, unknown>;
    let saved = global.localStorage;
    global.localStorage = storage;
    try {
      handoff.fn(...handoff.args);
    } finally {
      global.localStorage = saved;
      delete global.__boxelRenderActor;
      delete global[inMemorySessionsGlobal];
    }

    let ownKey = [...stored.keys()].find(
      (key) =>
        key.startsWith(COMMAND_REQUEST_STORAGE_KEY_PREFIX) &&
        key !== otherTabs &&
        key !== abandoned,
    );
    assert.false(stored.has(abandoned), 'the abandoned request is cleared');
    assert.strictEqual(
      stored.get(otherTabs),
      '{"command":"other"}',
      'the request another tab hasn’t read yet stays',
    );
    assert.deepEqual(
      JSON.parse(stored.get(ownKey!)!).input,
      { json: { code: 'x'.repeat(10) } },
      'this command’s request is stored',
    );
    assert.strictEqual(
      stored.get('boxel-recent-files'),
      '[]',
      'the tab’s other storage stays',
    );

    // The command never answered, so the attempt removed its own request.
    assert.true(
      handoff.tab.evaluates.some(
        (args) => args.length === 1 && args[0] === ownKey,
      ),
      'the attempt removed the request it stored',
    );
  });

  test("an OAuth app's module check hands its tab its tab tokens in memory, never in storage", async function (assert) {
    let { runner, tabs } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({
        user: USER,
        realm: REALM,
        oauthTab: { grant: 'grant-1', purpose: 'module-check' },
      }),
    });

    await runner.prerenderModuleAttempt({
      affinityType: 'realm',
      affinityValue: REALM,
      realm: REALM,
      url: `${REALM}person.gts`,
      auth,
      opts: { timeoutMs: COMMAND_TIMEOUT_MS },
    });

    let handoff = sessionsHandoff(tabs, auth)!;
    assert.ok(handoff, 'the module check handed its tab its sessions');

    // Run the handoff as the tab does: the tab tokens land on the global, and
    // storage holds no session, even one an earlier render left there.
    let stored = new Map<string, string>([
      ['boxel-session', JSON.stringify({ [OTHER_REALM]: 'left-behind' })],
    ]);
    let storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    };
    let global = globalThis as Record<string, unknown>;
    let saved = global.localStorage;
    global.localStorage = storage;
    let held: unknown;
    try {
      handoff.fn(...handoff.args);
      held = global[inMemorySessionsGlobal];
    } finally {
      global.localStorage = saved;
      delete global.__boxelRenderActor;
      delete global[inMemorySessionsGlobal];
    }
    assert.deepEqual(held, JSON.parse(auth), 'the tab holds them in memory');
    assert.false(stored.has('boxel-session'), 'storage holds no session');
  });

  test("another command's sessions go to its tab in memory too, and a command that never answers loses its tab", async function (assert) {
    let { runner, tabs } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM }),
    });

    let { response, pool } = await runner.runCommandAttempt({
      affinityType: 'user',
      affinityValue: USER,
      auth,
      command: '@cardstack/boxel-host/tools/some-command/default',
      opts: { timeoutMs: COMMAND_TIMEOUT_MS },
    });

    assert.strictEqual(
      response.status,
      'unusable',
      'the command never answered',
    );
    let handoff = sessionsHandoff(tabs, auth)!;
    assert.strictEqual(
      handoff.sessionsGlobal,
      inMemorySessionsGlobal,
      'the sessions went to the tab in memory',
    );

    // Run the handoff as the tab does: the sessions land on the global, and
    // storage holds no session, even one an earlier render left there.
    let stored = new Map<string, string>([
      ['boxel-session', JSON.stringify({ [OTHER_REALM]: 'left-behind' })],
    ]);
    let storage = {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    };
    let global = globalThis as Record<string, unknown>;
    let saved = global.localStorage;
    global.localStorage = storage;
    let held: unknown;
    try {
      handoff.fn(...handoff.args);
      held = global[inMemorySessionsGlobal];
    } finally {
      global.localStorage = saved;
      delete global.__boxelRenderActor;
      delete global[inMemorySessionsGlobal];
    }
    assert.deepEqual(held, JSON.parse(auth), 'the tab holds them in memory');
    assert.false(stored.has('boxel-session'), 'storage holds no session');

    assert.true(pool.evicted, "the command's tab was evicted");
    await waitFor(() => handoff.tab.closed, "the command's tab to close");
    assert.true(handoff.tab.closed, "the command's tab was closed");
  });

  test('a run in its tab makes its run affinity busy, and a run behind it that waits out its tabWaitMs answers that it never got a tab', async function (assert) {
    let { runner, pool } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM, run: 'run-1' }),
    });
    let runKey = toAffinityKey({
      affinityType: 'realm',
      affinityValue: REALM,
      auth,
    });
    let run = {
      affinityType: 'realm' as const,
      affinityValue: REALM,
      auth,
      command: '@cardstack/boxel-host/tools/run-automation/default',
    };

    // The first run holds the run affinity's one tab until its command times
    // out, which the stub tab makes it do.
    let first = runner.runCommandAttempt({
      ...run,
      opts: { timeoutMs: 1500, tabWaitMs: 1000 },
    });
    await waitFor(
      () => pool.getVacancySnapshot()[runKey]?.tabCount === 1,
      "the first run to take the run affinity's tab",
    );
    assert.deepEqual(
      pool.getVacancySnapshot()[runKey],
      { idle: false, tabCount: 1 },
      'the run affinity is busy while a run is in its tab, with nothing queued',
    );

    let started = Date.now();
    let { response, timings } = await runner.runCommandAttempt({
      ...run,
      opts: { timeoutMs: 1500, tabWaitMs: 100 },
    });
    let waited = Date.now() - started;

    assert.strictEqual(response.status, 'error', 'the second run failed');
    assert.true(
      response.tabWait?.heldByAnotherRun,
      'it waited behind another run of the same realm and identity',
    );
    // A Node timer can fire a millisecond before `Date.now()` says its delay
    // passed.
    assert.true(
      (response.tabWait?.waitedMs ?? 0) >= 100 - TIMER_SLACK_MS,
      `it waited its tabWaitMs: ${response.tabWait?.waitedMs} ms`,
    );
    assert.true(
      waited < 1000,
      `it answered once its tabWaitMs passed, not when the first run ended: ${waited} ms`,
    );
    assert.strictEqual(timings.renderMs, 0, 'it held no tab time');
    assert.true(
      timings.waits.tabQueueMs >= 100 - TIMER_SLACK_MS,
      `the wait behind the other run is tab-queue time: ${timings.waits.tabQueueMs} ms`,
    );

    let { response: firstResponse } = await first;
    assert.strictEqual(
      firstResponse.status,
      'unusable',
      'the first run ran on, unaffected',
    );
  });

  test('a lone run that waits out its tabWaitMs for a render slot answers that the server had no tab free, not that another run held its tab', async function (assert) {
    // A render semaphore that never grants a slot, as when every render slot
    // of the server is taken.
    let { runner } = await setup({
      renderSemaphore: {
        acquire: (signal?: AbortSignal) =>
          new Promise<() => void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new PrerenderCancelledError({ state: 'queued' })),
              { once: true },
            );
          }),
      },
    });
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM, run: 'run-1' }),
    });

    let { response, timings } = await runner.runCommandAttempt({
      affinityType: 'realm',
      affinityValue: REALM,
      auth,
      command: '@cardstack/boxel-host/tools/run-automation/default',
      opts: { timeoutMs: 1500, tabWaitMs: 100 },
    });

    assert.strictEqual(response.status, 'error', 'the run failed');
    assert.false(
      response.tabWait?.heldByAnotherRun,
      'no other run held its tab',
    );
    // A Node timer can fire a millisecond before `Date.now()` says its delay
    // passed.
    assert.true(
      (response.tabWait?.waitedMs ?? 0) >= 100 - TIMER_SLACK_MS,
      `it waited its tabWaitMs: ${response.tabWait?.waitedMs} ms`,
    );
    assert.strictEqual(timings.renderMs, 0, 'it held no tab time');
    assert.strictEqual(
      timings.waits.tabQueueMs,
      0,
      'a wait for a render slot is no tab-queue time',
    );
  });

  test('a run whose tab frees within its tabWaitMs runs in it', async function (assert) {
    let { runner } = await setup();
    let auth = JSON.stringify({
      [REALM]: token({ user: USER, realm: REALM, run: 'run-1' }),
    });
    let run = {
      affinityType: 'realm' as const,
      affinityValue: REALM,
      auth,
      command: '@cardstack/boxel-host/tools/run-automation/default',
    };

    let first = runner.runCommandAttempt({
      ...run,
      opts: { timeoutMs: COMMAND_TIMEOUT_MS },
    });
    let second = runner.runCommandAttempt({
      ...run,
      opts: { timeoutMs: COMMAND_TIMEOUT_MS, tabWaitMs: 5000 },
    });
    let [{ response: firstResponse }, { response: secondResponse }] =
      await Promise.all([first, second]);

    assert.strictEqual(firstResponse.status, 'unusable', 'the first run ran');
    assert.strictEqual(
      secondResponse.status,
      'unusable',
      'the second run got a tab once the first ended, and ran',
    );
    assert.strictEqual(
      secondResponse.tabWait,
      undefined,
      'the second run did not wait out its tabWaitMs',
    );
  });
});
