import {
  click,
  fillIn,
  settled,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import windowMock from 'ember-window-mock';
import { module, test } from 'qunit';

import { testRealmURL } from '../helpers';
import {
  setupAutomationView,
  AUTOMATION,
  AUTOMATION_MODULE,
  trigger,
  automationJSON,
  ACTIVE,
  openIsolated,
  text,
  waitForStatus,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

import { stubWindowOpen } from '../helpers/window-open';

module('Acceptance | automation view | switching on', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  // What the realm server's switch-on estimate answers, and each request
  // the screen makes of the switch-on and resume routes.
  let estimateAnswer: { status: number; body: Record<string, unknown> };
  let posted: { route: string; body: any }[];
  let postAnswer: { status: number; body: Record<string, unknown> };

  function estimate(attributes: Record<string, unknown> = {}) {
    return {
      status: 200,
      body: {
        data: {
          type: 'automation-estimate',
          id: AUTOMATION,
          attributes: {
            switchedOn: false,
            monthlyCredits: 10,
            estimate: {
              pricingVersion: 'test',
              credits: 1234,
              perRun: { totalCredits: 4.2 },
              unboundedRunsPerMonth: 730,
              boundedRunsPerMonth: 30,
              onceRuns: 1,
              webhookTriggers: ['push'],
              triggers: [],
              uncountedChargeKinds: ['run_indexing', 'storage', 'file_traffic'],
            },
            ...attributes,
          },
        },
      },
    };
  }

  // The monthly limit the card holds, as the realm server reads it: the
  // card's own source in the test realm.
  async function cardCap(): Promise<number | null> {
    let response = await getService('network').virtualNetwork.fetch(
      `${AUTOMATION}.json`,
      { headers: { Accept: 'application/vnd.card+source' } },
    );
    let doc = await response.json();
    return doc.data.attributes.caps?.monthlyCredits ?? null;
  }

  hooks.beforeEach(function () {
    estimateAnswer = estimate();
    posted = [];
    postAnswer = { status: 201, body: { data: { type: 'automation' } } };
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        let route = url.pathname.split('/').pop() ?? '';
        if (
          route !== '_automation-switch-on' &&
          route !== '_automation-resume'
        ) {
          return null;
        }
        if (request.method === 'GET') {
          let answer = estimateAnswer;
          if (answer.status === 200) {
            let attributes = (answer.body as any).data.attributes;
            attributes.monthlyCredits = await cardCap();
          }
          return new Response(JSON.stringify(answer.body), {
            status: answer.status,
            headers: { 'content-type': 'application/json' },
          });
        }
        posted.push({ route, body: await request.json() });
        return new Response(JSON.stringify(postAnswer.body), {
          status: postAnswer.status,
          headers: { 'content-type': 'application/json' },
        });
      },
      { prepend: true },
    );
  });

  async function openScreen(status: Record<string, unknown>) {
    view.answer = { status: 200, attributes: status };
    await openIsolated();
    await waitForStatus();
    await click('[data-test-automation-switch-on]');
    await waitFor(
      '[data-test-automation-switch-on-estimate], [data-test-automation-switch-on-estimate-failure]',
      { timeout: 10000 },
    );
  }

  const OFF = { switchedOn: false, lastRun: null, currentRun: null };

  test('the screen shows the estimate, what the estimate leaves out, the monthly limit and who pays', async function (assert) {
    await openScreen(OFF);
    assert
      .dom('[data-test-automation-switch-on]')
      .hasText(
        'Turn on',
        'an automation nobody turned on offers to turn the automation on',
      );
    assert
      .dom('[data-test-automation-switch-on-fact="estimate"]')
      .hasText('1,234 credits a month');
    assert
      .dom('[data-test-automation-switch-on-fact="perRun"]')
      .hasText('5 credits', 'the most one run can cost, rounded up');
    assert
      .dom('[data-test-automation-switch-on-fact="runs"]')
      .hasText('761 runs a month');
    assert
      .dom('[data-test-automation-switch-on-fact="preview"]')
      .hasText('No Preview yet');
    assert
      .dom('[data-test-automation-switch-on-left-out]')
      .includesText('The indexing that each run’s saves cause.')
      .includesText('The daily storage of the files the runs create.')
      .includesText('This automation has webhook triggers: push');
    assert
      .dom('[data-test-automation-switch-on-cap]')
      .hasValue('10', 'the monthly limit starts as the card’s own');
    assert
      .dom('[data-test-automation-switch-on-payer]')
      .includesText('Boxel charges every scheduled run')
      .includesText(
        'Pausing the automation doesn’t stop the storage charge; turning off the automation or deleting the files does.',
      );
    assert.dom('[data-test-automation-switch-on-reconfirm]').doesNotExist();
  });

  test('the estimate shows what the viewer’s last Preview cost, beside the estimate', async function (assert) {
    estimateAnswer = estimate();
    (estimateAnswer.body as any).data.attributes.estimate.recentPreviewCredits =
      7;
    await openScreen(OFF);
    assert
      .dom('[data-test-automation-switch-on-fact="preview"]')
      .hasText('7 credits');
    assert
      .dom('[data-test-automation-switch-on-fact="estimate"]')
      .hasText('1,234 credits a month', 'the Preview is not in the estimate');
  });

  test('turning on agrees to the card’s monthly limit and closes the screen', async function (assert) {
    await openScreen(OFF);
    await click('[data-test-automation-switch-on-confirm]');
    await waitUntil(() => posted.length > 0, { timeout: 10000 });
    await settled();
    assert.deepEqual(posted, [
      {
        route: '_automation-switch-on',
        body: {
          data: {
            type: 'automation',
            id: AUTOMATION,
            attributes: { realm: testRealmURL, monthlyCredits: 10 },
          },
        },
      },
    ]);
    // A closed dialog keeps its content in the page; what closes is the
    // dialog element.
    assert
      .dom('dialog[open] [data-test-automation-switch-on-screen]')
      .doesNotExist('the screen closes');
  });

  test('a missing monthly limit is refused before anything is sent', async function (assert) {
    await openScreen(OFF);
    await fillIn('[data-test-automation-switch-on-cap]', '');
    await click('[data-test-automation-switch-on-confirm]');
    assert
      .dom('[data-test-automation-switch-on-screen]')
      .includesText(
        'Enter a monthly limit. Boxel turns an automation on only with a monthly limit.',
      );
    assert.deepEqual(posted, [], 'the screen sends nothing');
  });

  test('another monthly limit is written to the card before the automation is turned on at that limit', async function (assert) {
    await openScreen(OFF);
    await fillIn('[data-test-automation-switch-on-cap]', '40');
    await click('[data-test-automation-switch-on-confirm]');
    await waitUntil(() => posted.length > 0, { timeout: 20000 });
    assert.strictEqual(await cardCap(), 40, 'the card holds the new limit');
    assert.strictEqual(
      posted[0].body.data.attributes.monthlyCredits,
      40,
      'and the switch-on agrees to that limit',
    );
  });

  test('another monthly limit is written as that one field, keeping what the card’s file holds besides it', async function (assert) {
    let patches: { method: string; body: any }[] = [];
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        if (request.url === AUTOMATION && request.method === 'PATCH') {
          patches.push({
            method: request.method,
            body: await request.clone().json(),
          });
        }
        return null;
      },
      { prepend: true },
    );
    // The card's file holds another schedule and another run time limit
    // than the fixture, which the write of the monthly limit leaves in
    // place.
    await view.realm.write(
      'automations/nightly.json',
      JSON.stringify({
        ...automationJSON,
        data: {
          ...automationJSON.data,
          attributes: {
            ...automationJSON.data.attributes,
            triggers: [
              trigger('cron', { label: 'nightly', expression: '0 4 * * *' }),
            ],
            caps: { ...automationJSON.data.attributes.caps, seconds: 120 },
          },
        },
      }),
    );
    await openScreen(OFF);
    await fillIn('[data-test-automation-switch-on-cap]', '40');
    await click('[data-test-automation-switch-on-confirm]');
    await waitUntil(() => posted.length > 0, { timeout: 20000 });
    assert.strictEqual(patches.length, 1, 'the screen writes the card once');
    assert.deepEqual(
      patches[0].body.data.attributes,
      { caps: { monthlyCredits: 40 } },
      'the write names the monthly limit alone',
    );
    assert.deepEqual(
      patches[0].body.data.meta.adoptsFrom,
      { module: AUTOMATION_MODULE, name: 'Automation' },
      'and the card’s type, which a write names',
    );
    let response = await getService('network').virtualNetwork.fetch(
      `${AUTOMATION}.json`,
      { headers: { Accept: 'application/vnd.card+source' } },
    );
    let { attributes } = (await response.json()).data;
    assert.strictEqual(attributes.caps.monthlyCredits, 40);
    assert.strictEqual(
      attributes.caps.seconds,
      120,
      'the file keeps its run time limit',
    );
    assert.deepEqual(
      attributes.triggers.map((t: { expression: string }) => t.expression),
      ['0 4 * * *'],
      'and so does the schedule',
    );
  });

  test('a monthly limit below the card’s daily limit is refused before anything is written or sent', async function (assert) {
    await openScreen(OFF);
    await fillIn('[data-test-automation-switch-on-cap]', '3');
    await click('[data-test-automation-switch-on-confirm]');
    assert
      .dom('[data-test-automation-switch-on-screen]')
      .includesText(
        'The monthly limit can’t be below the daily limit of 5 credits.',
      );
    assert.deepEqual(posted, [], 'the screen sends nothing');
    assert.strictEqual(await cardCap(), 10, 'the card keeps its limit');
  });

  test('a limit below the estimate says Boxel may stop starting runs before the month ends', async function (assert) {
    await openScreen(OFF);
    await fillIn('[data-test-automation-switch-on-cap]', '5');
    assert
      .dom('[data-test-automation-switch-on-screen]')
      .includesText(
        'The limit is below the estimate, so Boxel may stop starting runs before the month ends.',
      );
  });

  test('an automation paused for a raised limit or batched AI resumes through the screen, which says why', async function (assert) {
    postAnswer = { status: 200, body: { data: { type: 'automation' } } };
    await openScreen({
      ...ACTIVE,
      state: 'paused',
      pauseReason: 'caps-raised',
    });
    assert.dom('[data-test-automation-switch-on]').hasText('Review and resume');
    assert
      .dom('[data-test-automation-switch-on-reconfirm]')
      .hasText(
        'Someone raised one of the automation’s limits above what the payer agreed to, so Boxel paused the automation. Resuming the automation makes you the payer of the new limits.',
      );
    assert
      .dom('[data-test-automation-switch-on-confirm]')
      .hasText('Resume and pay');
    await click('[data-test-automation-switch-on-confirm]');
    await waitUntil(() => posted.length > 0, { timeout: 10000 });
    assert.strictEqual(posted[0].route, '_automation-resume');
    assert.strictEqual(posted[0].body.data.attributes.monthlyCredits, 10);
  });

  test('the screen says why Boxel paused an automation whose card turned on batched AI', async function (assert) {
    await openScreen({
      ...ACTIVE,
      state: 'paused',
      pauseReason: 'batched-ai-enabled',
    });
    assert
      .dom('[data-test-automation-switch-on-reconfirm]')
      .hasText(
        'Someone turned on batched AI after the payer agreed to the automation’s limits, so Boxel paused the automation. Resuming the automation makes you the payer, with batched AI on.',
      );
  });

  test('an active automation offers no switch-on screen', async function (assert) {
    view.answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitForStatus();
    assert.dom('[data-test-automation-switch-on]').doesNotExist();
  });

  test('an automation paused for a reason other than a raised limit or batched AI offers no switch-on screen', async function (assert) {
    view.answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    await openIsolated();
    await waitForStatus();
    assert.dom('[data-test-automation-state="Paused"]').exists();
    assert
      .dom('[data-test-automation-switch-on]')
      .doesNotExist('a pause someone asked for resumes without the screen');
  });

  test('an estimate the realm server refuses shows the server’s message and can be read again', async function (assert) {
    estimateAnswer = {
      status: 503,
      body: {
        errors: [
          'this server has no prices, so it can neither estimate nor admit automation runs until its pricing is fixed',
        ],
      },
    };
    await openScreen(OFF);
    assert
      .dom('[data-test-automation-switch-on-estimate-failure]')
      .includesText('Boxel couldn’t read the estimate')
      .includesText('this server has no prices');
    estimateAnswer = estimate();
    await click('[data-test-automation-switch-on-retry]');
    await waitFor('[data-test-automation-switch-on-estimate]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-switch-on-fact="estimate"]')
      .hasText('1,234 credits a month');
  });

  module('key approvals', function () {
    const INBOX = { module: `${testRealmURL}inbox`, name: 'Inbox' };
    const SHARE = {
      id: 'share-1',
      label: 'Team GitHub',
      owner: '@writer:localhost',
    };

    function keyApprovals(
      operations: Record<string, unknown>[],
      approved = false,
    ) {
      return { approved, version: 'v1.40', operations };
    }
    const APPROVED = {
      operation: 'listPRs',
      targetType: INBOX,
      state: 'approved',
    };
    const PAYER_MISSING = {
      operation: 'listIssues',
      targetType: INBOX,
      state: 'missing',
      missing: [{ slot: 'userKey', canApprove: 'payer' }],
    };
    const OTHER_MISSING = {
      operation: 'postComment',
      targetType: INBOX,
      state: 'missing',
      missing: [
        { slot: 'apiKey', canApprove: 'another-key-owner', shares: [SHARE] },
      ],
    };
    const NOBODY_YET = {
      operation: 'postComment',
      targetType: INBOX,
      state: 'missing',
      missing: [{ slot: 'apiKey', canApprove: 'nobody-yet' }],
    };

    function keyStates() {
      return [
        ...document.querySelectorAll(
          '[data-test-automation-switch-on-key-state]',
        ),
      ].map((e) => e.getAttribute('data-test-automation-switch-on-key-state'));
    }

    test('every key approved: the screen lists each operation as approved, and turning on closes the screen', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([APPROVED], true),
      });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([APPROVED], true) },
        },
      };
      await openScreen(OFF);
      assert.deepEqual(keyStates(), ['Approved']);
      assert
        .dom('[data-test-automation-switch-on-payer-approves]')
        .doesNotExist();
      await click('[data-test-automation-switch-on-confirm]');
      await waitUntil(() => posted.length > 0, { timeout: 10000 });
      await settled();
      assert
        .dom('dialog[open] [data-test-automation-switch-on-screen]')
        .doesNotExist('the screen closes');
      assert.deepEqual(calls, [], 'no secure window opens');
    });

    test('approvals the payer gives: the screen shows the changes and the code before Approve opens the popup, and shows the automation as on once the approvals land', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([APPROVED, PAYER_MISSING]),
      });
      postAnswer = {
        status: 201,
        body: {
          data: {
            type: 'automation',
            attributes: { state: 'waiting-for-key-approval' },
          },
          meta: { keyApprovals: keyApprovals([APPROVED, PAYER_MISSING]) },
        },
      };
      await openScreen(OFF);
      assert.deepEqual(keyStates(), ['Approved', 'You approve']);
      assert
        .dom('[data-test-automation-switch-on-payer-approves]')
        .includesText(
          'Once the automation is on, Boxel shows what you approve and a code to check, and you approve the calls the automation makes with your keys in a popup.',
        );
      await click('[data-test-automation-switch-on-confirm]');
      await waitFor('[data-test-automation-switch-on-waiting]', {
        timeout: 10000,
      });
      await waitFor('[data-test-automation-switch-on-reopen-window]', {
        timeout: 10000,
      });
      let callout = '[data-test-automation-switch-on-approve-keys]';
      assert
        .dom(`${callout} [data-test-automation-approval-code]`)
        .hasText('K7-4QF');
      assert
        .dom(`${callout} [data-test-automation-approval-line]`)
        .exists({ count: 2 });
      assert.deepEqual(calls, [], 'no popup opens before the person asks');
      // An edit to the script changes the code, and leaves the key approvals
      // the switch-on route answers the same.
      view.approval = { lines: ['The script changed'], code: 'AB-CDE' };
      window.dispatchEvent(new Event('focus'));
      await waitUntil(
        () =>
          text(`${callout} [data-test-automation-approval-code]`)?.trim() ===
          'AB-CDE',
        { timeout: 10000 },
      );
      assert
        .dom(`${callout} [data-test-automation-approval-line]`)
        .hasText('The script changed');
      assert.true(
        view.askedApprovals.every((automation) => automation === AUTOMATION),
        'each read names only the automation the popup opens for',
      );
      await click('[data-test-automation-switch-on-reopen-window]');
      await waitUntil(() => calls.length > 0, { timeout: 10000 });
      assert.strictEqual(calls.length, 1, 'one popup opens');
      let opened = new URL(calls[0].url);
      assert.strictEqual(opened.pathname.split('/').pop(), 'approve');
      assert.deepEqual(
        Object.fromEntries(new URLSearchParams(opened.hash.slice(1))),
        {
          automation: AUTOMATION,
          reason: 'To approve the calls the automation makes with your keys',
        },
        'for the automation, which the window reads the missing approvals of',
      );
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .includesText('Approve the calls in the popup');
      assert.deepEqual(keyStates(), ['Approved', 'Waiting for you']);

      estimateAnswer = estimate({
        switchedOn: true,
        keyApprovals: keyApprovals(
          [
            APPROVED,
            { ...PAYER_MISSING, state: 'approved', missing: undefined },
          ],
          true,
        ),
      });
      window.dispatchEvent(new Event('focus'));
      await waitFor('[data-test-automation-switch-on-active]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-switch-on-active]')
        .includesText('The automation is on');
      assert.deepEqual(keyStates(), ['Approved', 'Approved']);
      await click('[data-test-automation-switch-on-close]');
      assert
        .dom('dialog[open] [data-test-automation-switch-on-screen]')
        .doesNotExist('the screen closes');
    });

    test('closing the screen while Approve waits for the code opens no popup', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([PAYER_MISSING]),
      });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([PAYER_MISSING]) },
        },
      };
      await openScreen(OFF);
      await click('[data-test-automation-switch-on-confirm]');
      let approve = '[data-test-automation-switch-on-reopen-window]';
      await waitFor(approve, { timeout: 10000 });
      let answerReads!: () => void;
      view.holdApprovalReads = new Promise(
        (resolve) => (answerReads = resolve),
      );
      try {
        let reads = view.askedApprovals.length;
        window.dispatchEvent(new Event('focus'));
        await waitUntil(() => view.askedApprovals.length > reads, {
          timeout: 10000,
        });
        document.querySelector<HTMLElement>(approve)!.click();
        await waitFor(`${approve}[aria-disabled="true"]`, { timeout: 10000 });
        document
          .querySelector<HTMLElement>('[data-test-automation-switch-on-close]')!
          .click();
        await waitUntil(() => !document.querySelector(approve), {
          timeout: 10000,
        });
      } finally {
        view.holdApprovalReads = undefined;
        answerReads();
      }
      // The popup opens a moment after the read answers, so give it one.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await settled();
      assert.deepEqual(calls, []);
    });

    test('a secure window the browser blocks: the screen says so and offers to open the window', async function (assert) {
      let stub = stubWindowOpen(windowMock);
      stub.state.blocked = true;
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([PAYER_MISSING]),
      });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([PAYER_MISSING]) },
        },
      };
      await openScreen(OFF);
      await click('[data-test-automation-switch-on-confirm]');
      await waitFor('[data-test-automation-switch-on-reopen-window]', {
        timeout: 10000,
      });
      await click('[data-test-automation-switch-on-reopen-window]');
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .includesText('The browser blocked the popup')
        .includesText('The browser kept Boxel from opening the popup.')
        .doesNotIncludeText('secure window');
      assert
        .dom('[data-test-automation-switch-on-reopen-window]')
        .hasText('Approve');
      stub.state.blocked = false;
      await click('[data-test-automation-switch-on-reopen-window]');
      await waitUntil(() => stub.calls.length === 2, { timeout: 10000 });
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .includesText('Boxel opened a popup');
    });

    test('a popup that fails to open: Approve tries the approve popup again, and a failed Share a key leaves the approve callout as it was', async function (assert) {
      stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([PAYER_MISSING]),
      });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([PAYER_MISSING, NOBODY_YET]) },
        },
      };
      await openScreen(OFF);
      await click('[data-test-automation-switch-on-confirm]');
      await waitFor('[data-test-automation-switch-on-reopen-window]', {
        timeout: 10000,
      });
      await click('[data-test-automation-switch-on-reopen-window]');
      // Rereading the switch-on route keeps the key nobody has shared yet.
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([PAYER_MISSING, NOBODY_YET]),
      });
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .includesText('Boxel opened a popup');

      let secureWindow = getService('secure-window');
      secureWindow.open = () => {
        throw new Error('the popup failed');
      };
      await click('[data-test-automation-switch-on-reopen-window]');
      await waitFor('[data-test-automation-switch-on-window-failure]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-switch-on-window-failure]')
        .includesText('Boxel couldn’t open the popup')
        .includesText('the popup failed');
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .includesText(
          'Press Approve to try opening the popup again, and then approve the calls the automation makes with your keys, in one step.',
        );

      await click(
        '[data-test-automation-switch-on-no-share] [data-test-automation-switch-on-share-key]',
      );
      await waitFor('[data-test-automation-switch-on-window-failure]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .doesNotIncludeText(
          'Press Approve to try opening the popup again',
          'the share popup failed, not the approve popup',
        )
        .includesText('Boxel opened a popup');
    });

    test('a suspended share waits on the share’s owner, and never opens the secure window for the payer', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      let suspended = {
        ...PAYER_MISSING,
        missing: [
          {
            slot: 'apiKey',
            canApprove: 'payer',
            shares: [
              { ...SHARE, owner: '@testuser:localhost', suspended: true },
            ],
          },
        ],
      };
      estimateAnswer = estimate({ keyApprovals: keyApprovals([suspended]) });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([suspended]) },
        },
      };
      await openScreen(OFF);
      assert.deepEqual(keyStates(), ['Share suspended']);
      assert
        .dom('[data-test-automation-switch-on-key-detail]')
        .hasText(
          'A realm administrator resumes the shared key Team GitHub, or replaces the shared key with another key, before anyone approves the call.',
        );
      assert
        .dom('[data-test-automation-switch-on-payer-approves]')
        .doesNotExist();
      await click('[data-test-automation-switch-on-confirm]');
      await waitFor('[data-test-automation-switch-on-waiting]', {
        timeout: 10000,
      });
      assert.deepEqual(calls, [], 'no secure window opens');
    });

    test('an approval another person gives: the screen names the key and its owner, and the automation switches on waiting with no secure window', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([OTHER_MISSING]),
      });
      postAnswer = {
        status: 201,
        body: {
          data: { type: 'automation' },
          meta: { keyApprovals: keyApprovals([OTHER_MISSING]) },
        },
      };
      await openScreen(OFF);
      assert.deepEqual(keyStates(), ['Another person approves']);
      assert
        .dom('[data-test-automation-switch-on-key-detail]')
        .hasText('@writer:localhost approves the use of the key Team GitHub.');
      assert
        .dom('[data-test-automation-switch-on-other-approvers]')
        .includesText(
          '@writer:localhost approves the automation’s use of the key Team GitHub.',
        )
        .includesText(
          'The automation waits and runs nothing until all approvals are in place.',
        );
      await click('[data-test-automation-switch-on-confirm]');
      await waitFor('[data-test-automation-switch-on-waiting]', {
        timeout: 10000,
      });
      assert.deepEqual(calls, [], 'no secure window opens');
      assert
        .dom('[data-test-automation-switch-on-approve-keys]')
        .doesNotExist();
    });

    test('a share’s owner the viewer may not see is named as the owner of the key', async function (assert) {
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([
          {
            ...OTHER_MISSING,
            missing: [
              {
                slot: 'apiKey',
                canApprove: 'another-key-owner',
                shares: [{ ...SHARE, owner: null }],
              },
            ],
          },
        ]),
      });
      await openScreen(OFF);
      assert
        .dom('[data-test-automation-switch-on-key-detail]')
        .hasText(
          'The owner of the key approves the use of the key Team GitHub.',
        );
    });

    test('no share yet: the screen says a realm administrator shares a key, and Share a key opens the secure window’s share page', async function (assert) {
      let { calls } = stubWindowOpen(windowMock);
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([NOBODY_YET]),
      });
      await openScreen(OFF);
      assert.deepEqual(keyStates(), ['No key shared']);
      assert
        .dom('[data-test-automation-switch-on-no-share]')
        .includesText(
          'The automation calls a service with a key that a realm administrator shares with the realm, and nobody has shared a key yet.',
        )
        .includesText(
          'Share a key with the realm first, and then turn on the automation.',
        );
      assert
        .dom('[data-test-automation-switch-on-confirm]')
        .doesNotExist('the screen can’t turn the automation on yet');
      assert
        .dom('[data-test-automation-switch-on-share-key]')
        .exists({ count: 1 })
        .hasText('Share a key', 'Share a key is the primary action');
      await click('[data-test-automation-switch-on-share-key]');
      await waitUntil(() => calls.length > 0, { timeout: 10000 });
      let opened = new URL(calls[0].url);
      assert.strictEqual(opened.pathname.split('/').pop(), 'share-key');
      assert.strictEqual(
        new URLSearchParams(opened.hash.slice(1)).get('realm'),
        testRealmURL,
      );

      // A realm administrator shares a key meanwhile; coming back to the
      // page reads the key approvals again.
      estimateAnswer = estimate({
        keyApprovals: keyApprovals([PAYER_MISSING]),
      });
      window.dispatchEvent(new Event('focus'));
      await waitUntil(() => keyStates().join() === 'You approve', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-switch-on-confirm]')
        .exists('the screen can turn the automation on once a key is shared');
    });
  });

  test('a switch-on the realm server refuses shows the server’s message, and the screen stays open', async function (assert) {
    postAnswer = {
      status: 422,
      body: {
        errors: [
          'the automation card sets no monthly credit cap (caps.monthlyCredits); set one on the card before switching it on',
        ],
      },
    };
    await openScreen(OFF);
    await click('[data-test-automation-switch-on-confirm]');
    await waitFor('[data-test-automation-switch-on-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-switch-on-failure]')
      .includesText('Boxel didn’t turn the automation on')
      .includesText('the automation card sets no monthly credit cap');
    assert
      .dom('dialog[open] [data-test-automation-switch-on-screen]')
      .exists('the screen stays open');
  });
});
