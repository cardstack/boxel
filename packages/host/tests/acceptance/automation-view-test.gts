import {
  click,
  fillIn,
  focus,
  settled,
  triggerKeyEvent,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import windowMock from 'ember-window-mock';
import { module, skip, test } from 'qunit';

import {
  baseRealm,
  rri,
  testRealmInfo,
  type Realm,
} from '@cardstack/runtime-common';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import {
  setupLocalIndexing,
  setupOnSave,
  setupRealmCacheTeardown,
  testRealmURL,
  setupAcceptanceTestRealm,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
} from '../helpers';
import { setupCatalogTestSubset } from '../helpers/catalog-test-subset';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupApplicationTest } from '../helpers/setup';
import { stubWindowOpen } from '../helpers/window-open';

const AUTOMATION = `${testRealmURL}automations/nightly`;
const PLANNED = `${testRealmURL}automations/planned`;
const DENVER = `${testRealmURL}automations/denver`;
const TWO_ZONES = `${testRealmURL}automations/two-zones`;
const AT_HOME = `${testRealmURL}automations/at-home`;
const LOOKALIKE = `${testRealmURL}automations/lookalike`;
const AUTOMATION_MODULE = rri('@cardstack/catalog/automation/automation');

function trigger(kind: string, extra: Record<string, unknown> = {}) {
  return {
    kind,
    label: null,
    expression: null,
    timeZone: 'America/Chicago',
    untilDate: null,
    untilTime: null,
    count: null,
    date: null,
    time: null,
    webhookPath: null,
    ...extra,
  };
}

// One trigger of each kind, and a bounded and an unbounded schedule.
const automationJSON = {
  data: {
    type: 'card',
    attributes: {
      cardInfo: { name: 'Nightly import', summary: null },
      triggers: [
        trigger('cron', {
          label: 'nightly',
          expression: '30 2 * * *',
          untilDate: '2030-01-15',
          count: 30,
        }),
        trigger('cron', { label: 'hourly', expression: '0 * * * *' }),
        trigger('once', {
          label: 'kickoff',
          date: '2030-06-10',
          time: '09:00',
        }),
        trigger('webhook', {
          label: 'push',
          timeZone: null,
          webhookPath: 'github-push',
        }),
      ],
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
    relationships: { script: { links: { self: '../scripts/nightly.js' } } },
    meta: { adoptsFrom: { module: AUTOMATION_MODULE, name: 'Automation' } },
  },
};

// One daily schedule in Denver, where 7:30 AM in January is 14:30 UTC.
const denverJSON = {
  data: {
    ...automationJSON.data,
    attributes: {
      ...automationJSON.data.attributes,
      cardInfo: { name: 'Vail forecast', summary: null },
      triggers: [
        trigger('cron', {
          label: 'morning',
          expression: '30 7 * * *',
          timeZone: 'America/Denver',
        }),
      ],
    },
  },
};

// The same automation with a second schedule in Tokyo, whose next run,
// 7:00 AM on Jan 3 there, comes after Denver's.
const twoZonesJSON = {
  data: {
    ...denverJSON.data,
    attributes: {
      ...denverJSON.data.attributes,
      cardInfo: { name: 'Two desks', summary: null },
      triggers: [
        ...denverJSON.data.attributes.triggers,
        trigger('cron', {
          label: 'evening',
          expression: '0 7 * * *',
          timeZone: 'Asia/Tokyo',
        }),
      ],
    },
  },
};

// The zone the test browser runs in: UTC in CI.
const VIEWER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// A daily schedule in the viewer's own zone.
const atHomeJSON = {
  data: {
    ...denverJSON.data,
    attributes: {
      ...denverJSON.data.attributes,
      cardInfo: { name: 'Home desk', summary: null },
      triggers: [
        trigger('cron', {
          label: 'morning',
          expression: '30 7 * * *',
          timeZone: VIEWER_ZONE,
        }),
      ],
    },
  },
};

// A zone with another name whose clock reads January's moments as the
// viewer's does. Undefined for a viewer zone with no such zone listed.
const LOOKALIKE_ZONE = (
  {
    UTC: 'Europe/London',
    'America/New_York': 'America/Toronto',
  } as Record<string, string | undefined>
)[VIEWER_ZONE];

// A daily schedule in that zone.
const lookalikeJSON = {
  data: {
    ...atHomeJSON.data,
    attributes: {
      ...atHomeJSON.data.attributes,
      cardInfo: { name: 'Lookalike desk', summary: null },
      triggers: [
        trigger('cron', {
          label: 'morning',
          expression: '30 7 * * *',
          timeZone: LOOKALIKE_ZONE ?? VIEWER_ZONE,
        }),
      ],
    },
  },
};

// How the viewer's own clock reads a moment, as the card words it beside a
// time in another zone. The readings for the zones the tests run in are
// spelled out; any other zone reads through Intl.
function yourTime(
  iso: string,
  known: Record<string, string>,
  withDay: boolean,
): string {
  return (
    known[VIEWER_ZONE] ??
    `(${new Intl.DateTimeFormat('en-US', {
      timeZone: VIEWER_ZONE,
      hour: 'numeric',
      minute: '2-digit',
      ...(withDay ? { month: 'short', day: 'numeric' } : {}),
    }).format(new Date(iso))} your time)`
  );
}

// A moment on the viewer's own clock, as the fitted and embedded views word
// a run's time before "your time". The readings for the zones the tests run
// in are spelled out; any other zone reads through Intl.
function onViewerClock(iso: string, known: Record<string, string>): string {
  return (
    known[VIEWER_ZONE] ??
    new Intl.DateTimeFormat('en-US', {
      timeZone: VIEWER_ZONE,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(new Date(iso))
  );
}

// How a trigger zone's clock reads a moment, as the fitted and embedded
// views word it beside the viewer's time: "(7:30 AM Denver time)", with the
// day when the zone's day differs from the viewer's. Empty when the zone's
// clock reads the moment the same as the viewer's, since the card then
// shows one time. The readings for the zones the tests run in are spelled
// out; any other zone reads through Intl.
function zoneTime(
  iso: string,
  timeZone: string,
  city: string,
  known: Record<string, string>,
): string {
  if (VIEWER_ZONE in known) {
    return known[VIEWER_ZONE];
  }
  let wall = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  if (wall(timeZone) === wall(VIEWER_ZONE)) {
    return '';
  }
  let day = (zone: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(iso));
  let time = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    ...(day(timeZone) === day(VIEWER_ZONE)
      ? {}
      : { month: 'short', day: 'numeric' }),
  }).format(new Date(iso));
  return `(${time} ${city} time)`;
}

const ACTIVE = {
  switchedOn: true,
  state: 'active',
  pauseReason: null,
  payer: '@testuser:localhost',
  viewerIsPayer: true,
  nextRun: '2030-01-01T10:00:00.000Z',
  lastResult: 'complete',
  lastFinishedAt: '2030-01-01T09:00:00.000Z',
  failuresInARow: 0,
  lastFailure: null,
  triggers: [
    {
      label: 'nightly',
      runs: 4,
      runsLeft: 26,
      until: '2030-01-16T05:59:00.000Z',
      nextRun: '2030-01-02T08:30:00.000Z',
      spent: false,
    },
    {
      label: 'hourly',
      runs: 12,
      nextRun: '2030-01-01T10:00:00.000Z',
      spent: false,
    },
    {
      label: 'kickoff',
      runs: 0,
      runsLeft: 1,
      until: '2030-06-10T14:00:00.000Z',
      nextRun: '2030-06-10T14:00:00.000Z',
      spent: false,
    },
    { label: 'push', runs: 3, spent: false },
  ],
};

// A card module the realm indexes after the automation's status was asked.
const NOTE_MODULE = `
  import { CardDef, Component, contains, field } from '@cardstack/base/card-api';
  import StringField from '@cardstack/base/string';
  export class Note extends CardDef {
    static displayName = 'Note';
    @field body = contains(StringField);
    static isolated = class Isolated extends Component<typeof this> {
      <template><p data-test-note><@fields.body /></p></template>
    };
  }
`;

// A run as the realm's `_automation-runs` route lists it.
type Run = { id: string } & Record<string, unknown>;

function run(id: string, attributes: Record<string, unknown> = {}): Run {
  return {
    id,
    startedBy: 'trigger',
    trigger: 'nightly',
    slot: '2030-01-01T08:30:00.000Z',
    state: 'complete',
    step: 'script',
    errorReason: null,
    errorMessage: null,
    scriptLine: null,
    cap: null,
    canceledBy: null,
    canceledByAPerson: false,
    viewerCanceled: false,
    actsAs: '@testuser:localhost',
    viewerIsActsAs: true,
    createdAt: '2030-01-01T08:30:00.000Z',
    startedAt: '2030-01-01T08:30:05.000Z',
    finishedAt: '2030-01-01T08:31:00.000Z',
    joined: [],
    milestones: null,
    waitingFor: null,
    ...attributes,
  };
}

// What the status route answers: a direct writer the automation's
// attributes, and any other viewer the realm lets read that it isn't a
// direct writer.
type Answer = { status: number; attributes?: Record<string, unknown> };

module('Acceptance | automation view', function (hooks) {
  let answer: Answer;
  let asked: string[];
  let askedKeyApprovals: boolean[];
  // While set, a status read that asks for key approvals waits on it, as a
  // slow key check does.
  let holdKeyedReads: Promise<void> | undefined;
  let realm: Realm;

  setupApplicationTest(hooks);
  setupCatalogTestSubset(hooks);
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });

  hooks.beforeEach(async function () {
    mockMatrixUtils.setRealmPermissions({
      [testRealmURL]: ['read', 'write'],
    });
    setupUserSubscription();
    setupAuthEndpoints();
    ({ realm } = await setupAcceptanceTestRealm({
      mockMatrixUtils,
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'scripts/nightly.js': `const { cards } = await realm.cards.search({});\n`,
        'automations/nightly.json': automationJSON,
        'scripts/planned.js': [
          "realm.progress.plan(['Fetch open issues', 'Group by label', 'Write digest']);",
          "realm.progress.milestone('Fetch open issues');",
          '',
        ].join('\n'),
        'automations/reads-roster.json': {
          ...automationJSON,
          data: {
            ...automationJSON.data,
            attributes: {
              ...automationJSON.data.attributes,
              realms: [{ realm: 'http://test-realm/roster/' }],
            },
          },
        },
        'automations/writes-roster.json': {
          ...automationJSON,
          data: {
            ...automationJSON.data,
            attributes: {
              ...automationJSON.data.attributes,
              realms: [
                { realm: 'http://test-realm/calendar/', access: 'read' },
                { realm: 'http://test-realm/roster/', access: 'write' },
              ],
            },
          },
        },
        'automations/denver.json': denverJSON,
        'automations/two-zones.json': twoZonesJSON,
        'automations/at-home.json': atHomeJSON,
        'automations/lookalike.json': lookalikeJSON,
        'automations/planned.json': {
          ...automationJSON,
          data: {
            ...automationJSON.data,
            relationships: {
              script: { links: { self: '../scripts/planned.js' } },
            },
          },
        },
      },
    }));

    // The realm's status route answers from the server's automation row,
    // which an in-browser test realm doesn't have. Each test says what the
    // route answers; by default, that the viewer isn't a direct writer.
    answer = { status: 200 };
    asked = [];
    askedKeyApprovals = [];
    holdKeyedReads = undefined;
    // An in-browser test realm has no storage or cost route either. A test
    // that reads either mounts its own answer ahead of this one; every other
    // test answers as the route answers a viewer it refuses, so the view
    // stops asking and leaves the Storage and Cost sections out.
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let { pathname } = new URL(request.url);
        return pathname.endsWith('/_automation-storage') ||
          pathname.endsWith('/_automation-cost')
          ? new Response(JSON.stringify({ errors: [] }), { status: 403 })
          : null;
      },
      { prepend: true },
    );
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        if (!url.pathname.endsWith('/_automation-status')) {
          return null;
        }
        asked.push(url.searchParams.get('automation') ?? '');
        let keyed = url.searchParams.get('keyApprovals') === 'true';
        askedKeyApprovals.push(keyed);
        if (keyed && holdKeyedReads) {
          await holdKeyedReads;
        }
        if (answer.status !== 200) {
          return new Response(JSON.stringify({ errors: [] }), {
            status: answer.status,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify(
            answer.attributes
              ? {
                  data: {
                    type: 'automation-status',
                    id: AUTOMATION,
                    // The route checks key approvals only when asked.
                    attributes: keyed
                      ? answer.attributes
                      : { ...answer.attributes, keyApprovals: undefined },
                  },
                  meta: { directWriter: true },
                }
              : { data: null, meta: { directWriter: false } },
          ),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      { prepend: true },
    );
  });

  async function openIsolated(id = AUTOMATION) {
    await visitOperatorMode({
      stacks: [[{ id, format: 'isolated' }]],
    });
    await waitFor('[data-test-automation]', {
      timeout: 10000,
    });
  }

  // The automation in one format, as code mode previews it.
  async function openFormat(format: 'embedded' | 'fitted', id = AUTOMATION) {
    await visitOperatorMode({
      submode: 'code',
      codePath: `${id}.json`,
    });
    await click(`[data-test-format-chooser="${format}"]`);
    await waitFor(`[data-test-automation-${format}]`, { timeout: 10000 });
  }

  function text(selector: string) {
    return document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ');
  }

  async function waitForStatus() {
    await waitFor('[data-test-automation-status]', { timeout: 10000 });
  }

  test("a viewer who isn't a direct writer sees the card alone, with who turns the automation on and who pays", async function (assert) {
    await openIsolated();
    await waitUntil(() => asked.length > 0, { timeout: 10000 });
    assert.deepEqual(
      [...new Set(asked)],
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
    await waitUntil(() => asked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-status]').doesNotExist();

    await realm.write('note.gts', NOTE_MODULE);
    await realm.write(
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
    answer = {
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
    answer = {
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
    answer = { status: 200, attributes: ACTIVE };
    await openFormat('fitted', `${testRealmURL}automations/writes-roster`);
    await waitFor('[data-test-automation-fitted-write-realms]');
    assert.dom('[data-test-automation-fitted-read-realms]').hasText('calendar');
    assert.dom('[data-test-automation-fitted-write-realms]').hasText('roster');
  });

  test('the fitted view names the other workspace the runs read', async function (assert) {
    // The fitted view shows what the automation reaches beside its payer, so
    // the automation is switched on.
    answer = { status: 200, attributes: ACTIVE };
    await openFormat('fitted', `${testRealmURL}automations/reads-roster`);
    await waitFor('[data-test-automation-fitted-read-realms]');
    assert.dom('[data-test-automation-fitted-read-realms]').hasText('roster');
  });

  test('an automation nobody has switched on reads as off', async function (assert) {
    answer = {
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
    answer = {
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
    answer = { status: 200, attributes: ACTIVE };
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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

    answer = { status: 200, attributes: ACTIVE };
    await openIsolated();
    await waitFor('[data-test-automation-state="On"]', { timeout: 10000 });
    await settled();
    let askedBefore = asked.length;

    answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    simulateJob(PLANNED);
    await settled();
    assert.strictEqual(
      asked.length,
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
      asked.slice(askedBefore),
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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

    answer = {
      status: 200,
      attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
    };
    await openIsolated();
    await waitFor('[data-test-automation-state="Paused"]', { timeout: 10000 });
    await settled();
    let askedBefore = asked.length;

    answer = { status: 200, attributes: ACTIVE };
    simulateAutomationChange(PLANNED);
    await settled();
    assert.strictEqual(
      asked.length,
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
      asked.slice(askedBefore),
      [AUTOMATION],
      'an automation event naming the automation asks its status route once',
    );
    assert
      .dom('[data-test-automation-status]')
      .doesNotIncludeText('Next run None');
  });

  test("the card lists the milestones of the automation's last run from the run", async function (assert) {
    answer = {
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
    answer = {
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
    answer = {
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

    answer = {
      status: 200,
      attributes: { ...ACTIVE, lastRun: run('run-2', 'Sorted label') },
    };
    mockMatrixUtils.simulateRemoteMessage(
      mockMatrixUtils.getRoomIdForRealmAndUser(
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
    answer = {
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
      answer = {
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
      answer = {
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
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
    answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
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
    answer = {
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
    answer = {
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
    answer = { status: 200, attributes: failing };
    await openIsolated();
    await waitForStatus();
    assert
      .dom('[data-test-automation-status]')
      .includesText('Last error line 3: Error: upstream said no...');

    answer = {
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

    answer = { status: 200, attributes: ACTIVE };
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
    answer = {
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

    answer = {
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
        { state: 'waiting-for-credits', pauseReason: null },
        'Waiting for credits',
        'The payer has no credits left, so Boxel has paused every run. Boxel runs the automation again once the payer adds credits.',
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
      answer = { status: 200, attributes: { ...ACTIVE, ...change } };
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
  // A run that ended with an error in its second planned milestone, after a
  // milestone the plan didn't list.
  const FAILED_RUN = {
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
          { text: 'Grouped the bug label', at: '2030-01-01T08:59:10.000Z' },
        ],
      },
    ],
    ahead: ['Write digest'],
    failedIn: 'Group by label',
    dropped: 0,
  };

  test('the fitted and embedded views show where the last run failed, from the run', async function (assert) {
    answer = {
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
    answer = waiting;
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = {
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

  module('limits', function () {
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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
      answer = { status: 200, attributes: OVER };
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

      answer = { status: 200, attributes: WITHIN };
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
      answer = { status: 200, attributes: OVER };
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

      answer = { status: 200, attributes: WITHIN };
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
      await realm.write(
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
      answer = {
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
      answer = {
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

  test('a run that has reached no milestone yet reads as running', async function (assert) {
    answer = {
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
    answer = { status: 200, attributes: { ...ACTIVE, lastRun: null } };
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = {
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
    answer = {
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
      answer = {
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
    answer = {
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
    answer = { status: 200, attributes: ACTIVE };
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
    await waitUntil(() => asked.length > 0, { timeout: 10000 });
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();

    await openFormat('embedded');
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();

    await openFormat('fitted');
    await settled();
    assert.dom('[data-test-automation-show-in-console]').doesNotExist();
  });

  // The Runs section, read from the realm's `_automation-runs` route, which
  // an in-browser test realm can't answer: each test says what the route
  // lists.
  module('runs', function (hooks) {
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
      assert
        .dom('[data-test-automation-runs-empty]')
        .includesText('No runs yet');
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
        [...document.querySelectorAll('[data-test-automation-run]')].map(
          (el) => [
            el.getAttribute('data-test-automation-run'),
            el.getAttribute('data-test-automation-run-state'),
          ],
        ),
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
      assert.ok(
        runText('threw').includes('TypeError: feed.items is undefined'),
      );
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
      assert.ok(
        runText('call').includes('realm.fs.read: 404 notes/missing.md'),
      );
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
        ],
      );
      assert.ok(
        runText('balance').includes(
          'Boxel didn’t start the run because the payer’s credit balance was too low.',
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
        .dom(
          '[data-test-automation-run="day"] [data-test-automation-run-detail]',
        )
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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
      await click(
        '[data-test-automation-runs] button[aria-label^="Expand nightly run for"][aria-label$=", Running"]',
      );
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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
      await waitUntil(
        () => text(progress)?.includes('Grouped the docs label'),
        { timeout: 10000, timeoutMessage: 'the new task never showed' },
      );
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
          answer = {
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
          await waitFor('[data-test-automation-run-detail]', {
            timeout: 10000,
          });
          assert
            .dom('[data-test-automation-run="failed"]')
            .exists('the Runs section opens on the run');
          let opened = document
            .querySelector('[data-test-automation-run-detail]')
            ?.closest('li');
          assert.ok(
            opened?.querySelector('[data-test-automation-run="failed"]'),
            'the run the notice is about is the run opened',
          );
        });

        test('a key approval notice opens the secure window’s approve page on the automation itself', async function (assert) {
          let windowOpen = stubWindowOpen(windowMock);
          answer = {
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
          answer = {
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
          assert.true(
            opened.pathname.endsWith('/swap-key'),
            'on the swap page',
          );
          let fragment = new URLSearchParams(opened.hash.slice(1));
          assert.strictEqual(fragment.get('share'), 'share-1', 'for the share');
          assert.strictEqual(fragment.get('realm'), testRealmURL);
        });

        test('a notice about a run the service refused a shared key for opens the secure window’s swap page on that share', async function (assert) {
          let windowOpen = stubWindowOpen(windowMock);
          answer = {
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
          assert.true(
            opened.pathname.endsWith('/swap-key'),
            'on the swap page',
          );
          let fragment = new URLSearchParams(opened.hash.slice(1));
          assert.strictEqual(fragment.get('share'), 'share-1', 'for the share');
          assert.strictEqual(fragment.get('realm'), testRealmURL);
        });

        test('a notice about a run whose shared app a realm administrator replaced with no sign-in app for the service opens the connect page for the realm', async function (assert) {
          let windowOpen = stubWindowOpen(windowMock);
          answer = {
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
          answer = {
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
          answer = {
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
          answer = {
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
        await click(
          `[data-test-automation-runs] button[aria-label^="Expand nightly run for"][aria-label$=", ${label}"]`,
        );
        await waitFor(`[data-test-automation-run-timeline="${id}"]`, {
          timeout: 10000,
        });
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
        mockMatrixUtils.simulateRemoteMessage(
          mockMatrixUtils.getRoomIdForRealmAndUser(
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
        assert.deepEqual(logMessages('live'), [
          'Fetched 12 open issues line 4',
        ]);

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
          logAsked.every(
            (url) => url.searchParams.get('realm') === testRealmURL,
          ),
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
        assert.strictEqual(
          charge('run_indexing'),
          'Indexing the saved files 0',
        );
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
        await realm.write('note.gts', NOTE_MODULE);
        await realm.write(
          'notes/ada.json',
          JSON.stringify({
            data: {
              type: 'card',
              attributes: { body: 'Saved by the run' },
              meta: { adoptsFrom: { module: '../note', name: 'Note' } },
            },
          }),
        );
        await realm.write('digests/data.json', JSON.stringify({ rows: 2 }));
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
          .dom(
            `${row('digests/gone.md')} [data-test-automation-run-saved-gone]`,
          )
          .hasText('digests/gone.md', 'a file no longer there keeps its path');
        assert
          .dom(row('digests/gone.md'))
          .includesText('The workspace no longer has the file.');
        assert
          .dom(
            `${row('digests/gone.md')} [data-test-automation-run-saved-open]`,
          )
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

        let operatorModeStateService = getService(
          'operator-mode-state-service',
        );
        await click(
          `${row('digests/data.json')} [data-test-automation-run-saved-open]`,
        );
        await waitUntil(
          () => operatorModeStateService.state.submode === 'code',
          { timeout: 10000, timeoutMessage: 'code mode never opened' },
        );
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
              JSON.stringify(logMessages('levels')) ===
              JSON.stringify(messages),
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
              () =>
                milestonesText().includes('In this milestone for 1 min 7 s'),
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
            .dom('[data-test-automation-run]')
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
          await waitFor(
            '[data-test-automation-run-batch-outcome="run-ended"]',
            {
              timeout: 10000,
            },
          );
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
                document
                  .querySelector(row)
                  ?.textContent?.includes('1 min 15 s'),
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

  module('switching on', function (hooks) {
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
                uncountedChargeKinds: ['run_indexing', 'storage'],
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
      answer = { status: 200, attributes: status };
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
        .dom('[data-test-automation-switch-on-cap] input')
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
      (
        estimateAnswer.body as any
      ).data.attributes.estimate.recentPreviewCredits = 7;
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
      await fillIn('[data-test-automation-switch-on-cap] input', '');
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
      await fillIn('[data-test-automation-switch-on-cap] input', '40');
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
      await realm.write(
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
      await fillIn('[data-test-automation-switch-on-cap] input', '40');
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
      await fillIn('[data-test-automation-switch-on-cap] input', '3');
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
      await fillIn('[data-test-automation-switch-on-cap] input', '5');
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
      assert
        .dom('[data-test-automation-switch-on]')
        .hasText('Review and resume');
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
      answer = { status: 200, attributes: ACTIVE };
      await openIsolated();
      await waitForStatus();
      assert.dom('[data-test-automation-switch-on]').doesNotExist();
    });

    test('an automation paused for a reason other than a raised limit or batched AI offers no switch-on screen', async function (assert) {
      answer = {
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
        ].map((e) =>
          e.getAttribute('data-test-automation-switch-on-key-state'),
        );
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

      test('approvals the payer gives open the secure window in the same step, for the automation, and the screen shows the automation as on once the approvals land', async function (assert) {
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
            'Turning on the automation opens a popup, where you approve the calls the automation makes with your keys.',
          );
        await click('[data-test-automation-switch-on-confirm]');
        await waitFor('[data-test-automation-switch-on-waiting]', {
          timeout: 10000,
        });
        assert.strictEqual(calls.length, 1, 'one secure window opens');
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
        await waitFor('[data-test-automation-switch-on-approve-keys]', {
          timeout: 10000,
        });
        await settled();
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
        await waitFor('[data-test-automation-switch-on-approve-keys]', {
          timeout: 10000,
        });
        await settled();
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
          .hasText(
            '@writer:localhost approves the use of the key Team GitHub.',
          );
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
  module('key approvals', function (hooks) {
    let opened: string[];

    hooks.beforeEach(function () {
      opened = [];
      let secureWindow = getService('secure-window');
      secureWindow.open = (url: string) => {
        opened.push(url);
        return 'opened';
      };
    });

    const INBOX_MODULE = `${testRealmURL}inbox`;
    const ME = '@testuser:localhost';
    const COLLEAGUE = '@colleague:localhost';

    function operationWith(operation: string, slots: object[]) {
      return {
        operation,
        targetType: { module: INBOX_MODULE, name: 'Inbox' },
        state: 'missing',
        slots,
      };
    }

    function withApprovals(
      operations: object[],
      { approved = false, state = 'waiting-for-key-approval' } = {},
    ) {
      return {
        ...ACTIVE,
        state,
        nextRun: null,
        keyApprovals: { approved, operations },
      };
    }

    // The fragment of the secure window URL the view opened, as a record,
    // leaving out the one line of reason the window shows, which every
    // opening carries.
    function openedFor(url: string) {
      let { reason, ...fragment } = Object.fromEntries(
        new URLSearchParams(new URL(url).hash.slice(1)),
      );
      return reason ? fragment : { ...fragment, reason: 'missing' };
    }

    function slotText(slot: string) {
      return text(`[data-test-automation-key-approval-slot="${slot}"]`);
    }

    test('the isolated view asks for key approvals, and the fitted view does not', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      await openIsolated();
      await waitForStatus();
      assert.true(
        askedKeyApprovals.every(Boolean),
        'every status read of the isolated view asks for key approvals',
      );
      await openFormat('fitted');
      await settled();
      // Code mode renders the isolated view before the fitted format is
      // picked, so only the fitted view's own reads count from here: an
      // `automation` event makes it read again.
      askedKeyApprovals = [];
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
        testRealmInfo.realmUserId!,
        {
          eventName: 'automation',
          automation: AUTOMATION,
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
      await waitUntil(() => askedKeyApprovals.length > 0, { timeout: 10000 });
      assert.false(
        askedKeyApprovals.some(Boolean),
        'the fitted view, which lists in the console, checks no approvals',
      );
    });

    test('all approved: each key names its owner and when the owner approved the automation', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals(
          [
            {
              ...operationWith('list', [
                {
                  slot: 'userKey',
                  kind: 'userKey',
                  state: 'approved',
                  key: { name: 'Vendor key' },
                  viewerIsKeyOwner: true,
                  keyOwner: ME,
                  approvedAt: '2030-01-01T09:00:00.000Z',
                },
              ]),
              state: 'approved',
            },
            {
              ...operationWith('shared', [
                {
                  slot: 'apiKey',
                  kind: 'apiKey',
                  state: 'approved',
                  share: { id: 'share-1', label: 'Team vendor' },
                  viewerIsKeyOwner: false,
                  keyOwner: COLLEAGUE,
                  approvedAt: '2030-01-02T09:00:00.000Z',
                },
              ]),
              state: 'approved',
            },
          ],
          { approved: true, state: 'active' },
        ),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
      assert
        .dom('[data-test-automation-key-approval-state="approved"]')
        .exists({ count: 2 });
      assert.true(
        slotText('userKey')?.includes(
          'You approved the automation’s use of the key “Vendor key”.',
        ),
        slotText('userKey'),
      );
      assert.true(
        slotText('apiKey')?.includes(
          `${COLLEAGUE} approved the automation’s use of the shared key “Team vendor”.`,
        ),
        slotText('apiKey'),
      );
      assert
        .dom('[data-test-automation-key-approval-since]')
        .exists({ count: 2 });
      assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
    });

    test('waiting on the viewer: the approve button opens the secure window for the automation', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals([
          operationWith('list', [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'waiting',
              viewerIsKeyOwner: true,
              keyOwner: ME,
              fix: 'approve',
            },
          ]),
        ]),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approval-fix="approve"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approval-fix="approve"]')
        .hasText('Approve your keys');
      assert.true(
        slotText('userKey')?.includes(
          'You need to approve the automation’s use of the key.',
        ),
        slotText('userKey'),
      );
      await click('[data-test-automation-key-approval-fix="approve"]');
      await waitUntil(() => opened.length > 0, { timeout: 10000 });
      assert.true(opened[0].includes('/approve'), opened[0]);
      assert.deepEqual(openedFor(opened[0]), { automation: AUTOMATION });
      assert
        .dom('[data-test-automation-key-approvals-window-blocked]')
        .doesNotExist();

      let secureWindow = getService('secure-window');
      secureWindow.open = () => 'blocked';
      await click('[data-test-automation-key-approval-fix="approve"]');
      await waitFor('[data-test-automation-key-approvals-window-blocked]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approvals-window-blocked]')
        .includesText('The browser blocked the popup')
        .includesText(
          'The browser kept Boxel from opening the popup. Press Approve your keys to open the popup.',
        );

      secureWindow.open = () => {
        throw new Error('the popup failed');
      };
      await click('[data-test-automation-key-approval-fix="approve"]');
      await waitFor('[data-test-automation-key-approvals-window-failure]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approvals-window-failure]')
        .includesText('Boxel couldn’t open the popup')
        .includesText('the popup failed');
      assert
        .dom('[data-test-automation-key-approvals-window-blocked]')
        .doesNotExist('a failed opening replaces the blocked state');
    });

    test('a row fix the browser blocks: the blocked callout names the row’s button', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals([
          operationWith('unshared', [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'no-share',
              viewerIsKeyOwner: false,
              keyOwner: null,
              fix: 'share-key',
            },
          ]),
        ]),
      };
      let secureWindow = getService('secure-window');
      secureWindow.open = () => 'blocked';
      await openIsolated();
      await waitFor('[data-test-automation-key-approval-fix="share-key"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approval-fix="approve"]')
        .doesNotExist('nothing waits on the viewer’s approval');
      await click('[data-test-automation-key-approval-fix="share-key"]');
      await waitFor('[data-test-automation-key-approvals-window-blocked]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approvals-window-blocked]')
        .includesText(
          'The browser kept Boxel from opening the popup. Press Share a key to open the popup.',
        )
        .doesNotIncludeText('Approve your keys');
    });

    test('waiting on someone else: the row names who acts, only under ADR 011, and offers no link', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals([
          operationWith('shared', [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'waiting',
              share: { id: 'share-1', label: 'Team vendor' },
              viewerIsKeyOwner: false,
              keyOwner: COLLEAGUE,
              actor: 'key-owner',
            },
          ]),
          operationWith('list', [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'waiting',
              viewerIsKeyOwner: false,
              keyOwner: null,
              actor: 'key-owner',
            },
          ]),
        ]),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
      assert.true(
        slotText('apiKey')?.includes(
          `${COLLEAGUE} needs to approve the automation’s use of the shared key “Team vendor”.`,
        ),
        slotText('apiKey'),
      );
      assert.true(
        slotText('userKey')?.includes(
          'The key’s owner needs to approve the automation’s use of the key.',
        ),
        'a key owner the viewer shares no realm grant with goes unnamed',
      );
      assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
    });

    test('needs reapproval, a suspended share, a rejected key and no share each link to the page that fixes them', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals([
          operationWith('list', [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'needs-reapproval',
              key: { name: 'Vendor key' },
              viewerIsKeyOwner: true,
              keyOwner: ME,
              fix: 'review-changes',
            },
          ]),
          operationWith('shared', [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'share-suspended',
              share: {
                id: 'share-1',
                label: 'Team vendor',
                suspensionReason: 'owner-lost-write',
              },
              viewerIsKeyOwner: false,
              keyOwner: COLLEAGUE,
              fix: 'swap-key',
            },
          ]),
          operationWith('rejected', [
            {
              slot: 'userKey',
              kind: 'userKey',
              state: 'key-rejected',
              key: { name: 'Old key' },
              viewerIsKeyOwner: true,
              keyOwner: ME,
              approvedAt: '2030-01-01T09:00:00.000Z',
              fix: 'replace-key',
            },
          ]),
          operationWith('unshared', [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'no-share',
              viewerIsKeyOwner: false,
              keyOwner: null,
              fix: 'share-key',
            },
          ]),
        ]),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
      let expected: [string, string, Record<string, string>][] = [
        [
          'review-changes',
          '/review-changes',
          {
            module: INBOX_MODULE,
            name: 'Inbox',
            realm: testRealmURL,
            operation: 'list',
          },
        ],
        ['swap-key', '/swap-key', { realm: testRealmURL, share: 'share-1' }],
        [
          'replace-key',
          '/replace-key',
          {
            module: INBOX_MODULE,
            name: 'Inbox',
            realm: testRealmURL,
            operation: 'rejected',
          },
        ],
        ['share-key', '/share-key', { realm: testRealmURL }],
      ];
      for (let [fix, page, fragment] of expected) {
        opened = [];
        await click(`[data-test-automation-key-approval-fix="${fix}"]`);
        await waitUntil(() => opened.length > 0, { timeout: 10000 });
        assert.true(opened[0].includes(page), `${fix}: ${opened[0]}`);
        assert.deepEqual(openedFor(opened[0]), fragment, fix);
      }
      for (let state of [
        'needs-reapproval',
        'share-suspended',
        'key-rejected',
        'no-share',
      ]) {
        assert
          .dom(`[data-test-automation-key-approval-state="${state}"]`)
          .exists(state);
      }
      assert
        .dom('[data-test-automation-key-approval="shared"]')
        .includesText(
          'Boxel suspended the shared key “Team vendor” because the key’s owner is no longer a realm administrator. A realm administrator needs to replace the shared key with another key.',
        );
    });

    test('a refused shared key links another realm administrator to replace the shared key', async function (assert) {
      answer = {
        status: 200,
        attributes: withApprovals([
          operationWith('shared', [
            {
              slot: 'apiKey',
              kind: 'apiKey',
              state: 'key-rejected',
              share: { id: 'share-1', label: 'Team vendor' },
              viewerIsKeyOwner: false,
              keyOwner: COLLEAGUE,
              approvedAt: '2030-01-01T09:00:00.000Z',
              fix: 'swap-key',
            },
          ]),
        ]),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approvals]', { timeout: 10000 });
      assert
        .dom('[data-test-automation-key-approval="shared"]')
        .includesText(
          `The service refused the shared key “Team vendor”. A realm administrator needs to replace the shared key with another key, or ${COLLEAGUE} needs to replace the key.`,
        );
      assert
        .dom('[data-test-automation-key-approval-fix="swap-key"]')
        .hasText('Replace the shared key');
      opened = [];
      await click('[data-test-automation-key-approval-fix="swap-key"]');
      await waitUntil(() => opened.length > 0, { timeout: 10000 });
      assert.true(opened[0].includes('/swap-key'), opened[0]);
      assert.deepEqual(openedFor(opened[0]), {
        realm: testRealmURL,
        share: 'share-1',
      });
    });

    test('a run’s event during the key check doesn’t drop the check', async function (assert) {
      let waitingSlot = {
        slot: 'userKey',
        kind: 'userKey',
        state: 'waiting',
        viewerIsKeyOwner: true,
        keyOwner: ME,
        fix: 'approve',
      };
      answer = {
        status: 200,
        attributes: withApprovals([operationWith('list', [waitingSlot])]),
      };
      await openIsolated();
      await waitFor('[data-test-automation-key-approval-state="waiting"]', {
        timeout: 10000,
      });

      function simulate(content: Record<string, unknown>) {
        mockMatrixUtils.simulateRemoteMessage(
          mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
          testRealmInfo.realmUserId!,
          { automation: AUTOMATION, realmURL: testRealmURL, ...content },
          { type: APP_BOXEL_REALM_EVENT_TYPE },
        );
      }

      // The approval lands; the key check it sets off is slow.
      answer = {
        status: 200,
        attributes: withApprovals(
          [
            {
              ...operationWith('list', [
                {
                  ...waitingSlot,
                  state: 'approved',
                  fix: undefined,
                  approvedAt: '2030-01-01T09:00:00.000Z',
                },
              ]),
              state: 'approved',
            },
          ],
          { approved: true, state: 'active' },
        ),
      };
      let release!: () => void;
      holdKeyedReads = new Promise<void>((resolve) => (release = resolve));
      try {
        let before = askedKeyApprovals.length;
        simulate({ eventName: 'automation' });
        await waitUntil(() => askedKeyApprovals.length > before, {
          timeout: 10000,
        });
        // A run moves while the key check is still out: its read replaces
        // the keyed one, so it has to make the check itself.
        simulate({
          eventName: 'job',
          runId: 'run-live',
          state: 'running',
          step: 'script',
          milestone: null,
        });
        await waitUntil(() => askedKeyApprovals.length > before + 1, {
          timeout: 10000,
        });
        assert.true(
          askedKeyApprovals[askedKeyApprovals.length - 1],
          'the run’s read makes the key check the read it replaced still owed',
        );
      } finally {
        holdKeyedReads = undefined;
        release();
      }
      await waitFor('[data-test-automation-key-approval-state="approved"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-key-approval-state="waiting"]')
        .doesNotExist();
    });

    test('an approval that lands updates the section without a reload', async function (assert) {
      let waiting = withApprovals([
        operationWith('list', [
          {
            slot: 'userKey',
            kind: 'userKey',
            state: 'waiting',
            viewerIsKeyOwner: true,
            keyOwner: ME,
            fix: 'approve',
          },
        ]),
      ]);
      answer = { status: 200, attributes: waiting };
      await openIsolated();
      await waitFor('[data-test-automation-key-approval-state="waiting"]', {
        timeout: 10000,
      });

      answer = {
        status: 200,
        attributes: withApprovals(
          [
            {
              ...operationWith('list', [
                {
                  slot: 'userKey',
                  kind: 'userKey',
                  state: 'approved',
                  viewerIsKeyOwner: true,
                  keyOwner: ME,
                  approvedAt: '2030-01-01T09:00:00.000Z',
                },
              ]),
              state: 'approved',
            },
          ],
          { approved: true, state: 'active' },
        ),
      };
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
        testRealmInfo.realmUserId!,
        {
          eventName: 'automation',
          automation: AUTOMATION,
          realmURL: testRealmURL,
        },
        { type: APP_BOXEL_REALM_EVENT_TYPE },
      );
      await waitFor('[data-test-automation-key-approval-state="approved"]', {
        timeout: 10000,
      });
      assert.dom('[data-test-automation-key-approval-fix]').doesNotExist();
      assert.dom('[data-test-automation-state="On"]').exists();
    });
  });

  // The controls a direct writer drives the automation with, each a POST to
  // one of the realm server's automation routes, which an in-browser test
  // can't answer: each test says what the routes answer.
  module('controls', function (hooks) {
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
      answer = { status: 200, attributes: status };
      await openIsolated();
      await waitFor('[data-test-automation-controls]', { timeout: 10000 });
    }

    // The automation's card with no monthly limit.
    async function writeWithoutMonthlyLimit() {
      await realm.write(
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
      mockMatrixUtils.simulateRemoteMessage(
        mockMatrixUtils.getRoomIdForRealmAndUser(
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
      return [
        ...document.querySelectorAll('[data-test-automation-control]'),
      ].map((el) => el.getAttribute('data-test-automation-control'));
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
      assert.deepEqual(controls(), [
        'preview',
        'run-now',
        'resume',
        'turn-off',
      ]);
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
      answer = { status: 200, attributes: PAUSED };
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

      await click(
        '[data-test-automation-run-staged-toggle="digests/today.md"]',
      );
      await waitFor('[data-test-automation-staged-text]', { timeout: 10000 });
      assert
        .dom('[data-test-automation-staged-content="digests/today.md"]')
        .includesText('Found 14 open issues.');

      await click(
        '[data-test-automation-run-staged-toggle="digests/chart.png"]',
      );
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

      await click(
        '[data-test-automation-run-staged-toggle="digests/data.bin"]',
      );
      await waitFor('[data-test-automation-staged-binary]', {
        timeout: 10000,
      });
      assert
        .dom(
          '[data-test-automation-staged-content="digests/data.bin"] a[download="data.bin"]',
        )
        .exists('any other file is a download, never raw bytes');

      await click(
        '[data-test-automation-run-staged-toggle="digests/today.md"]',
      );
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

        await click(
          '[data-test-automation-run-staged-replaced-by="run-later"]',
        );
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
          .dom(
            `${detail('run-now')} [data-test-automation-run-writes-sentence]`,
          )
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
        await realm.write(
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
      answer = { status: 200, attributes: PAUSED };
      changed();
      await waitFor('[data-test-automation-control="resume"]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-control-done="pause"]')
        .exists('the result stays while the automation is paused');
      answer = { status: 200, attributes: ACTIVE };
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
          !document.querySelector(
            '[data-test-automation-confirm="cancel-run"]',
          ),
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

  module('storage', function (hooks) {
    // What the storage route answers, and how many times the view asked.
    let storage: Record<string, unknown> | undefined;
    let storageAsked: number;

    // The current UTC month and the one before, as YYYY-MM, since the view
    // totals the charges of the current month.
    let now = new Date();
    let thisMonth = now.toISOString().slice(0, 7);
    let lastMonth = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15),
    )
      .toISOString()
      .slice(0, 7);

    hooks.beforeEach(function () {
      storage = undefined;
      storageAsked = 0;
      getService('network').virtualNetwork.mount(
        async (request: Request) => {
          let url = new URL(request.url);
          if (!url.pathname.endsWith('/_automation-storage')) {
            return null;
          }
          storageAsked++;
          return storage
            ? new Response(
                JSON.stringify({
                  data: {
                    type: 'automation-storage',
                    id: AUTOMATION,
                    attributes: storage,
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

    function answerStorage(attributes: Record<string, unknown>) {
      storage = {
        switchedOn: true,
        payer: '@testuser:localhost',
        viewerIsPayer: true,
        files: [],
        fileBytes: 0,
        indexBytes: 0,
        dailyCredits: 0,
        pricingVersion: 'test',
        charges: [],
        ...attributes,
      };
    }

    // A YYYY-MM-DD day as the view sets it.
    function shortDay(day: string, withYear = false) {
      let [y, m, d] = day.split('-').map(Number);
      return new Date(y, m - 1, d).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        ...(withYear ? { year: 'numeric' } : {}),
      });
    }

    async function openStorage() {
      await openIsolated();
      await waitFor('[data-test-automation-storage-lead]', { timeout: 10000 });
    }

    test('a direct writer sees each file the runs created, the totals and the daily charge', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({
        files: [
          {
            path: 'digests/2030-01-01.md',
            run: 'done',
            createdAt: '2030-01-01T08:31:00.000Z',
            fileBytes: 3000,
            indexBytes: 1000,
            runsAhead: 0,
          },
          {
            path: 'digests/2029-12-31.md',
            run: 'earlier',
            createdAt: '2029-12-31T08:31:00.000Z',
            fileBytes: 5000,
            indexBytes: 1000,
            runsAhead: 1,
          },
        ],
        fileBytes: 8000,
        indexBytes: 2000,
        dailyCredits: 0.0042,
      });
      await openStorage();

      assert
        .dom('[data-test-automation-storage-file]')
        .exists({ count: 2 }, 'one row for each file');
      assert
        .dom(
          '[data-test-automation-storage-file="digests/2030-01-01.md"] [data-test-automation-storage-file-bytes]',
        )
        .hasText('3 kB');
      assert
        .dom(
          '[data-test-automation-storage-file="digests/2030-01-01.md"] [data-test-automation-storage-index-bytes]',
        )
        .hasText('1 kB');
      assert
        .dom(
          '[data-test-automation-storage-file="digests/2029-12-31.md"] [data-test-automation-storage-show-run="earlier"]',
        )
        .hasAttribute(
          'aria-label',
          'Show the run that created digests/2029-12-31.md',
        );
      let section = text('[data-test-automation-storage]') ?? '';
      assert.ok(section.includes('Files 2'), section);
      assert.ok(section.includes('On disk 8 kB'), section);
      assert.ok(section.includes('In the index 2 kB'), section);
      assert.ok(
        section.includes('Daily charge less than 1 credit a day'),
        section,
      );
      assert.ok(
        section.includes('Boxel charged this month 0 credits'),
        section,
      );
      assert
        .dom('[data-test-automation-storage-charges]')
        .doesNotExist('no charge yet, so no charge history');
    });

    test('the charge history shows one row a month that opens to the month’s charges and the days each covers, with a total', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({
        files: [
          {
            path: 'digests/2030-01-01.md',
            run: 'done',
            createdAt: '2030-01-01T08:31:00.000Z',
            fileBytes: 3000,
            indexBytes: 1000,
          },
        ],
        fileBytes: 3000,
        indexBytes: 1000,
        dailyCredits: 0.4,
        charges: [
          {
            day: `${thisMonth}-05`,
            firstDay: `${thisMonth}-02`,
            days: 3,
            fileBytes: 2500000,
            indexBytes: 40000,
            credits: 2,
          },
          {
            day: `${thisMonth}-01`,
            firstDay: `${thisMonth}-01`,
            days: 1,
            fileBytes: 2900000,
            indexBytes: 40000,
            credits: 1,
          },
          {
            day: `${lastMonth}-20`,
            firstDay: `${lastMonth}-18`,
            days: 3,
            fileBytes: 1500000,
            indexBytes: 20000,
            credits: 1,
          },
        ],
        moreCharges: false,
      });
      await openStorage();

      let month = `[data-test-automation-storage-month="${thisMonth}"]`;
      let total = '[data-test-automation-storage-total]';
      // The figures a row sets: the credits are the table's only figures.
      let figures = (selector: string) =>
        [...document.querySelectorAll(`${selector} [data-numeric]`)].map(
          (cell) => cell.textContent?.replace(/\s+/g, ' ').trim(),
        );
      assert.deepEqual(figures(month), ['3'], 'the month charged 3 credits');
      assert
        .dom(`${month} [data-test-automation-storage-days]`)
        .hasText('4 days billed', 'the days billed are words, not a figure');
      assert
        .dom(`${month} [data-test-automation-storage-charge-bytes]`)
        .hasText(
          '2.6 MB on disk, 40 kB in the index',
          'the month’s bytes a day weigh each charge by its days',
        );
      assert
        .dom('[data-test-automation-storage-charge]')
        .doesNotExist('every month starts closed');
      assert.deepEqual(
        figures(total),
        ['4'],
        'the total adds up credits alone',
      );
      assert.dom(total).includesText('Total charged');
      assert
        .dom('[data-test-automation-storage-older]')
        .doesNotExist('nothing older is left out');

      await click(`${month} button`);
      let multiDay = `[data-test-automation-storage-charge="${thisMonth}-05"]`;
      await waitFor(multiDay);
      assert
        .dom(`${multiDay} [data-test-automation-storage-days]`)
        .hasText('3 days');
      assert
        .dom(`${multiDay} [data-test-automation-storage-charge-days]`)
        .hasText(
          `${shortDay(`${thisMonth}-02`)} – ${shortDay(`${thisMonth}-05`, true)}`,
          'a charge that covers several days shows the span',
        );
      assert
        .dom(`${multiDay} [data-test-automation-storage-charge-bytes]`)
        .hasText('2.5 MB on disk, 40 kB in the index');
      assert
        .dom(
          `[data-test-automation-storage-charge="${thisMonth}-01"] [data-test-automation-storage-charge-days]`,
        )
        .hasText(
          shortDay(`${thisMonth}-01`, true),
          'a charge for one day shows the day alone',
        );
      assert
        .dom(`[data-test-automation-storage-charge="${lastMonth}-20"]`)
        .doesNotExist('the other month stays closed');
      assert.ok(
        text('[data-test-automation-storage]')?.includes(
          'Boxel charged this month 3 credits',
        ),
      );
    });

    test('a paused automation still shows the daily charge, since Boxel charges for storage in every state', async function (assert) {
      answer = {
        status: 200,
        attributes: { ...ACTIVE, state: 'paused', pauseReason: 'requested' },
      };
      answerStorage({
        files: [
          {
            path: 'digests/2030-01-01.md',
            run: 'done',
            createdAt: '2030-01-01T08:31:00.000Z',
            fileBytes: 3000,
            indexBytes: 1000,
          },
        ],
        fileBytes: 3000,
        indexBytes: 1000,
        dailyCredits: 0.0042,
      });
      await openStorage();

      assert.ok(
        text('[data-test-automation-storage]')?.includes(
          'Daily charge less than 1 credit a day',
        ),
      );
      assert
        .dom('[data-test-automation-storage-lead]')
        .includesText(
          'Pausing the automation doesn’t stop the storage charge; turning off the automation or deleting the files does.',
        );
    });

    test('an automation whose runs created no files says storage costs nothing yet', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({});
      await openStorage();

      assert
        .dom('[data-test-automation-storage-empty]')
        .includesText('Storage costs nothing yet')
        .includesText(
          'The automation’s runs haven’t created any files, so storage costs nothing yet.',
        );
      assert.dom('[data-test-automation-storage-files]').doesNotExist();
      assert.dom('[data-test-automation-storage-charges]').doesNotExist();
      assert
        .dom('[data-test-automation-storage-totals]')
        .doesNotExist('nothing to total');
    });

    test('Show the run opens the Runs section at the page that holds the run', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      let runsAsked: string[] = [];
      getService('network').virtualNetwork.mount(
        async (request: Request) => {
          let url = new URL(request.url);
          if (!url.pathname.endsWith('/_automation-runs')) {
            return null;
          }
          let page = url.searchParams.get('page') ?? '1';
          runsAsked.push(page);
          let runs =
            page === '2' ? [run('older'), run('oldest')] : [run('newest')];
          return new Response(
            JSON.stringify({
              data: runs.map(({ id, ...attributes }) => ({
                type: 'automation-run-item',
                id,
                attributes,
              })),
              meta: {
                directWriter: true,
                page: Number(page),
                pages: 2,
                total: 22,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
        { prepend: true },
      );
      answerStorage({
        files: [
          {
            path: 'digests/2029-11-01.md',
            run: 'oldest',
            createdAt: '2029-11-01T08:31:00.000Z',
            fileBytes: 3000,
            indexBytes: 1000,
            runsAhead: 21,
          },
          {
            path: 'digests/gone.md',
            run: 'gone',
            createdAt: '2029-10-01T08:31:00.000Z',
            fileBytes: 3000,
            indexBytes: 1000,
            runsAhead: null,
          },
        ],
        fileBytes: 6000,
        indexBytes: 2000,
      });
      await openStorage();

      assert
        .dom(
          '[data-test-automation-storage-file="digests/gone.md"] [data-test-automation-storage-show-run]',
        )
        .doesNotExist('a run that no longer exists has nothing to show');
      await click('[data-test-automation-storage-show-run="oldest"]');
      await waitFor('[data-test-automation-run="oldest"]', { timeout: 10000 });
      assert.strictEqual(
        runsAsked[runsAsked.length - 1],
        '2',
        'the 22nd run is on the second page of 20',
      );
      assert
        .dom(
          '[data-test-automation-runs-section] [data-test-automation-run="oldest"]',
        )
        .exists();
    });

    test('a status read that changes neither the state nor the last run reads the storage no more', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({});
      await openStorage();
      await settled();
      let readsBefore = storageAsked;
      let statusAsked = asked.length;

      let job = (state: string) =>
        mockMatrixUtils.simulateRemoteMessage(
          mockMatrixUtils.getRoomIdForRealmAndUser(
            testRealmURL,
            '@testuser:localhost',
          ),
          testRealmInfo.realmUserId!,
          {
            eventName: 'job',
            runId: 'run-live',
            automation: AUTOMATION,
            state,
            step: 'script',
            milestone: null,
            realmURL: testRealmURL,
          },
          { type: APP_BOXEL_REALM_EVENT_TYPE },
        );
      job('running');
      await waitUntil(() => asked.length > statusAsked, { timeout: 10000 });
      await settled();
      assert.strictEqual(
        storageAsked,
        readsBefore,
        'the same state and last run read nothing',
      );

      answer = {
        status: 200,
        attributes: {
          ...ACTIVE,
          lastRun: {
            runId: 'run-live',
            state: 'complete',
            startedAt: '2030-01-02T08:30:00.000Z',
            finishedAt: '2030-01-02T08:31:00.000Z',
            plan: [],
            milestones: [],
          },
        },
      };
      statusAsked = asked.length;
      job('complete');
      await waitUntil(() => storageAsked > readsBefore, { timeout: 10000 });
      assert.strictEqual(
        storageAsked,
        readsBefore + 1,
        'a new last run reads the storage once',
      );
    });

    test('a history that leaves older charges out says how far back the history goes', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({
        charges: [
          { day: `${thisMonth}-03`, credits: 1 },
          { day: `${lastMonth}-28`, credits: 2 },
        ],
        moreCharges: true,
      });
      await openStorage();

      assert
        .dom(`[data-test-automation-storage-month="${lastMonth}"]`)
        .exists('every month the route lists is whole');
      assert
        .dom('[data-test-automation-storage-older]')
        .hasText('Boxel lists the charges of the last 12 months.');
    });

    test('a server that lists 30 charges without saying whether it left older ones out has its oldest month left out', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      let charges = [
        ...Array.from({ length: 28 }, (_, i) => ({
          day: `${thisMonth}-${String(28 - i).padStart(2, '0')}`,
          credits: 1,
        })),
        { day: `${lastMonth}-28`, credits: 1 },
        { day: `${lastMonth}-27`, credits: 1 },
      ];
      answerStorage({ charges, moreCharges: undefined });
      await openStorage();

      assert
        .dom(`[data-test-automation-storage-month="${thisMonth}"]`)
        .exists();
      assert
        .dom(`[data-test-automation-storage-month="${lastMonth}"]`)
        .doesNotExist('that month may be missing charges');
      assert.dom('[data-test-automation-storage-older]').exists();
    });

    test('a charge a server lists only by its day and credits reads as a charge for that day', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({
        charges: [{ day: `${thisMonth}-03`, credits: 1 }],
        moreCharges: undefined,
      });
      await openStorage();

      await click(`[data-test-automation-storage-month="${thisMonth}"] button`);
      let row = `[data-test-automation-storage-charge="${thisMonth}-03"]`;
      await waitFor(row);
      assert
        .dom(`${row} [data-test-automation-storage-charge-days]`)
        .hasText(shortDay(`${thisMonth}-03`, true));
      assert
        .dom(`${row} [data-test-automation-storage-charge-bytes]`)
        .doesNotExist();
      assert
        .dom('[data-test-automation-storage-older]')
        .doesNotExist('a short list from such a server is whole');
    });

    test('charges for files since deleted are still listed, with no file to show', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      answerStorage({
        charges: [
          {
            day: `${thisMonth}-03`,
            firstDay: `${thisMonth}-01`,
            days: 3,
            fileBytes: 1000,
            indexBytes: 0,
            credits: 1,
          },
        ],
      });
      await openStorage();

      assert
        .dom('[data-test-automation-storage-empty]')
        .includesText('No files')
        .includesText(
          'No file the automation’s runs created still exists, so a day of storage costs nothing.',
        );
      assert.dom('[data-test-automation-storage-totals]').exists();
      assert.dom('[data-test-automation-storage-charges]').exists();
    });

    test('a storage read the realm server fails says so, and Boxel reads again', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
      let failing = true;
      let fails = 0;
      getService('network').virtualNetwork.mount(
        async (request: Request) => {
          if (
            !failing ||
            !new URL(request.url).pathname.endsWith('/_automation-storage')
          ) {
            return null;
          }
          fails++;
          return new Response(JSON.stringify({ errors: [] }), { status: 500 });
        },
        { prepend: true },
      );
      answerStorage({});
      await openIsolated();
      await waitFor('[data-test-automation-storage-unreachable]', {
        timeout: 10000,
      });
      assert
        .dom('[data-test-automation-storage-unreachable]')
        .includesText('Boxel couldn’t read the storage')
        .includesText('Boxel tries again every few seconds.');

      failing = false;
      await waitFor('[data-test-automation-storage-lead]', { timeout: 10000 });
      assert.ok(fails >= 1);
      assert.dom('[data-test-automation-storage-unreachable]').doesNotExist();
    });

    test("a viewer who isn't a direct writer sees no storage", async function (assert) {
      answerStorage({});
      await openIsolated();
      await waitUntil(() => asked.length > 0, { timeout: 10000 });
      await settled();
      assert.dom('[data-test-automation-storage]').doesNotExist();
      assert.strictEqual(storageAsked, 0, 'the view never reads the storage');
    });
  });

  module('cost', function (hooks) {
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
          '2030-01': span(
            { ai: 10, runTime: 3, outsideCalls: 1, storage: 2 },
            3,
          ),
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
      answer = { status: 200, attributes: ACTIVE };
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
      assert
        .dom(`${DAYS} [data-test-automation-cost-bar]`)
        .exists({ count: 30 });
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

    test('a limit the bars come near or pass shows as a line, and the axis takes in the limit and the tallest bar', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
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
        .hasText(
          'On pace for 4,340 by month’s end, above the top of the chart',
        );
    });

    test('a month whose credits stay under two thirds of the limit draws no limit line, however high its pace', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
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
        .hasText(
          'On pace for 2,108 by month’s end, above the top of the chart',
        );
    });

    test('a pace above every bar but under the top of the axis draws as a line', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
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
      answer = { status: 200, attributes: ACTIVE };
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
        .doesNotExist(
          'the legend shows no key for a line the chart leaves out',
        );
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
      answer = { status: 200, attributes: ACTIVE };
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
      answer = { status: 200, attributes: ACTIVE };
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
      answer = { status: 200, attributes: ACTIVE };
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
      assert
        .dom(bar)
        .hasAttribute('aria-pressed', 'true', 'a tap keeps the tip');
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
      answer = { status: 200, attributes: ACTIVE };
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
          'Monday, January 14: 6 credits the limits count, AI 6, 1 run, Run now and Preview 30 credits, AI 30, 3 Run nows and Previews, which Boxel charges to the person who clicks',
        );
      assert
        .dom(`${DAYS} [data-test-automation-cost-by-hand-legend]`)
        .hasText(
          'Faded and hatched: Run now and Preview, which Boxel charges to the person who clicks',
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
      for (let expected of [
        '6 credits the limits count',
        'AI 6 100%',
        '1 run',
      ]) {
        assert.ok(words.includes(expected), `${expected} in ${words}`);
      }
      assert
        .dom(`${tip} [data-test-automation-cost-tip-by-hand]`)
        .hasText(
          '30 credits Run now and Preview AI 30 3 Run nows and Previews, which Boxel charges to the person who clicks',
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
      answer = { status: 200, attributes: ACTIVE };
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
          'Today, Tuesday, January 15: 0 credits the limits count, 0 runs, Run now and Preview 12 credits, AI 12, 1 Run now or Preview, which Boxel charges to the person who clicks',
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
      answer = { status: 200, attributes: ACTIVE };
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
      answer = { status: 200, attributes: ACTIVE };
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
      answer = { status: 200, attributes: ACTIVE };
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
      answer = {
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
      answer = {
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
      await waitUntil(() => asked.length > 0, { timeout: 10000 });
      await settled();
      assert.dom('[data-test-automation-cost]').doesNotExist();
      assert.strictEqual(costAsked, 0, 'the view never reads the cost');
    });

    test('the embedded view shows a spark of the last 30 days and what today cost', async function (assert) {
      answer = { status: 200, attributes: ACTIVE };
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
      answer = {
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
      answer = { status: 200, attributes: ACTIVE };
      answerCost({});
      await openFormat('embedded');
      await waitUntil(() => costAsked > 0, { timeout: 10000 });
      await settled();
      assert.dom('[data-test-automation-embedded-cost]').doesNotExist();
    });
  });
});
