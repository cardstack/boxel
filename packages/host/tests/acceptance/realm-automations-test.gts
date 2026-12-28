import {
  click,
  findAll,
  settled,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { rri, testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import ShowCardTool from '@cardstack/host/tools/show-card';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
} from '../helpers';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupMockMatrix } from '../helpers/mock-matrix';
import {
  registerRealmServerRoute,
  unregisterRealmServerRoute,
} from '../helpers/realm-server-mock/routes';
import { setupApplicationTest } from '../helpers/setup';
import { stubWindowOpen } from '../helpers/window-open';

const ME = '@testuser:localhost';
const NIGHTLY = `${testRealmURL}automations/nightly`;
const WEEKLY = `${testRealmURL}automations/weekly`;
// An automation whose card the realm holds, so the section shows the card's
// own fitted view for it.
const DIGEST = `${testRealmURL}automations/digest`;
// A second automation whose card the realm holds.
const REPORT = `${testRealmURL}automations/report`;

const digestJSON = {
  data: {
    type: 'card',
    attributes: {
      cardInfo: { name: 'Issue digest', summary: null },
      triggers: [],
      operations: [],
      caps: {
        callApiCalls: 0,
        responseBytes: 0,
        resolveCalls: 0,
        writes: 1,
        seconds: 60,
        dailyCredits: 5,
        monthlyCredits: 10,
        aiCredits: 0,
      },
      params: [],
      batchedAI: false,
      batchDeadlineMinutes: null,
    },
    meta: {
      adoptsFrom: {
        module: rri('@cardstack/catalog/automation/automation'),
        name: 'Automation',
      },
    },
  },
};

function summary(
  id: string,
  attributes: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'automation-summary',
    id,
    attributes: {
      title: null,
      switchedOn: false,
      state: null,
      pauseReason: null,
      pausedRealms: [],
      triggers: [],
      nextRun: null,
      payer: null,
      viewerIsPayer: false,
      monthlyCredits: null,
      spentThisMonth: 0,
      lastResult: null,
      lastFinishedAt: null,
      currentRun: null,
      lastChangedAt: null,
      notice: null,
      ...attributes,
    },
  };
}

const ACTIVE = summary(NIGHTLY, {
  title: 'Nightly import',
  switchedOn: true,
  state: 'active',
  triggers: [
    {
      label: 'nightly',
      kind: 'cron',
      expression: '30 2 * * *',
      timeZone: 'America/Chicago',
    },
    { label: 'push', kind: 'webhook', webhookPath: 'github-push' },
  ],
  nextRun: '2030-01-01T10:00:00.000Z',
  payer: ME,
  viewerIsPayer: true,
  monthlyCredits: 500,
  spentThisMonth: 42,
  lastResult: 'complete',
  lastFinishedAt: '2030-01-01T09:00:00.000Z',
});

const PAUSED = summary(WEEKLY, {
  title: 'Weekly digest',
  switchedOn: true,
  state: 'paused',
  pauseReason: 'payer-lost-access',
  payer: null,
  monthlyCredits: 80,
});

const automationAt = (i: number) => `${testRealmURL}automations/a${i}`;

// Twelve automations, so the console lists them on two pages. Each one ran an
// hour after the one before it, is due an hour before it, and changed in the
// name order.
function twelveAutomations() {
  return Array.from({ length: 12 }, (_, i) =>
    summary(automationAt(i), {
      title: `Automation ${String(i).padStart(2, '0')}`,
      switchedOn: true,
      state: 'active',
      nextRun: new Date(Date.UTC(2030, 0, 2) - i * 3_600_000).toISOString(),
      lastResult: 'complete',
      lastFinishedAt: new Date(
        Date.UTC(2030, 0, 1) + i * 3_600_000,
      ).toISOString(),
      lastChangedAt: new Date(
        Date.UTC(2029, 0, 1) + ((i * 5) % 12) * 3_600_000,
      ).toISOString(),
    }),
  );
}

// The automations the console lists, in its order.
function listedIds() {
  return [...document.querySelectorAll('[data-test-realm-automation]')].map(
    (el) => el.getAttribute('data-test-realm-automation'),
  );
}

// Picks `value` in the console's Show, from its chips or, when the section is
// too narrow to list every chip, from the menu behind +N.
async function chooseShow(value: string, label: string) {
  let chip = document.querySelector(
    `[data-test-realm-automations-show] input[value="${value}"]`,
  );
  if (chip) {
    await click(chip);
    return;
  }
  await click(
    '[data-test-realm-automations-show] [data-test-pretui-filter-chips-more]',
  );
  let item = findAll('[role="menuitemradio"]').find(
    (el) => el.textContent?.trim() === label,
  );
  if (!item) {
    throw new Error(`no Show option ${label}`);
  }
  await click(item);
}

// Picks `label` in the console's Sort.
async function chooseSort(label: string) {
  await click(
    '[data-test-realm-automations-sort] [data-test-pretui-select-trigger]',
  );
  let option = findAll(
    "[role='listbox'] [data-test-pretui-select-option]",
  ).find((el) => el.textContent?.trim() === label);
  if (!option) {
    throw new Error(`no sort option ${label}`);
  }
  await click(option.closest('[role="option"]') ?? option);
}

type Answer = {
  status: number;
  data?: Record<string, unknown>[];
  directWriter?: boolean;
};

module('Acceptance | realm config | Automations', function (hooks) {
  let answer: Answer;
  let asked: number;
  // Whether the Automation card's status route answers that the viewer is a
  // direct writer.
  let statusForWriter: boolean;
  // What the realm's `_automations-reading` route answers: the automations in
  // other realms whose runs read this one.
  let readers: Record<string, unknown>[];
  let readersStatus: number;

  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: ME,
    activeRealms: [testRealmURL],
  });

  async function setupRealm(permissions: string[]) {
    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      permissions: { [ME]: permissions as any },
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'realm.json': realmConfigCardJSON({ name: 'Research Notes' }),
        'automations/digest.json': digestJSON,
        'automations/report.json': {
          data: {
            ...digestJSON.data,
            attributes: {
              ...digestJSON.data.attributes,
              cardInfo: { name: 'Weekly report', summary: null },
            },
          },
        },
      },
    });
    // The realm's automation list answers from the server's automation rows,
    // which an in-browser test realm doesn't have. Each test says what the
    // route answers.
    answer = { status: 200, directWriter: false };
    readers = [];
    readersStatus = 200;
    asked = 0;
    statusForWriter = false;
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        // The Automation card reads its own status, which an in-browser
        // realm has no row for.
        if (url.pathname.endsWith('/_automation-status')) {
          if (statusForWriter) {
            return new Response(
              JSON.stringify({
                data: {
                  type: 'automation-status',
                  id: url.searchParams.get('automation'),
                  attributes: {
                    switchedOn: false,
                    lastRun: null,
                    currentRun: null,
                  },
                },
                meta: { directWriter: true },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
          return new Response(JSON.stringify({ errors: [] }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.href === `${testRealmURL}_automations-reading`) {
          if (readersStatus !== 200) {
            return new Response(JSON.stringify({ errors: [] }), {
              status: readersStatus,
              headers: { 'content-type': 'application/json' },
            });
          }
          let directWriter = answer.directWriter ?? true;
          return new Response(
            JSON.stringify({
              data: directWriter ? readers : [],
              meta: { directWriter },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (url.href !== `${testRealmURL}_automations`) {
          return null;
        }
        asked++;
        if (answer.status !== 200) {
          return new Response(JSON.stringify({ errors: [] }), {
            status: answer.status,
            headers: { 'content-type': 'application/json' },
          });
        }
        let directWriter = answer.directWriter ?? true;
        return new Response(
          JSON.stringify({
            data: directWriter ? (answer.data ?? []) : [],
            meta: { directWriter },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
      { prepend: true },
    );
  }

  async function visitConfig() {
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}realm`, format: 'isolated' }]],
    });
    await waitFor('[data-test-realm-config-isolated]');
  }

  function sendRealmEvent(content: Record<string, unknown>) {
    mockMatrixUtils.simulateRemoteMessage(
      mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      { ...content, realmURL: testRealmURL },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
  }

  module('a direct writer', function (hooks) {
    hooks.beforeEach(async function () {
      await setupRealm(['read', 'write', 'realm-owner']);
    });

    test('sees each automation with its state and next run', async function (assert) {
      answer = { status: 200, data: [ACTIVE, PAUSED] };
      await visitConfig();
      await waitFor('[data-test-realm-automation]');

      assert
        .dom('[data-test-realm-automations] h2')
        .hasText('Automations', 'the entry is a section of the config');
      assert.deepEqual(
        [...document.querySelectorAll('[data-test-realm-automation]')].map(
          (el) => el.getAttribute('data-test-realm-automation'),
        ),
        [NIGHTLY, WEEKLY],
      );
      let nightly = `[data-test-realm-automation="${NIGHTLY}"]`;
      assert.dom(nightly).containsText('Nightly import');
      assert.dom(`${nightly} [data-test-realm-automation-state="On"]`).exists();
      assert
        .dom(`${nightly} [data-test-realm-automation-next-run]`)
        .hasAttribute('datetime');
      let weekly = `[data-test-realm-automation="${WEEKLY}"]`;
      assert
        .dom(`${weekly} [data-test-realm-automation-state="Paused"]`)
        .exists();
      assert
        .dom(`${weekly} [data-test-realm-automation-glance]`)
        .hasText(
          'Boxel paused the automation because the payer’s account can no longer pay for runs.',
        );
    });

    test('the console filters, sorts and pages the automations', async function (assert) {
      let many = twelveAutomations();
      let failed = summary(`${testRealmURL}automations/failed`, {
        title: 'Failed import',
        switchedOn: true,
        state: 'active',
        lastResult: 'error',
        lastFinishedAt: '2020-01-01T00:00:00.000Z',
      });
      answer = { status: 200, data: [...many, failed, PAUSED] };
      await visitConfig();
      await waitFor('[data-test-realm-automation]');

      let a = automationAt;
      assert
        .dom('[data-test-realm-automations-range]')
        .hasText('1–10 of 14, most recently run first');
      assert.deepEqual(
        listedIds(),
        [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(a),
        'the most recent run leads',
      );
      await click(
        '[data-test-realm-automations-pagination] [aria-label="Page 2"]',
      );
      assert.deepEqual(
        listedIds(),
        [a(1), a(0), `${testRealmURL}automations/failed`, WEEKLY],
        'the automations that never ran go last',
      );

      await chooseShow('failed', 'Failed');
      assert.deepEqual(listedIds(), [`${testRealmURL}automations/failed`]);
      assert
        .dom('[data-test-realm-automations-pagination]')
        .doesNotExist('one page needs no paging');
      await chooseShow('paused', 'Paused');
      assert.deepEqual(
        listedIds(),
        [WEEKLY],
        'Paused lists the paused automation',
      );
      await click('[data-test-realm-automations-clear-filter]');
      assert
        .dom('[data-test-realm-automations-range]')
        .hasText('1–10 of 14, most recently run first');
    });

    test('the first page follows the order, and a later page keeps the order the reader is paging through until the reader goes back to the first page', async function (assert) {
      let a = automationAt;
      let many = twelveAutomations();
      answer = { status: 200, data: many };
      await visitConfig();
      await waitFor('[data-test-realm-automation]');
      assert.deepEqual(listedIds(), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(a));

      let running = (ids: Record<string, string>) =>
        many.map((automation) => {
          let id = automation.id as string;
          return ids[id]
            ? summary(id, {
                ...(automation.attributes as Record<string, unknown>),
                currentRun: {
                  runId: `run-${id}`,
                  startedAt: ids[id],
                  milestone: null,
                  task: null,
                },
              })
            : automation;
        });
      let runningCount = (n: number) =>
        waitUntil(() =>
          document
            .querySelector(
              '[data-test-realm-automations-show] input[value="running"]',
            )
            ?.closest('label')
            ?.textContent?.includes(String(n)),
        );

      // On the first page, the automation listed last starts a run, which
      // makes it the most recently run.
      answer = {
        status: 200,
        data: running({ [a(0)]: '2031-01-01T00:00:00.000Z' }),
      };
      sendRealmEvent({
        eventName: 'job',
        runId: `run-${a(0)}`,
        automation: a(0),
        state: 'running',
        step: 'script',
      });
      await runningCount(1);
      await waitUntil(() => listedIds()[0] === a(0));
      assert.deepEqual(
        listedIds(),
        [0, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(a),
        'the first page sorts again on every read',
      );

      await click(
        '[data-test-realm-automations-pagination] [aria-label="Page 2"]',
      );
      assert.deepEqual(
        listedIds(),
        [a(2), a(1)],
        'the next page lists the rows that followed the first page',
      );

      // On the second page, another automation starts a run.
      answer = {
        status: 200,
        data: running({
          [a(0)]: '2031-01-01T00:00:00.000Z',
          [a(1)]: '2031-01-02T00:00:00.000Z',
        }),
      };
      sendRealmEvent({
        eventName: 'job',
        runId: `run-${a(1)}`,
        automation: a(1),
        state: 'running',
        step: 'script',
      });
      await runningCount(2);
      assert.deepEqual(
        listedIds(),
        [a(2), a(1)],
        'the page the reader reads keeps its rows',
      );
      assert
        .dom(
          `[data-test-realm-automation="${a(1)}"] [data-test-realm-automation-state="Running"]`,
        )
        .exists();

      await click(
        '[data-test-realm-automations-pagination] [aria-label="Page 1"]',
      );
      assert.deepEqual(
        listedIds(),
        [1, 0, 11, 10, 9, 8, 7, 6, 5, 4].map(a),
        'back on the first page, the latest run leads',
      );
    });

    test('a list that fits on one page moves an automation whose run starts to the top', async function (assert) {
      let many = twelveAutomations().slice(0, 3);
      let a = automationAt;
      answer = { status: 200, data: many };
      await visitConfig();
      await waitFor('[data-test-realm-automation]');
      assert.deepEqual(listedIds(), [a(2), a(1), a(0)]);

      answer = {
        status: 200,
        data: many.map((automation) =>
          automation.id === a(0)
            ? summary(a(0), {
                ...(automation.attributes as Record<string, unknown>),
                currentRun: {
                  runId: 'run-a0',
                  startedAt: '2031-01-01T00:00:00.000Z',
                  milestone: null,
                  task: null,
                },
              })
            : automation,
        ),
      };
      sendRealmEvent({
        eventName: 'job',
        runId: 'run-a0',
        automation: a(0),
        state: 'running',
        step: 'script',
      });
      await waitUntil(() => listedIds()[0] === a(0));
      assert.deepEqual(listedIds(), [a(0), a(2), a(1)]);
    });

    test('on a narrow card, Show keeps its first chips and the chosen one on one line, and lists the rest behind +N', async function (assert) {
      let failed = summary(`${testRealmURL}automations/failed`, {
        title: 'Failed import',
        switchedOn: true,
        state: 'active',
        lastResult: 'error',
        lastFinishedAt: '2020-01-01T00:00:00.000Z',
      });
      answer = { status: 200, data: [ACTIVE, PAUSED, failed] };
      await visitConfig();
      await waitFor('[data-test-realm-automations-controls]');
      let controls = document.querySelector(
        '[data-test-realm-automations-controls]',
      ) as HTMLElement;
      controls.style.inlineSize = '60rem';
      await waitFor('[data-test-realm-automations-show] input[value="failed"]');
      assert
        .dom('[data-test-pretui-filter-chips-more]')
        .doesNotExist('a wide card lists every chip');

      controls.style.inlineSize = '30rem';
      await waitFor('[data-test-pretui-filter-chips-more]');
      let chips = [
        ...controls.querySelectorAll(
          '[data-test-realm-automations-show] label, [data-test-pretui-filter-chips-more]',
        ),
      ].map((chip) => chip.getBoundingClientRect());
      assert.ok(
        Math.max(...chips.map((r) => r.top)) <
          Math.min(...chips.map((r) => r.bottom)),
        'the chips sit on one line',
      );
      assert.ok(
        controls.scrollWidth <= controls.clientWidth,
        'the row fits the card',
      );
      assert
        .dom('[data-test-realm-automations-show] input[value="failed"]')
        .doesNotExist('Failed is behind +N');

      await chooseShow('failed', 'Failed');
      assert.deepEqual(listedIds(), [`${testRealmURL}automations/failed`]);
      assert
        .dom('[data-test-realm-automations-show] input[value="failed"]')
        .isChecked('the chosen chip joins the row');
      // The chosen chip makes Show wider, so the row fits itself again.
      await waitUntil(() => controls.scrollWidth <= controls.clientWidth);
      let chipsAfter = [
        ...controls.querySelectorAll(
          '[data-test-realm-automations-show] label, [data-test-pretui-filter-chips-more]',
        ),
      ].map((chip) => chip.getBoundingClientRect());
      assert.ok(
        Math.max(...chipsAfter.map((r) => r.top)) <
          Math.min(...chipsAfter.map((r) => r.bottom)),
        'with the chosen chip, the chips still sit on one line',
      );
    });

    test('Soonest next run and Most recently changed order the automations', async function (assert) {
      // Every row, whether the automation's card loads or not.
      let ids = () =>
        [...document.querySelectorAll('[data-test-automation-slot]')].map(
          (el) => el.getAttribute('data-test-automation-slot'),
        );
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            nextRun: '2030-01-02T00:00:00.000Z',
            lastChangedAt: '2029-01-01T00:00:00.000Z',
          }),
          summary(WEEKLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            title: 'Weekly digest',
            nextRun: '2030-01-01T00:00:00.000Z',
            lastChangedAt: '2028-01-01T00:00:00.000Z',
          }),
          summary(REPORT, {
            title: 'Report',
            lastChangedAt: '2029-06-01T00:00:00.000Z',
          }),
        ],
      };
      await visitConfig();
      await waitUntil(() => ids().length === 3);
      await chooseSort('Soonest next run');
      assert.deepEqual(ids(), [WEEKLY, NIGHTLY, REPORT]);
      await chooseSort('Most recently changed');
      assert.deepEqual(ids(), [REPORT, NIGHTLY, WEEKLY]);
    });

    test('an automation that needs the viewer leads the section with a notice whose Show marks the automation', async function (assert) {
      let notice = (reason: string, forViewer: boolean) => ({
        reason,
        audience: 'payer',
        forViewer,
        run: null,
        operation: null,
        shareId: null,
        credential: null,
      });
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-credits',
            notice: notice('waiting-for-credits', true),
          }),
          summary(WEEKLY, {
            ...(PAUSED.attributes as Record<string, unknown>),
            pauseReason: 'repeated-failures',
            // Another direct writer pays: the notice is the payer's.
            notice: notice('repeated-failures', false),
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automations-notices]');
      assert
        .dom('[data-test-realm-automations-notices]')
        .containsText('An automation needs attention');
      assert
        .dom(
          '[data-test-realm-automations-notices] [data-test-automation-notice]',
        )
        .exists({ count: 1 }, 'only the notice for the viewer is listed');
      assert
        .dom(
          `[data-test-realm-automations-notices] [data-test-automation-notice="${NIGHTLY}"]`,
        )
        .containsText(
          'A run of Nightly import didn’t start because the payer’s available credits were below one run’s minimum balance.',
        );
      assert
        .dom(
          `[data-test-realm-automation="${NIGHTLY}"] [data-test-realm-automation-needs-attention]`,
        )
        .exists('the automation is marked in the list');
      assert
        .dom(
          `[data-test-realm-automation="${WEEKLY}"] [data-test-realm-automation-needs-attention]`,
        )
        .doesNotExist('an automation with no notice for the viewer is not');

      await chooseShow('paused', 'Paused');
      assert
        .dom(`[data-test-automation-slot="${NIGHTLY}"]`)
        .doesNotExist('the Paused filter hides the automation');
      await click(
        `[data-test-realm-automations-notices] [data-test-automation-notice-show="${NIGHTLY}"]`,
      );
      await waitFor(`[data-test-automation-slot-focused="true"]`);
      assert
        .dom('[data-test-realm-automations-show] input[value="all"]')
        .isChecked('Show clears the filter that hid the automation');
      assert
        .dom(`[data-test-automation-slot="${NIGHTLY}"]`)
        .hasAttribute('aria-current', 'true', 'Show marks the automation');

      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: NIGHTLY });
      await waitUntil(
        () => !document.querySelector('[data-test-realm-automations-notices]'),
      );
      assert
        .dom('[data-test-realm-automations-notices]')
        .doesNotExist('the notice ends once the automation runs again');
    });

    test('an automation paused for its files says how many files an automation can keep, and which folder is fullest', async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(PAUSED.attributes as Record<string, unknown>),
            pauseReason: 'too-many-files',
            notice: {
              reason: 'too-many-files',
              audience: 'payer',
              forViewer: true,
              run: null,
              operation: null,
              shareId: null,
              credential: null,
              folder: { path: 'cards/', files: 10243 },
            },
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automations-notices]');
      assert
        .dom(
          `[data-test-realm-automations-notices] [data-test-automation-notice="${NIGHTLY}"]`,
        )
        .containsText(
          'An automation can keep up to 10,000 files in one folder, and 25,000 files in all. The fullest is the folder “cards/”, with 10,243 files the automation created.',
        );
    });

    test('a notice’s Show on a later page turns to the page that holds the automation in the order the reader is paging through', async function (assert) {
      let a = automationAt;
      let notice = {
        reason: 'repeated-failures',
        audience: 'payer',
        forViewer: true,
        run: null,
        operation: null,
        shareId: null,
        credential: null,
      };
      let list = (runningA0: boolean) =>
        twelveAutomations().map((automation) => {
          let id = automation.id as string;
          let attributes = automation.attributes as Record<string, unknown>;
          if (id === a(2)) {
            return summary(id, { ...attributes, notice });
          }
          if (id === a(0) && runningA0) {
            return summary(id, {
              ...attributes,
              currentRun: {
                runId: 'run-a0',
                startedAt: '2031-01-01T00:00:00.000Z',
                milestone: null,
                task: null,
              },
            });
          }
          return automation;
        });
      answer = { status: 200, data: list(false) };
      await visitConfig();
      await waitFor('[data-test-realm-automations-notices]');
      await click(
        '[data-test-realm-automations-pagination] [aria-label="Page 2"]',
      );
      assert.deepEqual(listedIds(), [a(1), a(0)]);

      // A run that starts while the reader is on the second page: sorted
      // afresh, the noticed automation would move to the second page, but
      // in the order the reader is paging through it ends the first.
      answer = { status: 200, data: list(true) };
      sendRealmEvent({
        eventName: 'job',
        runId: 'run-a0',
        automation: a(0),
        state: 'running',
        step: 'script',
      });
      await waitFor(
        `[data-test-realm-automation="${a(0)}"] [data-test-realm-automation-state="Running"]`,
      );
      assert.deepEqual(listedIds(), [a(1), a(0)]);

      await click(
        `[data-test-realm-automations-notices] [data-test-automation-notice-show="${a(2)}"]`,
      );
      await waitFor('[data-test-automation-slot-focused="true"]');
      // The reveal has ended once the row is focused, so this is the page
      // that stays.
      assert.deepEqual(
        listedIds(),
        [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(a),
        'Show turns to the page that holds the automation, and it stays',
      );
      assert
        .dom('[data-test-realm-automations-range]')
        .hasText('1–10 of 12, most recently run first');
      assert
        .dom(`[data-test-automation-slot="${a(2)}"]`)
        .hasAttribute('aria-current', 'true', 'Show marks the automation');
    });

    test('automations waiting for the viewer’s key approval are one approval, whose button opens the popup once for all of them', async function (assert) {
      let waitingNotice = {
        reason: 'waiting-for-key-approval',
        audience: 'direct-writers',
        forViewer: true,
        run: null,
        operation: null,
        shareId: null,
        credential: null,
      };
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-key-approval',
            notice: waitingNotice,
          }),
          summary(WEEKLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            title: 'Weekly digest',
            state: 'waiting-for-key-approval',
            notice: waitingNotice,
          }),
        ],
      };
      let waitingAsked: (string | null)[] = [];
      registerRealmServerRoute({
        path: '/_key-bindings/waiting',
        handler: async (_req, url) => {
          waitingAsked.push(url.searchParams.get('realm'));
          return new Response(
            JSON.stringify({
              data: {
                type: 'waiting-automation-approvals',
                attributes: {
                  realm: testRealmURL,
                  automations: [
                    { id: NIGHTLY, title: 'Nightly import', version: 'a' },
                    { id: WEEKLY, title: 'Weekly digest', version: 'b' },
                  ],
                  changes: {
                    lines: [
                      'New call: Issue create',
                      'GitHub calls per run: 40 (was 20)',
                    ],
                    code: 'K7-4QF',
                    digest: 'd',
                  },
                  operations: [],
                  remaining: 0,
                },
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/vnd.api+json' },
            },
          );
        },
      });
      let popup = stubWindowOpen(window);
      let { calls } = popup;
      try {
        await visitConfig();
        await waitFor('[data-test-waiting-key-approvals]');
        assert.deepEqual(waitingAsked.slice(0, 1), [testRealmURL]);
        assert
          .dom('[data-test-waiting-key-approvals]')
          .containsText('2 automations wait for your key approval');
        assert
          .dom('[data-test-waiting-key-approvals-names]')
          .hasText('Nightly import, Weekly digest');
        assert.deepEqual(
          [
            ...document.querySelectorAll(
              '[data-test-waiting-key-approvals-change]',
            ),
          ].map((el) => el.textContent?.trim()),
          ['New call: Issue create', 'GitHub calls per run: 40 (was 20)'],
        );
        assert
          .dom('[data-test-waiting-key-approvals-code]')
          .hasText(
            'Approve only if the Boxel popup shows code K7-4QF. A different code means the popup asks about something else.',
          );
        assert
          .dom('[data-test-realm-automations-notices]')
          .doesNotExist('the grouped automations get no notice each');

        await click('[data-test-waiting-key-approvals-review]');
        assert.strictEqual(calls.length, 1, 'one popup for both');
        let opened = new URL(calls[0].url);
        assert.strictEqual(opened.pathname.split('/').pop(), 'approve');
        assert.deepEqual(
          new URLSearchParams(opened.hash.slice(1))
            .get('automations')
            ?.split(',')
            .map(decodeURIComponent),
          [NIGHTLY, WEEKLY],
        );
      } finally {
        popup.restore();
        unregisterRealmServerRoute('/_key-bindings/waiting');
      }
    });

    test('the realm config edit view has the Automations section, led by the notices for the viewer, whose Show marks the automation in that section', async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-credits',
            notice: {
              reason: 'waiting-for-credits',
              audience: 'payer',
              forViewer: true,
              run: null,
              operation: null,
              shareId: null,
              credential: null,
            },
          }),
          PAUSED,
        ],
      };
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}realm`, format: 'edit' }]],
      });
      await waitFor(
        '[data-test-realm-config-edit] [data-test-realm-automation]',
      );
      let section =
        '[data-test-realm-config-edit] [data-test-realm-automations]';
      assert
        .dom(`${section} [data-test-field="automations"]`)
        .containsText(
          'Automations',
          'the edit view has the Automations section as one of its field rows',
        );
      assert
        .dom(`${section} h2`)
        .doesNotExist('the section is a field row, not a titled section');
      assert.deepEqual(
        [
          ...document.querySelectorAll(
            `${section} [data-test-realm-automation]`,
          ),
        ].map((el) => el.getAttribute('data-test-realm-automation')),
        [NIGHTLY, WEEKLY],
        'the section lists every automation of the realm',
      );
      assert
        .dom(`${section} [data-test-realm-automation-readers]`)
        .exists('the section lists the automations in other workspaces');
      assert
        .dom(`${section} [data-test-new-automation]`)
        .exists('the section has New automation');

      await waitFor('[data-test-realm-config-automation-notices]');
      assert
        .dom('[data-test-realm-config-automation-notices]')
        .containsText('An automation needs attention');
      assert
        .dom(
          `[data-test-realm-config-automation-notices] [data-test-automation-notice="${NIGHTLY}"]`,
        )
        .containsText(
          'A run of Nightly import didn’t start because the payer’s available credits were below one run’s minimum balance.',
        );
      assert
        .dom(
          '[data-test-realm-config-automation-notices] [data-test-automation-notice]',
        )
        .exists({ count: 1 });
      assert
        .dom('[data-test-realm-automations-notices]')
        .doesNotExist(
          'the section leaves out the notices the edit view leads with',
        );
      assert
        .dom(
          `${section} [data-test-realm-automation="${NIGHTLY}"] [data-test-realm-automation-needs-attention]`,
        )
        .exists('the section marks the automation that needs the viewer');

      await click(
        `[data-test-realm-config-automation-notices] [data-test-automation-notice-show="${NIGHTLY}"]`,
      );
      await waitFor(
        `${section} [data-test-automation-slot="${NIGHTLY}"][data-test-automation-slot-focused="true"]`,
      );
      assert
        .dom(`${section} [data-test-automation-slot="${NIGHTLY}"]`)
        .hasAttribute(
          'aria-current',
          'true',
          'Show marks the automation in the section of the edit view',
        );
      assert
        .dom(
          '[data-test-operator-mode-stack="0"] [data-test-stack-card-index="1"]',
        )
        .doesNotExist('Show opens no other card');
      assert
        .dom('[data-test-realm-config-edit]')
        .exists('the edit view stays open');

      // Asking again for the same automation reveals it again: Show moves
      // the list's focus back to the automation's row.
      (document.activeElement as HTMLElement | null)?.blur();
      assert.notOk(
        document
          .querySelector(`${section} [data-test-automation-slot="${NIGHTLY}"]`)
          ?.closest('li')
          ?.contains(document.activeElement),
        'the row has no focus before the second Show',
      );
      await click(
        `[data-test-realm-config-automation-notices] [data-test-automation-notice-show="${NIGHTLY}"]`,
      );
      await waitUntil(() =>
        document
          .querySelector(`${section} [data-test-automation-slot="${NIGHTLY}"]`)
          ?.closest('li')
          ?.contains(document.activeElement),
      );
      assert.ok(
        document
          .querySelector(`${section} [data-test-automation-slot="${NIGHTLY}"]`)
          ?.closest('li')
          ?.contains(document.activeElement),
        'a second Show for the same automation moves focus to its row again',
      );
    });

    test('in the edit view, the automations waiting for the viewer’s key approval lead the view as notices, while the section groups them in one approval', async function (assert) {
      let waitingNotice = {
        reason: 'waiting-for-key-approval',
        audience: 'direct-writers',
        forViewer: true,
        run: null,
        operation: null,
        shareId: null,
        credential: null,
      };
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-key-approval',
            notice: waitingNotice,
          }),
          summary(WEEKLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            title: 'Weekly digest',
            state: 'waiting-for-key-approval',
            notice: waitingNotice,
          }),
        ],
      };
      registerRealmServerRoute({
        path: '/_key-bindings/waiting',
        handler: async () =>
          new Response(
            JSON.stringify({
              data: {
                type: 'waiting-automation-approvals',
                attributes: {
                  realm: testRealmURL,
                  automations: [
                    { id: NIGHTLY, title: 'Nightly import', version: 'a' },
                    { id: WEEKLY, title: 'Weekly digest', version: 'b' },
                  ],
                  changes: {
                    lines: ['New call: Issue create'],
                    code: 'K7-4QF',
                    digest: 'd',
                  },
                  operations: [],
                  remaining: 0,
                },
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/vnd.api+json' },
            },
          ),
      });
      try {
        await visitOperatorMode({
          stacks: [[{ id: `${testRealmURL}realm`, format: 'edit' }]],
        });
        let section =
          '[data-test-realm-config-edit] [data-test-realm-automations]';
        await waitFor(`${section} [data-test-waiting-key-approvals]`);
        await waitFor(
          '[data-test-realm-config-automation-notices] [data-test-automation-notice]',
        );
        assert.deepEqual(
          [
            ...document.querySelectorAll(
              '[data-test-realm-config-automation-notices] [data-test-automation-notice]',
            ),
          ].map((el) => el.getAttribute('data-test-automation-notice')),
          [NIGHTLY, WEEKLY],
          'the edit view leads with a notice for each waiting automation',
        );
        assert
          .dom(
            `[data-test-realm-config-automation-notices] [data-test-automation-notice="${NIGHTLY}"]`,
          )
          .containsText(
            'Boxel has paused every run of Nightly import until each key’s owner approves the automation.',
          );
        assert
          .dom(`${section} [data-test-waiting-key-approvals]`)
          .containsText(
            '2 automations wait for your key approval',
            'the section groups them in one approval',
          );
        assert
          .dom(`${section} [data-test-realm-automations-notices]`)
          .doesNotExist('the section lists no notice of its own for them');
      } finally {
        unregisterRealmServerRoute('/_key-bindings/waiting');
      }
    });

    test('in the edit view, a failed re-read keeps the rows and the notices listed under the error, and Show marks the automation', async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-credits',
            notice: {
              reason: 'waiting-for-credits',
              audience: 'payer',
              forViewer: true,
              run: null,
              operation: null,
              shareId: null,
              credential: null,
            },
          }),
          PAUSED,
        ],
      };
      await visitOperatorMode({
        stacks: [[{ id: `${testRealmURL}realm`, format: 'edit' }]],
      });
      let section =
        '[data-test-realm-config-edit] [data-test-realm-automations]';
      await waitFor(`${section} [data-test-realm-automation]`);
      await waitFor('[data-test-realm-config-automation-notices]');

      answer = { status: 500 };
      sendRealmEvent({ eventName: 'automation', automation: NIGHTLY });
      await waitFor(`${section} [data-test-realm-automations-error]`);

      assert.deepEqual(
        [
          ...document.querySelectorAll(
            `${section} [data-test-realm-automation]`,
          ),
        ].map((el) => el.getAttribute('data-test-realm-automation')),
        [NIGHTLY, WEEKLY],
        'the last rows stay listed under the error',
      );
      assert
        .dom(`${section} [data-test-realm-automations-empty]`)
        .doesNotExist('the error is not read as an empty realm');
      assert
        .dom(
          `[data-test-realm-config-automation-notices] [data-test-automation-notice="${NIGHTLY}"]`,
        )
        .exists('the notices keep the same read as the rows');

      await click(
        `[data-test-realm-config-automation-notices] [data-test-automation-notice-show="${NIGHTLY}"]`,
      );
      await waitFor(
        `${section} [data-test-automation-slot="${NIGHTLY}"][data-test-automation-slot-focused="true"]`,
      );
      assert
        .dom(`${section} [data-test-automation-slot="${NIGHTLY}"]`)
        .hasAttribute(
          'aria-current',
          'true',
          'Show marks the automation the notice names',
        );
    });

    test('a notice about a workspace the automation reads or writes names that workspace', async function (assert) {
      let calendar = 'http://localhost:4202/test/calendar/';
      answer = {
        status: 200,
        data: [
          summary(WEEKLY, {
            ...(PAUSED.attributes as Record<string, unknown>),
            pauseReason: 'read-realm-archived',
            pausedRealms: [calendar],
            notice: {
              reason: 'read-realm-archived',
              audience: 'direct-writers',
              forViewer: true,
              run: null,
              operation: null,
              shareId: null,
              credential: null,
              realms: [calendar],
            },
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automations-notices]');
      assert
        .dom(
          `[data-test-realm-automations-notices] [data-test-automation-notice="${WEEKLY}"]`,
        )
        .containsText(
          `because someone archived ${calendar}, which the automation reads or writes.`,
        );
    });

    test('a notice about a workspace the payer didn’t agree to covers a workspace set to Read and write', async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(WEEKLY, {
            ...(PAUSED.attributes as Record<string, unknown>),
            pauseReason: 'realms-changed',
            notice: {
              reason: 'realms-changed',
              audience: 'payer',
              forViewer: true,
              run: null,
              operation: null,
              shareId: null,
              credential: null,
            },
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automations-notices]');
      assert
        .dom(
          `[data-test-realm-automations-notices] [data-test-automation-notice="${WEEKLY}"]`,
        )
        .containsText(
          'because someone added a workspace to the automation, or set a workspace to Read and write, without the payer’s agreement.',
        );
    });

    test('sees the automations in other workspaces that read or write this workspace', async function (assert) {
      let roster = 'http://localhost:4202/test/roster/';
      let calendar = 'http://localhost:4202/test/calendar/';
      let untitled = `${roster}Automation/5f0c3a52-8e1b-4c1e-9a43-0d7f2b6e91aa`;
      readers = [
        {
          type: 'automation-reader',
          id: `${roster}Automation/attendance-cross-check`,
          attributes: {
            realm: roster,
            title: 'Attendance cross-check',
            viewerCanRead: true,
            access: 'write',
            state: 'active',
            pauseReason: null,
            pausedRealms: [],
            payer: '@ana:localhost',
            viewerIsPayer: false,
            lastResult: 'complete',
            lastFinishedAt: '2026-11-29T11:30:00.000Z',
          },
        },
        {
          type: 'automation-reader',
          id: untitled,
          attributes: {
            realm: roster,
            title: null,
            viewerCanRead: false,
            access: 'read',
            state: 'paused',
            pauseReason: 'realm-access-lost',
            pausedRealms: [calendar],
            payer: null,
            viewerIsPayer: true,
            lastResult: null,
            lastFinishedAt: null,
          },
        },
        {
          type: 'automation-reader',
          id: `${roster}Automation/term-report`,
          attributes: {
            realm: roster,
            title: 'Term report',
            viewerCanRead: true,
            access: 'read',
            state: 'paused',
            pauseReason: 'realm-archived',
            pausedRealms: [],
            payer: null,
            viewerIsPayer: false,
            lastResult: null,
            lastFinishedAt: null,
          },
        },
      ];
      answer = { status: 200, data: [ACTIVE] };
      await visitConfig();
      await waitFor('[data-test-realm-automation-reader]');

      assert
        .dom('[data-test-realm-automation-readers] h3')
        .hasText(
          'Automations in other workspaces that read or write this workspace',
        );
      assert
        .dom('[data-test-realm-automation-readers-hint]')
        .containsText(
          'To stop an automation from reaching this workspace, remove the payer as a realm administrator of this workspace.',
        );
      let check = `[data-test-realm-automation-reader="${roster}Automation/attendance-cross-check"]`;
      assert.dom(check).containsText('Attendance cross-check');
      assert
        .dom(`${check} [data-test-realm-automation-reader-realm]`)
        .hasText(`Lives in ${roster}`);
      assert
        .dom(
          `${check} [data-test-realm-automation-reader-access="Reads and writes"]`,
        )
        .containsText('Reads and writes');
      assert
        .dom(`${check} [data-test-realm-automation-reader-payer]`)
        .containsText('@ana:localhost pays for the runs');
      assert
        .dom(`${check} [data-test-realm-automation-reader-state="On"]`)
        .exists();
      assert
        .dom(`${check} [data-test-realm-automation-reader-open]`)
        .hasAttribute('aria-label', 'Open Attendance cross-check');

      let sync = `[data-test-realm-automation-reader="${untitled}"]`;
      assert
        .dom(sync)
        .containsText(
          'Untitled automation',
          'a new card’s generated file name names nothing, so the row doesn’t show it',
        );
      assert
        .dom(`${sync} [data-test-realm-automation-reader-payer]`)
        .containsText('You pay for the runs');
      assert
        .dom(`${sync} [data-test-realm-automation-reader-paused]`)
        .containsText(`Paused: the payer no longer administers ${calendar}`);
      assert
        .dom(`${sync} [data-test-realm-automation-reader-open]`)
        .doesNotExist('a card the viewer can’t read has nothing to open');

      let report = `[data-test-realm-automation-reader="${roster}Automation/term-report"]`;
      assert
        .dom(`${report} [data-test-realm-automation-reader-access="Reads"]`)
        .exists();
      assert
        .dom(`${report} [data-test-realm-automation-reader-paused]`)
        .containsText(
          'Paused: someone archived the automation’s workspace',
          'a reason about the automation’s own workspace doesn’t read as this workspace',
        );
    });

    test('sees that no automation in another workspace reads or writes this workspace', async function (assert) {
      answer = { status: 200, data: [] };
      await visitConfig();
      await waitFor('[data-test-realm-automation-readers-empty]');
      assert
        .dom('[data-test-realm-automation-readers-empty]')
        .containsText(
          'No automation in another workspace reads or writes this workspace.',
        );
      assert
        .dom('[data-test-realm-automation-readers-hint]')
        .doesNotExist('nothing is listed for the hint to describe');
    });

    test('sees an error, not an empty list, when the automations in other workspaces can’t be read', async function (assert) {
      readersStatus = 500;
      answer = { status: 200, data: [] };
      await visitConfig();
      await waitFor('[data-test-realm-automation-readers-error]');
      assert
        .dom('[data-test-realm-automation-readers-error]')
        .containsText(
          'Boxel couldn’t read the automations in other workspaces',
        );
      assert.dom('[data-test-realm-automation-readers-empty]').doesNotExist();
    });

    test('sees an empty state when the realm has no automations', async function (assert) {
      answer = { status: 200, data: [] };
      await visitConfig();
      await waitFor('[data-test-realm-automations-empty]');
      assert
        .dom('[data-test-realm-automations-empty]')
        .containsText('No automations');
      assert.dom('[data-test-new-automation]').exists();
    });

    test('an active automation waiting on batched AI says so with the earliest deadline, unless the next run comes first', async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            openBatches: { count: 2, nextDeadline: '2030-01-01T09:30:00.000Z' },
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automation-waiting-batch]');
      assert
        .dom('[data-test-realm-automation-waiting-batch]')
        .includesText('Waiting for batched AI, due Jan 1, 2030');
      assert
        .dom('[data-test-realm-automation-next-run]')
        .doesNotExist('the wait for batched AI takes the next run’s place');

      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            openBatches: { count: 1, nextDeadline: '2030-01-01T11:00:00.000Z' },
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: NIGHTLY });
      await waitFor('[data-test-realm-automation-next-run]');
      assert
        .dom('[data-test-realm-automation-waiting-batch]')
        .doesNotExist('a next run before the deadline shows as the next run');
    });

    test('a job or automation event updates the list live', async function (assert) {
      answer = { status: 200, data: [ACTIVE] };
      await visitConfig();
      await waitFor('[data-test-realm-automation-state="On"]');

      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            currentRun: {
              runId: 'run-live',
              startedAt: '2030-01-01T10:00:00.000Z',
              milestone: 'Import',
              task: 'Imported the March invoices',
            },
          }),
        ],
      };
      sendRealmEvent({
        eventName: 'job',
        runId: 'run-live',
        automation: NIGHTLY,
        state: 'running',
        step: 'script',
        milestone: 'Import',
      });
      await waitFor('[data-test-realm-automation-state="Running"]');
      assert
        .dom('[data-test-realm-automation-glance]')
        .hasText('Running “Import” — Imported the March invoices');

      answer = { status: 200, data: [PAUSED] };
      sendRealmEvent({ eventName: 'automation', automation: WEEKLY });
      await waitFor(`[data-test-realm-automation="${WEEKLY}"]`);
      assert.dom(`[data-test-realm-automation="${NIGHTLY}"]`).doesNotExist();
    });

    test("a run past its script lists as saving the script's changes", async function (assert) {
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            currentRun: {
              runId: 'run-committing',
              startedAt: '2030-01-01T10:00:00.000Z',
              milestone: 'Import',
              task: 'Imported the March invoices',
              committing: true,
            },
          }),
        ],
      };
      await visitConfig();
      await waitFor('[data-test-realm-automation-state="Running"]');
      assert
        .dom(
          '[data-test-realm-automation-state="Running"] [data-test-pretui-spinner]',
        )
        .exists('a running run shows a spinner');
      assert
        .dom('[data-test-realm-automation-glance]')
        .hasText('Saving the script’s changes');
    });

    test('a run waiting for batched AI lists as waiting for batched AI in the milestone the run waits in, not as running', async function (assert) {
      let waitingRun = {
        runId: 'run-waiting',
        startedAt: '2030-01-01T10:00:00.000Z',
        milestone: 'Write the forecast',
        task: null,
        committing: false,
        waiting: true,
      };
      // A waiting run's batch is open until the run's next pass reads the
      // batch's results.
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            currentRun: waitingRun,
            openBatches: { count: 1, nextDeadline: '2030-01-01T09:30:00.000Z' },
          }),
        ],
      };
      await visitConfig();
      let chip = '[data-test-realm-automation-state="Waiting for batched AI"]';
      await waitFor(chip);
      assert
        .dom(`${chip} [data-test-pretui-spinner]`)
        .doesNotExist('the chip shows no spinner, since no pass is running');
      assert
        .dom('[data-test-realm-automation-waiting-batch]')
        .includesText(
          'Waiting for batched AI in “Write the forecast”, due Jan 1, 2030',
          'the line names the milestone the run waits in beside the deadline of the batched AI requests',
        );

      // A next run before the deadline gives the line back to the glance,
      // which names the milestone too.
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            currentRun: waitingRun,
            openBatches: { count: 1, nextDeadline: '2030-01-01T11:00:00.000Z' },
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: NIGHTLY });
      await waitFor('[data-test-realm-automation-glance]');
      assert
        .dom('[data-test-realm-automation-glance]')
        .hasText('Waiting for batched AI in “Write the forecast”');
      assert.dom(chip).exists();

      // A pause holds the waiting run, so the chip and the line say why.
      answer = {
        status: 200,
        data: [
          summary(WEEKLY, {
            ...(PAUSED.attributes as Record<string, unknown>),
            currentRun: waitingRun,
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: WEEKLY });
      await waitFor('[data-test-realm-automation-state="Paused"]');
      assert.dom(chip).doesNotExist('the pause takes the chip');
      assert
        .dom('[data-test-realm-automation-glance]')
        .hasText(
          'Boxel paused the automation because the payer’s account can no longer pay for runs.',
        );

      // Waiting for credits doesn't hold the run, but the payer has to add
      // credits for the run's next pass to go on, so the chip says that.
      answer = {
        status: 200,
        data: [
          summary(WEEKLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'waiting-for-credits',
            currentRun: waitingRun,
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: WEEKLY });
      await waitFor('[data-test-realm-automation-state="Waiting for credits"]');
      assert.dom(chip).doesNotExist('waiting for credits takes the chip');

      // A done automation's last run goes on after batched AI, since the
      // tick marks the automation done in the pass that starts that run.
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            state: 'done',
            nextRun: null,
            currentRun: waitingRun,
            openBatches: { count: 1, nextDeadline: '2030-01-01T09:30:00.000Z' },
          }),
        ],
      };
      sendRealmEvent({ eventName: 'automation', automation: NIGHTLY });
      await waitFor('[data-test-realm-automation-waiting-batch]');
      assert.dom(chip).exists('the run reads as waiting for batched AI');
      assert
        .dom('[data-test-realm-automation-waiting-batch]')
        .includesText(
          'Waiting for batched AI in “Write the forecast”, due Jan 1, 2030',
        );
    });

    test('a run whose next pass is queued after batched AI lists as resuming in the milestone the run waited in, with no deadline line', async function (assert) {
      // The run's batch stays open until the queued pass reads the batch's
      // results, so the deadline is still ahead.
      answer = {
        status: 200,
        data: [
          summary(NIGHTLY, {
            ...(ACTIVE.attributes as Record<string, unknown>),
            currentRun: {
              runId: 'run-going-on',
              startedAt: '2030-01-01T10:00:00.000Z',
              milestone: 'Write the forecast',
              task: null,
              committing: false,
              waiting: true,
              goingOn: true,
            },
            openBatches: { count: 1, nextDeadline: '2030-01-01T09:30:00.000Z' },
          }),
        ],
      };
      await visitConfig();
      let chip = '[data-test-realm-automation-state="Resuming"]';
      await waitFor(chip);
      assert
        .dom(`${chip} [data-test-pretui-spinner]`)
        .doesNotExist('the chip shows no spinner, since no pass is running');
      assert
        .dom('[data-test-realm-automation-waiting-batch]')
        .doesNotExist('the run waits on no batch');
      assert
        .dom('[data-test-realm-automation-glance]')
        .hasText('Resuming in “Write the forecast”');
    });

    test("an automation whose card the realm holds shows the card's fitted view, and opens in its isolated view", async function (assert) {
      answer = {
        status: 200,
        data: [summary(DIGEST, { title: 'Issue digest' })],
      };
      await visitConfig();
      let slot = `[data-test-automation-slot="${DIGEST}"]`;
      await waitFor(`${slot} [data-test-automation-slot-fitted]`, {
        timeout: 10000,
      });
      assert
        .dom(`${slot} [data-test-automation-fitted]`)
        .containsText('Issue digest', "the card's own fitted view");
      assert
        .dom(`${slot} [data-test-realm-automation]`)
        .doesNotExist('not the one-line summary');

      await click(slot);
      await waitFor(
        `[data-test-stack-card="${DIGEST}"] [data-test-card-format="isolated"]`,
      );
      assert
        .dom(`[data-test-stack-card="${DIGEST}"]`)
        .exists('the click opens the card in its isolated view');
    });

    test("Show in Automations on an automation's card brings the config card back on top, with only that console marking the automation's row", async function (assert) {
      answer = {
        status: 200,
        data: [
          ACTIVE,
          summary(DIGEST, { title: 'Issue digest' }),
          summary(REPORT, { title: 'Weekly report' }),
        ],
      };
      statusForWriter = true;
      // One config card open on the left, and the automation opened on top
      // of another config card on the right, which is what opening an
      // automation from the console and then the console again leaves.
      await visitOperatorMode({
        stacks: [
          [{ id: `${testRealmURL}realm`, format: 'isolated' }],
          [
            { id: `${testRealmURL}realm`, format: 'isolated' },
            { id: DIGEST, format: 'isolated' },
          ],
        ],
      });
      let action = `[data-test-stack-card="${DIGEST}"] [data-test-automation] header [data-test-automation-show-in-console]`;
      await waitFor(action, { timeout: 10000 });
      await click(action);

      let right = '[data-test-operator-mode-stack="1"]';
      await waitFor(`${right} [data-test-stack-card="${DIGEST}"]`, {
        count: 0,
      });
      let slot = `${right} [data-test-automation-slot="${DIGEST}"]`;
      await waitFor(`${slot}[data-test-automation-slot-focused="true"]`, {
        timeout: 10000,
      });
      await waitFor(`${slot} [data-test-automation-slot-fitted]`, {
        timeout: 10000,
      });
      assert
        .dom(`${right} [data-test-stack-card-index="1"]`)
        .doesNotExist(
          'the cards above the config card close, and the config card is on top',
        );
      assert
        .dom(
          `[data-test-operator-mode-stack="0"] [data-test-automation-slot-focused]`,
        )
        .doesNotExist('the console already open on the left marks nothing');
      assert
        .dom(`${right} [data-test-automation-slot="${NIGHTLY}"]`)
        .doesNotHaveAttribute(
          'data-test-automation-slot-focused',
          'only the automation the card came from is marked',
        );
      assert.strictEqual(
        document.activeElement,
        document.querySelector(slot)?.closest('li'),
        "the list's focus moves to the automation's row",
      );
      assert
        .dom(`${slot} [data-test-automation-show-in-console]`)
        .doesNotExist(
          'an automation the console lists offers no way into the console',
        );

      await waitFor(
        `${right} [data-test-automation-slot="${REPORT}"] [data-test-automation-slot-fitted]`,
        { timeout: 10000 },
      );
      await click(`${right} [data-test-automation-slot="${REPORT}"]`);
      assert
        .dom(`${slot}[data-test-automation-slot-focused="true"]`)
        .doesNotExist('opening another automation clears the mark');
    });

    test('Show in Automations reveals the automation when the config card is already on top of the stack it opens in', async function (assert) {
      answer = {
        status: 200,
        data: [ACTIVE, summary(DIGEST, { title: 'Issue digest' })],
      };
      statusForWriter = true;
      // The automation on the left, and the config card already on top of
      // the stack on the right, where the action opens the config card.
      await visitOperatorMode({
        stacks: [
          [{ id: DIGEST, format: 'isolated' }],
          [{ id: `${testRealmURL}realm`, format: 'isolated' }],
        ],
      });
      let right = '[data-test-operator-mode-stack="1"]';
      await waitFor(`${right} [data-test-automation-slot="${DIGEST}"]`, {
        timeout: 10000,
      });
      assert
        .dom(`${right} [data-test-automation-slot-focused]`)
        .doesNotExist('nothing is marked before the click');

      let action = `[data-test-operator-mode-stack="0"] [data-test-automation] header [data-test-automation-show-in-console]`;
      await waitFor(action, { timeout: 10000 });
      await click(action);

      await waitFor(
        `${right} [data-test-automation-slot="${DIGEST}"][data-test-automation-slot-focused="true"]`,
        { timeout: 10000 },
      );
      assert
        .dom(`${right} [data-test-stack-card-index="1"]`)
        .doesNotExist('the config card stays the only card on the right');
    });

    test('Show in Automations that fails to open the config card leaves no mark for a console opened later', async function (assert) {
      answer = {
        status: 200,
        data: [ACTIVE, summary(DIGEST, { title: 'Issue digest' })],
      };
      statusForWriter = true;
      let originalExecute = ShowCardTool.prototype.execute;
      let attempts = 0;
      ShowCardTool.prototype.execute = async function () {
        attempts++;
        throw new Error('the config card could not open');
      };
      try {
        await visitOperatorMode({
          stacks: [[{ id: DIGEST, format: 'isolated' }]],
        });
        let action =
          '[data-test-automation] header [data-test-automation-show-in-console]';
        await waitFor(action, { timeout: 10000 });
        await click(action);
        assert.strictEqual(attempts, 1, 'the action tried to open the card');
      } finally {
        ShowCardTool.prototype.execute = originalExecute;
      }

      await visitConfig();
      let slot = `[data-test-automation-slot="${DIGEST}"]`;
      await waitFor(`${slot} [data-test-automation-slot-fitted]`, {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-slot-focused]')
        .doesNotExist('the failed request marks nothing');
    });

    test("New automation opens a new automation in its edit view, in the config card's own stack", async function (assert) {
      answer = { status: 200, data: [ACTIVE] };
      await visitConfig();
      await waitFor('[data-test-realm-automation]');

      await click('[data-test-new-automation]');
      let opened =
        '[data-test-operator-mode-stack="0"] [data-test-stack-card-index="1"]';
      await waitFor(`${opened} [data-test-card-format="edit"]`);
      assert
        .dom(`${opened} [data-test-card-format="edit"]`)
        .exists('the new automation opens in its edit view');
      assert
        .dom(opened)
        .containsText('Automation', 'the new card is an Automation');
      assert
        .dom('[data-test-operator-mode-stack="1"]')
        .doesNotExist('the new automation opens beside nothing');
    });
  });

  module('a reader', function (hooks) {
    hooks.beforeEach(async function () {
      await setupRealm(['read']);
    });

    test("doesn't see the section", async function (assert) {
      answer = { status: 200, directWriter: false };
      await visitConfig();
      await waitUntil(() => asked > 0);
      await settled();

      assert.dom('[data-test-realm-automations] h2').doesNotExist();
      assert.dom('[data-test-realm-automation]').doesNotExist();
      assert.dom('[data-test-new-automation]').doesNotExist();
      assert.dom('[data-test-realm-config-policy]').exists();
    });
  });
});
