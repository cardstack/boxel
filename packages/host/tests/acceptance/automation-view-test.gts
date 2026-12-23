import { click, settled, waitFor, waitUntil } from '@ember/test-helpers';

import { module, skip, test } from 'qunit';

import { testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import { testRealmURL, visitOperatorMode } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  PLANNED,
  DENVER,
  TWO_ZONES,
  AT_HOME,
  LOOKALIKE,
  VIEWER_ZONE,
  LOOKALIKE_ZONE,
  yourTime,
  onViewerClock,
  zoneTime,
  ACTIVE,
  NOTE_MODULE,
  openIsolated,
  openFormat,
  text,
  waitForStatus,
  FAILED_RUN,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | automation view', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  test("a viewer who isn't a direct writer sees the card alone, with who turns the automation on and who pays", async function (assert) {
    await openIsolated();
    await waitUntil(() => view.asked.length > 0, { timeout: 10000 });
    assert.deepEqual(
      [...new Set(view.asked)],
      [AUTOMATION],
      'the view asks about this card',
    );
    assert.dom('[data-test-automation-who-pays]').exists();
    assert.dom('[data-test-automation-status]').doesNotExist();
    assert.dom('[data-test-automation-header-state]').doesNotExist();
    assert.dom('[data-test-automation-trigger-progress]').doesNotExist();
    assert
      .dom('[data-test-automation-trigger-schedule]')
      .includesText(
        '30 runs in all or until the end of Jan 15, 2030, whichever comes first.',
        "the card's own bounds still read, in the schedule's sentence",
      );
    assert
      .dom('[data-test-automation-trigger-schedule]')
      .exists({ count: 2 }, 'each schedule reads as a sentence');
    assert
      .dom('[data-test-automation-trigger-schedule]')
      .includesText('Every day at 2:30 AM', 'the sentence says when it fires');

    await openFormat('embedded');
    assert.dom('[data-test-automation-embedded-state]').doesNotExist();
    assert
      .dom('[data-test-automation-embedded-trigger]')
      .exists({ count: 4 }, 'the embedded view lists each trigger in words');
    await openFormat('fitted');
    assert.dom('[data-test-automation-fitted-state]').doesNotExist();
  });

  // The in-page indexer this test runs listens for the host's auth-error
  // event, which any 401 or 403 through `authedFetch` sends, and fails the
  // next load it races on one. The status route's answer to a viewer who
  // isn't a direct writer is no such refusal, so a card module the realm
  // indexes after that viewer opens an automation still loads.
  test("a card the realm indexes after a viewer who isn't a direct writer opens an automation still loads", async function (assert) {
    await openIsolated();
    await waitUntil(() => view.asked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-status]').doesNotExist();

    await view.realm.write('note.gts', NOTE_MODULE);
    await view.realm.write(
      'notes/first.json',
      JSON.stringify({
        data: {
          type: 'card',
          attributes: { body: 'Loaded beside the automation' },
          meta: { adoptsFrom: { module: '../note', name: 'Note' } },
        },
      }),
    );
    await visitOperatorMode({
      stacks: [
        [{ id: AUTOMATION, format: 'isolated' }],
        [{ id: `${testRealmURL}notes/first`, format: 'isolated' }],
      ],
    });
    await waitFor('[data-test-note]', { timeout: 10000 });
    assert
      .dom('[data-test-note]')
      .hasText('Loaded beside the automation', 'the other card loads');
    assert.dom('[data-test-automation]').exists();
  });

  test('the isolated view lists the other workspaces the runs read, and says so when there are none', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    await openIsolated(`${testRealmURL}automations/reads-roster`);
    await waitFor('[data-test-automation-read-realm]');
    assert
      .dom('[data-test-automation-read-realms]')
      .includesText(
        'The runs read the cards and files of each workspace below and never change those workspaces.',
      );
    assert
      .dom('[data-test-automation-read-realm]')
      .includesText('http://test-realm/roster/');

    await openIsolated();
    await waitFor('[data-test-automation-read-realms]');
    assert
      .dom('[data-test-automation-read-realms]')
      .includesText('The runs read and write only this workspace.');
  });

  test('the isolated view shows which other workspaces the runs write, and how Boxel saves them', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    await openIsolated(`${testRealmURL}automations/writes-roster`);
    await waitFor('[data-test-automation-read-realm]');
    assert
      .dom('[data-test-automation-read-realms]')
      .includesText(
        'Boxel saves the changes in every workspace together once the script finishes. When Boxel can’t save every workspace, Boxel saves nothing.',
      );
    assert
      .dom('[data-test-automation-read-realm-access="read"]')
      .includesText('http://test-realm/calendar/')
      .includesText('Reads');
    assert
      .dom('[data-test-automation-read-realm-access="write"]')
      .includesText('http://test-realm/roster/')
      .includesText('Reads and writes');
  });

  test('the fitted view names the other workspaces the runs read apart from those they write', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    await openFormat('fitted', `${testRealmURL}automations/writes-roster`);
    await waitFor('[data-test-automation-fitted-write-realms]');
    assert.dom('[data-test-automation-fitted-read-realms]').hasText('calendar');
    assert.dom('[data-test-automation-fitted-write-realms]').hasText('roster');
  });

  test('the fitted view names the other workspace the runs read', async function (assert) {
    // The fitted view shows what the automation reaches beside its payer, so
    // the automation is switched on.
    view.answer = { status: 200, attributes: ACTIVE };
    await openFormat('fitted', `${testRealmURL}automations/reads-roster`);
    await waitFor('[data-test-automation-fitted-read-realms]');
    assert.dom('[data-test-automation-fitted-read-realms]').hasText('roster');
  });

  test('an automation nobody has switched on reads as off', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    await openIsolated();
    await waitForStatus();
    assert.dom('[data-test-automation-state="Off"]').exists();
    assert.dom('[data-test-automation-header-state="Off"]').exists();
    assert
      .dom('[data-test-automation-state-sentence]')
      .hasText(
        'The automation is off, so Boxel runs nothing. A realm administrator can turn the automation on, and that person then pays for every run.',
      );
    assert.dom('[data-test-automation-status]').includesText('Nobody yet');
    assert.dom('[data-test-automation-trigger-progress]').doesNotExist();
  });

  test("a schedule with few runs left lists them in the schedule's sentence", async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        triggers: ACTIVE.triggers.map((t) =>
          t.label === 'nightly' ? { ...t, runs: 28, runsLeft: 2 } : t,
        ),
      },
    };
    await openIsolated();
    await waitForStatus();
    await waitUntil(
      () =>
        text('[data-test-automation-trigger-schedule]')?.includes('the last 2'),
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-automation-trigger-schedule]')
      .includesText(
        '30 runs in all or until the end of Jan 15, 2030, whichever comes first, the last 2 at 2:30 AM on Jan 2, 2030 and Jan 3, 2030.',
        'the runs left read from the next run on, in the trigger’s zone',
      );
  });

  test("an active automation shows its payer, next run and each trigger's progress", async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitForStatus();
    assert.dom('[data-test-automation-state="On"]').exists();
    assert.dom('[data-test-automation-status]').includesText('Payer You');
    assert
      .dom('[data-test-automation-status]')
      .includesText('Last run: Completed');

    let nightly = text('[data-test-automation-trigger-progress="nightly"]');
    assert.ok(nightly?.includes('Runs so far 4'), nightly);
    assert.ok(nightly?.includes('Runs left 26'), nightly);
    assert.ok(nightly?.includes('Ends no later than'), nightly);

    let hourly = text('[data-test-automation-trigger-progress="hourly"]');
    assert.ok(hourly?.includes('Runs so far 12'), hourly);
    assert.notOk(
      hourly?.includes('Runs left'),
      'an unbounded schedule has no runs left',
    );

    let kickoff = text('[data-test-automation-trigger-progress="kickoff"]');
    assert.ok(kickoff?.includes('Runs left 1'), kickoff);
    assert
      .dom('[data-test-automation-trigger-schedule]')
      .doesNotIncludeText(
        'the last',
        'a schedule with many runs left lists none of them',
      );

    let push = text('[data-test-automation-trigger-progress="push"]');
    assert.ok(push?.includes('Runs so far 3'), push);
    assert.notOk(push?.includes('Next run'), 'a webhook has no next run');

    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-state="On"]', {
      timeout: 10000,
    });
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-state="On"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-fitted-state="On"]').exists();
  });

  test("a job event naming the automation makes the view ask its status again, and one naming another automation doesn't", async function (assert) {
    // A run moving changes the automation's row and not its card, so the
    // realm tells its direct writers with a `job` event, the way the realm
    // server sends one into a writer's session room.
    function simulateJob(automation: string) {
      view.mockMatrixUtils.simulateRemoteMessage(
        view.mockMatrixUtils.getRoomIdForRealmAndUser(
          testRealmURL,
          '@testuser:localhost',
        ),
        testRealmInfo.realmUserId!,
        {
          eventName: 'job',
          runId: 'run-live',
          automation,
          state: 'running',
          step: 'script',
          milestone: null,
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
    }

    view.answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitFor('[data-test-automation-state="On"]', { timeout: 10000 });
    await settled();
    let askedBefore = view.asked.length;

    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    simulateJob(PLANNED);
    await settled();
    assert.strictEqual(
      view.asked.length,
      askedBefore,
      'a job event naming another automation asks nothing',
    );
    assert.dom('[data-test-automation-state="On"]').exists();

    simulateJob(AUTOMATION);
    await waitFor('[data-test-automation-state="Paused"]', { timeout: 10000 });
    await settled();
    // One read per event: an ask the other automation's event had set off,
    // however late it landed, would show here as a second.
    assert.deepEqual(
      view.asked.slice(askedBefore),
      [AUTOMATION],
      'a job event naming the automation asks its status route once',
    );
    assert
      .dom('[data-test-automation-status]')
      .includesText('Next run None while paused');
  });

  test("an automation event naming the automation makes the view ask its status again, and one naming another automation doesn't", async function (assert) {
    // Switching an automation on, pausing, resuming or removing it changes
    // its row and not its card, so the realm tells its direct writers with an
    // `automation` event, the way the realm server sends one into a writer's
    // session room.
    function simulateAutomationChange(automation: string) {
      view.mockMatrixUtils.simulateRemoteMessage(
        view.mockMatrixUtils.getRoomIdForRealmAndUser(
          testRealmURL,
          '@testuser:localhost',
        ),
        testRealmInfo.realmUserId!,
        {
          eventName: 'automation',
          automation,
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
    }

    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    await openIsolated();
    await waitFor('[data-test-automation-state="Paused"]', { timeout: 10000 });
    await settled();
    let askedBefore = view.asked.length;

    view.answer = { status: 200, attributes: ACTIVE };
    simulateAutomationChange(PLANNED);
    await settled();
    assert.strictEqual(
      view.asked.length,
      askedBefore,
      'an automation event naming another automation asks nothing',
    );
    assert.dom('[data-test-automation-state="Paused"]').exists();

    simulateAutomationChange(AUTOMATION);
    await waitFor('[data-test-automation-state="On"]', { timeout: 10000 });
    await settled();
    // One read per event: an ask the other automation's event had set off,
    // however late it landed, would show here as a second.
    assert.deepEqual(
      view.asked.slice(askedBefore),
      [AUTOMATION],
      'an automation event naming the automation asks its status route once',
    );
    assert
      .dom('[data-test-automation-status]')
      .doesNotIncludeText('Next run None');
  });

  test("the card lists the milestones of the automation's last run from the run", async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: {
          runId: 'run-1',
          state: 'error',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:00:00.000Z',
          plan: ['Fetch issues', 'Group by label', 'Write digest'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
              tasks: [
                {
                  text: 'Fetched 30 open issues',
                  at: '2030-01-01T08:59:03.000Z',
                },
              ],
            },
            {
              name: 'Retry',
              planned: false,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: '2030-01-01T08:59:05.000Z',
              ms: 1_000,
            },
            {
              name: 'Group by label',
              planned: true,
              startedAt: '2030-01-01T08:59:05.000Z',
              endedAt: '2030-01-01T09:00:00.000Z',
              ms: 55_000,
              tasks: [
                {
                  text: 'Grouped the bug label',
                  at: '2030-01-01T08:59:10.000Z',
                },
              ],
            },
          ],
          ahead: ['Write digest'],
          failedIn: 'Group by label',
          dropped: 0,
          tasksDropped: 2,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones-lead]')
      .hasText(
        'The milestones the script reported on the last run, which ended with an error. Boxel didn’t record 2 more tasks the script reported: a run records at most 200 tasks, and none inside a milestone Boxel didn’t record.',
      );
    let milestones = text('[data-test-automation-milestones]') ?? '';
    for (let expected of [
      'Fetch issues',
      'Took 4 s',
      'Retry',
      'Took 1 s · Not in the plan',
      'Group by label',
      'Failed here',
      'Ran for 55 s',
      'Write digest',
      'Not started',
    ]) {
      assert.true(milestones.includes(expected), `shows "${expected}"`);
    }
    let order = ['Fetch issues', 'Retry', 'Group by label', 'Write digest'].map(
      (name) => milestones.indexOf(name),
    );
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
      'in the order the run reached them, then the ones it never reached',
    );
    assert.deepEqual(
      [
        ...document.querySelectorAll(
          '[data-test-automation-milestones] [data-test-milestone-state]',
        ),
      ].map((step) => step.getAttribute('data-test-milestone-state')),
      ['reached', 'reached', 'failed', 'not-started'],
      'done up to the failure, failed there, and not started after it',
    );
    assert.deepEqual(
      [
        ...document.querySelectorAll(
          '[data-test-automation-milestones] [data-test-automation-milestone-tasks]',
        ),
      ].map((list) => [
        list.getAttribute('aria-label'),
        [...list.querySelectorAll('[data-test-automation-milestone-task]')].map(
          (task) => task.textContent?.trim(),
        ),
      ]),
      [
        ['Tasks in Fetch issues', ['Fetched 30 open issues']],
        ['Tasks in Group by label', ['Grouped the bug label']],
      ],
      'each milestone lists the tasks the script reported inside the milestone, in place of a count',
    );
  });

  test('a milestone lists the latest five tasks, and a toggle shows and hides the earlier ones, keeping focus', async function (assert) {
    let tasks = Array.from({ length: 8 }, (_, i) => ({
      text: `Grouped label ${i + 1}`,
      at: '2030-01-01T08:59:10.000Z',
    }));
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: {
          runId: 'run-1',
          state: 'complete',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:00:00.000Z',
          plan: ['Group by label'],
          milestones: [
            {
              name: 'Group by label',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T09:00:00.000Z',
              ms: 60_000,
              tasks,
            },
          ],
          ahead: [],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    let shown = () =>
      [
        ...document.querySelectorAll(
          '[data-test-automation-milestones] [data-test-automation-milestone-task]',
        ),
      ].map((task) => task.textContent?.trim());
    assert.deepEqual(shown(), [
      'Grouped label 4',
      'Grouped label 5',
      'Grouped label 6',
      'Grouped label 7',
      'Grouped label 8',
    ]);
    assert
      .dom(
        '[data-test-automation-milestones] [data-test-automation-milestone-earlier-tasks]',
      )
      .hasText('Show 3 earlier tasks')
      .hasAttribute('aria-expanded', 'false');
    let toggle =
      '[data-test-automation-milestones] [data-test-automation-milestone-earlier-tasks]';
    await click(toggle);
    assert.deepEqual(
      shown(),
      tasks.map(({ text }) => text),
      'every task, in the order reported',
    );
    assert
      .dom(toggle)
      .hasText('Hide 3 earlier tasks')
      .hasAttribute('aria-expanded', 'true')
      .isFocused('the toggle stays where it was, with focus on it');
    await click(toggle);
    assert.strictEqual(shown().length, 5, 'the earlier tasks hide again');
  });

  test("a milestone's earlier tasks start hidden again when the card moves on to the next run", async function (assert) {
    // The same milestone in two runs, each with more tasks than the card
    // shows at first.
    let run = (runId: string, label: string) => ({
      runId,
      state: 'complete',
      startedAt: '2030-01-01T08:59:00.000Z',
      finishedAt: '2030-01-01T09:00:00.000Z',
      plan: ['Group by label'],
      milestones: [
        {
          name: 'Group by label',
          planned: true,
          startedAt: '2030-01-01T08:59:00.000Z',
          endedAt: '2030-01-01T09:00:00.000Z',
          ms: 60_000,
          tasks: Array.from({ length: 8 }, (_, i) => ({
            text: `${label} ${i + 1}`,
            at: '2030-01-01T08:59:10.000Z',
          })),
        },
      ],
      ahead: [],
      failedIn: null,
      dropped: 0,
    });
    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, lastRun: run('run-1', 'Grouped label') },
    };
    await openIsolated();
    await waitForStatus();
    let toggle =
      '[data-test-automation-milestones] [data-test-automation-milestone-earlier-tasks]';
    let shown = () =>
      [
        ...document.querySelectorAll(
          '[data-test-automation-milestones] [data-test-automation-milestone-task]',
        ),
      ].map((task) => task.textContent?.trim());
    await click(toggle);
    assert.strictEqual(shown().length, 8, "the first run's tasks all show");

    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, lastRun: run('run-2', 'Sorted label') },
    };
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(
        testRealmURL,
        '@testuser:localhost',
      ),
      testRealmInfo.realmUserId!,
      {
        eventName: 'job',
        runId: 'run-2',
        automation: AUTOMATION,
        state: 'complete',
        step: 'script',
        milestone: null,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
    await waitUntil(() => shown().includes('Sorted label 8'), {
      timeout: 10000,
      timeoutMessage: 'the card never moved on to the next run',
    });
    assert.deepEqual(
      shown(),
      [4, 5, 6, 7, 8].map((n) => `Sorted label ${n}`),
      "the next run's milestone shows its latest five tasks",
    );
    assert
      .dom(toggle)
      .hasText('Show 3 earlier tasks')
      .hasAttribute('aria-expanded', 'false');
  });

  test('a run in progress shows the milestone it is in as running, the ones before it done and the ones after it not started', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: null,
        currentRun: {
          runId: 'run-live',
          state: 'running',
          current: 'Group by label',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: null,
          plan: ['Fetch issues', 'Group by label', 'Write digest'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
            },
            {
              name: 'Group by label',
              planned: true,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: null,
              ms: 90_000,
              tasks: [
                {
                  text: 'Grouped the bug label',
                  at: '2030-01-01T09:00:00.000Z',
                },
              ],
            },
          ],
          ahead: ['Write digest'],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones-lead]')
      .hasText(
        'The milestones the script has reported on the run in progress.',
      );
    let states = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ].map((step) => step.getAttribute('data-test-milestone-state'));
    assert.deepEqual(states, ['reached', 'running', 'not-started']);
    let milestones = text('[data-test-automation-milestones]') ?? '';
    for (let expected of [
      'Running for 1 min 30 s',
      'Grouped the bug label',
      'Not started',
    ]) {
      assert.true(milestones.includes(expected), `shows "${expected}"`);
    }
  });

  test("a running milestone's time counts up on the clock between the run's reports, and reads as the run reports once the milestone ends", async function (assert) {
    let clock = globalThis as { __boxelNow?: number };
    let pinned = clock.__boxelNow!;
    function liveRun(
      state: 'running' | 'complete',
      writing: { endedAt: string | null; ms: number },
    ) {
      return {
        runId: 'run-live',
        state,
        current: state === 'running' ? 'Write the digest' : null,
        startedAt: '2030-01-01T08:59:00.000Z',
        finishedAt: state === 'running' ? null : '2030-01-01T09:01:12.000Z',
        plan: ['Fetch issues', 'Write the digest'],
        milestones: [
          {
            name: 'Fetch issues',
            planned: true,
            startedAt: '2030-01-01T08:59:00.000Z',
            endedAt: '2030-01-01T08:59:04.000Z',
            ms: 4_000,
          },
          {
            name: 'Write the digest',
            planned: true,
            startedAt: '2030-01-01T08:59:04.000Z',
            ...writing,
          },
        ],
        ahead: [],
        failedIn: null,
        dropped: 0,
      };
    }
    function milestonesText() {
      return text('[data-test-automation-milestones]') ?? '';
    }
    try {
      view.answer = {
        status: 200,
        attributes: {
          ...ACTIVE,
          lastRun: null,
          currentRun: liveRun('running', { endedAt: null, ms: 1_000 }),
        },
      };
      await openIsolated();
      await waitForStatus();
      assert.true(
        milestonesText().includes('Running for 1 s'),
        'the running milestone starts at the time the run reported',
      );

      // No new answer from the server: the clock alone moves the time on.
      clock.__boxelNow = pinned + 1_000;
      await waitUntil(() => milestonesText().includes('Running for 2 s'), {
        timeout: 5000,
        timeoutMessage: 'the running milestone counts up a second',
      });
      clock.__boxelNow = pinned + 65_000;
      await waitUntil(
        () => milestonesText().includes('Running for 1 min 6 s'),
        {
          timeout: 5000,
          timeoutMessage: 'the running milestone counts on into minutes',
        },
      );
      assert.true(
        milestonesText().includes('Took 4 s'),
        'a milestone the run finished keeps its time',
      );

      // The run reports the milestone done: its time reads as the run's
      // figure.
      view.answer = {
        status: 200,
        attributes: {
          ...ACTIVE,
          currentRun: null,
          lastRun: liveRun('complete', {
            endedAt: '2030-01-01T09:01:12.000Z',
            ms: 128_000,
          }),
        },
      };
      view.mockMatrixUtils.simulateRemoteMessage(
        view.mockMatrixUtils.getRoomIdForRealmAndUser(
          testRealmURL,
          '@testuser:localhost',
        ),
        testRealmInfo.realmUserId!,
        {
          eventName: 'job',
          runId: 'run-live',
          automation: AUTOMATION,
          state: 'complete',
          step: 'commit',
          milestone: null,
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
      await waitUntil(() => milestonesText().includes('Took 2 min 8 s'), {
        timeout: 5000,
        timeoutMessage: "the ended milestone reads as the run's figure",
      });
      assert.false(
        milestonesText().includes('Running for'),
        'no milestone reads as running once the run ends',
      );
    } finally {
      clock.__boxelNow = pinned;
    }
  });

  test("once a run reaches its commit, every view shows the script's last milestone as done with the time it took, and the clock leaves it alone", async function (assert) {
    let clock = globalThis as { __boxelNow?: number };
    let pinned = clock.__boxelNow!;
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: null,
        currentRun: {
          runId: 'run-committing',
          state: 'running',
          current: null,
          commitStarted: true,
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: null,
          plan: ['Fetch issues', 'Write the digest'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
            },
            {
              // The script ended the milestone when the run claimed its
              // commit.
              name: 'Write the digest',
              planned: true,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: '2030-01-01T09:01:10.000Z',
              ms: 126_000,
            },
          ],
          ahead: [],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    function milestonesText() {
      return text('[data-test-automation-milestones]') ?? '';
    }
    try {
      await openIsolated();
      await waitForStatus();
      let states = [
        ...document.querySelectorAll(
          '[data-test-automation-milestones] [data-test-milestone-state]',
        ),
      ].map((step) => step.getAttribute('data-test-milestone-state'));
      assert.deepEqual(
        states,
        ['reached', 'reached'],
        "the script's last milestone reads as done",
      );
      assert.true(
        milestonesText().includes('Took 2 min 6 s'),
        'the last milestone shows the time it took',
      );
      assert.false(
        milestonesText().includes('Running for'),
        'no milestone reads as running',
      );
      assert
        .dom('[data-test-automation-milestones-lead]')
        .includesText(
          'The script has ended, and Boxel is saving the script’s changes.',
        );

      clock.__boxelNow = pinned + 5_000;
      // Wait out more than one tick of the live clock.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      assert.true(
        milestonesText().includes('Took 2 min 6 s'),
        "the clock doesn't count on the last milestone's time",
      );

      await openFormat('embedded');
      await waitFor('[data-test-automation-embedded-milestones="running"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-embedded-milestones]')
        .includesText('Saving the script’s changes');
      assert
        .dom('[data-test-automation-embedded-milestones]')
        .includesText('2 of 2');
      await openFormat('fitted');
      await waitFor('[data-test-automation-fitted-milestones="running"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-fitted-focus]')
        .hasText('Saving the script’s changes');
    } finally {
      clock.__boxelNow = pinned;
    }
  });

  test('a run whose commit failed reads as failed while saving, with every milestone the script reached done', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        currentRun: null,
        lastRun: {
          runId: 'run-commit-failed',
          state: 'error',
          current: null,
          commitStarted: true,
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:01:20.000Z',
          plan: ['Fetch issues', 'Write the digest'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
            },
            {
              name: 'Write the digest',
              planned: true,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: '2030-01-01T09:01:10.000Z',
              ms: 126_000,
            },
          ],
          ahead: [],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    let states = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ].map((step) => step.getAttribute('data-test-milestone-state'));
    assert.deepEqual(states, ['reached', 'reached']);
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="failed"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('Failed while saving the script’s changes');
  });

  test('the milestone a stopped run was in reads as stopped, and the ones after it as not started', async function (assert) {
    let milestone = (name: string, ms: number) => ({
      name,
      planned: true,
      startedAt: '2030-01-01T08:59:00.000Z',
      endedAt: '2030-01-01T09:00:00.000Z',
      ms,
    });
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: {
          runId: 'run-2',
          state: 'canceled',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:00:00.000Z',
          plan: ['Fetch', 'Write'],
          milestones: [milestone('Fetch', 3_000)],
          ahead: ['Write'],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    let states = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ].map((step) => step.getAttribute('data-test-milestone-state'));
    assert.deepEqual(states, ['stopped', 'not-started']);
    assert
      .dom('[data-test-automation-milestones]')
      .includesText('Stopped here');
  });

  test('a run that marked more milestones than a run records says so', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: {
          runId: 'run-3',
          state: 'complete',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:00:00.000Z',
          plan: [],
          milestones: [
            {
              name: 'Item 200',
              planned: false,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T09:00:00.000Z',
              ms: 60_000,
            },
          ],
          ahead: [],
          failedIn: null,
          dropped: 12,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones-lead]')
      .includesText(
        'The script marked 12 more milestones past the 200 a run records',
      );
  });

  test('an automation with no ended run says milestones show after a run ends', async function (assert) {
    view.answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones]')
      .includesText(
        'The milestones the script reports show here after a run ends.',
      );
    assert.dom('[data-test-automation-milestones-lead]').doesNotExist();
  });

  test('before any run, the section lists the milestones the script declares, each not started', async function (assert) {
    view.answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
    await openIsolated(PLANNED);
    await waitFor(
      '[data-test-automation-milestones] [data-test-milestone-state]',
      {
        timeout: 10000,
      },
    );
    assert
      .dom('[data-test-automation-milestones-lead]')
      .hasText(
        'The milestones the script plans to reach, in order. Each run reports how far the script got.',
      );
    let steps = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ];
    assert.deepEqual(
      steps.map((step) => step.getAttribute('data-test-milestone-state')),
      ['not-started', 'not-started', 'not-started'],
    );
    let milestones = text('[data-test-automation-milestones]') ?? '';
    for (let name of ['Fetch open issues', 'Group by label', 'Write digest']) {
      assert.true(milestones.includes(name), `lists "${name}"`);
    }
  });

  test("a viewer who isn't a direct writer still sees the milestones the script declares", async function (assert) {
    await openIsolated(PLANNED);
    await waitFor('[data-test-automation-who-pays]', { timeout: 10000 });
    await waitFor(
      '[data-test-automation-milestones] [data-test-milestone-state]',
      {
        timeout: 10000,
      },
    );
    assert
      .dom('[data-test-automation-milestones]')
      .includesText('Group by label');
  });

  test('a last run that reported no milestones says so', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: {
          runId: 'run-4',
          state: 'complete',
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: '2030-01-01T09:00:00.000Z',
          plan: [],
          milestones: [],
          ahead: [],
          failedIn: null,
          dropped: 0,
        },
      },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones]')
      .includesText(
        'The last run reported no milestones. A script reports milestones with realm.progress.plan and realm.progress.milestone.',
      );
  });

  test("a viewer who isn't a direct writer is told who sees the milestones", async function (assert) {
    await openIsolated();
    await waitFor('[data-test-automation-who-pays]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-milestones]')
      .includesText(
        'A realm administrator sees the milestones of the last run here.',
      );
  });

  test('a payer who shares no workspace with the viewer is not named', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, payer: null, viewerIsPayer: false },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-status]')
      .includesText('Payer A person who shares no workspace with you');
  });

  test("an automation whose runs keep failing shows the streak's last error, as stored, until a run completes", async function (assert) {
    let failing = {
      ...ACTIVE,
      lastResult: 'error',
      failuresInARow: 3,
      lastFailure: {
        runId: 'run-3',
        reason: 'script-error',
        message: 'line 3: Error: upstream said no...',
        finishedAt: '2030-01-01T09:00:00.000Z',
      },
    };
    view.answer = { status: 200, attributes: failing };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-status]')
      .includesText('Last error line 3: Error: upstream said no...');

    view.answer = {
      status: 200,
      attributes: {
        ...failing,
        lastFailure: { ...failing.lastFailure, message: null },
      },
    };
    await openFormat('embedded');
    await openIsolated();
    await waitUntil(() =>
      text('[data-test-automation-status]')?.includes(
        'Last error script-error',
      ),
    );
    assert
      .dom('[data-test-automation-status]')
      .includesText(
        'Last error script-error',
        'a failure with no message shows its code',
      );

    view.answer = { status: 200, attributes: ACTIVE };
    await openFormat('embedded');
    await openIsolated();
    await waitUntil(() =>
      text('[data-test-automation-status]')?.includes('Last run: Completed'),
    );
    assert
      .dom('[data-test-automation-status]')
      .doesNotIncludeText('Last error', 'no streak, no last error');
  });

  test('an automation paused for an invalid declaration lists each problem where the problem is on the card', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        state: 'paused',
        pauseReason: 'invalid-declaration',
        pauseProblems: [
          {
            code: 'cron-too-frequent',
            path: 'triggers.1.expression',
            message:
              '"58,1 0,23 * * *" can fire twice 3 minutes apart, and Boxel runs an automation\'s cron trigger at most once every 5 minutes',
          },
          {
            code: 'missing-cap',
            path: 'caps.writes',
            message: 'Set the "Saves" limit',
          },
        ],
      },
    };
    await openIsolated();
    await waitFor('[data-test-automation-pause-problems]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-state-sentence]')
      .hasText(
        'Boxel paused the automation because the automation’s settings have problems. Boxel will resume the automation once a realm administrator fixes each problem below.',
      );
    assert
      .dom('[data-test-automation-pause-problem="Trigger “hourly”"]')
      .includesText('can fire twice 3 minutes apart');
    assert
      .dom('[data-test-automation-pause-problem="Limits"]')
      .includesText('Set the "Saves" limit');

    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    await openFormat('embedded');
    await openIsolated();
    await waitUntil(
      () =>
        text('[data-test-automation-state-sentence]')?.includes(
          'A realm administrator paused',
        ),
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-automation-pause-problems]')
      .doesNotExist('another pause reason lists no problems');
  });

  test('a paused, waiting and done automation each read with that state', async function (assert) {
    let cases: [Record<string, unknown>, string, string][] = [
      [
        { state: 'paused', pauseReason: 'requested' },
        'Paused',
        'A realm administrator paused the automation, so Boxel runs nothing until a realm administrator resumes the automation.',
      ],
      [
        { state: 'paused', pauseReason: 'caps-raised' },
        'Paused',
        'Someone raised a limit above what the payer agreed to pay for, so Boxel paused the automation. Boxel runs nothing until a realm administrator resumes the automation and agrees to the new limits.',
      ],
      [
        { state: 'paused', pauseReason: 'webhook-changed' },
        'Paused',
        'A realm administrator pointed a trigger at an incoming webhook the payer didn’t agree to, so Boxel paused the automation. Boxel runs nothing until a realm administrator resumes the automation and agrees to the new webhook.',
      ],
      [
        { state: 'paused', pauseReason: 'webhook-owner-lost-access' },
        'Paused',
        'The person who made a trigger’s incoming webhook is no longer a realm administrator, so Boxel paused the automation. Boxel runs nothing until a realm administrator does one of these two things and then resumes the automation:',
      ],
      [
        { state: 'paused', pauseReason: 'payer-lost-access' },
        'Paused',
        'The payer’s account can no longer pay for runs, so Boxel paused the automation. Boxel runs nothing until a realm administrator resumes the automation and becomes the new payer.',
      ],
      [
        {
          state: 'paused',
          pauseReason: 'realm-access-lost',
          pauseProblems: [
            {
              code: 'realm-not-administered',
              path: 'realms.0.realm',
              realm: 'http://localhost:4202/test/calendar/',
              message: 'not administered',
            },
          ],
        },
        'Paused',
        'The payer is no longer a realm administrator of http://localhost:4202/test/calendar/, so Boxel paused the automation. A realm administrator of http://localhost:4202/test/calendar/ can make the payer a realm administrator again, or someone who edits the automation can remove http://localhost:4202/test/calendar/ from the automation. Then someone who administers this workspace and each workspace the automation reads or writes can resume the automation.',
      ],
      [
        {
          state: 'paused',
          pauseReason: 'read-realm-archived',
          pauseProblems: [
            {
              code: 'archived-realm',
              path: 'realms',
              realm: 'http://localhost:4202/test/calendar/',
              message: 'archived',
            },
          ],
        },
        'Paused',
        'Someone archived http://localhost:4202/test/calendar/, which the automation reads or writes, so Boxel paused the automation. A realm administrator of http://localhost:4202/test/calendar/ can restore http://localhost:4202/test/calendar/, or someone who edits the automation can remove http://localhost:4202/test/calendar/ from the automation. Then someone who administers this workspace and each workspace the automation reads or writes can resume the automation.',
      ],
      [
        {
          state: 'paused',
          pauseReason: 'read-realm-deleted',
          pauseProblems: [
            {
              code: 'unknown-realm',
              path: 'realms',
              realm: 'http://localhost:4202/test/calendar/',
              message: 'deleted',
            },
          ],
        },
        'Paused',
        'Someone deleted http://localhost:4202/test/calendar/, which the automation reads or writes, so Boxel paused the automation. Someone who edits the automation can remove http://localhost:4202/test/calendar/ from the automation. Then someone who administers this workspace and each workspace the automation reads or writes can resume the automation.',
      ],
      [
        {
          state: 'paused',
          pauseReason: 'repeated-failures',
          lastResult: 'error',
          failuresInARow: 5,
          lastFailure: {
            runId: 'run-5',
            reason: 'script-error',
            message: 'line 3: Error: upstream said no',
            finishedAt: '2030-01-01T09:00:00.000Z',
          },
        },
        'Paused',
        'Boxel paused the automation after 5 runs in a row failed. Boxel runs nothing until a realm administrator fixes what the runs fail on and resumes the automation.',
      ],
      [
        {
          state: 'paused',
          pauseReason: 'repeated-failures',
          lastResult: 'error',
          failuresInARow: 0,
          lastFailure: null,
        },
        'Paused',
        'Boxel paused the automation after several runs in a row failed. Boxel runs nothing until a realm administrator fixes what the runs fail on and resumes the automation.',
      ],
      [
        { state: 'paused', pauseReason: 'too-many-files' },
        'Paused',
        'Boxel paused the automation because the automation’s runs created too many files. An automation can keep up to 10,000 files in one folder, and 25,000 files in all. A realm administrator can resume the automation after deleting enough of the files the automation created to bring the automation under both limits. Changing the automation so that the automation creates fewer files keeps the automation from pausing again.',
      ],
      [
        { state: 'waiting-for-credits', pauseReason: null },
        'Waiting for credits',
        'A run didn’t start because the payer’s available credits were below one run’s minimum balance. Available credits are the payer’s balance less what the payer’s automation runs in flight, unsettled batched AI and uncharged file traffic hold. Boxel checks them again each minute, and the automation runs again once they cover a run.',
      ],
      [
        {
          state: 'done',
          pauseReason: null,
          nextRun: null,
          triggers: ACTIVE.triggers.map((t) => ({
            ...t,
            runsLeft: t.runsLeft === undefined ? undefined : 0,
            nextRun: undefined,
            spent: t.label !== 'push' && t.label !== 'hourly',
          })),
        },
        'Done',
        'The automation has no runs left on any trigger, so Boxel runs nothing more. Boxel runs the automation again when a realm administrator adds a trigger.',
      ],
    ];
    for (let [change, label, sentence] of cases) {
      view.answer = { status: 200, attributes: { ...ACTIVE, ...change } };
      // A view asks once when it mounts, so each state gets a fresh view.
      await openFormat('embedded');
      await openIsolated();
      await waitUntil(
        () =>
          text('[data-test-automation-state-sentence]')?.trim() === sentence,
        { timeout: 10000, timeoutMessage: `${label} never read "${sentence}"` },
      );
      assert.dom(`[data-test-automation-state="${label}"]`).exists();
      if (label === 'Paused') {
        assert
          .dom('[data-test-automation-status]')
          .includesText('Next run None while paused');
        assert
          .dom('[data-test-automation-trigger-progress="hourly"]')
          .doesNotIncludeText('Next run', 'a paused trigger has no next run');
      }
      assert
        .dom('[data-test-automation-state-sentence]')
        .hasText(sentence, `${label}: ${String(change.pauseReason)}`);
      if (change.pauseReason === 'webhook-owner-lost-access') {
        assert
          .dom('[data-test-automation-state-steps] li')
          .exists({ count: 2 }, 'the two ways to fix the pause are listed');
        assert
          .dom('[data-test-automation-state-steps] li:nth-child(1)')
          .hasText(
            'Edit the automation, and in the trigger’s Webhook field pick one of this workspace’s webhooks, or',
          );
        assert
          .dom('[data-test-automation-state-steps] li:nth-child(2)')
          .hasText(
            'Make the person who made the webhook a realm administrator again.',
          );
      } else {
        assert
          .dom('[data-test-automation-state-steps]')
          .doesNotExist(
            `${label}: ${String(change.pauseReason)} lists no steps`,
          );
      }
    }
    assert
      .dom('[data-test-automation-trigger-progress="nightly"]')
      .includesText('Runs left None', 'a spent trigger has no runs left');
    assert
      .dom('[data-test-automation-status]')
      .includesText('Next run None', 'a done automation has no next run');
  });

  test('the fitted and embedded views show where the last run failed, from the run', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, lastResult: 'error', lastRun: FAILED_RUN },
    };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="failed"]', {
      timeout: 10000,
    });
    let embedded = text('[data-test-automation-embedded-milestones]') ?? '';
    assert.true(
      embedded.includes('Failed in Group by label'),
      'names the milestone the run failed in',
    );
    assert.true(
      /(^|\D)2 of 4(\D|$)/.test(embedded),
      "counts the run's milestones, the one the plan didn't list included",
    );
    assert.false(
      embedded.includes('Grouped the bug label'),
      "the embedded track's narrow columns leave the milestones' tasks out",
    );
    assert.dom('[data-test-automation-embedded-last="error"]').exists();
    assert.dom('[data-test-automation-embedded-next]').exists();

    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-milestones="failed"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-milestones]')
      .includesText('Failed in Group by label');
    assert
      .dom('[data-test-automation-fitted-milestones]')
      .includesText(
        '2 of 4',
        'the fitted lists name the milestones without their counts, so this is the run count',
      );
    assert
      .dom('[data-test-automation-fitted-focus]')
      .hasText(
        'Failed in Group by label',
        'the two-line sizes lead with the failure, not the schedule',
      );
    assert.dom('[data-test-automation-fitted-last="error"]').exists();
    assert
      .dom('[data-test-automation-fitted-next]')
      .exists('an active automation shows its next run');
    // The sizes with room for two lines a milestone show each milestone's
    // last task beside its time.
    let showsTask = () =>
      [
        ...document.querySelectorAll(
          '[data-test-automation-fitted-milestone-list] [data-milestone-detail]',
        ),
      ].some((detail) => detail.textContent?.includes('Grouped the bug label'));
    await waitUntil(showsTask, {
      timeout: 10000,
      timeoutMessage: "no fitted size showed the milestone's last task",
    });
    assert.true(showsTask(), "a fitted size shows the milestone's last task");
  });

  test('a run waiting for batched AI is the run in progress: Run milestones marks the milestone the run waits in as waiting, and the fitted and embedded views say so beside the deadline', async function (assert) {
    let waiting = {
      status: 200,
      attributes: {
        ...ACTIVE,
        // The last run that ended stays the last run, and the run in
        // progress takes the section's place.
        lastRun: { ...FAILED_RUN, runId: 'run-1' },
        currentRun: {
          runId: 'run-waiting',
          state: 'waiting',
          current: null,
          commitStarted: false,
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: null,
          plan: ['Fetch issues', 'Write the forecast', 'Publish'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
            },
            {
              name: 'Write the forecast',
              planned: true,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: null,
              ms: 90_000,
            },
          ],
          ahead: ['Publish'],
          failedIn: null,
          dropped: 0,
        },
        openBatches: [
          {
            batchId: 'batch_current',
            deadline: '2030-01-01T09:30:00.000Z',
            requestCount: 3,
            held: false,
          },
        ],
        openBatchCount: 1,
      },
    };
    view.answer = waiting;
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones-lead]')
      .hasText(
        'The milestones the script has reported on the run in progress. The run is waiting for batched AI.',
      );
    let states = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ].map((step) => step.getAttribute('data-test-milestone-state'));
    assert.deepEqual(
      states,
      ['reached', 'running', 'not-started'],
      'the run is still in the milestone the run waits in',
    );
    let milestones = text('[data-test-automation-milestones]') ?? '';
    for (let expected of [
      'Write the forecast',
      'Waiting for batched AI',
      'In this milestone for 1 min 30 s',
      'Publish',
    ]) {
      assert.true(milestones.includes(expected), `shows "${expected}"`);
    }
    assert.false(
      milestones.includes('Running'),
      'no milestone of the waiting run reads as running',
    );
    assert.false(
      milestones.includes('Group by label'),
      'the last run’s milestones give way to the run in progress',
    );

    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('Waiting for batched AI in Write the forecast');
    assert
      .dom('[data-test-automation-embedded-waiting-batch]')
      .includesText('Waiting for batched AI, due Jan 1');
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-focus]')
      .hasText('Waiting for batched AI in Write the forecast');
    assert
      .dom('[data-test-automation-fitted-waiting-batch]')
      .includesText('Waiting for batched AI, due Jan 1');

    // A pause holds the waiting run's next pass, so the glance says what
    // holds the run, and no deadline line shows.
    view.answer = {
      status: 200,
      attributes: {
        ...waiting.attributes,
        state: 'paused',
        pauseReason: 'requested',
      },
    };
    await openIsolated();
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="stopped"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText(
        'Held in Write the forecast while the automation is paused',
      );
    assert.dom('[data-test-automation-embedded-waiting-batch]').doesNotExist();

    // A done automation's last run goes on after batched AI, since the tick
    // marks the automation done in the pass that starts that run.
    view.answer = {
      status: 200,
      attributes: { ...waiting.attributes, state: 'done', nextRun: null },
    };
    await openIsolated();
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-focus]')
      .hasText('Waiting for batched AI in Write the forecast');
    assert
      .dom('[data-test-automation-fitted-waiting-batch]')
      .includesText('Waiting for batched AI, due Jan 1');
  });

  test('a run whose next pass is queued after batched AI is the run in progress: Run milestones marks the milestone the run waited in as resuming, and the fitted and embedded views say the run resumes, with no batch line', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        lastRun: { ...FAILED_RUN, runId: 'run-1' },
        currentRun: {
          runId: 'run-resuming',
          state: 'pending',
          current: null,
          commitStarted: false,
          startedAt: '2030-01-01T08:59:00.000Z',
          finishedAt: null,
          plan: ['Fetch issues', 'Write the forecast', 'Publish'],
          milestones: [
            {
              name: 'Fetch issues',
              planned: true,
              startedAt: '2030-01-01T08:59:00.000Z',
              endedAt: '2030-01-01T08:59:04.000Z',
              ms: 4_000,
            },
            {
              name: 'Write the forecast',
              planned: true,
              startedAt: '2030-01-01T08:59:04.000Z',
              endedAt: null,
              ms: 90_000,
            },
          ],
          ahead: ['Publish'],
          failedIn: null,
          dropped: 0,
        },
        // The run's batch stays open until the queued pass reads the
        // batch's results, so the deadline is still ahead.
        openBatches: [
          {
            batchId: 'batch_current',
            deadline: '2030-01-01T09:30:00.000Z',
            requestCount: 3,
            held: false,
          },
        ],
        openBatchCount: 1,
      },
    };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-milestones-lead]')
      .hasText(
        'The milestones the script has reported on the run in progress. The run picks up where it left off once a Boxel worker is free.',
      );
    let states = [
      ...document.querySelectorAll(
        '[data-test-automation-milestones] [data-test-milestone-state]',
      ),
    ].map((step) => step.getAttribute('data-test-milestone-state'));
    assert.deepEqual(
      states,
      ['reached', 'running', 'not-started'],
      'the run is still in the milestone the run waited in',
    );
    let milestones = text('[data-test-automation-milestones]') ?? '';
    for (let expected of [
      'Write the forecast',
      'Resuming',
      'In this milestone for 1 min 30 s',
      'Publish',
    ]) {
      assert.true(milestones.includes(expected), `shows "${expected}"`);
    }
    assert.false(
      milestones.includes('Group by label'),
      'the last run’s milestones give way to the run in progress',
    );

    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('Resuming in Write the forecast');
    assert
      .dom('[data-test-automation-embedded-waiting-batch]')
      .doesNotExist('the run waits on no batch, though its deadline is ahead');
    assert.dom('[data-test-automation-embedded-next]').exists();
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-focus]')
      .hasText('Resuming in Write the forecast');
    assert.dom('[data-test-automation-fitted-waiting-batch]').doesNotExist();
    assert.dom('[data-test-automation-fitted-next]').exists();
  });

  test('the fitted and embedded views show the milestone a run is in', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        currentRun: {
          ...FAILED_RUN,
          runId: 'run-2',
          state: 'running',
          current: 'Group by label',
          finishedAt: null,
          // The milestone the run is in hasn't ended.
          milestones: FAILED_RUN.milestones.map((milestone, index) =>
            index === FAILED_RUN.milestones.length - 1
              ? { ...milestone, endedAt: null }
              : milestone,
          ),
          failedIn: null,
        },
      },
    };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('Running Group by label');
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-focus]')
      .hasText('Running Group by label');
  });

  test('a run that has reached no milestone yet reads as running', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        currentRun: {
          ...FAILED_RUN,
          runId: 'run-3',
          state: 'running',
          current: null,
          finishedAt: null,
          milestones: [],
          ahead: FAILED_RUN.plan,
          failedIn: null,
        },
      },
    };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-milestones="running"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('Running, before the first milestone');
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('0 of 3');
  });

  test('before any run, the fitted and embedded views count the milestones the script declares', async function (assert) {
    view.answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
    await openFormat('embedded', PLANNED);
    await waitFor('[data-test-automation-embedded-milestones="planned"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-milestones]')
      .includesText('3 milestones planned');
    await openFormat('fitted', PLANNED);
    await waitFor('[data-test-automation-fitted-milestones="planned"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-milestones]')
      .includesText('0 of 3');
  });

  test("a viewer who isn't a direct writer sees the declared milestones but no runs in the fitted and embedded views", async function (assert) {
    await openFormat('embedded', PLANNED);
    await waitFor('[data-test-automation-embedded-milestones="planned"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-embedded-next]').doesNotExist();
    assert.dom('[data-test-automation-embedded-last]').doesNotExist();
    await openFormat('fitted', PLANNED);
    await waitFor('[data-test-automation-fitted-milestones="planned"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-fitted-state]').doesNotExist();
    assert.dom('[data-test-automation-fitted-next]').doesNotExist();
    assert.dom('[data-test-automation-fitted-last]').doesNotExist();
  });

  test('the fitted and embedded views say the automation waits for batched AI until the earliest deadline', async function (assert) {
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        openBatches: [
          {
            batchId: 'batch_soon',
            deadline: '2030-01-01T09:30:00.000Z',
            requestCount: 3,
            held: false,
          },
        ],
        openBatchCount: 1,
      },
    };
    let deadline = '2030-01-01T09:30:00.000Z';
    let viewerDue = `Waiting for batched AI, due ${onViewerClock(deadline, {
      UTC: 'Jan 1, 9:30 AM',
      'America/New_York': 'Jan 1, 4:30 AM',
    })} your time`;
    let chicagoZone = zoneTime(deadline, 'America/Chicago', 'Chicago', {
      UTC: '(3:30 AM Chicago time)',
      'America/New_York': '(3:30 AM Chicago time)',
    });
    let chicagoDue = chicagoZone ? ` ${chicagoZone}` : '';
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-waiting-batch]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-waiting-batch]')
      .hasText(
        `${viewerDue}${chicagoDue}`,
        "the deadline reads on the viewer's clock, the automation's own clock beside it",
      );
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-waiting-batch]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-waiting-batch]')
      .includesText(viewerDue);
    assert
      .dom('[data-test-automation-fitted-next]')
      .doesNotExist('the wait for batched AI takes the next run’s place');
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        openBatches: [
          {
            batchId: 'batch_due',
            deadline: '2020-01-01T09:30:00.000Z',
            requestCount: 3,
            held: false,
          },
        ],
        openBatchCount: 1,
      },
    };
    await openFormat('fitted');
    await waitUntil(
      () =>
        text('[data-test-automation-fitted-waiting-batch]')?.includes(
          'Waiting for the run to go on',
        ),
      { timeout: 10000, timeoutMessage: 'the past deadline never showed' },
    );
    assert
      .dom('[data-test-automation-fitted-waiting-batch]')
      .hasText(
        'Waiting for the run to go on after batched AI',
        'a deadline already past says the run is about to go on, not when the batch was due',
      );
  });

  test("the schedule reads in the trigger's zone, named; the fitted and embedded next run read on the viewer's clock with the trigger's time beside it, and the header's in the trigger's zone with the viewer's time beside it", async function (assert) {
    let nextRun = '2030-01-02T14:30:00.000Z';
    let lastRun = '2030-01-01T14:31:00.000Z';
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        nextRun,
        lastFinishedAt: lastRun,
        triggers: [{ label: 'morning', runs: 4, nextRun, spent: false }],
      },
    };
    let viewerNext = `Next run ${onViewerClock(nextRun, {
      UTC: 'Jan 2, 2:30 PM',
      'America/New_York': 'Jan 2, 9:30 AM',
    })} your time`;
    let denverNext = zoneTime(nextRun, 'America/Denver', 'Denver', {
      UTC: '(7:30 AM Denver time)',
      'America/New_York': '(7:30 AM Denver time)',
    });
    let nextAside = yourTime(
      nextRun,
      { UTC: '(2:30 PM your time)', 'America/New_York': '(9:30 AM your time)' },
      false,
    );
    let lastAside = yourTime(
      lastRun,
      { UTC: '(2:31 PM your time)', 'America/New_York': '(9:31 AM your time)' },
      false,
    );

    await openFormat('embedded', DENVER);
    await waitFor('[data-test-automation-embedded-next]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-embedded-trigger]')
      .includesText(
        'Every day at 7:30 AM Denver time',
        "the schedule names the trigger's zone",
      );
    assert
      .dom('[data-test-automation-embedded-next]')
      .includesText(viewerNext, "the next run reads on the viewer's clock");
    if (denverNext) {
      assert
        .dom('[data-test-automation-embedded-next-zone]')
        .hasText(denverNext, "the trigger's own clock follows, named");
    } else {
      assert.dom('[data-test-automation-embedded-next-zone]').doesNotExist();
    }

    await openFormat('fitted', DENVER);
    await waitFor('[data-test-automation-fitted-next]', { timeout: 10000 });
    let size = (width: number, height: number) =>
      `.item-sizer[style="width: ${width}px; height: ${height}px"]`;
    let tight = size(250, 275);
    let roomy = size(400, 275);
    let strip = size(720, 105);
    assert
      .dom(`${tight} [data-test-automation-fitted-when]`)
      .includesText('Every day at 7:30 AM');
    assert
      .dom(
        `${tight} [data-test-automation-fitted-when] [data-test-automation-zone="short"]`,
      )
      .isVisible('a tight size names the zone by abbreviation');
    assert
      .dom(
        `${tight} [data-test-automation-fitted-when] [data-test-automation-zone="long"]`,
      )
      .isNotVisible('a tight size leaves out the zone by city');
    assert
      .dom(`${tight} [data-test-automation-fitted-next]`)
      .includesText(
        viewerNext,
        "a tight size keeps the next run on the viewer's clock",
      );
    assert
      .dom(`${tight} [data-test-automation-fitted-next-zone]`)
      .isNotVisible("a tight size leaves out the trigger's own time");
    assert
      .dom(
        `${roomy} [data-test-automation-fitted-when] [data-test-automation-zone="long"]`,
      )
      .isVisible('a roomy size names the zone by city')
      .hasText('Denver time');
    assert
      .dom(
        `${roomy} [data-test-automation-fitted-when] [data-test-automation-zone="short"]`,
      )
      .isNotVisible();
    assert
      .dom(`${roomy} [data-test-automation-fitted-next]`)
      .includesText(viewerNext);
    if (denverNext) {
      assert
        .dom(`${roomy} [data-test-automation-fitted-next-zone]`)
        .isVisible("a roomy size has room for the trigger's own time")
        .hasText(denverNext);
      assert
        .dom(`${strip} [data-test-automation-fitted-next-zone]`)
        .isNotVisible("the wide strip's narrow column leaves it out");
    }

    await openIsolated(DENVER);
    await waitForStatus();
    let status = text('[data-test-automation-status]') ?? '';
    assert.true(
      status.includes('Next run Jan 2, 2030, 7:30 AM MST'),
      `the header's next run reads in the trigger's zone: ${status}`,
    );
    assert.true(
      status.includes('Last run: Completed Jan 1, 2030, 7:31 AM MST'),
      `the header's last run reads in the same zone: ${status}`,
    );
    // Denver's offset holds all January, so a viewer whose clock reads the
    // next run as Denver does reads the last run alike too.
    if (denverNext) {
      assert.deepEqual(
        [
          ...document.querySelectorAll(
            '[data-test-automation-status] [data-test-automation-status-local]',
          ),
        ].map((el) => el.textContent?.trim()),
        [nextAside, lastAside],
        "the viewer's own clock follows the next and the last run",
      );
    }
  });

  test("the next run names the zone of the trigger that fires it, and the header's last run reads in the viewer's zone when the triggers' zones differ", async function (assert) {
    let denverNext = '2030-01-02T14:30:00.000Z';
    let tokyoNext = '2030-01-02T22:00:00.000Z';
    let lastRun = '2030-01-01T14:31:00.000Z';
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        nextRun: denverNext,
        lastFinishedAt: lastRun,
        triggers: [
          { label: 'morning', runs: 4, nextRun: denverNext, spent: false },
          { label: 'evening', runs: 4, nextRun: tokyoNext, spent: false },
        ],
      },
    };

    await openFormat('embedded', TWO_ZONES);
    await waitFor('[data-test-automation-embedded-next]', { timeout: 10000 });
    assert.deepEqual(
      [
        ...document.querySelectorAll('[data-test-automation-embedded-trigger]'),
      ].map((el) => el.textContent?.replace(/\s+/g, ' ').trim()),
      ['Every day at 7:30 AM Denver time', 'Every day at 7:00 AM Tokyo time'],
      "each schedule names its own trigger's zone",
    );
    assert.dom('[data-test-automation-embedded-next]').includesText(
      `Next run ${onViewerClock(denverNext, {
        UTC: 'Jan 2, 2:30 PM',
        'America/New_York': 'Jan 2, 9:30 AM',
      })} your time`,
      "the next run reads on the viewer's clock",
    );
    let denverZone = zoneTime(denverNext, 'America/Denver', 'Denver', {
      UTC: '(7:30 AM Denver time)',
      'America/New_York': '(7:30 AM Denver time)',
    });
    if (denverZone) {
      assert
        .dom('[data-test-automation-embedded-next-zone]')
        .hasText(
          denverZone,
          "the next run names the zone of the trigger that fires it, Denver's",
        );
    }

    await openIsolated(TWO_ZONES);
    await waitForStatus();
    let status = text('[data-test-automation-status]') ?? '';
    assert.true(
      status.includes('Next run Jan 2, 2030, 7:30 AM MST'),
      `the header's next run reads in Denver's zone: ${status}`,
    );
    let viewerLastRun =
      {
        UTC: 'Jan 1, 2030, 2:31 PM UTC',
        'America/New_York': 'Jan 1, 2030, 9:31 AM EST',
      }[VIEWER_ZONE] ??
      new Intl.DateTimeFormat('en-US', {
        timeZone: VIEWER_ZONE,
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }).format(new Date(lastRun));
    assert.true(
      status.includes(`Last run: Completed ${viewerLastRun}`),
      `the header's last run reads in the viewer's zone, with no zone shared: ${status}`,
    );
    assert
      .dom('[data-test-automation-trigger-progress="evening"]')
      .includesText(
        'Next run Jan 3, 2030, 7:00 AM GMT+9',
        "Tokyo's schedule reads its next run in Tokyo",
      );
    assert
      .dom(
        '[data-test-automation-trigger-progress="evening"] [data-test-automation-status-local]',
      )
      .hasText(
        yourTime(
          tokyoNext,
          {
            UTC: '(Jan 2, 10:00 PM your time)',
            'America/New_York': '(Jan 2, 5:00 PM your time)',
          },
          true,
        ),
        "the viewer's own time names the day when the viewer's day differs",
      );

    // Tokyo's schedule, listed second, fires first: the bracket names
    // Tokyo, with Tokyo's day when Tokyo's day differs from the viewer's.
    let denverLater = '2030-01-03T14:30:00.000Z';
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        nextRun: tokyoNext,
        lastFinishedAt: lastRun,
        triggers: [
          { label: 'morning', runs: 4, nextRun: denverLater, spent: false },
          { label: 'evening', runs: 4, nextRun: tokyoNext, spent: false },
        ],
      },
    };
    let tokyoZone = zoneTime(tokyoNext, 'Asia/Tokyo', 'Tokyo', {
      UTC: '(Jan 3, 7:00 AM Tokyo time)',
      'America/New_York': '(Jan 3, 7:00 AM Tokyo time)',
    });
    await openIsolated(TWO_ZONES);
    await openFormat('embedded', TWO_ZONES);
    await waitUntil(
      () =>
        text('[data-test-automation-embedded-next]')?.includes(
          `${onViewerClock(tokyoNext, {
            UTC: 'Jan 2, 10:00 PM',
            'America/New_York': 'Jan 2, 5:00 PM',
          })} your time`,
        ),
      { timeout: 10000, timeoutMessage: "Tokyo's next run never showed" },
    );
    if (tokyoZone) {
      assert
        .dom('[data-test-automation-embedded-next-zone]')
        .hasText(
          tokyoZone,
          "the bracket names the zone of the trigger that fires next, not the first trigger's",
        );
    }
  });

  test("a schedule in the viewer's own zone shows one time", async function (assert) {
    let nextRun = '2030-01-02T14:30:00.000Z';
    view.answer = {
      status: 200,
      attributes: {
        ...ACTIVE,
        nextRun,
        lastFinishedAt: '2030-01-01T14:31:00.000Z',
        triggers: [{ label: 'morning', runs: 4, nextRun, spent: false }],
      },
    };

    let viewerNext = `Next run ${onViewerClock(nextRun, {
      UTC: 'Jan 2, 2:30 PM',
      'America/New_York': 'Jan 2, 9:30 AM',
    })} your time`;
    await openFormat('embedded', AT_HOME);
    await waitFor('[data-test-automation-embedded-next]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-embedded-next]')
      .hasText(viewerNext, "the viewer's clock alone, with no second time");

    await openFormat('fitted', AT_HOME);
    await waitFor('[data-test-automation-fitted-next]', { timeout: 10000 });
    assert.dom('[data-test-automation-fitted-next]').hasText(viewerNext);
    assert.dom('[data-test-automation-fitted-next-zone]').doesNotExist();

    await openIsolated(AT_HOME);
    await waitForStatus();
    assert.dom('[data-test-automation-status-local]').doesNotExist();
  });

  (LOOKALIKE_ZONE ? test : skip)(
    "a schedule in a zone whose clock reads the viewer's time shows one time",
    async function (assert) {
      let nextRun = '2030-01-02T14:30:00.000Z';
      view.answer = {
        status: 200,
        attributes: {
          ...ACTIVE,
          nextRun,
          lastFinishedAt: '2030-01-01T14:31:00.000Z',
          triggers: [{ label: 'morning', runs: 4, nextRun, spent: false }],
        },
      };

      let viewerNext = `Next run ${onViewerClock(nextRun, {
        UTC: 'Jan 2, 2:30 PM',
        'America/New_York': 'Jan 2, 9:30 AM',
      })} your time`;
      await openFormat('embedded', LOOKALIKE);
      await waitFor('[data-test-automation-embedded-next]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-embedded-next]')
        .hasText(
          viewerNext,
          'a zone with another name that reads the same time adds no second time',
        );
      assert.dom('[data-test-automation-embedded-next-zone]').doesNotExist();

      await openFormat('fitted', LOOKALIKE);
      await waitFor('[data-test-automation-fitted-next]', { timeout: 10000 });
      assert.dom('[data-test-automation-fitted-next]').hasText(viewerNext);
      assert.dom('[data-test-automation-fitted-next-zone]').doesNotExist();
    },
  );

  test('a paused automation shows no next run in the fitted and embedded views', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-state="Paused"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-embedded-next]').doesNotExist();
    assert.dom('[data-test-automation-embedded-last="complete"]').exists();
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-state="Paused"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-fitted-next]').doesNotExist();
    assert
      .dom('[data-test-automation-fitted-paused]')
      .hasText(
        'Paused by a realm administrator',
        'the fitted view says why Boxel paused the automation',
      );
  });

  test('a direct writer gets a way into the Automations console from the isolated, embedded and fitted views', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitForStatus();
    assert
      .dom(
        '[data-test-automation] header [data-test-automation-show-in-console]',
      )
      .hasText('Show in Automations', 'the isolated header offers the action');

    await openFormat('embedded');
    await waitFor(
      '[data-test-automation-embedded] [data-test-automation-show-in-console]',
      { timeout: 10000 },
    );
    assert
      .dom(
        '[data-test-automation-embedded] [data-test-automation-show-in-console]',
      )
      .hasText('Show in Automations');

    await openFormat('fitted');
    await waitFor(
      '[data-test-automation-fitted] [data-test-automation-show-in-console]',
      { timeout: 10000 },
    );
    assert
      .dom(
        '[data-test-automation-fitted] [data-test-automation-show-in-console]',
      )
      .hasAria(
        'label',
        'Show in Automations',
        'the fitted view offers the action as a labelled icon button',
      );
  });

  test("a viewer who isn't a direct writer gets no way into the Automations console", async function (assert) {
    await openIsolated();
    await waitUntil(() => view.asked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();

    await openFormat('embedded');
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();

    await openFormat('fitted');
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();
  });
});
