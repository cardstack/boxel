import { click, waitFor } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';

import { baseRealm, rri, type Realm } from '@cardstack/runtime-common';

import { setupMockMatrix } from './mock-matrix';

import {
  setupLocalIndexing,
  setupOnSave,
  setupRealmCacheTeardown,
  testRealmURL,
  setupAcceptanceTestRealm,
  withCachedRealmSetup,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  visitOperatorMode,
  setupAuthEndpoints,
  setupUserSubscription,
} from './index';

import type { MockUtils } from './mock-matrix/_utils';

export const AUTOMATION = `${testRealmURL}automations/nightly`;
export const PLANNED = `${testRealmURL}automations/planned`;
export const DENVER = `${testRealmURL}automations/denver`;
export const TWO_ZONES = `${testRealmURL}automations/two-zones`;
export const AT_HOME = `${testRealmURL}automations/at-home`;
export const LOOKALIKE = `${testRealmURL}automations/lookalike`;
export const AUTOMATION_MODULE = rri(
  '@cardstack/catalog/automation/automation',
);

// Where the realm serves a run as an AutomationRun card.
export function runCardURL(runId: string) {
  return `${testRealmURL}_automation-runs/${runId}`;
}

// The realm's answer for a run's card, as the realm server gives it, which an
// in-browser test realm can't, having no runs: the card names the run and
// links to its automation, and its view reads the rest from the run list.
// Answers null for any other request.
export function runCardResponse(request: Request): Response | null {
  let url = new URL(request.url);
  let match = /\/_automation-runs\/([^/]+)$/.exec(url.pathname);
  if (!match || !url.href.startsWith(testRealmURL)) {
    return null;
  }
  let runId = decodeURIComponent(match[1]);
  return new Response(
    JSON.stringify({
      data: {
        type: 'card',
        id: runCardURL(runId),
        attributes: { runId, cardInfo: { name: 'nightly run' } },
        relationships: { automation: { links: { self: AUTOMATION } } },
        meta: {
          adoptsFrom: { module: AUTOMATION_MODULE, name: 'AutomationRun' },
          realmURL: testRealmURL,
        },
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/vnd.card+json' },
    },
  );
}

export function trigger(kind: string, extra: Record<string, unknown> = {}) {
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
export const automationJSON = {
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
export const denverJSON = {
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
export const twoZonesJSON = {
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
export const VIEWER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// A daily schedule in the viewer's own zone.
export const atHomeJSON = {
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
export const LOOKALIKE_ZONE = (
  {
    UTC: 'Europe/London',
    'America/New_York': 'America/Toronto',
  } as Record<string, string | undefined>
)[VIEWER_ZONE];

// A daily schedule in that zone.
export const lookalikeJSON = {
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
export function yourTime(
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
export function onViewerClock(
  iso: string,
  known: Record<string, string>,
): string {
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
export function zoneTime(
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

export const ACTIVE = {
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
export const NOTE_MODULE = `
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
export type Run = { id: string } & Record<string, unknown>;

export function run(id: string, attributes: Record<string, unknown> = {}): Run {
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
export type Answer = { status: number; attributes?: Record<string, unknown> };

export interface AutomationViewContext {
  // What the status route answers each read with.
  answer: Answer;
  // The automation each status read named, in order.
  asked: string[];
  // Whether each status read asked for key approvals, in order.
  askedKeyApprovals: boolean[];
  // While set, a status read that asks for key approvals waits on it, as a
  // slow key check does.
  holdKeyedReads: Promise<void> | undefined;
  // What the realm server answers for the approval the viewer gives: the
  // lines and the code the popup shows too, the status it fails with, or
  // undefined when the viewer has none to give.
  approval: { lines: string[]; code: string } | { status: number } | undefined;
  // Another automation that answer lists, as a server that ignores the
  // automation asked about does.
  alsoWaiting: string | undefined;
  // While set, a read of that approval waits on it.
  holdApprovalReads: Promise<void> | undefined;
  // The automation each read of that approval named, in order.
  askedApprovals: (string | null)[];
  realm: Realm;
  mockMatrixUtils: MockUtils;
}

// The test realm with its automations, and the realm routes an in-browser
// test realm lacks, mounted for every test in a module. The realm is indexed
// once per module, nested modules included, since each module keys its own
// snapshot, and restored from that snapshot for each later test in it.
//
// A module calls `setupApplicationTest` and `setupCatalogTestSubset` itself,
// just before this. The catalog test subset's consumer check finds the test
// files that call `setupCatalogTestSubset` by reading them, and it doesn't
// read helpers.
export function setupAutomationView(hooks: NestedHooks): AutomationViewContext {
  let view = {} as AutomationViewContext;
  setupLocalIndexing(hooks);
  setupOnSave(hooks);
  setupRealmCacheTeardown(hooks);
  view.mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [baseRealm.url, testRealmURL],
  });
  hooks.beforeEach(async function () {
    view.mockMatrixUtils.setRealmPermissions({
      [testRealmURL]: ['read', 'write'],
    });
    setupUserSubscription();
    setupAuthEndpoints();
    ({ realm: view.realm } = await withCachedRealmSetup(() =>
      setupAcceptanceTestRealm({
        mockMatrixUtils: view.mockMatrixUtils,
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
      }),
    ));

    // The realm's status route answers from the server's automation row,
    // which an in-browser test realm doesn't have. Each test says what the
    // route answers; by default, that the viewer isn't a direct writer.
    view.answer = { status: 200 };
    view.asked = [];
    view.askedKeyApprovals = [];
    view.holdKeyedReads = undefined;
    view.approval = {
      lines: ['First approval', 'New call: Inbox list'],
      code: 'K7-4QF',
    };
    view.askedApprovals = [];
    view.alsoWaiting = undefined;
    view.holdApprovalReads = undefined;
    getService('network').virtualNetwork.mount(
      async (request: Request) => {
        let url = new URL(request.url);
        if (!url.pathname.endsWith('/_key-bindings/waiting')) {
          return null;
        }
        let automation = url.searchParams.get('automation');
        view.askedApprovals.push(automation);
        if (view.holdApprovalReads) {
          await view.holdApprovalReads;
        }
        if (view.approval && 'status' in view.approval) {
          return new Response(
            JSON.stringify({ errors: [{ detail: 'The server is busy' }] }),
            { status: view.approval.status },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              type: 'waiting-automation-approvals',
              attributes: {
                realm: url.searchParams.get('realm'),
                // The realm server lists percent-encoded URLs, however the
                // caller spelled the automation.
                automations: view.approval
                  ? [automation, view.alsoWaiting].flatMap((id) =>
                      id
                        ? [{ id: new URL(id).href, title: 'Nightly import' }]
                        : [],
                    )
                  : [],
                changes: view.approval
                  ? { ...view.approval, digest: 'digest' }
                  : null,
                operations: [],
                remaining: 0,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      { prepend: true },
    );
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
        view.asked.push(url.searchParams.get('automation') ?? '');
        let keyed = url.searchParams.get('keyApprovals') === 'true';
        view.askedKeyApprovals.push(keyed);
        if (keyed && view.holdKeyedReads) {
          await view.holdKeyedReads;
        }
        if (view.answer.status !== 200) {
          return new Response(JSON.stringify({ errors: [] }), {
            status: view.answer.status,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify(
            view.answer.attributes
              ? {
                  data: {
                    type: 'automation-status',
                    id: AUTOMATION,
                    // The route checks key approvals only when asked.
                    attributes: keyed
                      ? view.answer.attributes
                      : { ...view.answer.attributes, keyApprovals: undefined },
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
  return view;
}

export async function openIsolated(id = AUTOMATION) {
  await visitOperatorMode({
    stacks: [[{ id, format: 'isolated' }]],
  });
  await waitFor('[data-test-automation]', {
    timeout: 10000,
  });
}

// The automation in one format, as code mode previews it.
export async function openFormat(
  format: 'embedded' | 'fitted',
  id = AUTOMATION,
) {
  await visitOperatorMode({
    submode: 'code',
    codePath: `${id}.json`,
  });
  await click(`[data-test-format-chooser="${format}"]`);
  await waitFor(`[data-test-automation-${format}]`, { timeout: 10000 });
}

export function text(selector: string) {
  return document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ');
}

export async function waitForStatus() {
  await waitFor('[data-test-automation-status]', { timeout: 10000 });
}

// A run that ended with an error in its second planned milestone, after a
// milestone the plan didn't list.
export const FAILED_RUN = {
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
