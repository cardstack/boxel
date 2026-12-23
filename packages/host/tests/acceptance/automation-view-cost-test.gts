import {
  click,
  focus,
  settled,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { testRealmURL } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  ACTIVE,
  openIsolated,
  openFormat,
  text,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

module('Acceptance | automation view | cost', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  // What the cost route answers, the reads the view made, and the last
  // URL it asked.
  let cost: Record<string, unknown> | undefined;
  let costAsked: number;
  let costURL: URL | undefined;

  // The day the route answers as today, mid-month, so the month in
  // progress has a pace.
  const TODAY = '2030-01-15';

  hooks.beforeEach(function () {
    cost = undefined;
    costAsked = 0;
    costURL = undefined;
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        if (!url.pathname.endsWith('/_automation-cost')) {
          return null;
        }
        costAsked++;
        costURL = url;
        return cost
          ? new Response(
              JSON.stringify({
                data: {
                  type: 'automation-cost',
                  id: AUTOMATION,
                  attributes: cost,
                },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            )
          : new Response(JSON.stringify({ errors: [] }), { status: 403 });
      },
      { prepend: true },
    );
  });

  type Charges = {
    credits: Record<string, number>;
    total: number;
    runs: number;
  };
  type Span = Charges & { byHand?: Charges };
  function charges(credits: Record<string, number>, runs: number): Charges {
    return {
      credits,
      total: Object.values(credits).reduce((sum, n) => sum + n, 0),
      runs,
    };
  }
  // A span's charges the limits count, and with `byHand`, its Previews'
  // and Run nows'. A span without `byHand` is what a server that doesn't
  // give the Previews' and Run nows' charges answers.
  function span(
    credits: Record<string, number> = {},
    runs = 0,
    byHand?: { credits: Record<string, number>; runs: number },
  ): Span {
    return {
      ...charges(credits, runs),
      ...(byHand ? { byHand: charges(byHand.credits, byHand.runs) } : {}),
    };
  }

  // The route's answer: the 30 days up to TODAY and the 12 months up to
  // its month, each with no charge unless listed.
  function answerCost({
    days = {},
    months = {},
    changes = [],
    dailyCredits = 500,
    monthlyCredits = 10000,
  }: {
    days?: Record<string, Span>;
    months?: Record<string, Span>;
    changes?: Record<string, unknown>[];
    dailyCredits?: number | null;
    monthlyCredits?: number | null;
  }) {
    let today = Date.parse(`${TODAY}T00:00:00Z`);
    cost = {
      today: TODAY,
      switchedOn: true,
      dailyCredits,
      monthlyCredits,
      days: Array.from({ length: 30 }, (_, i) => {
        let day = new Date(today - (29 - i) * 86_400_000)
          .toISOString()
          .slice(0, 10);
        return { day, ...(days[day] ?? span()) };
      }),
      months: Array.from({ length: 12 }, (_, i) => {
        let month = new Date(Date.UTC(2030, i - 11, 1))
          .toISOString()
          .slice(0, 7);
        return { month, ...(months[month] ?? span()) };
      }),
      changes,
    };
  }

  function answerCharged() {
    answerCost({
      days: {
        '2030-01-10': span({ storage: 2 }),
        '2030-01-14': span({ ai: 6, runTime: 3, outsideCalls: 1 }, 2),
        '2030-01-15': span({ ai: 4 }, 1),
      },
      months: {
        '2029-12': span({ ai: 300 }, 30),
        '2030-01': span({ ai: 10, runTime: 3, outsideCalls: 1, storage: 2 }, 3),
      },
      changes: [
        {
          at: '2030-01-10T12:00:00.000Z',
          day: '2030-01-10',
          kinds: ['state'],
          state: 'paused',
          pauseReason: 'requested',
          dailyCredits: 500,
          monthlyCredits: 10000,
        },
      ],
    });
  }

  async function openCost() {
    await openIsolated();
    await waitFor('[data-test-automation-cost-summary]', { timeout: 10000 });
  }

  const DAYS = '[data-test-automation-cost-chart="Day"]';
  const MONTHS = '[data-test-automation-cost-chart="Month"]';

  // A chart's y axis ticks, top first.
  function ticks(chart: string) {
    return Array.from(
      document.querySelectorAll(`${chart} [data-test-automation-cost-tick]`),
    ).map((tick) => tick.textContent?.trim());
  }

  test('a direct writer sees the month so far, yesterday and the average day, and a bar a day and a month on an axis the bars fill', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCharged();
    await openCost();

    assert.strictEqual(costURL?.searchParams.get('automation'), AUTOMATION);
    assert.strictEqual(costURL?.searchParams.get('realm'), testRealmURL);
    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText(
        'This month: 16 credits of 10,000 · Yesterday: 10 · Average day: 2',
        'the average counts the whole days since the first charge',
      );
    assert.dom('[data-test-automation-cost-empty]').doesNotExist();
    assert.dom(`${DAYS} [data-test-automation-cost-bar]`).exists({ count: 30 });
    assert
      .dom(`${MONTHS} [data-test-automation-cost-bar]`)
      .exists({ count: 12 });
    assert.deepEqual(
      ticks(DAYS),
      ['15', '10', '5', '0'],
      'the day axis reaches just past the tallest day, not up to the daily limit',
    );
    assert.deepEqual(
      ticks(MONTHS),
      ['400', '300', '200', '100', '0'],
      'the month axis reaches just past the tallest month',
    );
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit]`)
      .doesNotExist('a limit far above the bars draws no line');
    assert.dom(`${MONTHS} [data-test-automation-cost-limit]`).doesNotExist();
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit-above]`)
      .hasText('Daily limit 500, above the top of the chart');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit-above]`)
      .hasText('Monthly limit 10,000, above the top of the chart');
    assert
      .dom('[data-test-automation-cost-bar="2030-01-14"]')
      .hasAttribute(
        'aria-label',
        'Monday, January 14: 10 credits, AI 6, Run time 3, Outside calls 1, 2 runs',
      );
    assert
      .dom('[data-test-automation-cost-bar="2030-01-15"]')
      .hasAttribute('aria-label', /^Today, Tuesday, January 15: 4 credits/);
    assert
      .dom('[data-test-automation-cost-bar="2030-01"]')
      .hasAttribute(
        'aria-label',
        /^January 2030 so far: 16 credits, .*on pace for 33 credits/,
        'the month in progress keeps its pace a day to the month’s end',
      );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace]`)
      .exists('a pace under the top of the axis draws as a line');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-legend]`)
      .hasText(
        'On pace for 33 by month’s end',
        'the legend names the pace line with its figure',
      );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-above]`)
      .doesNotExist();
    assert
      .dom(`${DAYS} [data-test-automation-cost-pace]`)
      .doesNotExist('the day chart has no pace');
    assert
      .dom(`${DAYS} [data-test-automation-cost-pace-legend]`)
      .doesNotExist();
    assert
      .dom('[data-test-automation-cost-bar="2029-12"]')
      .hasAttribute(
        'aria-label',
        'December 2029: 300 credits, AI 300, 30 runs',
        'a month that has ended has no pace',
      );
    assert
      .dom('[data-test-automation-cost-change="2030-01-10"]')
      .exists('the day the automation paused is marked');
    assert
      .dom('[data-test-automation-cost-change="2030-01"]')
      .exists('so is the month');
    assert
      .dom('[data-test-automation-cost-bar="2030-01-10"]')
      .hasAttribute('aria-label', /Paused by a realm administrator/);
    assert
      .dom('[data-test-automation-cost-change="2030-01-14"]')
      .doesNotExist();
    assert.ok(
      (text(MONTHS) ?? '').includes('Jan 2030'),
      'January’s tick names its year in full, so it never reads as a day',
    );
    assert.strictEqual(
      costURL?.searchParams.get('span'),
      null,
      'the isolated view reads the months too',
    );
  });

  test('file traffic is a kind of its own, stacked on storage', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      days: {
        '2030-01-14': span({ ai: 6, storage: 2, fileTraffic: 90, indexing: 3 }),
      },
      months: {
        '2030-01': span({ ai: 6, storage: 2, fileTraffic: 90, indexing: 3 }),
      },
    });
    await openCost();

    let bar = '[data-test-automation-cost-bar="2030-01-14"]';
    assert
      .dom(bar)
      .hasAttribute(
        'aria-label',
        'Monday, January 14: 101 credits, AI 6, Storage 2, File traffic 90, Indexing 3, 0 runs',
      );
    assert.dom(DAYS).includesText('File traffic', 'the legend names it');
  });

  test('a limit the bars come near or pass shows as a line, and the axis takes in the limit and the tallest bar', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      days: {
        '2030-01-14': span({ ai: 420 }, 3),
        '2030-01-15': span({ ai: 600 }, 2),
      },
      months: {
        '2030-01': span({ ai: 2100 }, 5),
      },
      dailyCredits: 500,
      monthlyCredits: 3000,
    });
    await openCost();

    assert
      .dom(`${DAYS} [data-test-automation-cost-limit]`)
      .hasText('Daily limit 500', 'a day past the daily limit draws it');
    assert.deepEqual(
      ticks(DAYS),
      ['800', '600', '400', '200', '0'],
      'the axis covers the day past the limit',
    );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit]`)
      .hasText(
        'Monthly limit 3,000',
        'a month whose credits come near the monthly limit draws it',
      );
    assert.deepEqual(
      ticks(MONTHS),
      ['4,000', '3,000', '2,000', '1,000', '0'],
      'the axis takes in the limit, with room for the limit’s label',
    );
    assert.dom('[data-test-automation-cost-limit-above]').doesNotExist();
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace]`)
      .doesNotExist('a pace above the top of the axis draws no line');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-above]`)
      .hasText('On pace for 4,340 by month’s end, above the top of the chart');
  });

  test('a month whose credits stay under two thirds of the limit draws no limit line, however high its pace', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      months: { '2030-01': span({ ai: 1020 }, 5) },
      monthlyCredits: 3000,
    });
    await openCost();

    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit]`)
      .doesNotExist(
        'a pace of 2,108, past two thirds of the limit, brings in no limit line',
      );
    assert.deepEqual(
      ticks(MONTHS),
      ['1,250', '1,000', '750', '500', '250', '0'],
      'the axis follows the month’s credits',
    );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit-above]`)
      .hasText('Monthly limit 3,000, above the top of the chart');
    assert.dom(`${MONTHS} [data-test-automation-cost-pace]`).doesNotExist();
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-above]`)
      .hasText('On pace for 2,108 by month’s end, above the top of the chart');
  });

  test('a pace above every bar but under the top of the axis draws as a line', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      months: { '2030-01': span({ ai: 1200 }, 5) },
      monthlyCredits: 1800,
    });
    await openCost();

    assert.deepEqual(
      ticks(MONTHS),
      ['2,500', '2,000', '1,500', '1,000', '500', '0'],
      'the axis takes in the limit the month’s credits come near',
    );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit]`)
      .hasText('Monthly limit 1,800');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace]`)
      .exists('a pace past the tallest bar still draws within the axis');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-legend]`)
      .hasText('On pace for 2,480 by month’s end');
  });

  test('the month’s pace never stretches the axis, and a pace above the top of the axis draws no line', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      days: { '2030-01-15': span({ ai: 4, runTime: 1, indexing: 1 }, 1) },
      months: { '2030-01': span({ ai: 4, runTime: 1, indexing: 1 }, 1) },
      monthlyCredits: 100,
    });
    await openCost();

    assert.deepEqual(
      ticks(MONTHS),
      ['8', '6', '4', '2', '0'],
      'the month axis follows the credits charged, not the pace',
    );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace]`)
      .doesNotExist('a pace above the top of the axis draws no line');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-legend]`)
      .doesNotExist('the legend shows no key for a line the chart leaves out');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-above]`)
      .hasText('On pace for 12 by month’s end, above the top of the chart');
    assert
      .dom('[data-test-automation-cost-bar="2030-01"]')
      .hasAttribute(
        'aria-label',
        /^January 2030 so far: 6 credits, .*on pace for 12 credits/,
        'the bar’s name still says what the month is on pace for',
      );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit-above]`)
      .hasText('Monthly limit 100, above the top of the chart');
  });

  test('a limit the bars stay under two thirds of draws no line', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      days: { '2030-01-14': span({ ai: 300 }, 3) },
      dailyCredits: 500,
    });
    await openCost();

    assert
      .dom(`${DAYS} [data-test-automation-cost-limit]`)
      .doesNotExist('a day at 60% of the daily limit draws no line');
    assert.deepEqual(
      ticks(DAYS),
      ['400', '300', '200', '100', '0'],
      'the axis follows the tallest day',
    );
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit-above]`)
      .hasText('Daily limit 500, above the top of the chart');
  });

  test('a chart with no charges shows the limit on a round axis', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({});
    await openCost();

    assert
      .dom(`${DAYS} [data-test-automation-cost-limit]`)
      .hasText('Daily limit 500');
    assert.deepEqual(ticks(DAYS), ['600', '400', '200', '0']);
    assert
      .dom(`${MONTHS} [data-test-automation-cost-limit]`)
      .hasText('Monthly limit 10,000');
    assert.deepEqual(ticks(MONTHS), [
      '12.5K',
      '10K',
      '7.5K',
      '5K',
      '2.5K',
      '0',
    ]);
  });

  test('focusing a bar shows the total, each kind’s credits and share, and the runs, and a tap keeps the tip', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCharged();
    await openCost();

    let bar = '[data-test-automation-cost-bar="2030-01-14"]';
    let tip = `${DAYS} [data-test-automation-cost-tip]`;
    await focus(bar);
    let words = text(tip) ?? '';
    for (let expected of [
      'Monday, January 14',
      '10 credits',
      'AI 6 60%',
      'Run time 3 30%',
      'Outside calls 1 10%',
      '2 runs',
    ]) {
      assert.ok(words.includes(expected), `${expected} in ${words}`);
    }
    assert
      .dom(bar)
      .hasAttribute('aria-pressed', 'false', 'focus alone keeps nothing');
    assert
      .dom(tip)
      .hasAttribute(
        'aria-hidden',
        'true',
        'the bar’s name already says what the tip shows',
      );

    await click(bar);
    assert.dom(bar).hasAttribute('aria-pressed', 'true', 'a tap keeps the tip');
    await click(bar);
    assert.dom(tip).doesNotExist('a second tap lets go');

    await click(bar);
    await triggerKeyEvent(bar, 'keydown', 'Escape');
    assert.dom(tip).doesNotExist('Escape lets go of a kept tip');
    assert.dom(bar).hasAttribute('aria-pressed', 'false');
    assert
      .dom('[data-test-automation]')
      .exists('Escape on a bar leaves the card open');
  });

  test('Run nows and Previews stack by kind, faded and hatched, above the charges the limits count, and the limit and the pace read those charges alone', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      dailyCredits: 20,
      days: {
        '2030-01-14': span({ ai: 6 }, 1, { credits: { ai: 30 }, runs: 3 }),
        '2030-01-15': span({ ai: 4 }, 1, {
          credits: { ai: 45, runTime: 5 },
          runs: 2,
        }),
      },
      months: {
        '2030-01': span({ ai: 10 }, 2, {
          credits: { ai: 75, runTime: 5 },
          runs: 5,
        }),
      },
    });
    await openCost();

    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText(
        'This month: 10 credits of 10,000 · Yesterday: 6 · Average day: 6 · Run now and Preview this month: 80',
        'the month’s, yesterday’s and the average figures are what the limits count',
      );
    let day = `${DAYS} [data-test-automation-cost-bar="2030-01-14"]`;
    assert
      .dom(`${day} [data-test-automation-cost-segment]`)
      .exists({ count: 1 }, 'the AI the limits count');
    assert.dom(`${day} [data-test-automation-cost-segment="ai"]`).exists();
    assert
      .dom(`${day} [data-test-automation-cost-by-hand-segment]`)
      .exists({ count: 1 });
    assert
      .dom(`${day} [data-test-automation-cost-by-hand-segment="ai"]`)
      .exists('the Run nows’ and Previews’ AI, in the AI color');
    let today = `${DAYS} [data-test-automation-cost-bar="2030-01-15"]`;
    assert.deepEqual(
      Array.from(
        document.querySelectorAll(
          `${today} [data-test-automation-cost-by-hand-segment]`,
        ),
      ).map((segment) =>
        segment.getAttribute('data-test-automation-cost-by-hand-segment'),
      ),
      ['ai', 'runTime'],
      'the Run nows and Previews split by kind',
    );
    assert.deepEqual(
      ticks(DAYS),
      ['60', '40', '20', '0'],
      'the axis takes in the Run nows and Previews on top of each bar',
    );
    assert
      .dom(`${day} [data-test-automation-cost-stack]`)
      .hasAttribute('style', 'height: 60%');
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit]`)
      .hasText(
        'Daily limit 20',
        'the Run nows and Previews bring the bars near the limit, so the chart takes the limit in',
      );
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit-above]`)
      .doesNotExist();
    assert
      .dom(day)
      .hasAttribute(
        'aria-label',
        'Monday, January 14: 6 credits the limits count, AI 6, 1 run, Run now and Preview 30 credits, AI 30, 3 Run nows and Previews, which Boxel charges to the person who starts the run',
      );
    assert
      .dom(`${DAYS} [data-test-automation-cost-by-hand-legend]`)
      .hasText(
        'Faded and hatched: Run now and Preview, which Boxel charges to the person who starts the run',
      );
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace-legend]`)
      .hasText(
        'On pace for 21 by month’s end',
        'the pace projects the charges the limits count alone',
      );

    let tip = `${DAYS} [data-test-automation-cost-tip]`;
    await focus(day);
    let words = text(tip) ?? '';
    for (let expected of ['6 credits the limits count', 'AI 6 100%', '1 run']) {
      assert.ok(words.includes(expected), `${expected} in ${words}`);
    }
    assert
      .dom(`${tip} [data-test-automation-cost-tip-by-hand]`)
      .hasText(
        '30 credits Run now and Preview AI 30 3 Run nows and Previews, which Boxel charges to the person who starts the run',
      );

    let byHandCells = Array.from(
      document.querySelectorAll(
        `${DAYS} [data-test-automation-cost-table-by-hand]`,
      ),
    ).map((cell) => cell.textContent?.trim());
    assert.deepEqual(
      byHandCells.slice(-3),
      ['0', '30', '50'],
      'the table gives the Run nows and Previews apart',
    );
  });

  test('a month with Run nows and Previews alone isn’t empty, and draws no limit the bars stay far under', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({
      days: {
        '2030-01-15': span({}, 0, { credits: { ai: 12 }, runs: 1 }),
      },
      months: {
        '2030-01': span({}, 0, { credits: { ai: 12 }, runs: 1 }),
      },
    });
    await openCost();

    assert.dom('[data-test-automation-cost-empty]').doesNotExist();
    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText(
        'This month: 0 credits of 10,000 · Yesterday: 0 · Run now and Preview this month: 12',
      );
    assert
      .dom('[data-test-automation-cost-bar="2030-01-15"]')
      .hasAttribute(
        'aria-label',
        'Today, Tuesday, January 15: 0 credits the limits count, 0 runs, Run now and Preview 12 credits, AI 12, 1 Run now or Preview, which Boxel charges to the person who starts the run',
      );
    assert
      .dom(
        `${DAYS} [data-test-automation-cost-bar="2030-01-15"] [data-test-automation-cost-segment]`,
      )
      .doesNotExist();
    assert
      .dom(
        `${DAYS} [data-test-automation-cost-bar="2030-01-15"] [data-test-automation-cost-by-hand-segment="ai"]`,
      )
      .exists();
    assert.dom(`${DAYS} [data-test-automation-cost-limit]`).doesNotExist();
    assert
      .dom(`${DAYS} [data-test-automation-cost-limit-above]`)
      .hasText('Daily limit 500, above the top of the chart');
    assert
      .dom(`${MONTHS} [data-test-automation-cost-pace]`)
      .doesNotExist('nothing the limits count, so no pace');
  });

  test('a server that gives no Run nows or Previews shows no Run now and Preview segment or legend entry', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCharged();
    await openCost();

    assert.dom('[data-test-automation-cost-by-hand-segment]').doesNotExist();
    assert.dom('[data-test-automation-cost-by-hand-legend]').doesNotExist();
    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText(
        'This month: 16 credits of 10,000 · Yesterday: 10 · Average day: 2',
      );
  });

  test('an automation Boxel hasn’t charged says so, and limits the payer didn’t set draw no line', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({ dailyCredits: null, monthlyCredits: null });
    await openCost();

    assert
      .dom('[data-test-automation-cost-empty]')
      .hasText(
        'Boxel hasn’t charged anything for the automation in the last 12 months.',
      );
    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText('This month: 0 credits · Yesterday: 0');
    assert.dom('[data-test-automation-cost-limit]').doesNotExist();
    assert.dom('[data-test-automation-cost-limit-above]').doesNotExist();
    assert.dom('[data-test-automation-cost-pace]').doesNotExist();
    assert.deepEqual(
      ticks(DAYS),
      ['10', '5', '0'],
      'an axis with nothing to reach goes from 0 to 10',
    );
  });

  test('a cost read the realm server fails says so, and Boxel reads again', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    let failing = true;
    getService('network').virtualNetwork.mount(
      async (request: Request) =>
        failing && new URL(request.url).pathname.endsWith('/_automation-cost')
          ? new Response(JSON.stringify({ errors: [] }), { status: 500 })
          : null,
      { prepend: true },
    );
    answerCharged();
    await openIsolated();
    await waitFor('[data-test-automation-cost-unreachable]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-cost-unreachable]')
      .includesText('Boxel couldn’t read the cost')
      .includesText('Boxel tries again every few seconds.');

    failing = false;
    await waitFor('[data-test-automation-cost-summary]', { timeout: 10000 });
    assert.dom('[data-test-automation-cost-unreachable]').doesNotExist();
  });

  test('an automation that isn’t switched on shows the cost once Boxel has charged a Preview or a Run now', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    answerCost({
      dailyCredits: null,
      monthlyCredits: null,
      days: {
        '2030-01-15': span({}, 0, { credits: { ai: 7 }, runs: 1 }),
      },
      months: {
        '2030-01': span({}, 0, { credits: { ai: 7 }, runs: 1 }),
      },
    });
    await openCost();

    assert
      .dom('[data-test-automation-cost-summary]')
      .hasText(
        'This month: 0 credits · Yesterday: 0 · Run now and Preview this month: 7',
      );
    assert
      .dom(
        `${DAYS} [data-test-automation-cost-bar="2030-01-15"] [data-test-automation-cost-by-hand-segment="ai"]`,
      )
      .exists();
  });

  test('an automation that isn’t switched on and has no Previews or Run nows shows no cost', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    answerCost({ dailyCredits: null, monthlyCredits: null });
    await openIsolated();
    await waitUntil(() => costAsked > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-cost]').doesNotExist();
  });

  test("a viewer who isn't a direct writer sees no cost", async function (assert) {
    answerCharged();
    await openIsolated();
    await waitUntil(() => view.asked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-cost]').doesNotExist();
    assert.strictEqual(costAsked, 0, 'the view never reads the cost');
  });

  test('the embedded view shows a spark of the last 30 days and what today cost', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCharged();
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-cost]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-embedded-cost]')
      .includesText('Cost, last 30 days')
      .includesText('4 credits today');
    assert.strictEqual(
      costURL?.searchParams.get('span'),
      'days',
      'the spark reads the days alone',
    );
  });

  test('the embedded view’s spark counts the Run nows and Previews, even for an automation that isn’t switched on', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { switchedOn: false, lastRun: null, currentRun: null },
    };
    answerCost({
      dailyCredits: null,
      monthlyCredits: null,
      days: {
        '2030-01-15': span({}, 0, {
          credits: { ai: 9, runTime: 1 },
          runs: 2,
        }),
      },
      months: {
        '2030-01': span({}, 0, { credits: { ai: 9, runTime: 1 }, runs: 2 }),
      },
    });
    await openFormat('embedded');
    await waitFor('[data-test-automation-embedded-cost]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-embedded-cost]')
      .includesText('10 credits today');
  });

  test('the embedded view shows no spark for an automation Boxel hasn’t charged in 30 days', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    answerCost({});
    await openFormat('embedded');
    await waitUntil(() => costAsked > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-embedded-cost]').doesNotExist();
  });
});
