import { click, waitFor, waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import { testRealmInfo } from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import { testRealmURL, visitOperatorMode } from '../helpers';

import {
  setupAutomationView,
  AUTOMATION,
  automationJSON,
  ACTIVE,
  run,
  openIsolated,
  text,
} from '../helpers/automation-view';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupApplicationTest } from '../helpers/setup';

import type { Run } from '../helpers/automation-view';

// The controls a direct writer drives the automation with, each a POST to
// one of the realm server's automation routes, which an in-browser test
// can't answer: each test says what the routes answer.
module('Acceptance | automation view | controls', function (hooks) {
  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  let view = setupAutomationView(hooks);

  let posted: { route: string; body: any }[];
  let postAnswer: { status: number; body: Record<string, unknown> };
  let listedRuns: Run[];
  // The runs a page lists, by page number, when the runs fill more than
  // one page; otherwise `listedRuns` is the one page.
  let pagedRuns: Run[][] | undefined;
  // Each run's report, and each staged file's bytes by path, as the realm
  // server's console reads answer them.
  let reports: Map<string, Record<string, unknown>>;
  let previewFiles: Map<string, Uint8Array>;

  const CONTROL_ROUTES = [
    '_automation-preview',
    '_automation-run-now',
    '_automation-pause',
    '_automation-resume',
    '_automation-remove',
    '_automation-run-cancel',
  ];

  hooks.beforeEach(function () {
    posted = [];
    postAnswer = { status: 200, body: { data: { type: 'automation' } } };
    listedRuns = [];
    pagedRuns = undefined;
    reports = new Map();
    previewFiles = new Map();
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        let route = url.pathname.split('/').pop() ?? '';
        if (route === '_automation-runs') {
          // `run` asks for the page that lists that run, as the route
          // answers it.
          let named = url.searchParams.get('run');
          let namedPage = named
            ? (pagedRuns ?? [listedRuns]).findIndex((runs) =>
                runs.some(({ id }) => id === named),
              ) + 1
            : 0;
          let page = namedPage || Number(url.searchParams.get('page') ?? '1');
          let runs = pagedRuns ? (pagedRuns[page - 1] ?? []) : listedRuns;
          return new Response(
            JSON.stringify({
              data: runs.map(({ id, ...attributes }) => ({
                type: 'automation-run-item',
                id,
                attributes,
              })),
              meta: {
                directWriter: true,
                page,
                pages: pagedRuns?.length ?? 1,
                total: pagedRuns ? pagedRuns.flat().length : runs.length,
              },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (route === '_automation-run-report') {
          let id = url.searchParams.get('run') ?? '';
          let attributes = reports.get(id);
          if (attributes) {
            return new Response(
              JSON.stringify({
                data: { type: 'automation-run-report', id, attributes },
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            );
          }
        }
        if (route === '_automation-preview-file') {
          // A file staged in another workspace is keyed by its URL.
          let bytes = previewFiles.get(
            `${url.searchParams.get('stagedRealm') ?? ''}${url.searchParams.get('path') ?? ''}`,
          );
          return bytes
            ? new Response(new Blob([new Uint8Array(bytes)]), {
                status: 200,
                headers: { 'content-type': 'application/octet-stream' },
              })
            : new Response(JSON.stringify({ errors: ['no such file'] }), {
                status: 404,
                headers: { 'content-type': 'application/json' },
              });
        }
        // An opened run reads its log, which these tests don't look at.
        if (
          route === '_automation-run-report' ||
          route === '_automation-run-log' ||
          route === '_automation-storage'
        ) {
          return new Response(JSON.stringify({ errors: ['not here'] }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (!CONTROL_ROUTES.includes(route) || request.method !== 'POST') {
          return null;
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

  const OFF = { switchedOn: false, lastRun: null, currentRun: null };
  const PAUSED = { ...ACTIVE, state: 'paused', pauseReason: 'requested' };
  const OPEN_BATCHES = {
    openBatches: [
      {
        batchId: 'batch_soon',
        deadline: '2030-01-01T11:00:00.000Z',
        requestCount: 3,
        held: false,
      },
      {
        batchId: 'batch_late',
        deadline: '2030-01-01T12:00:00.000Z',
        requestCount: 1,
        held: false,
      },
    ],
    openBatchCount: 2,
  };

  async function openControls(status: Record<string, unknown>) {
    view.answer = { status: 200, attributes: status };
    await openIsolated();
    await waitFor('[data-test-automation-controls]', { timeout: 10000 });
  }

  // The automation's card with no monthly limit.
  async function writeWithoutMonthlyLimit() {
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
              monthlyCredits: null,
            },
          },
        },
      }),
    );
  }

  // The realm tells its direct writers that the automation's row changed.
  function changed() {
    view.mockMatrixUtils.simulateRemoteMessage(
      view.mockMatrixUtils.getRoomIdForRealmAndUser(
        testRealmURL,
        '@testuser:localhost',
      ),
      testRealmInfo.realmUserId!,
      {
        eventName: 'automation',
        automation: AUTOMATION,
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
  }

  function controls() {
    return [...document.querySelectorAll('[data-test-automation-control]')].map(
      (el) => el.getAttribute('data-test-automation-control'),
    );
  }

  async function ask(control: string) {
    await click(`[data-test-automation-control="${control}"]`);
    await waitFor(`[data-test-automation-confirm="${control}"]`, {
      timeout: 10000,
    });
  }

  async function confirm(control: string) {
    await click(
      `[data-test-automation-confirm="${control}"] [data-test-pretui-alertdialog-confirm]`,
    );
    await waitUntil(() => posted.length > 0, { timeout: 10000 });
  }

  function dialogText(control: string) {
    return text(`[data-test-automation-confirm="${control}"]`) ?? '';
  }

  test("a viewer who isn't a direct writer gets no controls", async function (assert) {
    await openIsolated();
    await waitFor('[data-test-automation-who-pays]', { timeout: 10000 });
    assert.dom('[data-test-automation-controls]').doesNotExist();
  });

  test('an automation nobody switched on offers Preview, Run now and Turn on', async function (assert) {
    await openControls(OFF);
    assert.deepEqual(controls(), ['preview', 'run-now']);
    assert
      .dom('[data-test-automation-controls] [data-test-automation-switch-on]')
      .hasText('Turn on', 'Turn on sits beside Preview and Run now');
  });

  test('an active automation offers Preview, Run now, Pause and Turn off', async function (assert) {
    await openControls(ACTIVE);
    assert.deepEqual(controls(), ['preview', 'run-now', 'pause', 'turn-off']);
  });

  test('a paused automation offers Resume in place of Pause', async function (assert) {
    await openControls(PAUSED);
    assert.deepEqual(controls(), ['preview', 'run-now', 'resume', 'turn-off']);
  });

  test('an automation paused for a raised limit resumes through the switch-on screen, not the Resume control', async function (assert) {
    await openControls({ ...PAUSED, pauseReason: 'caps-raised' });
    assert.deepEqual(controls(), ['preview', 'run-now', 'turn-off']);
    assert.dom('[data-test-automation-switch-on]').exists();
  });

  test('Preview asks first, starts a Preview for this click, and opens the Preview’s row under Runs', async function (assert) {
    postAnswer = {
      status: 202,
      body: { data: { type: 'automation-run', id: 'run-preview' } },
    };
    await openControls(ACTIVE);
    await ask('preview');
    assert.true(
      dialogText('preview').includes(
        'Boxel runs the script now and saves nothing',
      ),
      'the confirmation says a Preview saves nothing',
    );
    assert.true(
      dialogText('preview').includes(
        'Boxel charges you for running the Preview.',
      ),
      'the confirmation says who pays',
    );
    listedRuns = [
      run('run-preview', {
        startedBy: 'preview',
        trigger: null,
        slot: null,
        state: 'running',
        finishedAt: null,
      }),
    ];
    await confirm('preview');
    assert.strictEqual(posted[0].route, '_automation-preview');
    assert.strictEqual(posted[0].body.data.id, AUTOMATION);
    assert.strictEqual(
      typeof posted[0].body.data.attributes.click,
      'string',
      'the request names the click',
    );
    await waitFor('[data-test-automation-control-done="preview"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-control-done="preview"]')
      .includesText(
        'A Preview saves nothing to the workspace, and still sends the script’s calls to outside services.',
      );
    await waitUntil(
      () =>
        document
          .querySelector('[data-test-automation-run="run-preview"]')
          ?.closest('li')
          ?.querySelector('button[aria-expanded="true"]'),
      { timeout: 10000 },
    );
    assert
      .dom('[data-test-automation-confirm="preview"]')
      .doesNotExist('the confirmation closes');
  });

  test('Run now asks first and starts a run that commits', async function (assert) {
    postAnswer = {
      status: 202,
      body: { data: { type: 'automation-run', id: 'run-now-1' } },
    };
    await openControls(OFF);
    await ask('run-now');
    assert.true(
      dialogText('run-now').includes(
        'saves what the script writes, whether or not the automation is on',
      ),
    );
    await confirm('run-now');
    assert.strictEqual(posted[0].route, '_automation-run-now');
    await waitFor('[data-test-automation-control-done="run-now"]', {
      timeout: 10000,
    });
  });

  test('Pause asks first, says nothing about batches when there are none, and pauses', async function (assert) {
    await openControls({ ...ACTIVE, openBatches: [], openBatchCount: 0 });
    await ask('pause');
    assert.dom('[data-test-automation-confirm-open-batches]').doesNotExist();
    assert
      .dom('[data-test-automation-confirm-pause-storage]')
      .hasText(
        'Pausing doesn’t stop the storage charge for the files the automation’s runs created.',
      );
    await confirm('pause');
    assert.strictEqual(posted[0].route, '_automation-pause');
    assert.strictEqual(posted[0].body.data.id, AUTOMATION);
    await waitFor('[data-test-automation-control-done="pause"]', {
      timeout: 10000,
    });
  });

  test('Pause’s confirmation says the pause holds each run waiting on a batch until a resume, and Boxel still charges for the batched AI requests sent', async function (assert) {
    await openControls({ ...ACTIVE, ...OPEN_BATCHES });
    await ask('pause');
    assert
      .dom('[data-test-automation-confirm-open-batches]')
      .includesText('The automation is waiting on batched AI requests')
      .includesText(
        'The automation sent 2 batches of batched AI requests that haven’t come back. The pause holds each run waiting on a batch until a realm administrator resumes the automation, and Boxel still charges for the batched AI requests the automation already sent.',
      );
  });

  test('Turn off’s confirmation says how turning off differs from a pause, and that turning off cancels each run waiting on a batch while Boxel still charges for the batched AI requests sent; Turn off turns off', async function (assert) {
    await openControls({ ...ACTIVE, ...OPEN_BATCHES, openBatchCount: 1 });
    await ask('turn-off');
    assert
      .dom('[data-test-automation-confirm-turn-off-vs-pause]')
      .hasText(
        'Unlike a pause, turning off forgets the payer and the limits the payer agreed to, and stops the storage charge for the files the automation’s runs created. Turning the automation on again shows the switch-on screen, with a new estimate and a new agreement to pay. The card, the script and the files stay.',
      );
    assert
      .dom('[data-test-automation-confirm-open-batches]')
      .includesText('The automation is waiting on batched AI requests')
      .includesText(
        'The automation sent 1 batch of batched AI requests that haven’t come back. Turning off cancels each run waiting on a batch, and Boxel still charges for the batched AI requests the automation already sent.',
      );
    await confirm('turn-off');
    assert.strictEqual(posted[0].route, '_automation-remove');
    await waitFor('[data-test-automation-control-done="turn-off"]', {
      timeout: 10000,
    });
  });

  test('the payer resumes at the card’s monthly limit and stays the payer', async function (assert) {
    await openControls(PAUSED);
    await ask('resume');
    assert
      .dom('[data-test-automation-confirm-new-payer]')
      .doesNotExist('the payer is not told the payer changes');
    assert
      .dom(
        '[data-test-automation-confirm="resume"] [data-test-pretui-alertdialog-confirm]',
      )
      .hasText('Resume');
    await confirm('resume');
    assert.strictEqual(posted[0].route, '_automation-resume');
    assert.strictEqual(posted[0].body.data.attributes.monthlyCredits, 10);
    await waitFor('[data-test-automation-control-done="resume"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-control-new-payer]').doesNotExist();
  });

  test('another direct writer who resumes is told that resuming makes them the payer, before and after', async function (assert) {
    await openControls({
      ...PAUSED,
      payer: '@writer:localhost',
      viewerIsPayer: false,
    });
    await ask('resume');
    assert
      .dom('[data-test-automation-confirm-new-payer]')
      .includesText('You become the payer')
      .includesText(
        'Resuming the automation makes you the payer in place of @writer:localhost. Boxel charges every later run to your credits, up to the monthly limit of 10 credits.',
      );
    assert
      .dom(
        '[data-test-automation-confirm="resume"] [data-test-pretui-alertdialog-confirm]',
      )
      .hasText('Resume and pay');
    await confirm('resume');
    await waitFor('[data-test-automation-control-new-payer]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-control-new-payer]')
      .hasText(
        'You are now the automation’s payer. Boxel charges every later run to your credits, up to the monthly limit of 10 credits.',
      );
  });

  test('a payer whom the viewer may not see is named only as the current payer', async function (assert) {
    await openControls({ ...PAUSED, payer: null, viewerIsPayer: false });
    await ask('resume');
    assert
      .dom('[data-test-automation-confirm-new-payer]')
      .includesText(
        'in place of the current payer, a person who shares no workspace with you.',
      );
  });

  test('a paused automation lists the batches whose runs the pause holds, each with the batch’s deadline', async function (assert) {
    await openControls({
      ...PAUSED,
      openBatches: OPEN_BATCHES.openBatches.map((batch) => ({
        ...batch,
        held: true,
      })),
      openBatchCount: 2,
    });
    assert
      .dom('[data-test-automation-held-runs]')
      .includesText('Runs waiting on batched AI')
      .includesText(
        'A run waits on each batch of batched AI requests below. The pause holds each run waiting on a batch until a realm administrator resumes the automation. Boxel still charges for the batched AI requests the automation already sent.',
      );
    assert
      .dom('[data-test-automation-held-batch="batch_soon"]')
      .includesText('Batched AI: 3 requests');
    assert
      .dom('[data-test-automation-held-batch="batch_soon"]')
      .includesText('Due back Jan 1');
    assert
      .dom('[data-test-automation-held-batch="batch_late"]')
      .includesText('Batched AI: 1 request');
  });

  test('the card lists each open batch with the run waiting on the batch, the requests, the submission, the deadline, the AI provider’s status and the cost, and Show the run opens that run', async function (assert) {
    listedRuns = [
      run('submit-1', { state: 'waiting', finishedAt: null }),
      run('submit-2', {
        slot: '2030-01-01T07:30:00.000Z',
        state: 'waiting',
        finishedAt: null,
      }),
    ];
    await openControls({
      ...ACTIVE,
      openBatches: [
        {
          ...OPEN_BATCHES.openBatches[0],
          runId: 'submit-1',
          submittedAt: '2030-01-01T08:30:20.000Z',
          state: 'in_progress',
          cost: { kind: 'pending' },
        },
        {
          ...OPEN_BATCHES.openBatches[1],
          runId: 'submit-2',
          submittedAt: '2030-01-01T09:00:20.000Z',
          state: 'completed',
          held: true,
          cost: { kind: 'settled', credits: 5, estimated: false },
        },
      ],
      openBatchCount: 2,
    });
    await waitFor('[data-test-automation-open-batches-section]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-open-batches-section]')
      .includesText('2 open batches');
    assert
      .dom('[data-test-automation-open-batches]')
      .includesText(
        'Each batch of AI requests a run waits on, earliest deadline first.',
      );
    assert
      .dom('[data-test-automation-open-batch="batch_soon"]')
      .includesText('3')
      .includesText('In progress');
    assert
      .dom(
        '[data-test-automation-open-batch="batch_soon"] [data-test-automation-open-batch-cost="pending"]',
      )
      .hasText('Pending');
    assert
      .dom(
        '[data-test-automation-open-batch="batch_late"] [data-test-automation-open-batch-cost="settled"]',
      )
      .hasText('5 credits');
    assert
      .dom(
        '[data-test-automation-open-batch="batch_late"] [data-test-automation-open-batch-state]',
      )
      .hasText(
        'Completed · Run on hold',
        'a batch whose run Boxel holds says so after the AI provider’s status',
      );

    assert
      .dom('[data-test-automation-open-batch-run="submit-1"]')
      .hasAttribute(
        'aria-label',
        /^Show the run waiting on the batch due /,
        'each row’s button names the batch the row is for',
      );
    await click('[data-test-automation-open-batch-run="submit-2"]');
    await waitFor('[data-test-automation-run-timeline="submit-2"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-run-timeline="submit-2"]')
      .exists('Show the run opens the run waiting on the batch');
  });

  test('an automation with no open batches and batched AI off lists no batches', async function (assert) {
    await openControls({ ...ACTIVE, openBatches: [], openBatchCount: 0 });
    assert.dom('[data-test-automation-open-batches-section]').doesNotExist();
  });

  test('an active automation lists no held runs', async function (assert) {
    await openControls({ ...ACTIVE, ...OPEN_BATCHES });
    assert.dom('[data-test-automation-held-runs]').doesNotExist();
  });

  test('a refused control shows the realm server’s message and keeps the confirmation open', async function (assert) {
    postAnswer = {
      status: 409,
      body: { errors: ['the automation is already paused'] },
    };
    await openControls(ACTIVE);
    await ask('pause');
    await confirm('pause');
    await waitFor('[data-test-automation-confirm-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-confirm-failure]')
      .includesText('the automation is already paused');
    assert.dom('[data-test-automation-confirm="pause"]').exists();
  });

  test('a paused automation whose card has no monthly limit offers no Resume, and says to set one', async function (assert) {
    await writeWithoutMonthlyLimit();
    await openControls(PAUSED);
    assert.deepEqual(controls(), ['preview', 'run-now', 'turn-off']);
    assert
      .dom('[data-test-automation-resume-needs-cap]')
      .includesText(
        'An edit to the card removed the automation’s monthly limit while the automation was paused.',
      );
    await click('[data-test-automation-set-limit]');
    await waitFor('[data-test-card-format="edit"]', { timeout: 10000 });
    assert
      .dom('[data-test-card-format="edit"]')
      .exists('Set the monthly limit opens the automation’s editor');
  });

  test('where the view can’t open the editor, Set the monthly limit scrolls to the card’s own Limits section and moves focus there', async function (assert) {
    await writeWithoutMonthlyLimit();
    view.answer = { status: 200, attributes: PAUSED };
    // Code mode's preview offers no editor to open.
    await visitOperatorMode({
      submode: 'code',
      codePath: `${AUTOMATION}.json`,
    });
    await click('[data-test-format-chooser="isolated"]');
    await waitFor('[data-test-automation-set-limit]', { timeout: 10000 });
    let ownLimits = document.querySelector(
      '[data-test-automation] [data-test-automation-limits]',
    );
    assert.ok(ownLimits, 'the card shows its Limits section');
    // Another Automation card's Limits section, earlier on the page than
    // the previewed card's. A copy of the card's own section carries every
    // attribute and class the real one does, so a search of the page by
    // any of them finds this copy first.
    let otherLimits = ownLimits!.cloneNode(true) as HTMLElement;
    document.body.prepend(otherLimits);
    let scrolled: Element[] = [];
    let scrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    try {
      await click('[data-test-automation-set-limit]');
    } finally {
      Element.prototype.scrollIntoView = scrollIntoView;
      otherLimits.remove();
    }
    assert.deepEqual(
      scrolled,
      [ownLimits!],
      'Set the monthly limit scrolls to the card’s own Limits section',
    );
    assert
      .dom(ownLimits!)
      .isFocused('Set the monthly limit moves focus to the Limits section');
    assert.dom('[data-test-card-format="edit"]').doesNotExist();
  });

  test('a run a person’s pause canceled says the pause canceled it', async function (assert) {
    listedRuns = [
      run('run-paused', {
        state: 'canceled',
        errorReason: 'requested',
        canceledBy: '@testuser:localhost',
        canceledByAPerson: true,
        viewerCanceled: true,
      }),
    ];
    await openControls(PAUSED);
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
    await waitFor('[data-test-automation-run="run-paused"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-run="run-paused"]')
      .includesText('You paused the automation, which canceled the run.');
  });

  test('Resume says what becomes of the runs the pause stopped', async function (assert) {
    await openControls(PAUSED);
    await ask('resume');
    assert
      .dom('[data-test-automation-confirm-canceled-runs]')
      .hasText(
        'A run the pause canceled partway saved nothing, and Boxel doesn’t start that run again. Triggers that fired while the automation was paused don’t run either.',
      );
  });

  // A complete Preview's run, opened on the Writes tab, with the staged
  // files the report lists.
  async function openPreviewWrites(writes: Record<string, unknown>) {
    listedRuns = [
      run('run-preview', {
        startedBy: 'preview',
        trigger: null,
        slot: null,
      }),
    ];
    reports.set('run-preview', {
      dryRun: true,
      state: 'complete',
      timings: {
        createdAt: '2030-01-01T08:30:00.000Z',
        startedAt: '2030-01-01T08:30:05.000Z',
        commitStartedAt: null,
        committedAt: null,
        finishedAt: '2030-01-01T08:31:00.000Z',
        queuedMs: 5000,
        runMs: 55000,
        commitMs: null,
      },
      log: { lines: 0, dropped: 0, byLevel: {}, byKind: {} },
      callApiCalls: [],
      resolveCalls: [],
      writes: { count: 0, ...writes },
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
    });
    await openControls(ACTIVE);
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
    await waitFor('[data-test-automation-run="run-preview"]', {
      timeout: 10000,
    });
    await click(
      '[data-test-automation-runs] button[aria-label^="Expand Preview run"]',
    );
    await waitFor('[data-test-automation-run-tabs]', { timeout: 10000 });
    let tab = [
      ...document.querySelectorAll(
        '[data-test-automation-run-tabs] [role="tab"]',
      ),
    ].find((element) => element.textContent?.trim() === 'Writes');
    await click(tab as HTMLElement);
  }

  test('a staged text file opens as text, an image as the image, and any other file as a download, with when Boxel drops them', async function (assert) {
    previewFiles.set(
      'digests/today.md',
      new TextEncoder().encode('# Today\n\nFound 14 open issues.\n'),
    );
    // A one-pixel PNG.
    previewFiles.set(
      'digests/chart.png',
      Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        ),
        (c) => c.charCodeAt(0),
      ),
    );
    previewFiles.set('digests/data.bin', new Uint8Array([0, 159, 146, 150]));
    await openPreviewWrites({
      count: 3,
      staged: [
        { path: 'digests/chart.png', size: 68 },
        { path: 'digests/data.bin', size: 4 },
        { path: 'digests/today.md', size: 30 },
      ],
      stagedKeptUntil: '2030-01-06T08:31:00.000Z',
    });
    assert
      .dom('[data-test-automation-run-staged-kept]')
      .includesText(
        'or until a realm administrator turns off the automation, whichever comes first. A Preview stores nothing in the workspace.',
      );
    assert
      .dom('[data-test-automation-staged-content]')
      .doesNotExist('the files stay closed until asked for');

    await click('[data-test-automation-run-staged-toggle="digests/today.md"]');
    await waitFor('[data-test-automation-staged-text]', { timeout: 10000 });
    assert
      .dom('[data-test-automation-staged-content="digests/today.md"]')
      .includesText('Found 14 open issues.');

    await click('[data-test-automation-run-staged-toggle="digests/chart.png"]');
    await waitFor('[data-test-automation-staged-image] img', {
      timeout: 10000,
    });
    assert.true(
      (
        document.querySelector(
          '[data-test-automation-staged-image] img',
        ) as HTMLImageElement
      ).src.startsWith('blob:'),
      'an image shows as the image',
    );

    await click('[data-test-automation-run-staged-toggle="digests/data.bin"]');
    await waitFor('[data-test-automation-staged-binary]', {
      timeout: 10000,
    });
    assert
      .dom(
        '[data-test-automation-staged-content="digests/data.bin"] a[download="data.bin"]',
      )
      .exists('any other file is a download, never raw bytes');

    await click('[data-test-automation-run-staged-toggle="digests/today.md"]');
    assert
      .dom('[data-test-automation-staged-content="digests/today.md"]')
      .doesNotExist('Hide closes the file');
  });

  test('a Preview groups its staged files by workspace, and opens a file staged in another workspace from that workspace', async function (assert) {
    let roster = 'http://test-realm/roster/';
    previewFiles.set('people.md', new TextEncoder().encode('# Own copy\n'));
    previewFiles.set(
      `${roster}people.md`,
      new TextEncoder().encode('# Roster copy\n'),
    );
    await openPreviewWrites({
      count: 2,
      staged: [
        { path: 'people.md', size: 11 },
        { path: 'people.md', size: 14, realm: roster },
      ],
      stagedKeptUntil: '2030-01-06T08:31:00.000Z',
    });
    assert
      .dom('[data-test-automation-run-writes-sentence]')
      .includesText('The Preview staged 2 files in 2 workspaces');
    assert
      .dom('[data-test-automation-run-staged-realm="own"]')
      .includesText('The automation’s own workspace');
    assert
      .dom(`[data-test-automation-run-staged-realm="${roster}"]`)
      .includesText(roster);

    await click(
      `[data-test-automation-run-staged-realm="${roster}"] [data-test-automation-run-staged-toggle="people.md"]`,
    );
    await waitFor('[data-test-automation-staged-text]', { timeout: 10000 });
    assert
      .dom(
        `[data-test-automation-run-staged-realm="${roster}"] [data-test-automation-staged-content="people.md"]`,
      )
      .includesText('Roster copy');
    assert
      .dom(
        '[data-test-automation-run-staged-realm="own"] [data-test-automation-staged-content]',
      )
      .doesNotExist('the same path in the own workspace stays closed');
  });

  test('a Preview whose files Boxel dropped says when and why', async function (assert) {
    await openPreviewWrites({
      staged: [],
      stagedDropped: {
        at: '2030-01-06T08:32:00.000Z',
        reason: 'turned-off',
      },
    });
    assert
      .dom('[data-test-automation-run-writes-sentence]')
      .includesText('when Boxel turned off the automation.');
    assert.dom('[data-test-automation-run-staged-kept]').doesNotExist();
  });

  module('Previews', function () {
    // A Preview's report, or a Run now's with `dryRun: false`.
    // Both carry the trigger `manual`, as the route reports a Preview and a
    // Run now alike.
    function manualReport(attributes: Record<string, unknown>) {
      return {
        dryRun: true,
        state: 'complete',
        trigger: { kind: 'manual' },
        timings: {
          createdAt: '2030-01-01T08:30:00.000Z',
          startedAt: '2030-01-01T08:30:05.000Z',
          commitStartedAt: null,
          committedAt: null,
          finishedAt: '2030-01-01T08:31:00.000Z',
          queuedMs: 5000,
          runMs: 55000,
          commitMs: null,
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

    function preview(id: string, attributes: Record<string, unknown> = {}) {
      return run(id, {
        startedBy: 'preview',
        trigger: null,
        slot: null,
        ...attributes,
      });
    }

    async function openRunsSection() {
      await openControls(ACTIVE);
      await click(
        '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
      );
      await waitFor('[data-test-automation-runs]', { timeout: 10000 });
    }

    // Opens the run's row and the run's Writes tab.
    async function openWrites(id: string) {
      await waitFor(`[data-test-automation-run="${id}"]`, {
        timeout: 10000,
      });
      let expander = document
        .querySelector(`[data-test-automation-run="${id}"]`)
        ?.closest('li')
        ?.querySelector<HTMLElement>('button[aria-expanded]');
      await click(expander as HTMLElement);
      await waitFor(
        `[data-test-automation-run-timeline="${id}"] [data-test-automation-run-tabs]`,
        { timeout: 10000 },
      );
      let tab = [
        ...document.querySelectorAll(
          `[data-test-automation-run-timeline="${id}"] [data-test-automation-run-tabs] [role="tab"]`,
        ),
      ].find((element) => element.textContent?.trim() === 'Writes');
      await click(tab as HTMLElement);
      await waitFor(
        `[data-test-automation-run-timeline="${id}"] [data-test-automation-run-writes-sentence]`,
        { timeout: 10000 },
      );
    }

    function detail(id: string) {
      return `[data-test-automation-run-timeline="${id}"]`;
    }

    test('a complete Preview is marked as a Preview in the run list and on the run, says what a Preview doesn’t save and who pays, and lists the files the Preview staged', async function (assert) {
      listedRuns = [preview('run-preview')];
      reports.set(
        'run-preview',
        manualReport({
          writes: {
            count: 2,
            staged: [
              { path: 'digests/today.md', size: 30 },
              { path: 'digests/week.md', size: 120 },
            ],
            stagedKeptUntil: '2030-01-06T08:31:00.000Z',
          },
        }),
      );
      await openRunsSection();
      assert
        .dom('[data-test-automation-run-preview-badge="run-preview"]')
        .hasText('Preview', 'the run list marks the Preview');
      await openWrites('run-preview');
      assert
        .dom(`${detail('run-preview')} [data-test-automation-run-preview]`)
        .includesText('A Preview saves nothing to the workspace.');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-run-preview-badge]`,
        )
        .hasText('Preview', 'the opened run marks the Preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-preview-outside-calls]`,
        )
        .includesText(
          'A Preview still calls outside services and costs credits',
        )
        .includesText(
          'A Preview saves none of the files the script writes to the workspace.',
        )
        .includesText(
          'charges you for the calls and the AI requests.',
          'the Preview charges the viewer, who started the Preview',
        );
      assert
        .dom('[data-test-automation-run="run-preview"]')
        .includesText(
          'You previewed the script and pay for the Preview.',
          'the run list names the viewer as the person who previewed',
        );
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-run-writes-sentence]`,
        )
        .hasText(
          'The Preview staged 2 files, and saved nothing to the workspace.',
        );
      assert.deepEqual(
        [
          ...document.querySelectorAll(
            `${detail('run-preview')} [data-test-automation-run-staged]`,
          ),
        ].map((row) => row.getAttribute('data-test-automation-run-staged')),
        ['digests/today.md', 'digests/week.md'],
      );
      assert
        .dom(`${detail('run-preview')} [data-test-automation-run-saved]`)
        .doesNotExist('a Preview lists no saved files');
    });

    test('a Preview that staged nothing says so', async function (assert) {
      listedRuns = [preview('run-preview')];
      reports.set(
        'run-preview',
        manualReport({ writes: { count: 0, staged: [] } }),
      );
      await openRunsSection();
      await openWrites('run-preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-run-writes-sentence]`,
        )
        .hasText('The script staged no files.');
      assert
        .dom(`${detail('run-preview')} [data-test-automation-run-staged]`)
        .doesNotExist();
    });

    test('a Preview that ended in an error says Boxel kept no files, and is still marked as a Preview', async function (assert) {
      listedRuns = [
        preview('run-preview', {
          state: 'error',
          errorReason: 'script-error',
          errorMessage: 'boom',
          scriptLine: 12,
        }),
      ];
      reports.set(
        'run-preview',
        manualReport({ state: 'error', writes: { count: 0 } }),
      );
      await openRunsSection();
      assert
        .dom('[data-test-automation-run-preview-badge="run-preview"]')
        .exists();
      await openWrites('run-preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-run-writes-sentence]`,
        )
        .hasText(
          'The Preview ended before completing, so Boxel kept none of the files the script staged.',
        );
      assert
        .dom(`${detail('run-preview')} [data-test-automation-run-preview]`)
        .exists();
    });

    test('a Preview a later Preview replaced says so, and Show the later Preview opens the later Preview on the page that lists the later Preview', async function (assert) {
      pagedRuns = [
        [
          preview('run-later', {
            createdAt: '2030-01-02T08:30:00.000Z',
            startedAt: '2030-01-02T08:30:05.000Z',
            finishedAt: '2030-01-02T08:31:00.000Z',
          }),
        ],
        [run('run-between')],
        [preview('run-replaced')],
      ];
      reports.set(
        'run-replaced',
        manualReport({
          writes: { count: 1, stagedReplacedBy: 'run-later' },
        }),
      );
      reports.set(
        'run-later',
        manualReport({
          writes: {
            count: 1,
            staged: [{ path: 'digests/today.md', size: 30 }],
          },
        }),
      );
      await openRunsSection();
      await click('[data-test-automation-runs-pager] [aria-label="Page 3"]');
      await openWrites('run-replaced');
      assert
        .dom(
          `${detail('run-replaced')} [data-test-automation-run-writes-sentence]`,
        )
        .hasText(
          'A later Preview of the automation replaced the files the Preview staged, and Boxel keeps only the later Preview’s files.',
        );
      assert
        .dom(`${detail('run-replaced')} [data-test-automation-run-staged]`)
        .doesNotExist();

      await click('[data-test-automation-run-staged-replaced-by="run-later"]');
      await waitFor(detail('run-later'), { timeout: 10000 });
      assert
        .dom('[data-test-automation-run="run-later"]')
        .exists('the list shows the page that lists the later Preview');
      assert
        .dom('[data-test-automation-runs-pager] [aria-current="page"]')
        .hasText('1');
      assert.dom(detail('run-later')).exists('the later Preview opens');
    });

    test('a Run now beside a Preview: only the Preview is marked, and the Run now lists the files the run saved', async function (assert) {
      listedRuns = [
        run('run-now', {
          startedBy: 'run-now',
          trigger: null,
          slot: null,
          step: 'commit',
          createdAt: '2030-01-01T09:30:00.000Z',
          startedAt: '2030-01-01T09:30:05.000Z',
          finishedAt: '2030-01-01T09:31:00.000Z',
        }),
        preview('run-preview', {
          actsAs: '@colleague:localhost',
          viewerIsActsAs: false,
        }),
      ];
      reports.set(
        'run-now',
        manualReport({
          dryRun: false,
          timings: {
            createdAt: '2030-01-01T09:30:00.000Z',
            startedAt: '2030-01-01T09:30:05.000Z',
            commitStartedAt: '2030-01-01T09:30:58.000Z',
            committedAt: '2030-01-01T09:30:59.000Z',
            finishedAt: '2030-01-01T09:31:00.000Z',
            queuedMs: 5000,
            runMs: 55000,
            commitMs: 1000,
          },
          writes: { count: 1, committed: ['digests/today.md'] },
        }),
      );
      reports.set(
        'run-preview',
        manualReport({
          writes: {
            count: 1,
            staged: [{ path: 'digests/today.md', size: 30 }],
          },
        }),
      );
      await openRunsSection();
      assert
        .dom('[data-test-automation-run-preview-badge="run-preview"]')
        .exists();
      assert
        .dom(
          '[data-test-automation-run="run-now"] [data-test-automation-run-preview-badge]',
        )
        .doesNotExist('a Run now gets no Preview badge');
      assert
        .dom('[data-test-automation-run="run-now"]')
        .includesText(
          'You ran the automation by hand and pay for the run. A Run now saves what the script writes to the workspace.',
        );
      assert
        .dom('[data-test-automation-run="run-preview"]')
        .includesText(
          '@colleague:localhost previewed the script and pays for the Preview. A Preview saves nothing to the workspace, and still calls outside services.',
        );

      await openWrites('run-now');
      assert
        .dom(`${detail('run-now')} [data-test-automation-run-preview]`)
        .doesNotExist();
      assert
        .dom(
          `${detail('run-now')} [data-test-automation-preview-outside-calls]`,
        )
        .doesNotExist();
      assert
        .dom(`${detail('run-now')} [data-test-automation-run-writes-sentence]`)
        .hasText('The run saved 1 file to the workspace.');
      assert
        .dom(
          `${detail('run-now')} [data-test-automation-run-saved="digests/today.md"]`,
        )
        .exists();

      await openWrites('run-preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-run-staged="digests/today.md"]`,
        )
        .exists(
          'the Preview lists the same file as staged, beside the Run now',
        );
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-preview-outside-calls]`,
        )
        .includesText(
          'charges @colleague:localhost for the calls and the AI requests.',
          'the Preview names the person who started the Preview as the payer',
        );
    });

    test('a Preview by a person who shares no workspace with the viewer says so, without naming the person', async function (assert) {
      listedRuns = [
        preview('run-preview', { actsAs: null, viewerIsActsAs: false }),
      ];
      reports.set(
        'run-preview',
        manualReport({ writes: { count: 0, staged: [] } }),
      );
      await openRunsSection();
      assert
        .dom('[data-test-automation-run="run-preview"]')
        .includesText(
          'A person who shares no workspace with you previewed the script and pays for the Preview.',
        );
      await openWrites('run-preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-preview-outside-calls]`,
        )
        .includesText(
          'charges a person who shares no workspace with you for the calls and the AI requests.',
        );
    });

    test('with batched AI on, a Preview says a Preview sends each Batched AI request right away, at the normal price', async function (assert) {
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
                resolveCalls: 10,
                aiCredits: 5,
              },
              batchedAI: true,
            },
          },
        }),
      );
      listedRuns = [preview('run-preview')];
      reports.set(
        'run-preview',
        manualReport({ writes: { count: 0, staged: [] } }),
      );
      await openRunsSection();
      await openWrites('run-preview');
      assert
        .dom(
          `${detail('run-preview')} [data-test-automation-preview-batched-ai]`,
        )
        .hasText(
          'A Preview sends each Batched AI request right away, at the normal price.',
        );
      await ask('preview');
      assert
        .dom(
          '[data-test-automation-confirm="preview"] [data-test-automation-preview-batched-ai]',
        )
        .hasText(
          'A Preview sends each Batched AI request right away, at the normal price.',
        );
    });

    test('Preview’s confirmation says a Preview still calls outside services and costs credits', async function (assert) {
      await openControls(ACTIVE);
      await ask('preview');
      assert
        .dom(
          '[data-test-automation-confirm="preview"] [data-test-automation-preview-outside-calls]',
        )
        .includesText(
          'A Preview still calls outside services and costs credits',
        )
        .includesText('charges you for the calls and the AI requests.');
      assert
        .dom(
          '[data-test-automation-confirm="preview"] [data-test-automation-preview-batched-ai]',
        )
        .doesNotExist('a card without batched AI gets no batched AI note');
      await click(
        '[data-test-automation-confirm="preview"] [data-test-pretui-alertdialog-cancel]',
      );
      await ask('run-now');
      assert
        .dom(
          '[data-test-automation-confirm="run-now"] [data-test-automation-preview-outside-calls]',
        )
        .doesNotExist('Run now’s confirmation has no Preview warning');
    });
  });

  test('a paused automation holding more runs than the status lists says how many more', async function (assert) {
    await openControls({
      ...PAUSED,
      openBatches: OPEN_BATCHES.openBatches.map((batch) => ({
        ...batch,
        held: true,
      })),
      openBatchCount: 5,
    });
    assert.dom('[data-test-automation-held-more]').hasText('And 3 more.');
  });

  test('Resume mentions held runs only when the pause holds some', async function (assert) {
    await openControls(PAUSED);
    await ask('resume');
    assert.false(
      dialogText('resume').includes('the pause held'),
      'a pause that holds no run says nothing about held runs',
    );
  });

  test('Resume says it goes on with each run the pause held, and a new payer pays for the rest of each', async function (assert) {
    await openControls({
      ...PAUSED,
      payer: '@writer:localhost',
      viewerIsPayer: false,
      openBatches: OPEN_BATCHES.openBatches.map((batch) => ({
        ...batch,
        held: true,
      })),
      openBatchCount: 2,
    });
    await ask('resume');
    assert.true(
      dialogText('resume').includes(
        'Boxel runs the automation again each time a trigger fires, and goes on with each run the pause held.',
      ),
    );
    assert
      .dom('[data-test-automation-confirm-new-payer]')
      .includesText(
        'Boxel charges every later run, and each run the pause held, to your credits',
      );
  });

  test('the result of a control goes away once the automation moves on', async function (assert) {
    await openControls(ACTIVE);
    await ask('pause');
    await confirm('pause');
    await waitFor('[data-test-automation-control-done="pause"]', {
      timeout: 10000,
    });
    view.answer = { status: 200, attributes: PAUSED };
    changed();
    await waitFor('[data-test-automation-control="resume"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-control-done="pause"]')
      .exists('the result stays while the automation is paused');
    view.answer = { status: 200, attributes: ACTIVE };
    changed();
    await waitFor('[data-test-automation-control="pause"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-control-done]')
      .doesNotExist('a resume by anyone ends the pause’s result');
  });

  test('a refused Cancel run shows the realm server’s message and keeps the confirmation open', async function (assert) {
    listedRuns = [run('run-running', { state: 'running', finishedAt: null })];
    postAnswer = {
      status: 409,
      body: {
        errors: [
          'the run already ended, or its commit was claimed and is landing',
        ],
      },
    };
    await openControls(ACTIVE);
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
    await waitFor('[data-test-automation-run-cancel="run-running"]', {
      timeout: 10000,
    });
    await click('[data-test-automation-run-cancel="run-running"]');
    await waitFor('[data-test-automation-confirm="cancel-run"]', {
      timeout: 10000,
    });
    await confirm('cancel-run');
    await waitFor('[data-test-automation-confirm-failure]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-confirm-failure]')
      .includesText('its commit was claimed and is landing');
    assert.dom('[data-test-automation-confirm="cancel-run"]').exists();
  });

  test('a pending or running run offers Cancel run, which asks first and cancels that run', async function (assert) {
    listedRuns = [
      run('run-running', {
        state: 'running',
        finishedAt: null,
      }),
      run('run-pending', {
        slot: '2030-01-01T07:30:00.000Z',
        state: 'pending',
        startedAt: null,
        finishedAt: null,
        step: null,
      }),
      run('run-done', { slot: '2030-01-01T06:30:00.000Z' }),
    ];
    await openControls(ACTIVE);
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
    await waitFor('[data-test-automation-run="run-done"]', {
      timeout: 10000,
    });
    assert.dom('[data-test-automation-run-cancel="run-running"]').exists();
    assert.dom('[data-test-automation-run-cancel="run-pending"]').exists();
    assert
      .dom('[data-test-automation-run-cancel="run-done"]')
      .doesNotExist('an ended run has nothing to cancel');
    await click('[data-test-automation-run-cancel="run-running"]');
    await waitFor('[data-test-automation-confirm="cancel-run"]', {
      timeout: 10000,
    });
    assert.true(
      dialogText('cancel-run').includes(
        'Boxel stops the run and saves nothing the run wrote.',
      ),
    );
    assert
      .dom('[data-test-automation-confirm-cancel-waiting]')
      .doesNotExist('a running run’s confirmation says nothing of batches');
    postAnswer = {
      status: 200,
      body: { data: { type: 'automation-run', id: 'run-running' } },
    };
    await confirm('cancel-run');
    assert.strictEqual(posted[0].route, '_automation-run-cancel');
    assert.strictEqual(posted[0].body.data.type, 'automation-run');
    assert.strictEqual(posted[0].body.data.id, 'run-running');
    await waitUntil(
      () =>
        !document.querySelector('[data-test-automation-confirm="cancel-run"]'),
      { timeout: 10000 },
    );
  });

  test('a run waiting on a batch reads Waiting for batched AI and offers Cancel run, whose confirmation says Boxel still charges for the batched AI requests the run sent', async function (assert) {
    listedRuns = [run('run-waiting', { state: 'waiting', finishedAt: null })];
    await openControls(ACTIVE);
    await click(
      '[data-test-automation-runs-section] [data-test-pretui-section-toggle]',
    );
    await waitFor('[data-test-automation-run="run-waiting"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-run="run-waiting"]')
      .includesText('Waiting for batched AI');
    await click('[data-test-automation-run-cancel="run-waiting"]');
    await waitFor('[data-test-automation-confirm="cancel-run"]', {
      timeout: 10000,
    });
    assert
      .dom('[data-test-automation-confirm-cancel-waiting]')
      .hasText(
        'The run is waiting for batched AI. Boxel still charges for the batched AI requests the run already sent.',
      );
    postAnswer = {
      status: 200,
      body: { data: { type: 'automation-run', id: 'run-waiting' } },
    };
    await confirm('cancel-run');
    assert.strictEqual(posted[0].route, '_automation-run-cancel');
    assert.strictEqual(posted[0].body.data.id, 'run-waiting');
  });
});
