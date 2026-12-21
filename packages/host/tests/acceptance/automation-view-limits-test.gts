import { waitFor, waitUntil } from '@ember/test-helpers';

import { module, test } from 'qunit';

import { testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import { testRealmURL } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  automationJSON,
  ACTIVE,
  openFormat,
  FAILED_RUN,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | automation view | limits', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  // The card's caps allow 1 save and 60 seconds a run, 5 credits a day and
  // 10 a month. The first run saved once and ran 50 seconds: at the save
  // limit, and near the time limit. The next run stayed well within both.
  // Today's and this month's spend stay at and near their caps throughout,
  // since they add up every run.
  // A run that completed every milestone the script planned.
  const COMPLETE_RUN = {
    ...FAILED_RUN,
    state: 'complete',
    milestones: [
      ...FAILED_RUN.milestones.filter((milestone) => milestone.planned),
      {
        name: 'Write digest',
        planned: true,
        startedAt: '2030-01-01T08:59:55.000Z',
        endedAt: '2030-01-01T09:00:00.000Z',
        ms: 5_000,
      },
    ],
    ahead: [],
    failedIn: null,
  };
  const OVER = {
    ...ACTIVE,
    lastRun: { ...COMPLETE_RUN, runId: 'run-1' },
    lastRunUsage: {
      callApiCalls: 0,
      responseBytes: 0,
      resolveCalls: 0,
      aiCredits: 0,
      writes: 1,
      seconds: 50,
    },
    dailyCredits: 5,
    spentToday: 5,
    monthlyCredits: 10,
    spentThisMonth: 9,
  };
  const WITHIN = {
    ...OVER,
    lastRun: { ...OVER.lastRun, runId: 'run-2' },
    lastRunUsage: { ...OVER.lastRunUsage, writes: 0, seconds: 10 },
  };

  // A run ending changes the automation's row and not its card, so the
  // realm tells its direct writers with a `job` event.
  function simulateRunEnded() {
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
  }

  test('the embedded view shows the limits the last run reached or came near, and none once a later run stays within its limits', async function (assert) {
    view.answer = { status: 200, attributes: OVER };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-limit]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-limit]')
      .hasAttribute(
        'data-test-automation-embedded-limit',
        'danger',
        'a limit the last run reached shows as the alert',
      )
      .hasText(
        'Last run: Saves at limit +1',
        'the chip names the run, the limit reached first, and counts the one the run came near',
      )
      .hasAttribute(
        'title',
        'Saves: 1 of 1 last run. Run time: 50 s of 1 min last run',
        'the tooltip names every limit the chip counts',
      );

    view.answer = { status: 200, attributes: WITHIN };
    simulateRunEnded();
    await waitUntil(
      () => !document.querySelector('[data-test-automation-embedded-limit]'),
      {
        timeout: 10000,
        timeoutMessage: 'the limit chip stayed after a run within limits',
      },
    );
    assert
      .dom('[data-test-automation-embedded-limit]')
      .doesNotExist(
        'a last run within its limits shows no limit warning or alert, however near the day’s and month’s spend are to their caps',
      );
    assert
      .dom('[data-test-automation-embedded-state="On"]')
      .exists('the view still has the automation’s status');
  });

  test('the fitted view shows the limits the last run reached or came near, and none once a later run stays within its limits', async function (assert) {
    view.answer = { status: 200, attributes: OVER };
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-limit]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-limit="danger"]')
      .exists('a limit the last run reached shows as the alert');
    assert
      .dom('[data-test-automation-fitted-limit="danger"]')
      .hasText('Saves at limit +1')
      .hasAttribute(
        'title',
        'Saves: 1 of 1 last run. Run time: 50 s of 1 min last run',
        'the tooltip names every limit the chip counts',
      );
    let items = () => [
      ...new Set(
        [
          ...document.querySelectorAll(
            '[data-test-automation-fitted-limit-item]',
          ),
        ].map(
          (item) =>
            `${item.getAttribute('data-test-automation-fitted-limit-item')}: ${item.getAttribute('data-reached')}`,
        ),
      ),
    ];
    await waitUntil(() => items().length > 0, {
      timeout: 10000,
      timeoutMessage: 'no fitted size listed the limits',
    });
    assert.deepEqual(
      items(),
      ['Saves: true', 'Run time: false'],
      'the sizes with room list only the last run’s limits: the one reached, then the one it came near',
    );

    view.answer = { status: 200, attributes: WITHIN };
    simulateRunEnded();
    await waitUntil(
      () => !document.querySelector('[data-test-automation-fitted-limit]'),
      {
        timeout: 10000,
        timeoutMessage: 'the limit chip stayed after a run within limits',
      },
    );
    assert
      .dom('[data-test-automation-fitted-limit]')
      .doesNotExist(
        'a last run within its limits shows no limit warning or alert',
      );
    assert
      .dom('[data-test-automation-fitted-limit-item]')
      .doesNotExist(
        'nor lists a limit, however near the day’s and month’s spend are to their caps',
      );
    // The month's spend still shows, amber at 9 of 10 credits: the bar
    // reads the month's spend, not the last run.
    assert
      .dom('[data-test-automation-fitted-spending]')
      .hasText('9 of 10 credits', 'the view still has the month’s spend');
    assert.strictEqual(
      document
        .querySelector<HTMLElement>(
          '[data-test-automation-fitted-money] [data-test-pretui-progress]',
        )
        ?.style.getPropertyValue('--pretui-progress-hue'),
      'var(--warning)',
      'the month’s bar stays amber from 80% of the monthly cap',
    );
  });

  // The card's limits, edited after the last run to `writes` saves and
  // `seconds` seconds a run.
  async function editLimits(writes: number, seconds: number) {
    await view.realm.write(
      'automations/nightly.json',
      JSON.stringify({
        ...automationJSON,
        data: {
          ...automationJSON.data,
          attributes: {
            ...automationJSON.data.attributes,
            caps: {
              ...automationJSON.data.attributes.caps,
              writes,
              seconds,
            },
          },
        },
      }),
    );
  }

  test('a limit raised after the last run still shows the limit that run reached', async function (assert) {
    // The run was held to 1 save and 60 seconds; the card then allows 10
    // saves and 10 minutes.
    await editLimits(10, 600);
    view.answer = {
      status: 200,
      attributes: {
        ...OVER,
        lastRunLimits: {
          callApiCalls: 0,
          responseBytes: 0,
          resolveCalls: 0,
          aiCredits: 0,
          writes: 1,
          seconds: 60,
        },
      },
    };
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-limit]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-limit]')
      .hasAttribute(
        'data-test-automation-embedded-limit',
        'danger',
        'the save limit the run reached still shows as the alert',
      )
      .hasText('Last run: Saves at limit +1')
      .hasAttribute(
        'title',
        'Saves: 1 of 1 last run. Run time: 50 s of 1 min last run',
        'the tooltip names the limits the run was held to, not the card’s new ones',
      );
  });

  test('a limit lowered after the last run doesn’t show a run that stayed within its own limits as at the limit', async function (assert) {
    // The run was held to 5 saves and 10 minutes, and saved once in 50
    // seconds; the card then allows 1 save and 60 seconds, which that run
    // would have reached and come near.
    view.answer = {
      status: 200,
      attributes: {
        ...OVER,
        lastRunLimits: {
          callApiCalls: 0,
          responseBytes: 0,
          resolveCalls: 0,
          aiCredits: 0,
          writes: 5,
          seconds: 600,
        },
      },
    };
    await openFormat('fitted');
    await waitFor('[data-test-automation-fitted-spending]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-fitted-limit]')
      .doesNotExist(
        'a run within the limits it was held to shows no limit warning or alert, whatever the card sets now',
      );
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-state="On"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-embedded-limit]')
      .doesNotExist('nor does the embedded view');
  });
});
