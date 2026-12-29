import { click, settled, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import windowMock from 'ember-window-mock';
import { module, test } from 'qunit';

import { testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import { testRealmURL } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  ACTIVE,
  NOTE_MODULE,
  run,
  runCardResponse,
  runCardURL,
  openIsolated,
  text,
  waitForStatus,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

import { stubWindowOpen } from '../helpers/window-open';

import type { Run } from '../helpers/automation-view';

// The Runs section, read from the realm's `_automation-runs` route, which
// an in-browser test realm can't answer: each test says what the route
// lists.
module('Acceptance | automation view | runs', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  // What the route lists on each page, by page number, and how many runs
  // there are in all.
  let pages: Map<string, Run[]>;
  let total: number;
  let pageCount: number;
  let directWriter: boolean;
  let runsAsked: URL[];

  hooks.beforeEach(function () {
    directWriter = true;
    pages = new Map([['1', []]]);
    total = 0;
    pageCount = 1;
    runsAsked = [];
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let card = runCardResponse(request);
        if (card) {
          return card;
        }
        let url = new URL(request.url);
        if (!url.pathname.endsWith('/_automation-runs')) {
          return null;
        }
        runsAsked.push(url);
        let named = url.searchParams.get('run');
        let page =
          (named &&
            [...pages].find(([, runs]) =>
              runs.some(({ id }) => id === named),
            )?.[0]) ||
          (url.searchParams.get('page') ?? '1');
        let runs = pages.get(page) ?? [];
        return new Response(
          JSON.stringify(
            directWriter
              ? {
                  data: runs.map(({ id, ...attributes }) => ({
                    type: 'automation-run-item',
                    id,
                    attributes,
                  })),
                  meta: {
                    directWriter: true,
                    page: Number(page),
                    pages: pageCount,
                    total,
                  },
                }
              : { data: [], meta: { directWriter: false } },
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      { prepend: true },
    );
  });

  function list(runs: Run[]) {
    pages.set('1', runs);
    total = runs.length;
    pageCount = 1;
  }

  // The Runs section starts closed, so a card with many runs doesn't bury
  // the rest of the card; this opens the section.
  async function openRuns() {
    await openIsolated();
    await waitFor('[data-test-automation-runs-section]', { timeout: 10000 });
    await settled();
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
  }

  function runText(id: string) {
    return text(`[data-test-automation-run="${id}"]`) ?? '';
  }

  test("a viewer who isn't a direct writer sees no runs", async function (assert) {
    directWriter = false;
    await openIsolated();
    await waitUntil(() => runsAsked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-runs-section]').doesNotExist();
  });

  test('an automation with no runs says when runs show', async function (assert) {
    await openRuns();
    assert.dom('[data-test-automation-runs-empty]').includesText('No runs yet');
    assert.strictEqual(
      runsAsked[0]?.searchParams.get('automation'),
      AUTOMATION,
      'the view names the automation by its card URL',
    );
  });

  test('each run shows its state and what started the run, newest first', async function (assert) {
    list([
      run('queued', {
        state: 'pending',
        step: null,
        trigger: 'hourly',
        slot: '2030-01-01T10:00:00.000Z',
        startedAt: null,
        finishedAt: null,
        waitingFor: {
          kind: 'run',
          runId: 'hourly',
          startedBy: 'trigger',
          trigger: 'hourly',
          slot: '2030-01-01T09:00:00.000Z',
          state: 'running',
        },
      }),
      run('idle', {
        state: 'pending',
        step: null,
        trigger: 'nightly',
        startedAt: null,
        finishedAt: null,
        waitingFor: { kind: 'worker' },
      }),
      run('admitting', {
        state: 'running',
        step: 'admission',
        finishedAt: null,
      }),
      run('hourly', { state: 'running', trigger: 'hourly' }),
      run('running', {
        state: 'running',
        step: 'script',
        trigger: 'push',
        slot: 'delivery-7',
      }),
      run('preview', { startedBy: 'preview', trigger: null, slot: null }),
      run('by-hand', { startedBy: 'run-now', trigger: null, slot: null }),
      run('kickoff', {
        trigger: 'kickoff',
        slot: '2030-06-10T14:00:00.000Z',
      }),
      run('follow-up', { trigger: 'batch', slot: 'batch-1' }),
      run('done'),
    ]);
    await openRuns();
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-automation-run]')].map((el) => [
        el.getAttribute('data-test-automation-run'),
        el.getAttribute('data-test-automation-run-state'),
      ]),
      [
        ['queued', 'Waiting'],
        ['idle', 'Waiting'],
        ['admitting', 'Running'],
        ['hourly', 'Running'],
        ['running', 'Running'],
        ['preview', 'Complete'],
        ['by-hand', 'Complete'],
        ['kickoff', 'Complete'],
        ['follow-up', 'Complete'],
        ['done', 'Complete'],
      ],
    );
    assert.ok(
      runText('queued').includes('Waiting for the hourly run for'),
      'a waiting run names the run ahead of it',
    );
    assert.ok(
      runText('queued').includes(
        'to finish first: Boxel runs one run of an automation at a time.',
      ),
    );
    assert
      .dom(
        '[data-test-automation-run="idle"] [data-test-automation-run-waiting]',
      )
      .hasText('Waiting for a Boxel worker.');
    assert
      .dom(
        '[data-test-automation-run="admitting"] [data-test-automation-run-admitting]',
      )
      .includesText('Boxel is checking that the run may start');
    assert.ok(runText('hourly').includes('hourly'), 'the trigger by label');
    assert.ok(
      runText('hourly').includes('The schedule fired the run for'),
      'a schedule names the slot the run is for',
    );
    assert.ok(
      runText('running').includes('A webhook delivery fired the run.'),
      "a webhook's run names the delivery, not the delivery's id",
    );
    assert.notOk(runText('running').includes('delivery-7'));
    assert.ok(runText('preview').includes('Preview'));
    assert.ok(
      runText('preview').includes('A Preview saves nothing to the workspace'),
      'a Preview says the Preview saves nothing',
    );
    assert.ok(runText('by-hand').includes('Run now'));
    assert.ok(
      runText('kickoff').includes('The one-time trigger fired the run for'),
    );
    assert.ok(
      runText('follow-up').includes('Batched AI follow-up'),
      'a follow-up run, which the automation has no trigger for, reads as a Batched AI follow-up',
    );
    assert.ok(
      runText('follow-up').includes(
        'Boxel started the run to pick up the results of batched AI requests.',
      ),
    );
    assert.notOk(
      runText('follow-up').includes('batch-1'),
      "a follow-up run doesn't name its batch's id",
    );
    assert
      .dom(
        '[data-test-automation-run="done"] [data-test-automation-run-reason]',
      )
      .doesNotExist('a complete run needs no reason');
  });

  test('a failed run says why, and a script error names the line', async function (assert) {
    list([
      run('threw', {
        state: 'error',
        errorReason: 'script-error',
        errorMessage: 'TypeError: feed.items is undefined',
        scriptLine: 7,
      }),
      run('timed-out', {
        state: 'error',
        errorReason: 'timed-out',
        errorMessage: 'The run reached its 300-second time limit',
      }),
      run('capped', {
        state: 'error',
        errorReason: 'hit-a-cap',
        errorMessage: 'The run hit its writes cap',
        cap: 'writes',
      }),
      run('call', {
        state: 'error',
        errorReason: 'call-failed',
        errorMessage: 'realm.fs.read: 404 notes/missing.md',
      }),
      run('platform', {
        state: 'error',
        errorReason: 'commit-interrupted',
        errorMessage: 'The commit was interrupted',
      }),
    ]);
    await openRuns();
    assert
      .dom('[data-test-automation-run="threw"]')
      .hasAttribute('data-test-automation-run-state', 'Failed');
    assert.ok(
      runText('threw').includes('The script threw an error on line 7'),
      runText('threw'),
    );
    assert.ok(runText('threw').includes('TypeError: feed.items is undefined'));
    assert.ok(
      runText('timed-out').includes(
        'Boxel stopped the run when the run reached the time limit.',
      ),
    );
    assert.ok(
      runText('capped').includes(
        'Boxel stopped the run when the run reached the limit on saves.',
      ),
    );
    assert.ok(
      runText('call').includes(
        'A call the script made failed, and the script didn’t catch the error.',
      ),
    );
    assert.ok(runText('call').includes('realm.fs.read: 404 notes/missing.md'));
    assert.ok(runText('platform').includes('Boxel couldn’t finish the run.'));
    assert.ok(runText('platform').includes('The commit was interrupted'));
  });

  test("a run Boxel didn't start says why and what fixes it", async function (assert) {
    let refused = (id: string, errorReason: string, errorMessage: string) =>
      run(id, {
        state: 'error',
        step: 'admission',
        errorReason,
        errorMessage,
      });
    list([
      refused('balance', 'insufficient-credits', 'balance 2 below 5'),
      run('by-hand-balance', {
        state: 'error',
        step: 'admission',
        errorReason: 'insufficient-credits',
        errorMessage: 'balance 2 below 5',
        startedBy: 'run-now',
        trigger: null,
        slot: null,
      }),
      refused('month', 'monthly-credit-cap-reached', 'cap 500 reached'),
      refused(
        'day',
        'daily-credit-cap-reached',
        'This automation will reach its daily limit of 3,000 Boxel credits.',
      ),
      refused(
        'logged',
        'daily-credit-cap-reached',
        'The automation was charged 0 credits today (UTC), and its other runs in flight and its unsettled AI batches hold 3828.1679999999997, which reaches its cap of 3000',
      ),
      refused('access', 'not-a-direct-writer', 'not a direct writer'),
      refused(
        'operation',
        'binding-not-approved',
        'GitHub: issues not approved',
      ),
      refused('lookup', 'target-not-found', 'no such operation'),
    ]);
    await openRuns();
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-automation-run]')].map((el) =>
        el.getAttribute('data-test-automation-run-state'),
      ),
      [
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
        'Didn’t start',
      ],
    );
    assert.ok(
      runText('by-hand-balance').includes(
        'Boxel didn’t start the run because the available credits of the person who started it were below the run’s minimum balance.',
      ),
      'a Run now is charged to whoever started it, not the payer',
    );
    assert.notOk(
      runText('by-hand-balance').includes('again each minute'),
      'and nothing starts a Run now again',
    );
    assert.ok(
      runText('balance').includes(
        'Boxel didn’t start the run because the payer’s available credits were below the run’s minimum balance.',
      ),
    );
    assert.ok(
      runText('month').includes(
        'Boxel didn’t start the run because the automation reached the monthly credit limit.',
      ),
    );
    assert
      .dom(
        '[data-test-automation-run="day"] [data-test-automation-run-explanation]',
      )
      .hasText(
        'This automation will reach its daily limit of 3,000 Boxel credits.',
        'a credit limit’s refusal says what holds the limit in plain words',
      );
    assert
      .dom('[data-test-automation-run="day"] [data-test-automation-run-detail]')
      .doesNotExist('as prose, not in a code box');
    assert.ok(
      runText('day').includes(
        'Boxel didn’t start the run because the automation reached the daily credit limit.',
      ),
    );
    assert.ok(
      runText('logged').includes(
        'Boxel didn’t start the run because the automation reached the daily credit limit. Boxel starts runs again the next day, or once a realm administrator raises the limit and resumes the automation.',
      ),
      'a refusal in the server’s log-line wording keeps the sentence that says what lets runs start again',
    );
    assert
      .dom(
        '[data-test-automation-run="logged"] [data-test-automation-run-detail]',
      )
      .exists('with the log line in a code box');
    assert
      .dom(
        '[data-test-automation-run="logged"] [data-test-automation-run-explanation]',
      )
      .doesNotExist();
    assert.ok(
      runText('access').includes(
        'Boxel didn’t start the run because the person the run acts as is no longer a realm administrator.',
      ),
    );
    assert.ok(
      runText('operation').includes(
        'Boxel didn’t start the run because nobody approved an outside service the automation calls. The person the run acts as approves the service in the Key approvals section.',
      ),
    );
    assert.ok(
      runText('lookup').includes(
        'Boxel didn’t start the run because Boxel couldn’t use an outside service the automation calls.',
      ),
      'any other refusal is a refused outside service',
    );
    assert.ok(
      runText('lookup').includes('no such operation'),
      'with the server’s detail',
    );
  });

  test('a canceled run says who canceled the run, or which pause did', async function (assert) {
    list([
      run('mine', {
        state: 'canceled',
        canceledBy: '@testuser:localhost',
        canceledByAPerson: true,
        viewerCanceled: true,
      }),
      run('named', {
        state: 'canceled',
        canceledBy: '@colleague:localhost',
        canceledByAPerson: true,
      }),
      run('hidden', { state: 'canceled', canceledByAPerson: true }),
      run('raised', { state: 'canceled', errorReason: 'caps-raised' }),
      run('unowned', {
        state: 'canceled',
        errorReason: 'webhook-owner-lost-access',
      }),
    ]);
    await openRuns();
    assert
      .dom('[data-test-automation-run="mine"]')
      .hasAttribute('data-test-automation-run-state', 'Canceled');
    assert.ok(runText('mine').includes('You canceled the run.'));
    assert.ok(
      runText('named').includes('@colleague:localhost canceled the run.'),
    );
    assert.ok(
      runText('hidden').includes(
        'A person who shares no workspace with you canceled the run.',
      ),
    );
    assert.ok(
      runText('raised').includes(
        'Boxel canceled the run because someone raised a limit above what the payer agreed to pay for.',
      ),
    );
    assert.ok(
      runText('unowned').includes(
        'Boxel canceled the run because the person who made a trigger’s incoming webhook is no longer a realm administrator.',
      ),
    );
  });

  test('a slot that joined a run before the run started shows as skipped, naming the run the slot joined', async function (assert) {
    list([
      run('joined', {
        state: 'running',
        trigger: 'hourly',
        slot: '2030-01-01T09:00:00.000Z',
        joined: [
          {
            trigger: 'hourly',
            slot: '2030-01-01T10:00:00.000Z',
            at: '2030-01-01T10:00:30.000Z',
          },
          {
            trigger: 'hourly',
            slot: '2030-01-01T11:00:00.000Z',
            at: '2030-01-01T11:00:30.000Z',
          },
        ],
      }),
    ]);
    await openRuns();
    let rows = [
      ...document.querySelectorAll(
        '[data-test-automation-skipped], [data-test-automation-run]',
      ),
    ].map(
      (el) =>
        el.getAttribute('data-test-automation-skipped') ??
        el.getAttribute('data-test-automation-run'),
    );
    assert.deepEqual(
      rows,
      ['2030-01-01T11:00:00.000Z', '2030-01-01T10:00:00.000Z', 'joined'],
      'each skipped slot sits above the run the slot joined, newest first',
    );
    let skipped =
      text('[data-test-automation-skipped="2030-01-01T10:00:00.000Z"]') ?? '';
    assert.ok(skipped.includes('Skipped'), skipped);
    assert.ok(skipped.includes('Boxel started no run for the'), skipped);
    assert.ok(
      skipped.includes('because the hourly run for'),
      'names the run the slot joined',
    );
    assert.ok(
      skipped.includes('hadn’t started yet. The slot joined that run.'),
      skipped,
    );
  });

  test('a job event naming the automation reads the runs again', async function (assert) {
    list([run('first')]);
    await openRuns();
    let askedBefore = runsAsked.length;
    list([run('second', { state: 'running', step: 'script' }), run('first')]);
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(
        testRealmURL,
        '@testuser:localhost',
      ),
      testRealmInfo.realmUserId!,
      {
        eventName: 'job',
        runId: 'second',
        automation: AUTOMATION,
        state: 'running',
        step: 'script',
        milestone: null,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitFor('[data-test-automation-run="second"]', { timeout: 10000 });
    assert.ok(runsAsked.length > askedBefore, 'the view asked again');
    let askedAfter = runsAsked.length;
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await settled();
    assert.strictEqual(
      runsAsked.length,
      askedAfter,
      'an answer sets off no further read: the view reads once per event',
    );
    assert
      .dom('[data-test-automation-run="second"]')
      .hasAttribute('data-test-automation-run-state', 'Running');
  });

  test('the section starts closed, with how many runs the automation has', async function (assert) {
    list([run('first'), run('second')]);
    await openIsolated();
    await waitFor('[data-test-automation-runs-section]', { timeout: 10000 });
    await settled();
    assert
      .dom(
        '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
      )
      .hasAttribute('aria-expanded', 'false');
    assert
      .dom('[data-test-automation-runs-section]')
      .includesText('2 runs', 'the count shows while the section is closed');
    assert.ok(
      document
        .querySelector('[data-test-automation-runs]')
        ?.closest('[inert][aria-hidden="true"]'),
      'a closed section keeps its rows in an inert, hidden region',
    );
  });

  test('runs come a page at a time, and the pager shows another page', async function (assert) {
    pages.set('1', [run('newer')]);
    pages.set('2', [run('older')]);
    total = 21;
    pageCount = 2;
    await openRuns();
    assert.dom('[data-test-automation-run="newer"]').exists();
    assert.dom('[data-test-automation-run="older"]').doesNotExist();
    assert.strictEqual(
      runsAsked[0]?.searchParams.get('limit'),
      '20',
      'the view asks for one page of 20 runs',
    );
    await click('[data-test-automation-runs-pager] [aria-label="Page 2"]');
    await waitFor('[data-test-automation-run="older"]', { timeout: 10000 });
    assert.dom('[data-test-automation-run="newer"]').doesNotExist();
    assert.strictEqual(
      runsAsked[runsAsked.length - 1].searchParams.get('page'),
      '2',
    );
  });

  test("each run shows how far the run got through the script's milestones, and opens to the timeline", async function (assert) {
    let plan = ['Fetch open issues', 'Group by label', 'Write digest'];
    let milestone = (name: string, extra: Record<string, unknown> = {}) => ({
      name,
      planned: true,
      startedAt: '2030-01-01T08:30:10.000Z',
      endedAt: null,
      ms: 1000,
      ...extra,
    });
    list([
      run('running', {
        state: 'running',
        finishedAt: null,
        milestones: {
          runId: 'running',
          state: 'running',
          startedAt: '2030-01-01T08:30:05.000Z',
          finishedAt: null,
          plan,
          milestones: [
            milestone('Fetch open issues', {
              endedAt: '2030-01-01T08:30:11.000Z',
            }),
            milestone('Group by label', {
              tasks: [
                {
                  text: 'Grouped the bug label',
                  at: '2030-01-01T08:30:12.000Z',
                },
              ],
            }),
          ],
          current: 'Group by label',
          ahead: ['Write digest'],
          failedIn: null,
          dropped: 0,
        },
      }),
      run('failed', {
        state: 'error',
        errorReason: 'script-error',
        errorMessage: 'TypeError: labels is undefined',
        scriptLine: 12,
        milestones: {
          runId: 'failed',
          state: 'error',
          startedAt: '2030-01-01T08:30:05.000Z',
          finishedAt: '2030-01-01T08:31:00.000Z',
          plan,
          milestones: [
            milestone('Fetch open issues', {
              endedAt: '2030-01-01T08:30:11.000Z',
            }),
            milestone('Group by label', {
              endedAt: '2030-01-01T08:31:00.000Z',
            }),
          ],
          current: null,
          ahead: ['Write digest'],
          failedIn: 'Group by label',
          dropped: 0,
        },
      }),
      run('none'),
    ]);
    await openRuns();
    assert
      .dom(
        '[data-test-automation-run="running"] [data-test-automation-run-progress]',
      )
      .hasText('Milestone 2 of 3: Group by label — Grouped the bug label');
    assert
      .dom(
        '[data-test-automation-run="failed"] [data-test-automation-run-progress]',
      )
      .hasText('Failed in milestone 2 of 3: Group by label');
    assert
      .dom(
        '[data-test-automation-run="none"] [data-test-automation-run-progress]',
      )
      .doesNotExist('a run whose script reported no milestones says nothing');

    assert.dom('[data-test-automation-run-milestones]').doesNotExist();
    await click('[data-test-automation-run-open="running"]');
    await waitFor('[data-test-automation-run-milestones]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-run-milestones]')
      .includesText('Fetch open issues');
    assert
      .dom('[data-test-automation-run-milestones]')
      .includesText('Write digest');
    assert
      .dom(
        '[data-test-automation-run-milestones] [data-test-automation-milestone-task]',
      )
      .hasText(
        'Grouped the bug label',
        'the opened timeline lists the tasks under the milestone',
      );
  });

  test("a running run's new task shows live when the realm sends a job event", async function (assert) {
    let running = (tasks: string[]) =>
      run('live', {
        state: 'running',
        step: 'script',
        finishedAt: null,
        milestones: {
          runId: 'live',
          state: 'running',
          startedAt: '2030-01-01T08:30:05.000Z',
          finishedAt: null,
          plan: ['Group by label'],
          milestones: [
            {
              name: 'Group by label',
              planned: true,
              startedAt: '2030-01-01T08:30:10.000Z',
              endedAt: null,
              ms: 1000,
              tasks: tasks.map((text) => ({
                text,
                at: '2030-01-01T08:30:12.000Z',
              })),
            },
          ],
          current: 'Group by label',
          ahead: [],
          failedIn: null,
          dropped: 0,
        },
      });
    list([running(['Grouped the bug label'])]);
    await openRuns();
    let progress =
      '[data-test-automation-run="live"] [data-test-automation-run-progress]';
    assert
      .dom(progress)
      .hasText('Milestone 1 of 1: Group by label — Grouped the bug label');
    list([running(['Grouped the bug label', 'Grouped the docs label'])]);
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(
        testRealmURL,
        '@testuser:localhost',
      ),
      testRealmInfo.realmUserId!,
      {
        eventName: 'job',
        runId: 'live',
        automation: AUTOMATION,
        state: 'running',
        step: 'script',
        milestone: 'Group by label',
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitUntil(() => text(progress)?.includes('Grouped the docs label'), {
      timeout: 10000,
      timeoutMessage: 'the new task never showed',
    });
    assert
      .dom(progress)
      .hasText('Milestone 1 of 1: Group by label — Grouped the docs label');
  });

  // An opened run, read from the realm server's `_automation-run-report` and
  // `_automation-run-log` routes, which an in-browser test can't answer: each
  // test says what the routes answer for each run.
  module('a run opened', function (hooks) {
    let reports: Map<string, Record<string, unknown>>;
    let logs: Map<string, { state: string; lines: LogLine[] }>;
    let logAsked: URL[];
    let reportsAsked: string[];

    type LogLine = {
      seq: number;
      at: number;
      source: 'script' | 'platform';
      kind: string;
      level?: string;
      message: string;
      scriptLine?: number;
    };

    hooks.beforeEach(function () {
      reports = new Map();
      logs = new Map();
      logAsked = [];
      reportsAsked = [];
      getService('network').virtualNetwork.mount(
        async (request: Request) => {
          let url = new URL(request.url);
          let runId = url.searchParams.get('run') ?? '';
          if (url.pathname.endsWith('/_automation-run-report')) {
            reportsAsked.push(runId);
            let attributes = reports.get(runId);
            return attributes
              ? new Response(
                  JSON.stringify({
                    data: {
                      type: 'automation-run-report',
                      id: runId,
                      attributes,
                    },
                  }),
                  {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                  },
                )
              : new Response(JSON.stringify({ errors: [] }), { status: 404 });
          }
          if (url.pathname.endsWith('/_automation-storage')) {
            return new Response(
              JSON.stringify({
                data: {
                  type: 'automation-storage',
                  id: AUTOMATION,
                  attributes: {
                    switchedOn: true,
                    payer: '@testuser:localhost',
                    viewerIsPayer: true,
                    files: [
                      {
                        path: 'digests/2030-01-01.md',
                        run: 'done',
                        createdAt: '2030-01-01T08:31:00.000Z',
                        fileBytes: 3000,
                        indexBytes: 1000,
                      },
                      {
                        path: 'digests/2029-12-31.md',
                        run: 'earlier',
                        createdAt: '2029-12-31T08:31:00.000Z',
                        fileBytes: 5000,
                        indexBytes: 1000,
                      },
                    ],
                    fileBytes: 8000,
                    indexBytes: 2000,
                    dailyCredits: 0.0042,
                    pricingVersion: 'test',
                    charges: [],
                  },
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          if (url.pathname.endsWith('/_automation-run-log')) {
            logAsked.push(url);
            let log = logs.get(runId) ?? { state: 'complete', lines: [] };
            let after = Number(url.searchParams.get('after') ?? '-1');
            let levels = url.searchParams.get('level')?.split(',');
            let past = log.lines.filter((line) => line.seq > after);
            let lines = past.filter(
              (line) => !levels || levels.includes(line.level ?? 'info'),
            );
            return new Response(
              JSON.stringify({
                data: {
                  type: 'automation-run-log',
                  id: runId,
                  attributes: {
                    state: log.state,
                    lines,
                    next: past.length ? past[past.length - 1].seq : after,
                    more: false,
                    total: log.lines.length,
                    dropped: 0,
                  },
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          return null;
        },
        { prepend: true },
      );
    });

    module('notices', function () {
      function notice(attributes: Record<string, unknown>) {
        return {
          audience: 'payer',
          forViewer: true,
          run: null,
          operation: null,
          shareId: null,
          credential: null,
          ...attributes,
        };
      }

      test('a notice about a run says what happened and what fixes it, and Show the run opens the run', async function (assert) {
        list([
          run('older'),
          run('failed', {
            state: 'error',
            errorReason: 'script-error',
            errorMessage: 'Cannot read the import file',
          }),
        ]);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'paused',
            pauseReason: 'repeated-failures',
            notice: notice({
              reason: 'repeated-failures',
              run: {
                runId: 'failed',
                reason: 'script-error',
                message: 'Cannot read the import file',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice="repeated-failures"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice]')
          .containsText(
            'Boxel paused Nightly import after the automation’s runs failed several times in a row.',
          );
        assert
          .dom('[data-test-automation-notice-fix]')
          .hasText(
            'The payer should fix what the runs fail on, check the fix with a Preview, and then resume the automation.',
          );
        assert
          .dom('[data-test-automation-notice-error]')
          .hasText('Cannot read the import file');
        assert
          .dom('[data-test-automation-notice-action]')
          .doesNotExist('a fix on the card itself opens no secure window');
        assert
          .dom(
            '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
          )
          .hasAttribute('aria-expanded', 'false', 'Runs is closed');

        await click('[data-test-automation-notice-show-run="failed"]');
        let card = `[data-test-stack-card="${runCardURL('failed')}"]`;
        await waitFor(`${card} [data-test-automation-run-detail]`, {
          timeout: 10000,
        });
        assert
          .dom(`${card} [data-test-automation-run="failed"]`)
          .exists('the run the notice is about opens as its own card');
        assert
          .dom(`${card} [data-test-automation-run-detail]`)
          .containsText('Cannot read the import file');
      });

      test('a notice about too many files says how many an automation can keep and what the payer should do', async function (assert) {
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'paused',
            pauseReason: 'too-many-files',
            notice: notice({ reason: 'too-many-files' }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice="too-many-files"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice]')
          .containsText(
            'Boxel paused Nightly import because the automation’s runs created too many files. An automation can keep up to 10,000 files in one folder, and 25,000 files in all.',
          );
        assert
          .dom('[data-test-automation-notice-fix]')
          .hasText(
            'The payer should delete files the automation created, change the automation so that the automation creates fewer files, and then resume the automation.',
          );
      });

      test('a key approval notice opens the secure window’s approve page on the automation itself', async function (assert) {
        let windowOpen = stubWindowOpen(windowMock);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'waiting-for-key-approval',
            notice: notice({
              reason: 'binding-needs-reapproval',
              run: {
                runId: 'refused',
                reason: 'binding-needs-reapproval',
                message: 'The declared operation "fetch" was refused',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
              operation: {
                name: 'fetch',
                module: `${testRealmURL}weather`,
                typeName: 'Weather',
              },
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice-action="approve"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice]')
          .containsText(
            'Boxel didn’t start a run of Nightly import because the operation “fetch” now sends a different request than the one the payer approved.',
          );
        assert
          .dom(
            '[data-test-automation-notice] [data-test-automation-approval-code]',
          )
          .hasText('K7-4QF', 'the notice shows the code the popup shows');
        assert
          .dom(
            '[data-test-automation-notice] [data-test-automation-approval-line]',
          )
          .exists({ count: 2 }, 'and the changes');
        await click('[data-test-automation-notice-action="approve"]');
        assert.strictEqual(
          windowOpen.calls.length,
          1,
          'the secure window opens',
        );
        let opened = new URL(windowOpen.calls[0].url);
        assert.true(
          opened.pathname.endsWith('/approve'),
          'on the approve page',
        );
        let fragment = new URLSearchParams(opened.hash.slice(1));
        assert.strictEqual(
          fragment.get('automation'),
          AUTOMATION,
          'for the automation itself, which approving ends the wait',
        );
        assert.strictEqual(fragment.get('operation'), null);
      });

      test('a suspended share notice opens the secure window’s swap page on the share it names', async function (assert) {
        let windowOpen = stubWindowOpen(windowMock);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'waiting-for-key-approval',
            notice: notice({
              reason: 'share-suspended',
              audience: 'direct-writers',
              run: {
                runId: 'refused',
                reason: 'share-suspended',
                message: 'The declared operation "fetch" was refused',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
              operation: {
                name: 'fetch',
                module: `${testRealmURL}weather`,
                typeName: 'Weather',
              },
              shareId: 'share-1',
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice-action="swap-key"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice-action="swap-key"]')
          .hasText('Replace the shared key');
        await click('[data-test-automation-notice-action="swap-key"]');
        assert.strictEqual(
          windowOpen.calls.length,
          1,
          'the secure window opens',
        );
        let opened = new URL(windowOpen.calls[0].url);
        assert.true(opened.pathname.endsWith('/swap-key'), 'on the swap page');
        let fragment = new URLSearchParams(opened.hash.slice(1));
        assert.strictEqual(fragment.get('share'), 'share-1', 'for the share');
        assert.strictEqual(fragment.get('realm'), testRealmURL);
      });

      test('a notice about a run the service refused a shared key for opens the secure window’s swap page on that share', async function (assert) {
        let windowOpen = stubWindowOpen(windowMock);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            notice: notice({
              reason: 'credential-rejected',
              audience: 'direct-writers',
              run: {
                runId: 'refused',
                reason: 'credential-rejected',
                message: 'The declared operation "fetch" was refused',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
              operation: {
                name: 'fetch',
                module: `${testRealmURL}weather`,
                typeName: 'Weather',
              },
              credential: { kind: 'fix-share', shareId: 'share-1' },
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice-action="swap-key"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice-action="swap-key"]')
          .hasText('Replace the shared key');
        await click('[data-test-automation-notice-action="swap-key"]');
        assert.strictEqual(
          windowOpen.calls.length,
          1,
          'the secure window opens',
        );
        let opened = new URL(windowOpen.calls[0].url);
        assert.true(opened.pathname.endsWith('/swap-key'), 'on the swap page');
        let fragment = new URLSearchParams(opened.hash.slice(1));
        assert.strictEqual(fragment.get('share'), 'share-1', 'for the share');
        assert.strictEqual(fragment.get('realm'), testRealmURL);
      });

      test('a notice about a run whose shared app a realm administrator replaced with no sign-in app for the service opens the connect page for the realm', async function (assert) {
        let windowOpen = stubWindowOpen(windowMock);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            notice: notice({
              reason: 'credential-rejected',
              audience: 'payer',
              run: {
                runId: 'refused',
                reason: 'credential-rejected',
                message: 'The declared operation "fetch" was refused',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
              credential: {
                kind: 'connect-again',
                keyId: 'connection-1',
                cause: 'share-holds-no-app',
              },
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice-action="connect"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice="credential-rejected"]')
          .containsText(
            'ended because a realm administrator replaced the workspace’s shared app with a shared key that isn’t a sign-in app for the same service.',
          );
        assert
          .dom('[data-test-automation-notice-fix]')
          .hasText(
            'The payer should connect the account again through another sign-in app for the service, and then approve the automation for the new connection.',
          );
        await click('[data-test-automation-notice-action="connect"]');
        let opened = new URL(windowOpen.calls[0].url);
        assert.true(
          opened.pathname.endsWith('/connect'),
          'on the connect page',
        );
        let fragment = new URLSearchParams(opened.hash.slice(1));
        assert.strictEqual(fragment.get('realm'), testRealmURL);
        assert.strictEqual(
          fragment.get('reconnect'),
          null,
          'to connect a new account, not to reconnect',
        );
      });

      test('a notice about a run whose shared app a realm administrator replaced opens the secure window’s connect page to reconnect', async function (assert) {
        let windowOpen = stubWindowOpen(windowMock);
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            notice: notice({
              reason: 'credential-rejected',
              audience: 'payer',
              run: {
                runId: 'refused',
                reason: 'credential-rejected',
                message: 'The declared operation "fetch" was refused',
                finishedAt: '2030-01-01T08:31:00.000Z',
              },
              credential: {
                kind: 'reconnect',
                keyId: 'connection-1',
                cause: 'app-replaced',
              },
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice-action="connect"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice="credential-rejected"]')
          .containsText(
            'ended because a realm administrator replaced the workspace’s shared app after the payer connected the account.',
          );
        assert
          .dom('[data-test-automation-notice-fix]')
          .hasText(
            'The payer should reconnect the account through the workspace’s shared app.',
          );
        await click('[data-test-automation-notice-action="connect"]');
        assert.strictEqual(
          windowOpen.calls.length,
          1,
          'the secure window opens',
        );
        let opened = new URL(windowOpen.calls[0].url);
        assert.true(
          opened.pathname.endsWith('/connect'),
          'on the connect page',
        );
        let fragment = new URLSearchParams(opened.hash.slice(1));
        assert.strictEqual(
          fragment.get('reconnect'),
          'connection-1',
          'to sign the connection in again',
        );
      });

      test('a suspended share notice that names no share offers no fix', async function (assert) {
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'waiting-for-key-approval',
            notice: notice({
              reason: 'share-suspended',
              audience: 'direct-writers',
            }),
          },
        };
        await openIsolated();
        await waitFor('[data-test-automation-notice="share-suspended"]', {
          timeout: 10000,
        });
        assert
          .dom('[data-test-automation-notice-action]')
          .doesNotExist('no share to open the swap page on');
      });

      test('a notice for someone else shows no notice', async function (assert) {
        view.answer = {
          status: 200,
          attributes: {
            ...ACTIVE,
            state: 'waiting-for-credits',
            viewerIsPayer: false,
            notice: notice({
              reason: 'waiting-for-credits',
              forViewer: false,
            }),
          },
        };
        await openIsolated();
        await waitForStatus();
        assert.dom('[data-test-automation-notice]').doesNotExist();
      });
    });

    function line(
      seq: number,
      level: string,
      message: string,
      extra: Partial<LogLine> = {},
    ): LogLine {
      return {
        seq,
        at: Date.parse('2030-01-01T08:30:10.000Z') + seq * 1000,
        source: 'script',
        kind: 'console',
        level,
        message,
        ...extra,
      };
    }

    function report(attributes: Record<string, unknown> = {}) {
      return {
        dryRun: false,
        state: 'complete',
        timings: {
          createdAt: '2030-01-01T08:30:00.000Z',
          startedAt: '2030-01-01T08:30:05.000Z',
          commitStartedAt: '2030-01-01T08:30:58.000Z',
          committedAt: '2030-01-01T08:30:59.000Z',
          finishedAt: '2030-01-01T08:31:00.000Z',
          queuedMs: 5000,
          runMs: 55000,
          commitMs: 1000,
        },
        log: { lines: 0, dropped: 0, byLevel: {}, byKind: {} },
        callApiCalls: [],
        resolveCalls: [],
        writes: { count: 0 },
        cost: {
          credits: 0,
          creditsByKind: {},
          callApiCalls: 0,
          callApiResponseBytes: 0,
          resolveCalls: 0,
          writes: 0,
          aiCreditsSpent: 0,
          aiCreditsReserved: 0,
        },
        ...attributes,
      };
    }

    const plan = ['Fetch open issues', 'Group by label', 'Write digest'];
    function milestones(
      runId: string,
      state: string,
      reached: { name: string; ms: number; ended?: boolean }[],
      extra: Record<string, unknown> = {},
    ) {
      return {
        runId,
        state,
        startedAt: '2030-01-01T08:30:05.000Z',
        finishedAt: state === 'running' ? null : '2030-01-01T08:31:00.000Z',
        plan,
        milestones: reached.map(({ name, ms, ended }) => ({
          name,
          planned: true,
          startedAt: '2030-01-01T08:30:10.000Z',
          endedAt: ended === false ? null : '2030-01-01T08:30:20.000Z',
          ms,
          tasks: [],
        })),
        current: null,
        ahead: plan.slice(reached.length),
        failedIn: null,
        dropped: 0,
        tasksDropped: 0,
        ...extra,
      };
    }

    async function openRun(id: string, label: string) {
      await openIsolated();
      await waitFor('[data-test-automation-runs-section]', {
        timeout: 10000,
      });
      await settled();
      await click(
        '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
      );
      await waitFor(
        `[data-test-automation-run="${id}"][data-test-automation-run-state="${label}"]`,
        { timeout: 10000 },
      );
      await click(`[data-test-automation-run-open="${id}"]`);
      await waitFor(
        `[data-test-stack-card="${runCardURL(id)}"] [data-test-automation-run-timeline="${id}"]`,
        { timeout: 10000 },
      );
    }

    // Each marker of the opened run's timeline, in order: admission, the
    // script's milestones, then the commit.
    function markers(id: string) {
      return [
        ...document.querySelectorAll(
          `[data-test-automation-run-timeline="${id}"] [data-test-milestone-state]`,
        ),
      ].map((marker) => marker.getAttribute('data-test-milestone-state'));
    }

    function logMessages(id: string) {
      return [
        ...document.querySelectorAll(
          `[data-test-automation-run-timeline="${id}"] [data-test-automation-run-log-line]`,
        ),
      ].map((row) =>
        row
          .querySelector('td:last-child')
          ?.textContent?.replace(/\s+/g, ' ')
          .trim(),
      );
    }

    async function showTab(name: string) {
      let tab = [
        ...document.querySelectorAll(
          '[data-test-automation-run-tabs] [role="tab"]',
        ),
      ].find((element) => element.textContent?.trim() === name);
      await click(tab as HTMLElement);
    }

    function sendJobEvent(runId: string, state: string) {
      view.mockMatrixUtils.simulateRemoteMessage(
        view.mockMatrixUtils.getRoomIdForRealmAndUser(
          testRealmURL,
          '@testuser:localhost',
        ),
        testRealmInfo.realmUserId!,
        {
          eventName: 'job',
          runId,
          automation: AUTOMATION,
          state,
          step: 'script',
          milestone: 'Group by label',
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
    }

    test("a running run shows the run's steps, the milestone the run is in against the last run's time, and the log's lines as the run writes them", async function (assert) {
      let runningMilestones = milestones(
        'live',
        'running',
        [
          { name: 'Fetch open issues', ms: 3000 },
          { name: 'Group by label', ms: 4000, ended: false },
        ],
        { current: 'Group by label' },
      );
      list([
        run('live', {
          state: 'running',
          step: 'script',
          finishedAt: null,
          milestones: runningMilestones,
        }),
        run('earlier', {
          milestones: milestones('earlier', 'complete', [
            { name: 'Fetch open issues', ms: 2000 },
            { name: 'Group by label', ms: 9000 },
            { name: 'Write digest', ms: 6000 },
          ]),
        }),
      ]);
      reports.set(
        'live',
        report({
          state: 'running',
          milestones: runningMilestones,
          timings: {
            createdAt: '2030-01-01T08:30:00.000Z',
            startedAt: '2030-01-01T08:30:05.000Z',
            commitStartedAt: null,
            committedAt: null,
            finishedAt: null,
            queuedMs: 5000,
            runMs: null,
            commitMs: null,
          },
        }),
      );
      logs.set('live', {
        state: 'running',
        lines: [line(0, 'log', 'Fetched 12 open issues', { scriptLine: 4 })],
      });
      await openRun('live', 'Running');

      assert.deepEqual(
        markers('live'),
        ['reached', 'reached', 'running', 'not-started', 'not-started'],
        'admission is done, the run is in the second of the script’s milestones, and the third and the commit have not started',
      );
      let detail = text('[data-test-automation-run-timeline="live"]') ?? '';
      assert.true(
        detail.includes('Waited 5 s'),
        'admission says when the run started and how long the run waited',
      );
      assert
        .dom('[data-test-automation-run-time-zone]')
        .includesText(
          Intl.DateTimeFormat().resolvedOptions().timeZone,
          'one line names the viewer’s time zone, which every time reads in',
        );
      assert
        .dom('[data-test-automation-run-milestones]')
        .includesText('Running for 4 s · Last run took 9 s');
      assert
        .dom('[data-test-automation-run-milestones]')
        .includesText(
          'Last run took 6 s',
          'a milestone still ahead reads against the last run',
        );

      await waitFor('[data-test-automation-run-log-line]', {
        timeout: 10000,
      });
      assert.deepEqual(logMessages('live'), ['Fetched 12 open issues line 4']);

      // The card reads the report as the row opens and again once the
      // log's first page brings a line. A job event naming the run reads
      // the report once more; the log brings nothing new meanwhile, so
      // nothing else reads the report.
      await waitUntil(() => reportsAsked.length >= 2, {
        timeout: 10000,
        timeoutMessage: 'the report was never read again for the log’s line',
      });
      let readsBefore = reportsAsked.length;
      sendJobEvent('live', 'running');
      await waitUntil(() => reportsAsked.length > readsBefore, {
        timeout: 10000,
        timeoutMessage: 'a job event naming the run never read the report',
      });
      assert.true(
        reportsAsked.every((runId) => runId === 'live'),
        'every report read is of the opened run',
      );

      // A line the run writes shows while the run goes, read at the
      // follow interval or at once on a job event naming the run.
      logs
        .get('live')!
        .lines.push(line(1, 'warn', 'Skipped 3 archived issues'));
      sendJobEvent('live', 'running');
      await waitUntil(() => logMessages('live').length === 2, {
        timeout: 10000,
        timeoutMessage: 'the new line never showed',
      });
      assert.deepEqual(logMessages('live'), [
        'Fetched 12 open issues line 4',
        'Skipped 3 archived issues',
      ]);
      assert.true(
        logAsked.every((url) => url.searchParams.get('realm') === testRealmURL),
        'every read names the run’s realm',
      );
    });

    test("an open run's timeline counts the milestone the run is in up on the clock, and reads the run's figure once the run reaches its commit", async function (assert) {
      let clock = globalThis as { __boxelNow?: number };
      let pinned = clock.__boxelNow!;
      let runningMilestones = milestones(
        'live',
        'running',
        [
          { name: 'Fetch open issues', ms: 3000 },
          { name: 'Group by label', ms: 4000, ended: false },
        ],
        { current: 'Group by label' },
      );
      let liveRun = (step: string) =>
        run('live', {
          state: 'running',
          step,
          finishedAt: null,
          milestones: runningMilestones,
        });
      list([liveRun('script')]);
      reports.set(
        'live',
        report({ state: 'running', milestones: runningMilestones }),
      );
      logs.set('live', { state: 'running', lines: [] });
      function milestonesText() {
        return text('[data-test-automation-run-milestones]') ?? '';
      }
      try {
        await openRun('live', 'Running');
        assert.true(
          milestonesText().includes('Running for 4 s'),
          'the milestone starts at the time the run list read',
        );

        // No new read of the run list: the clock alone moves the time on.
        clock.__boxelNow = pinned + 63_000;
        await waitUntil(
          () => milestonesText().includes('Running for 1 min 7 s'),
          {
            timeout: 5000,
            timeoutMessage: 'the running milestone never counted up',
          },
        );

        // Once the run reaches its commit the script is over: the
        // milestone reads as done, with the run's own figure.
        list([liveRun('commit')]);
        sendJobEvent('live', 'running');
        await waitUntil(() => milestonesText().includes('Took 4 s'), {
          timeout: 5000,
          timeoutMessage: "the milestone never read the run's figure",
        });
        assert.false(
          milestonesText().includes('Running for'),
          'no milestone reads as running once the run reaches its commit',
        );
      } finally {
        clock.__boxelNow = pinned;
      }
    });

    test('a run opens as its own card on top of the automation, which nobody edits or deletes', async function (assert) {
      let done = milestones('done', 'complete', [
        { name: 'Fetch open issues', ms: 3000 },
      ]);
      list([run('done', { step: 'commit', milestones: done })]);
      reports.set('done', report({ milestones: done }));
      await openRun('done', 'Complete');

      let card = `[data-test-stack-card="${runCardURL('done')}"]`;
      assert
        .dom(`[data-test-stack-card="${AUTOMATION}"]`)
        .exists('the automation stays on the stack under its run');
      assert
        .dom(`${card} [data-test-automation-run-card]`)
        .containsText('A run is a record of what happened');
      assert
        .dom(`${card} [data-test-automation-run="done"]`)
        .hasAttribute('data-test-automation-run-state', 'Complete');
      assert
        .dom('[data-test-automation-runs] [data-test-automation-run-timeline]')
        .doesNotExist('the run list no longer opens runs in place');
      assert
        .dom(`${card} [data-test-edit-button]`)
        .doesNotExist('a direct writer is offered no edit');
      await click(`${card} [data-test-more-options-button]`);
      assert.deepEqual(
        [...document.querySelectorAll('[data-test-boxel-menu-item-text]')].map(
          (item) => item.getAttribute('data-test-boxel-menu-item-text'),
        ),
        ['Copy Card URL', 'Expand to Full Width'],
        'the menu offers only what applies to a record: no delete, copy as markdown, pin or standard view',
      );
    });

    test("a finished run shows every step done, the run's calls, the files the run saved, and the run's cost", async function (assert) {
      let done = milestones('done', 'complete', [
        { name: 'Fetch open issues', ms: 3000 },
        { name: 'Group by label', ms: 4000 },
        { name: 'Write digest', ms: 1000 },
      ]);
      list([run('done', { step: 'commit', milestones: done })]);
      reports.set(
        'done',
        report({
          milestones: done,
          callApiCalls: [
            {
              seq: 2,
              at: '2030-01-01T08:30:12.000Z',
              operation: 'listIssues',
              method: 'GET',
              destination:
                'https://api.github.com/repos/acme/app/issues?state=•••',
              status: 200,
              ms: 340,
              bytes: 2048,
            },
            {
              seq: 3,
              at: '2030-01-01T08:30:13.000Z',
              operation: 'listIssues',
              code: 'destination-not-declared',
            },
          ],
          resolveCalls: [
            {
              seq: 5,
              at: '2030-01-01T08:30:20.000Z',
              model: 'anthropic/claude-haiku',
              status: 200,
              ms: 1200,
              costInUsd: 0.0021,
              inputTokens: 1200,
              outputTokens: 300,
            },
          ],
          writes: {
            count: 2,
            committed: ['digests/2030-01-01.md', 'digests/index.json'],
          },
          cost: {
            credits: 3,
            creditsByKind: { run: 0.4, ai: 2.2, run_indexing: 0.4 },
            callApiCalls: 2,
            callApiResponseBytes: 2048,
            resolveCalls: 1,
            writes: 1,
            aiCreditsSpent: 2.2,
            aiCreditsReserved: 0,
          },
        }),
      );
      await openRun('done', 'Complete');

      assert.deepEqual(
        markers('done'),
        ['reached', 'reached', 'reached', 'reached', 'reached'],
        'admission, each milestone and the commit are done',
      );
      assert.true(
        (text('[data-test-automation-run-timeline="done"]') ?? '').includes(
          '55 s in all',
        ),
        'the row where the run ended says how long the run took',
      );

      await showTab('Calls');
      assert
        .dom('[data-test-automation-run-call="2"]')
        .includesText('200')
        .includesText(
          'GET https://api.github.com/repos/acme/app/issues?state=•••',
        );
      assert
        .dom('[data-test-automation-run-call="3"]')
        .includesText('Refused', 'a call Boxel refused names no status');
      assert
        .dom('[data-test-automation-run-resolve="5"]')
        .includesText('anthropic/claude-haiku');
      assert
        .dom(
          '[data-test-automation-run-resolve="5"] [data-test-automation-run-resolve-tokens]',
        )
        .hasText('1,200 in · 300 out', 'an AI request shows its tokens');
      assert
        .dom('[data-test-automation-run-calls]')
        .doesNotIncludeText('$', 'an AI request shows no unit cost');

      await showTab('Writes');
      assert
        .dom('[data-test-automation-run-writes-sentence]')
        .hasText('The run saved 2 files to the workspace.');
      assert
        .dom('[data-test-automation-run-committed-realm="own"] h4')
        .doesNotExist('a run that saved only its own workspace names none');
      assert
        .dom('[data-test-automation-run-saved]')
        .exists({ count: 2 }, 'each saved file is listed');

      await showTab('Cost');
      let charge = (kind: string) =>
        text(
          `[data-test-automation-run-receipt] [data-test-automation-run-charge="${kind}"]`,
        )?.trim();
      assert.strictEqual(charge('run'), 'Compute and network 1');
      assert.strictEqual(charge('ai'), 'AI requests 2');
      assert.strictEqual(charge('batched_ai'), 'Batched AI requests 0');
      assert.strictEqual(charge('run_indexing'), 'Indexing the saved files 0');
      assert.strictEqual(
        charge('total'),
        'Total charged for the run 3',
        'the total is the sum of the lines above the total, in whole credits: 0.4, 2.2 and 0.4 read as 1, 2 and 0',
      );
      await waitUntil(
        () =>
          text('[data-test-automation-run-storage]')?.includes(
            'day of storage',
          ),
        { timeout: 10000, timeoutMessage: 'the storage never read' },
      );
      assert
        .dom('[data-test-automation-run-storage]')
        .includesText('The run saved 1 file (4 KB) that still exists.')
        .includesText('The automation’s runs keep 2 files in all (10 KB).')
        .includesText(
          'A day of storage for those files costs less than 1 credit.',
        );
      await showTab('Limits');
      assert
        .dom('[data-test-automation-run-limit]')
        .exists({ count: 6 }, 'every per-run limit the card sets is listed');
      assert
        .dom('[data-test-automation-run-limit="writes"]')
        .hasText('Saves 1 of 1')
        .hasAttribute(
          'data-test-automation-run-limit-reached',
          'true',
          'a run at a limit reads as reaching the limit',
        );
      assert
        .dom('[data-test-automation-run-limit="callApiCalls"]')
        .hasText('Outside calls 2 of none allowed');
      await showTab('Cost');
      assert
        .dom('[data-test-automation-run-storage-rules]')
        .includesText('Storage isn’t part of any one run’s total')
        .includesText(
          'Boxel charges for every day the automation exists, whatever the automation’s status: On, paused, waiting for credits, waiting for key approval or done.',
        )
        .includesText(
          'Boxel stops charging only when a realm administrator turns off the automation, or when someone deletes the files.',
        );
    });

    test('a run’s limits read against the limits the run was held to, not the ones the card sets after it', async function (assert) {
      // The card allows 1 save and no outside calls a run; the run was held
      // to 5 saves and 10 calls, and saved once after 2 calls.
      let held = milestones('held', 'complete', [
        { name: 'Fetch open issues', ms: 3000 },
      ]);
      list([run('held', { step: 'commit', milestones: held })]);
      reports.set(
        'held',
        report({
          milestones: held,
          writes: { count: 1, committed: ['digests/2030-01-01.md'] },
          cost: {
            credits: 1,
            creditsByKind: { run: 1 },
            callApiCalls: 2,
            callApiResponseBytes: 2048,
            resolveCalls: 0,
            writes: 1,
            aiCreditsSpent: 0,
            aiCreditsReserved: 0,
          },
          heldCaps: {
            callApiCalls: 10,
            responseBytes: 1_000_000,
            resolveCalls: 0,
            aiCredits: 0,
            writes: 5,
            seconds: 600,
          },
        }),
      );
      await openRun('held', 'Complete');
      await showTab('Limits');
      assert
        .dom('[data-test-automation-run-limit="writes"]')
        .hasText('Saves 1 of 5')
        .doesNotHaveAttribute(
          'data-test-automation-run-limit-reached',
          'a run within the limits it was held to doesn’t read as reaching them',
        );
      assert
        .dom('[data-test-automation-run-limit="callApiCalls"]')
        .hasText(
          'Outside calls 2 of 10',
          'each limit reads as the run was held to it',
        );
    });

    test('a run whose decided commit hasn’t reached every workspace yet says Boxel keeps saving', async function (assert) {
      let roster = 'http://test-realm/roster/';
      let pending = milestones('pending', 'error', [
        { name: 'Fetch open issues', ms: 3000 },
        { name: 'Group by label', ms: 4000 },
        { name: 'Write digest', ms: 1000 },
      ]);
      list([
        run('pending', {
          state: 'error',
          step: 'commit',
          errorReason: 'commit-pending',
          errorMessage:
            'Boxel decided to save the run’s writes in every realm, and hasn’t saved them in every realm yet',
          milestones: pending,
        }),
      ]);
      reports.set(
        'pending',
        report({
          state: 'error',
          milestones: pending,
          // The other workspace's part of the commit landed; the
          // automation's own workspace's hasn't yet.
          timings: {
            createdAt: '2030-01-01T08:30:00.000Z',
            startedAt: '2030-01-01T08:30:05.000Z',
            commitStartedAt: '2030-01-01T08:30:58.000Z',
            committedAt: null,
            finishedAt: '2030-01-01T08:31:00.000Z',
            queuedMs: 5000,
            runMs: 55000,
            commitMs: null,
          },
          writes: {
            count: 1,
            committedRealms: [{ realm: roster, paths: ['Student/ada.json'] }],
            pendingRealms: [testRealmURL],
          },
        }),
      );
      await openRun('pending', 'Saving');
      await showTab('Writes');
      assert
        .dom('[data-test-automation-run-writes-sentence]')
        .hasText(
          `Boxel saved the run’s changes in ${roster}, and keeps saving the run’s changes in the automation’s own workspace until every workspace has the changes.`,
        );
      assert
        .dom(
          `[data-test-automation-run-committed-realm="${roster}"] [data-test-automation-run-saved="Student/ada.json"]`,
        )
        .exists();
    });

    test('each file a run saved opens from the Writes tab: a card as the card, any other file in code mode', async function (assert) {
      // The viewer's session knows no such workspace, so the viewer can't
      // read the workspace.
      let roster = 'http://test-realm/roster/';
      await view.realm.write('note.gts', NOTE_MODULE);
      await view.realm.write(
        'notes/ada.json',
        JSON.stringify({
          data: {
            type: 'card',
            attributes: { body: 'Saved by the run' },
            meta: { adoptsFrom: { module: '../note', name: 'Note' } },
          },
        }),
      );
      await view.realm.write('digests/data.json', JSON.stringify({ rows: 2 }));
      let saved = milestones('saved', 'complete', [
        { name: 'Fetch open issues', ms: 3000 },
      ]);
      list([run('saved', { milestones: saved })]);
      reports.set(
        'saved',
        report({
          milestones: saved,
          writes: {
            count: 5,
            committed: [
              'notes/ada.json',
              'digests/data.json',
              'scripts/nightly.js',
              'digests/gone.md',
            ],
            committedRealms: [{ realm: roster, paths: ['Student/ada.json'] }],
          },
        }),
      );
      await openRun('saved', 'Complete');
      await showTab('Writes');

      let row = (path: string, realmKey = 'own') =>
        `[data-test-automation-run-committed-realm="${realmKey}"] [data-test-automation-run-saved="${path}"]`;
      await waitUntil(
        () =>
          document.querySelectorAll(
            '[data-test-automation-run-saved-state="checking"]',
          ).length === 0,
        { timeout: 10000, timeoutMessage: 'the saved files never checked' },
      );
      for (let path of [
        'notes/ada.json',
        'digests/data.json',
        'scripts/nightly.js',
      ]) {
        assert
          .dom(row(path))
          .hasAttribute('data-test-automation-run-saved-state', 'found');
      }
      assert
        .dom(`${row('notes/ada.json')} [data-test-automation-run-saved-open]`)
        .hasAria('label', 'Open notes/ada.json');

      assert
        .dom(row('digests/gone.md'))
        .hasAttribute('data-test-automation-run-saved-state', 'gone');
      assert
        .dom(`${row('digests/gone.md')} [data-test-automation-run-saved-gone]`)
        .hasText('digests/gone.md', 'a file no longer there keeps its path');
      assert
        .dom(row('digests/gone.md'))
        .includesText('The workspace no longer has the file.');
      assert
        .dom(`${row('digests/gone.md')} [data-test-automation-run-saved-open]`)
        .doesNotExist('a file no longer there opens nothing');

      assert
        .dom(row('Student/ada.json', roster))
        .hasAttribute(
          'data-test-automation-run-saved-state',
          'unknown',
          'a workspace the session doesn’t know is never asked about the file',
        );
      assert
        .dom(row('Student/ada.json', roster))
        .hasText('Student/ada.json', 'the row shows only the path');
      assert
        .dom(
          `${row('Student/ada.json', roster)} [data-test-automation-run-saved-open]`,
        )
        .doesNotExist('a file the row can’t ask about opens nothing');

      let operatorModeStateService = getService('operator-mode-state-service');
      await click(
        `${row('digests/data.json')} [data-test-automation-run-saved-open]`,
      );
      await waitUntil(() => operatorModeStateService.state.submode === 'code', {
        timeout: 10000,
        timeoutMessage: 'code mode never opened',
      });
      assert.strictEqual(
        operatorModeStateService.state.codePath,
        `${testRealmURL}digests/data.json`,
        'a JSON file that holds no card instance opens in code mode at the file',
      );

      await openRun('saved', 'Complete');
      await showTab('Writes');
      await waitFor(
        `${row('notes/ada.json')} [data-test-automation-run-saved-open]`,
        { timeout: 10000 },
      );
      await click(
        `${row('notes/ada.json')} [data-test-automation-run-saved-open]`,
      );
      let openedCard = `[data-test-stack-card="${testRealmURL}notes/ada"] [data-test-note]`;
      await waitFor(openedCard, { timeout: 10000 });
      assert
        .dom(openedCard)
        .hasText('Saved by the run', 'a card instance opens as the card');
    });

    test('a failed run names the milestone the run failed in', async function (assert) {
      let failed = milestones(
        'failed',
        'error',
        [
          { name: 'Fetch open issues', ms: 3000 },
          { name: 'Group by label', ms: 4000 },
        ],
        { failedIn: 'Group by label' },
      );
      list([
        run('failed', {
          state: 'error',
          step: 'script',
          errorReason: 'script-error',
          errorMessage: 'TypeError: labels is undefined',
          scriptLine: 12,
          milestones: failed,
        }),
      ]);
      reports.set('failed', report({ state: 'error', milestones: failed }));
      logs.set('failed', {
        state: 'error',
        lines: [
          line(0, 'error', 'TypeError: labels is undefined', {
            kind: 'error',
            scriptLine: 12,
          }),
        ],
      });
      await openRun('failed', 'Failed');

      assert.deepEqual(markers('failed'), [
        'reached',
        'reached',
        'failed',
        'not-started',
        'not-started',
      ]);
      let failedRow = [
        ...document.querySelectorAll(
          '[data-test-automation-run-milestones] li',
        ),
      ].find((row) => row.textContent?.includes('Group by label'));
      assert.true(
        failedRow?.textContent?.includes('Failed here'),
        'the milestone the run failed in says so',
      );
      await waitFor('[data-test-automation-run-log-line]', {
        timeout: 10000,
      });
      assert.deepEqual(logMessages('failed'), [
        'TypeError: labels is undefined line 12',
      ]);
    });

    test('a long log scrolls inside the run under its header', async function (assert) {
      list([run('long', { step: 'commit' })]);
      let lines = Array.from({ length: 60 }, (_, i) =>
        line(i, 'info', `Fetched page ${i + 1} of the issues`),
      );
      reports.set(
        'long',
        report({
          log: {
            lines: lines.length,
            dropped: 0,
            byLevel: { info: lines.length },
            byKind: {},
          },
        }),
      );
      logs.set('long', { state: 'complete', lines });
      await openRun('long', 'Complete');
      await waitUntil(() => logMessages('long').length === 60, {
        timeout: 10000,
        timeoutMessage: 'the log never showed every line',
      });
      let scroller = document.querySelector(
        '[data-test-automation-run-log-scroll]',
      ) as HTMLElement;
      assert.true(
        scroller.scrollHeight > scroller.clientHeight,
        'sixty lines overflow the log, which scrolls under its header',
      );
      assert.strictEqual(
        scroller.scrollTop,
        0,
        'a finished log opens at its first line',
      );
      let header = scroller.querySelector('thead th') as HTMLElement;
      assert.strictEqual(
        getComputedStyle(header).position,
        'sticky',
        'the header stays put while the lines scroll',
      );
    });

    test('the log shows the lines at the level picked and every more severe level, and asks only for those levels', async function (assert) {
      list([run('levels', { step: 'commit' })]);
      reports.set(
        'levels',
        report({
          log: {
            lines: 4,
            dropped: 0,
            byLevel: { log: 1, info: 1, warn: 1, error: 1 },
            byKind: {},
          },
        }),
      );
      logs.set('levels', {
        state: 'complete',
        lines: [
          line(0, 'log', 'Started the digest'),
          line(1, 'info', 'Fetched 12 open issues'),
          line(2, 'warn', 'Skipped 3 archived issues'),
          line(3, 'error', 'Lost the docs label'),
        ],
      });
      await openRun('levels', 'Complete');
      await waitUntil(() => logMessages('levels').length === 4, {
        timeout: 10000,
        timeoutMessage: 'the log never showed every line',
      });

      // The option names its level and counts that level's lines and every
      // more severe level's.
      assert
        .dom('[data-test-automation-run-log-levels]')
        .hasText('Errors (1) Warnings (2) Info (3) All (4)');
      for (let [level, asked, messages] of [
        ['error', 'error', ['Lost the docs label']],
        [
          'warn',
          'error,warn',
          ['Skipped 3 archived issues', 'Lost the docs label'],
        ],
        [
          'info',
          'error,warn,info',
          [
            'Fetched 12 open issues',
            'Skipped 3 archived issues',
            'Lost the docs label',
          ],
        ],
        [
          'log',
          'error,warn,info,log',
          [
            'Started the digest',
            'Fetched 12 open issues',
            'Skipped 3 archived issues',
            'Lost the docs label',
          ],
        ],
      ] as const) {
        await click(
          `[data-test-automation-run-log-levels] [data-test-pretui-segmented-option="${level}"]`,
        );
        await waitUntil(
          () =>
            JSON.stringify(logMessages('levels')) === JSON.stringify(messages),
          {
            timeout: 10000,
            timeoutMessage: `the ${level} filter never showed its lines`,
          },
        );
        assert.deepEqual(logMessages('levels'), [...messages], level);
        assert.strictEqual(
          logAsked[logAsked.length - 1].searchParams.get('level'),
          asked,
          `the log asks for ${asked} lines`,
        );
      }
    });

    module('batched AI', function () {
      const BATCH = {
        batchId: 'batch_digest',
        runId: 'digest',
        milestone: 'Group by label',
        requestCount: 4,
        submittedAt: '2030-01-01T08:30:20.000Z',
        deadline: '2030-01-01T09:30:20.000Z',
        finalizedAt: null,
        state: 'in_progress',
        stateReadAt: '2030-01-01T08:40:00.000Z',
        outcome: 'waiting',
        hold: null,
        cost: { kind: 'pending' },
      };
      // A run whose pass sent the batch inside its second milestone, and
      // waits on the batch.
      const WAITING = milestones(
        'digest',
        'waiting',
        [
          { name: 'Fetch open issues', ms: 3000 },
          { name: 'Group by label', ms: 4000, ended: false },
        ],
        { finishedAt: null },
      );
      // The same run once a later pass went on past the batch and the run
      // completed.
      const ENDED = milestones('digest', 'complete', [
        { name: 'Fetch open issues', ms: 3000 },
        { name: 'Group by label', ms: 4000 },
        { name: 'Write digest', ms: 1000 },
      ]);
      const WAITING_TIMINGS = {
        createdAt: '2030-01-01T08:30:00.000Z',
        startedAt: '2030-01-01T08:30:05.000Z',
        commitStartedAt: null,
        committedAt: null,
        finishedAt: null,
        queuedMs: 5000,
        runMs: null,
        commitMs: null,
      };

      function batchText(runId: string) {
        return (
          text(
            `[data-test-automation-run-timeline="${runId}"] [data-test-automation-run-batch]`,
          ) ?? ''
        );
      }

      function listWaiting() {
        list([
          run('digest', {
            state: 'waiting',
            step: 'script',
            finishedAt: null,
            milestones: WAITING,
          }),
        ]);
        logs.set('digest', { state: 'waiting', lines: [] });
      }

      test('a waiting run reads on the milestone its pass sent the batch in as waiting for batched AI, with the requests, deadline, time left, the AI provider’s status and a pending cost', async function (assert) {
        listWaiting();
        reports.set(
          'digest',
          report({
            state: 'waiting',
            timings: WAITING_TIMINGS,
            milestones: WAITING,
            batches: [BATCH],
          }),
        );
        await openRun('digest', 'Waiting for batched AI');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch]',
          { timeout: 10000 },
        );

        assert.deepEqual(
          markers('digest'),
          ['reached', 'reached', 'running', 'not-started', 'not-started'],
          'the milestone the batch was sent in waits, and the milestone after it and the commit have not started',
        );
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText('Waiting for batched AI');
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText(
            'In this milestone for',
            'the waiting milestone says how long the run has been in it',
          );
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .doesNotIncludeText(
            'Running for',
            'a waiting run reads as waiting, not running',
          );
        let facts = batchText('digest');
        for (let part of [
          'Requests 4',
          'AI provider status In progress',
          'The run continues as soon as the AI provider returns the results, or at the deadline, whichever comes first.',
          'Boxel charges for the batch once the AI provider reports what the batch cost.',
        ]) {
          assert.true(facts.includes(part), `the batch says “${part}”`);
        }
        assert
          .dom('[data-test-automation-run-batch-cost="pending"]')
          .hasText('Pending', 'the batch’s cost reads as pending');
        assert
          .dom('[data-test-automation-run-batch-left]')
          .exists('a waiting batch says how long is left until the deadline');

        // A waiting run writes no lines until its next pass, so the log is
        // read again on a job event naming the run, not at the follow
        // interval.
        await waitUntil(() => logAsked.length > 0, { timeout: 10000 });
        await settled();
        let logReads = logAsked.length;
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assert.strictEqual(
          logAsked.length,
          logReads,
          'the log of a waiting run is not read at the follow interval',
        );
        sendJobEvent('digest', 'pending');
        await waitUntil(() => logAsked.length > logReads, {
          timeout: 10000,
          timeoutMessage: 'a job event naming the run never read the log',
        });

        await showTab('Cost');
        assert
          .dom(
            '[data-test-automation-run-receipt] [data-test-automation-run-charge="batched_ai"]',
          )
          .hasText(
            'Batched AI requests (pending)',
            'a pending batch’s line says pending and shows no figure, rather than a settled 0',
          )
          .hasAttribute('data-test-automation-run-charge-pending');
        assert
          .dom(
            '[data-test-automation-run-receipt] [data-test-automation-run-charge="total"]',
          )
          .includesText('Total charged so far');
        assert
          .dom('[data-test-automation-run-batch-cost-pending]')
          .hasText(
            'The cost of the batch of 4 batched AI requests the run submitted is pending. Boxel charges for a batch once the AI provider reports what the batch cost, and the charge then shows on the receipt.',
          );
      });

      test('while a run waits for batched AI, its milestone counts up and the batch’s time left counts down on the clock between the run’s reports', async function (assert) {
        let clock = globalThis as { __boxelNow?: number };
        let pinned = clock.__boxelNow!;
        listWaiting();
        reports.set(
          'digest',
          report({
            state: 'waiting',
            timings: WAITING_TIMINGS,
            milestones: WAITING,
            batches: [
              {
                ...BATCH,
                deadline: new Date(pinned + 60 * 60_000).toISOString(),
              },
            ],
          }),
        );
        function timeLeft() {
          return text('[data-test-automation-run-batch-left]') ?? '';
        }
        function milestonesText() {
          return (
            text(
              '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
            ) ?? ''
          );
        }
        try {
          await openRun('digest', 'Waiting for batched AI');
          await waitFor(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch]',
            { timeout: 10000 },
          );
          assert.true(
            milestonesText().includes('In this milestone for 4 s'),
            'the waiting milestone starts at the time the run list read',
          );
          assert.strictEqual(
            timeLeft(),
            'in 1 hour',
            'the time left starts at the deadline less the run list’s read',
          );

          // No new read of the run list: the clock alone moves the times
          // on.
          clock.__boxelNow = pinned + 63_000;
          await waitUntil(
            () => milestonesText().includes('In this milestone for 1 min 7 s'),
            {
              timeout: 5000,
              timeoutMessage: 'the waiting milestone never counted up',
            },
          );
          assert.strictEqual(
            timeLeft(),
            'in 59 minutes',
            'the time left counts down',
          );
          clock.__boxelNow = pinned + 30 * 60_000;
          await waitUntil(() => timeLeft() === 'in 30 minutes', {
            timeout: 5000,
            timeoutMessage: 'the time left never counted down',
          });
          assert.true(
            milestonesText().includes('Took 3 s'),
            'the milestone the run finished keeps its own figure',
          );
        } finally {
          clock.__boxelNow = pinned;
        }
      });

      test('a waiting run that Boxel holds says why the run waits on more than the batch', async function (assert) {
        listWaiting();
        let shown = (hold: string) =>
          reports.set(
            'digest',
            report({
              state: 'waiting',
              timings: WAITING_TIMINGS,
              milestones: WAITING,
              batches: [{ ...BATCH, hold }],
            }),
          );
        shown('paused');
        await openRun('digest', 'Waiting for batched AI');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch]',
          { timeout: 10000 },
        );
        assert.true(
          batchText('digest').includes(
            'Boxel holds the run while the automation is paused. The run goes on once a realm administrator resumes the automation.',
          ),
        );

        shown('waiting-for-key-approval');
        sendJobEvent('digest', 'waiting');
        await waitUntil(
          () => batchText('digest').includes('waits for key approval'),
          {
            timeout: 10000,
            timeoutMessage: 'the key approval hold never showed',
          },
        );
        assert.true(
          batchText('digest').includes(
            'Boxel holds the run while the automation waits for key approval. The run goes on once each key owner approves the automation.',
          ),
        );

        shown('retrying');
        sendJobEvent('digest', 'waiting');
        await waitUntil(
          () => batchText('digest').includes('tries again in a few minutes'),
          { timeout: 10000, timeoutMessage: 'the retry hold never showed' },
        );
        assert.true(
          batchText('digest').includes(
            'Boxel couldn’t read the batch’s results yet, so Boxel tries again in a few minutes.',
          ),
        );
      });

      test('a waiting batch whose deadline has passed shows no time left and says the run continues shortly', async function (assert) {
        listWaiting();
        reports.set(
          'digest',
          report({
            state: 'waiting',
            timings: WAITING_TIMINGS,
            milestones: WAITING,
            batches: [
              {
                ...BATCH,
                submittedAt: '2020-01-01T08:30:20.000Z',
                deadline: '2020-01-01T09:30:20.000Z',
              },
            ],
          }),
        );
        await openRun('digest', 'Waiting for batched AI');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch-outcome="waiting"]',
          { timeout: 10000 },
        );
        assert
          .dom('[data-test-automation-run-batch-left]')
          .doesNotExist('a batch past its deadline has no time left to show');
        assert.true(
          batchText('digest').includes(
            'The deadline has passed, so the run continues shortly.',
          ),
          'the batch says the run continues shortly, not at the deadline',
        );
      });

      test('a run whose next pass is queued after batched AI reads as resuming in the milestone its pass sent the batch in, with no time left', async function (assert) {
        list([
          run('digest', {
            state: 'pending',
            step: 'script',
            finishedAt: null,
            milestones: milestones(
              'digest',
              'pending',
              [
                { name: 'Fetch open issues', ms: 3000 },
                { name: 'Group by label', ms: 4000, ended: false },
              ],
              { finishedAt: null },
            ),
            waitingFor: { kind: 'worker' },
          }),
        ]);
        logs.set('digest', { state: 'pending', lines: [] });
        // The batch stays open, its deadline ahead, until the queued pass
        // reads the batch's results.
        reports.set(
          'digest',
          report({
            state: 'pending',
            timings: WAITING_TIMINGS,
            milestones: WAITING,
            batches: [BATCH],
          }),
        );
        await openRun('digest', 'Resuming');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch]',
          { timeout: 10000 },
        );
        assert.deepEqual(
          markers('digest'),
          ['reached', 'reached', 'running', 'not-started', 'not-started'],
          'the run is still in the milestone its pass sent the batch in',
        );
        let timeline =
          text(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          ) ?? '';
        assert.true(timeline.includes('Resuming'), 'the milestone resumes');
        assert.false(
          timeline.includes('Waiting for batched AI'),
          'the run no longer waits on its batch',
        );
        assert.false(
          timeline.includes('Waiting to start'),
          'the run started long ago',
        );
        assert
          .dom('[data-test-automation-run-batch-left]')
          .doesNotExist('the run waits on no deadline');
        assert.true(
          batchText('digest').includes(
            'The run no longer waits on the batch, and picks up where it left off once a Boxel worker is free.',
          ),
        );
        assert
          .dom(
            '[data-test-automation-run="digest"] [data-test-automation-run-progress]',
          )
          .hasText('Resuming in milestone 2 of 3: Group by label');
      });

      test('the open row of a run whose batch cost is pending reads the batch again on any job event for the automation', async function (assert) {
        list([
          run('other', { trigger: 'hourly' }),
          run('digest', { step: 'commit', milestones: ENDED }),
        ]);
        let ended = (cost: object) =>
          report({
            milestones: ENDED,
            batches: [
              {
                ...BATCH,
                state: 'completed',
                finalizedAt: '2030-01-01T09:10:00.000Z',
                outcome: 'completed',
                cost,
              },
            ],
          });
        reports.set('digest', ended({ kind: 'pending' }));
        await openRun('digest', 'Complete');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch-cost="pending"]',
          { timeout: 10000 },
        );

        reports.set(
          'digest',
          ended({ kind: 'settled', credits: 12, estimated: false }),
        );
        // Boxel charges for the batch with no event of its own, so the event
        // names another run of the automation, not the open run.
        sendJobEvent('other', 'running');
        await waitFor('[data-test-automation-run-batch-cost="settled"]', {
          timeout: 10000,
          timeoutMessage:
            'the open run never read its batch again after another run’s event',
        });
        assert
          .dom('[data-test-automation-run-batch-cost="settled"]')
          .hasText('12 credits');
      });

      test('a completed batch shows on the one run that sent the batch, with the credits Boxel charged and no link to another run', async function (assert) {
        list([run('digest', { step: 'commit', milestones: ENDED })]);
        reports.set(
          'digest',
          report({
            milestones: ENDED,
            batches: [
              {
                ...BATCH,
                state: 'completed',
                finalizedAt: '2030-01-01T09:10:00.000Z',
                outcome: 'completed',
                cost: { kind: 'settled', credits: 12, estimated: false },
              },
            ],
            cost: {
              credits: 12,
              creditsByKind: { batched_ai: 12 },
              callApiCalls: 0,
              callApiResponseBytes: 0,
              resolveCalls: 0,
              writes: 0,
              aiCreditsSpent: 0,
              aiCreditsReserved: 0,
            },
          }),
        );
        await openRun('digest', 'Complete');
        await waitFor(
          '[data-test-automation-run-timeline="digest"] [data-test-automation-run-batch-outcome="completed"]',
          { timeout: 10000 },
        );
        assert.deepEqual(
          markers('digest'),
          ['reached', 'reached', 'reached', 'reached', 'reached'],
          'the milestone the batch was sent in reads as done once the run used the results',
        );
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText('Batched AI completed');
        assert
          .dom('[data-test-automation-run-batch-cost="settled"]')
          .hasText('12 credits', 'a settled batch shows what Boxel charged');
        assert.true(
          batchText('digest').includes(
            'The AI provider returned the batch’s results, and the run used the results.',
          ),
        );
        assert
          .dom('[data-test-automation-run-batch] button')
          .doesNotExist('the batch links to no other run');
        assert
          .dom('[data-test-automation-runs] [data-test-automation-run]')
          .exists(
            { count: 1 },
            'the run list has one row for the run, whatever passes the run took',
          );
      });

      test('a batch past the deadline reads as deadline reached, the run sent the requests at the normal price, and an estimated charge says so', async function (assert) {
        list([run('digest', { step: 'commit', milestones: ENDED })]);
        reports.set(
          'digest',
          report({
            milestones: ENDED,
            batches: [
              {
                ...BATCH,
                state: 'expired',
                outcome: 'deadline-reached',
                cost: { kind: 'settled', credits: 7, estimated: true },
              },
            ],
          }),
        );
        await openRun('digest', 'Complete');
        await waitFor(
          '[data-test-automation-run-batch-outcome="deadline-reached"]',
          { timeout: 10000 },
        );
        assert.deepEqual(markers('digest'), [
          'reached',
          'reached',
          'reached',
          'reached',
          'reached',
        ]);
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText('Deadline reached');
        let facts = batchText('digest');
        for (let part of [
          'AI provider status Expired',
          'The AI provider hadn’t returned the batch’s results by the deadline, so the run sent the requests again at the normal price.',
          'The AI provider reported no cost for the batch, so Boxel charged the batch’s estimate.',
        ]) {
          assert.true(facts.includes(part), `the batch says “${part}”`);
        }
        assert
          .dom('[data-test-automation-run-batch-cost="settled"]')
          .hasText('7 credits');
        assert
          .dom('[data-test-automation-run-batch-left]')
          .doesNotExist('a batch past the deadline has no time left');
      });

      test('a batch the AI provider ended reads by the provider’s status, and a run that ended before reading the batch says so', async function (assert) {
        list([run('digest', { step: 'commit', milestones: ENDED })]);
        let shown = (batch: Record<string, unknown>) =>
          reports.set(
            'digest',
            report({
              milestones: ENDED,
              batches: [{ ...BATCH, ...batch }],
            }),
          );
        shown({ state: 'expired', outcome: 'provider-ended' });
        await openRun('digest', 'Complete');
        await waitFor(
          '[data-test-automation-run-batch-outcome="provider-ended"]',
          {
            timeout: 10000,
          },
        );
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText('Batched AI expired');
        assert.true(
          batchText('digest').includes(
            'The AI provider ended the batch without results, so the run sent the requests again at the normal price.',
          ),
        );

        shown({ outcome: 'run-ended' });
        sendJobEvent('digest', 'complete');
        await waitFor('[data-test-automation-run-batch-outcome="run-ended"]', {
          timeout: 10000,
        });
        assert
          .dom(
            '[data-test-automation-run-timeline="digest"] [data-test-automation-milestone-list]',
          )
          .includesText('Run ended first');
        assert.true(
          batchText('digest').includes(
            'The run ended before reading the batch’s results.',
          ),
        );
      });

      // The run's time limit counts the time its passes' scripts ran, which
      // leaves out a wait for batched AI between passes (`countedMs`), while
      // `runMs` runs from the first start to the finish.
      const HELD_20_MIN = {
        callApiCalls: 10,
        responseBytes: 1_000_000,
        resolveCalls: 10,
        aiCredits: 10,
        writes: 5,
        seconds: 1200,
      };
      // The run's batch, answered before its deadline.
      const ANSWERED_BATCH = {
        ...BATCH,
        state: 'completed',
        finalizedAt: '2030-01-01T09:10:00.000Z',
        outcome: 'completed',
      };
      const WAITED_TIMINGS = {
        createdAt: '2030-01-01T08:30:00.000Z',
        startedAt: '2030-01-01T08:30:05.000Z',
        commitStartedAt: '2030-01-01T09:18:58.000Z',
        committedAt: '2030-01-01T09:18:59.000Z',
        finishedAt: '2030-01-01T09:19:00.000Z',
        queuedMs: 5000,
        runMs: 2_935_000,
        commitMs: 1000,
      };

      function listEnded() {
        list([run('digest', { milestones: ENDED })]);
      }

      test('a run that waited for batched AI longer than its time limit reads its run time from the time its limit counted, and says the wait doesn’t count', async function (assert) {
        listEnded();
        reports.set(
          'digest',
          report({
            milestones: ENDED,
            timings: {
              ...WAITED_TIMINGS,
              countedMs: 180_000,
              countingSince: null,
            },
            batches: [ANSWERED_BATCH],
            heldCaps: HELD_20_MIN,
          }),
        );
        await openRun('digest', 'Complete');
        await showTab('Limits');
        assert
          .dom('[data-test-automation-run-limit="seconds"]')
          .hasText(
            'Run time 3 min of 20 min',
            'the run time is the time the limit counted, not the 49 minutes from start to finish',
          )
          .doesNotHaveAttribute(
            'data-test-automation-run-limit-reached',
            'a run that stayed within its time limit doesn’t read as reaching the limit',
          );
        assert
          .dom('[data-test-automation-run-limits-batch-wait]')
          .hasText(
            'Boxel counts Run time while the automation’s script runs, and doesn’t count the run’s wait for batched AI.',
          );
      });

      test('a run whose passes used up its time limit reads as reaching the limit', async function (assert) {
        listEnded();
        reports.set(
          'digest',
          report({
            milestones: ENDED,
            timings: {
              ...WAITED_TIMINGS,
              countedMs: 1_200_000,
              countingSince: null,
            },
            batches: [ANSWERED_BATCH],
            heldCaps: HELD_20_MIN,
          }),
        );
        await openRun('digest', 'Complete');
        await showTab('Limits');
        assert
          .dom('[data-test-automation-run-limit="seconds"]')
          .hasText('Run time 20 min of 20 min')
          .hasAttribute('data-test-automation-run-limit-reached', 'true');
      });

      test('a run whose pass is running counts the passes before it and the pass’s time so far', async function (assert) {
        let running = milestones(
          'digest',
          'running',
          [
            { name: 'Fetch open issues', ms: 3000 },
            { name: 'Group by label', ms: 4000, ended: false },
          ],
          { finishedAt: null },
        );
        list([
          run('digest', {
            state: 'running',
            step: 'script',
            finishedAt: null,
            milestones: running,
          }),
        ]);
        logs.set('digest', { state: 'running', lines: [] });
        // The earlier passes took 19 minutes of tab time, and the pass
        // running started 2 minutes ago, long after the run did.
        reports.set(
          'digest',
          report({
            state: 'running',
            milestones: running,
            timings: {
              ...WAITING_TIMINGS,
              countedMs: 1_140_000,
              countingSince: new Date(
                (globalThis as { __boxelNow?: number }).__boxelNow! - 120_000,
              ).toISOString(),
            },
            batches: [ANSWERED_BATCH],
            heldCaps: HELD_20_MIN,
          }),
        );
        await openRun('digest', 'Running');
        await showTab('Limits');
        assert
          .dom('[data-test-automation-run-limit="seconds"]')
          .hasAttribute(
            'data-test-automation-run-limit-reached',
            'true',
            'the passes before the running one and the running pass’s time add up past the limit',
          )
          .includesText('of 20 min');
      });

      test('the running pass’s time counts up on the view’s clock while no milestone is open', async function (assert) {
        let clock = globalThis as { __boxelNow?: number };
        let pinned = clock.__boxelNow!;
        let between = milestones('digest', 'running', [
          { name: 'Fetch open issues', ms: 3000 },
        ]);
        list([
          run('digest', {
            state: 'running',
            step: 'script',
            finishedAt: null,
            milestones: between,
          }),
        ]);
        logs.set('digest', { state: 'running', lines: [] });
        reports.set(
          'digest',
          report({
            state: 'running',
            milestones: between,
            timings: {
              ...WAITING_TIMINGS,
              countedMs: 60_000,
              countingSince: new Date(pinned - 10_000).toISOString(),
            },
            batches: [ANSWERED_BATCH],
            heldCaps: HELD_20_MIN,
          }),
        );
        try {
          await openRun('digest', 'Running');
          await showTab('Limits');
          let row = '[data-test-automation-run-limit="seconds"]';
          assert
            .dom(row)
            .hasText(
              'Run time 1 min 10 s of 20 min',
              'the passes before and the running pass so far',
            );
          // No new report from the server: the clock alone moves the time on.
          clock.__boxelNow = pinned + 5_000;
          await waitUntil(
            () =>
              document.querySelector(row)?.textContent?.includes('1 min 15 s'),
            {
              timeout: 5000,
              timeoutMessage: 'the Run time row counts up on the clock',
            },
          );
          assert.dom(row).hasText('Run time 1 min 15 s of 20 min');
        } finally {
          clock.__boxelNow = pinned;
        }
      });

      test('a server that doesn’t report the time the limit counted leaves the run’s time from start to finish, with no note on the wait', async function (assert) {
        listEnded();
        reports.set(
          'digest',
          report({
            milestones: ENDED,
            timings: WAITED_TIMINGS,
            batches: [ANSWERED_BATCH],
            heldCaps: HELD_20_MIN,
          }),
        );
        await openRun('digest', 'Complete');
        await showTab('Limits');
        assert
          .dom('[data-test-automation-run-limit="seconds"]')
          .hasText('Run time 48 min 55 s of 20 min');
        assert
          .dom('[data-test-automation-run-limits-batch-wait]')
          .doesNotExist();
      });
    });
  });
});
