import {
  click,
  fillIn,
  find,
  render,
  settled,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';
import { module, test } from 'qunit';
import { setupRenderingTest } from 'ember-qunit';

import { forgetSession, storeSession } from '../../src/security/session.js';
import { navigation } from '../../src/shell/navigation.js';
import {
  ApprovePage,
  ReviewChangesPage,
} from '../../src/shell/keys/approve-page.gts';
import KeyPage from '../../src/shell/keys/key-page.gts';
import UseKeyPage from '../../src/shell/keys/use-key-page.gts';
import { assertNoLoginForm } from '../helpers/password-managers.ts';
import {
  setupTelemetrySecretsCheck,
  stringsIn,
} from '../helpers/telemetry-secrets.ts';

// The approve and review-changes pages, the key page's grants, and setting a
// key up for a card from its own page, against a realm server that answers
// the requests they make. The batch is the realm server's: the page shows
// what it answers and names back what it showed.

const REALM_SERVER = 'https://realm-server.test/';
const REALM = 'https://realm-server.test/someone/workspace/';
const CARD = `${REALM}inbox/general`;
const MODULE = `${REALM}inbox`;
const SESSION = {
  token: 'secure-session-token',
  user: '@someone:example.test',
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const GRAPHQL = 'https://api.github.com/graphql/';
const UPLOADS = 'https://uploads.github.com/';

type Answer = { status: number; body?: unknown };
type Route = (request: {
  url: URL;
  method: string;
  body: any;
}) => Answer | Promise<Answer>;

function json(status: number, body: unknown): Answer {
  return { status, body };
}

function refusal(status: number, detail: string) {
  return json(status, { errors: [{ status, detail }] });
}

function snapshot(body: string, destination = GRAPHQL) {
  return {
    destination,
    method: 'POST',
    pathTemplate:
      '{"path":{},"query":{},"url":"https://api.github.com/graphql"}',
    headersTemplate: '{"authorization":"Bearer {{userKey}}"}',
    placement: 'header',
    placementName: 'authorization',
    transform: null,
    bodyTemplate: body,
  };
}

function operation(
  name: string,
  label: string,
  extra: Record<string, unknown> = {},
) {
  return {
    name,
    label,
    method: 'POST',
    path: '/graphql',
    instance: null,
    status: 'new',
    openToAnonymous: false,
    slots: [
      {
        slot: 'userKey',
        key: 'userKey',
        status: 'new',
        snapshot: snapshot(`{"query":"${name}"}`),
        fingerprint: `fp-${name}`,
      },
    ],
    ...extra,
  };
}

function batch(attributes: Record<string, unknown> = {}) {
  return {
    realm: { url: REALM, name: 'Team Workspace' },
    card: { name: 'PR Inbox', module: MODULE, exportName: 'Inbox' },
    instance: null,
    review: false,
    groups: [
      {
        destination: {
          href: GRAPHQL,
          host: 'api.github.com',
          path: '/graphql/',
          registrableDomain: 'github.com',
        },
        operations: [
          operation('listComments', 'List comments'),
          operation('listPRs', 'List your open pull requests'),
          operation('listReviews', 'List reviews'),
        ],
      },
      {
        destination: {
          href: UPLOADS,
          host: 'uploads.github.com',
          path: '/',
          registrableDomain: 'github.com',
        },
        operations: [
          {
            ...operation('upload', 'Upload an attachment'),
            path: '/upload',
            slots: [
              {
                slot: 'userKey',
                key: 'userKey',
                status: 'new',
                snapshot: snapshot('null', UPLOADS),
                fingerprint: 'fp-upload',
              },
            ],
          },
        ],
      },
    ],
    keys: [
      {
        id: 'key-gh',
        name: 'GitHub token',
        kind: 'static',
        state: 'active',
        covers: [GRAPHQL],
      },
      {
        id: 'key-other',
        name: 'Another token',
        kind: 'static',
        state: 'active',
        covers: [],
      },
    ],
    shares: [],
    ...attributes,
  };
}

// The batch as the realm server answers it, with `fillers` naming which keys
// and shares fill each slot. A batch that doesn't name them has every key
// fill each `userKey` slot and every share each `apiKey` one, for either use.
function withFillers(attributes: Record<string, any>) {
  if (attributes.fillers) {
    return attributes;
  }
  let fill: Record<string, string[]> = {};
  for (let group of attributes.groups ?? []) {
    for (let operation of group.operations) {
      for (let slot of operation.slots) {
        fill[slot.slot] = (
          slot.key === 'userKey' ? attributes.keys : attributes.shares
        ).map((k: { id: string }) => k.id);
      }
    }
  }
  return { ...attributes, fillers: { interactive: fill, automations: fill } };
}

// A served batch answer whose attributes a test changed after they were
// served, with `fillers` worked out again for what it holds.
function refilled(answer: Answer): Answer {
  let doc = answer.body as { data: { attributes: Record<string, any> } };
  doc.data.attributes = withFillers({
    ...doc.data.attributes,
    fillers: undefined,
  });
  return answer;
}

// The same slots filled the same way for either use.
function filledBy(slot: string, ids: string[]) {
  return { interactive: { [slot]: ids }, automations: { [slot]: ids } };
}

function context() {
  return json(200, {
    data: {
      type: 'secure-window-context',
      attributes: {
        realm: {
          url: REALM,
          name: 'Team Workspace',
          directWriter: true,
          opensToAnonymous: false,
        },
        card: { name: 'PR Inbox', module: MODULE, exportName: 'Inbox' },
        operation: {
          name: 'listPRs',
          label: 'List your open pull requests',
          base: 'callApi',
          method: 'POST',
          slots: [{ name: 'userKey', key: 'userKey' }],
        },
      },
    },
  });
}

module('Integration | approve pages', function (hooks) {
  setupRenderingTest(hooks);

  let requests: { method: string; path: string; url: URL; body: any }[];
  let routes: Record<string, Route>;
  let navigations: { how: string; url?: string }[];
  let originalFetch = window.fetch;
  let originalNavigation = { ...navigation };
  let originalURL: string;
  let meta: HTMLMetaElement;

  function serve(more: Record<string, Route>) {
    Object.assign(routes, more);
  }

  function visitShell(address: string) {
    history.replaceState(null, '', `/secure/${address}`);
  }

  function approvals() {
    return requests
      .filter((r) => r.method === 'POST' && r.path === '_key-bindings')
      .map((r) => r.body.data.attributes);
  }

  hooks.before(function () {
    originalURL = window.location.href;
  });

  hooks.after(function () {
    history.replaceState(null, '', originalURL);
  });

  hooks.beforeEach(function () {
    requests = [];
    navigations = [];
    routes = {
      'GET _secure-session': () => ({ status: 204 }),
      'POST _secure-window/context': () => context(),
      'POST _key-bindings/batch': () =>
        json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(batch()) },
        }),
      'POST _key-bindings': () =>
        json(201, { data: [], meta: { batchId: 'b' } }),
    };
    window.fetch = async (
      input: Parameters<typeof fetch>[0],
      init: Parameters<typeof fetch>[1] = {},
    ) => {
      let url = new URL(String(input));
      let method = init.method ?? 'GET';
      let body = init.body ? JSON.parse(String(init.body)) : undefined;
      let path = url.pathname.replace(/^\//, '');
      requests.push({ method, path, url, body });
      let route = routes[`${method} ${path}`];
      let answer = route
        ? await route({ url, method, body })
        : refusal(404, 'Not found');
      return new Response(
        answer.status === 204 ? null : JSON.stringify(answer.body ?? {}),
        {
          status: answer.status,
          headers: { 'Content-Type': 'application/vnd.api+json' },
        },
      );
    };
    navigation.assign = (url: string) =>
      navigations.push({ how: 'assign', url });
    navigation.replace = (url: string) =>
      navigations.push({ how: 'replace', url });
    navigation.close = () => navigations.push({ how: 'close' });
    meta = document.createElement('meta');
    meta.name = 'boxel-realm-server-url';
    meta.content = REALM_SERVER;
    document.head.append(meta);
    storeSession(SESSION);
    sessionStorage.clear();
  });

  hooks.afterEach(function () {
    window.fetch = originalFetch;
    Object.assign(navigation, originalNavigation);
    meta.remove();
    forgetSession();
    sessionStorage.clear();
  });

  setupTelemetrySecretsCheck(hooks, () => [
    SESSION.token,
    ...stringsIn(requests.map((r) => r.body)),
  ]);

  const opened = `approve#${new URLSearchParams({
    card: CARD,
    operation: 'listPRs',
    reason: 'To list your pull requests',
  })}`;

  test('the batch is shown grouped by destination, one choice per slot, and approved in one confirmation', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.deepEqual(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes,
      {
        target: { kind: 'instance', url: CARD },
        review: false,
        interactive: true,
      },
      'the page asks for the batch of the card it was opened for, never naming its operations',
    );
    assert
      .dom('[data-test-approve-group]')
      .exists({ count: 2 }, 'a group per destination');
    assert
      .dom(
        '[data-test-approve-group="api.github.com"] [data-test-approve-domain]',
      )
      .hasText('github.com', 'the registrable domain once per group');
    assert
      .dom(
        '[data-test-approve-group="api.github.com"] [data-test-approve-where]',
      )
      .hasText('api.github.com/graphql/', 'with the full host and path');
    assert
      .dom(
        '[data-test-approve-group="uploads.github.com"] [data-test-approve-whole-host]',
      )
      .exists('a whole-host destination says so');
    assert
      .dom('[data-test-approve-operation="listPRs"] [data-test-approve-label]')
      .hasText('List your open pull requests');
    assert
      .dom(
        '[data-test-approve-operation="listPRs"] [data-test-approve-summary]',
      )
      .hasText(
        'POST /graphql · key in the Authorization header',
        'method, path and where the key goes',
      );
    let request =
      '[data-test-approve-operation="listPRs"] [data-test-approve-request-toggle]';
    assert
      .dom(`${request} [data-test-pretui-collapsible-trigger]`)
      .hasText(
        'POST /graphql · key in the Authorization header for List your open pull requests',
        'its button names the operation, so requests alike are told apart',
      );
    assert
      .dom(request)
      .hasAttribute('data-state', 'closed', 'the full request starts closed');
    await click(`${request} [data-test-pretui-collapsible-trigger]`);
    assert
      .dom(request)
      .hasAttribute('data-state', 'open', 'and opens from its line');
    assert
      .dom(`${request} [data-test-approve-request]`)
      .includesText('Where the key goes', 'to the full request');
    assert
      .dom('[data-test-approve-slot]')
      .exists({ count: 1 }, 'one key choice covers the whole batch');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-key]')].map((e) =>
        e.getAttribute('data-test-approve-key'),
      ),
      ['GitHub token', 'Another token'],
      'the key whose grants already cover the batch comes first',
    );
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub token"]) input',
      )
      .isChecked('and is chosen, as the only one that covers a destination');

    assert
      .dom('[data-test-approve-new-grant]')
      .exists({ count: 1 }, 'the destination the key has no grant for is new');
    assert
      .dom('[data-test-approve-new-grant-host]')
      .hasText('uploads.github.com', 'named by its full host');
    assert
      .dom(
        '[data-test-approve-group="uploads.github.com"] [data-test-approve-new-grant]',
      )
      .includesText(
        'GitHub token hasn’t been sent to uploads.github.com before',
        'said in the group it is about',
      );
    assert
      .dom('[data-test-approve-also-sends]')
      .hasText(
        'Approving lets Boxel make the calls above, and send GitHub token to uploads.github.com for the first time.',
        'the one confirmation sums up what it approves',
      );
    assert.dom('[data-test-approve-save]').hasText('Approve 4 calls');
    await click('[data-test-approve-save]');
    await settled();

    let [approval] = approvals();
    assert.strictEqual(approval.realm, REALM);
    assert.deepEqual(
      approval.operations.map(
        (o: { operation: string; expectedDestination: string; slots: any }) => [
          o.operation,
          o.expectedDestination,
          o.slots.userKey,
        ],
      ),
      [
        [
          'listComments',
          GRAPHQL,
          { keyId: 'key-gh', expectedFingerprint: 'fp-listComments' },
        ],
        [
          'listPRs',
          GRAPHQL,
          { keyId: 'key-gh', expectedFingerprint: 'fp-listPRs' },
        ],
        [
          'listReviews',
          GRAPHQL,
          { keyId: 'key-gh', expectedFingerprint: 'fp-listReviews' },
        ],
        [
          'upload',
          UPLOADS,
          { keyId: 'key-gh', expectedFingerprint: 'fp-upload' },
        ],
      ],
      'one confirmation names every operation with what it was shown',
    );
    assert.deepEqual(approval.operations[0].codeRef, {
      module: MODULE,
      name: 'Inbox',
    });
    assert.deepEqual(navigations, [{ how: 'close' }], 'the window closes');
  });

  test("opened for an automation, the page approves the automation's missing key approvals across card types in one confirmation", async function (assert) {
    const AUTOMATION = `${REALM}Automation/nightly`;
    const ISSUES = `${REALM}issues`;
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                card: {
                  name: 'Automation',
                  module: '@cardstack/catalog/automation/automation',
                  exportName: 'Automation',
                },
                automation: { id: AUTOMATION, version: 'v1.40' },
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      operation('listPRs', 'List your open pull requests', {
                        card: {
                          name: 'PR Inbox',
                          module: MODULE,
                          exportName: 'Inbox',
                        },
                        key: `${MODULE}#Inbox/listPRs`,
                        slots: [
                          {
                            slot: '1.userKey',
                            token: 'userKey',
                            card: 'PR Inbox',
                            key: 'userKey',
                            status: 'new',
                            snapshot: snapshot('{"query":"listPRs"}'),
                            fingerprint: 'fp-listPRs',
                          },
                        ],
                      }),
                      operation('listIssues', 'List issues', {
                        card: {
                          name: 'Issues',
                          module: ISSUES,
                          exportName: 'Issues',
                        },
                        key: `${ISSUES}#Issues/listIssues`,
                        status: 'automation',
                        slots: [
                          {
                            slot: '2.userKey',
                            token: 'userKey',
                            card: 'Issues',
                            key: 'userKey',
                            status: 'automation',
                            snapshot: snapshot('{"query":"listIssues"}'),
                            fingerprint: 'fp-listIssues',
                            approved: {
                              snapshot: snapshot('{"query":"listIssues"}'),
                              keyId: 'key-gh',
                              shareId: null,
                              interactive: false,
                            },
                          },
                        ],
                      }),
                    ],
                  },
                ],
              }),
            ),
          },
        }),
    });
    visitShell(
      `approve#${new URLSearchParams({
        automation: AUTOMATION,
        reason: 'To turn on the automation',
      })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.deepEqual(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes,
      { automation: AUTOMATION },
      'the page asks for the automation’s batch, naming no operation',
    );
    assert.deepEqual(
      requests.find((r) => r.path === '_secure-window/context')?.body.data
        .attributes,
      { target: { kind: 'instance', url: AUTOMATION } },
      'and reads the automation card as what the page is for',
    );
    assert
      .dom('[data-test-approve-automation-intro]')
      .includesText('The automation in')
      .includesText('uses your keys on every scheduled run.');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-card-type]')].map((e) =>
        e.textContent?.replace(/\s+/g, ' ').trim(),
      ),
      ['on PR Inbox', 'on Issues'],
      'each operation names the card type the operation is on',
    );
    assert
      .dom(
        '[data-test-approve-operation="listIssues"] [data-test-approve-for-automation]',
      )
      .hasText('Needs approval for the automation');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-slot]')].map((e) =>
        e.getAttribute('data-test-approve-slot'),
      ),
      ['1.userKey', '2.userKey'],
      'each card type’s key is chosen apart',
    );
    assert
      .dom('[data-test-approve-slot="2.userKey"]')
      .includesText('Your own key for Issues');
    assert
      .dom('[data-test-pretui-radio-option="automations"] input')
      .isChecked('the choice starts on the scheduled runs');
    await click('[data-test-approve-save]');
    await settled();

    let [approval] = approvals();
    assert.deepEqual(
      approval.automation,
      { id: AUTOMATION, version: 'v1.40' },
      'the confirmation names the automation and the version shown',
    );
    assert.notOk(approval.interactive, 'for the scheduled runs only');
    assert.deepEqual(
      approval.operations.map((o: { codeRef: unknown; operation: string }) => [
        o.operation,
        o.codeRef,
      ]),
      [
        ['listPRs', { module: MODULE, name: 'Inbox' }],
        ['listIssues', { module: ISSUES, name: 'Issues' }],
      ],
      'each operation on the card type the operation is on',
    );
    assert.deepEqual(
      approval.operations.map((o: { slots: Record<string, unknown> }) =>
        Object.keys(o.slots),
      ),
      [['userKey'], ['userKey']],
      'each slot named by the slot’s own token',
    );
    assert
      .dom('[data-test-approve-done-automation]')
      .includesText('on every scheduled run, without asking you again');
  });

  // An automation's limits as the realm server lists them: approved for the
  // first time, or, given `was`, against the ceilings last approved, where
  // `Outside calls` went from 20 to 40.
  function limits({ was }: { was?: boolean } = {}) {
    let rows: [string, string, number | null, string, number | null][] = [
      ['callApiCalls', 'Outside calls', 40, '40', 20],
      ['responseBytes', 'Data received', 5_000_000, '5 MB', 5_000_000],
      ['resolveCalls', 'AI requests', 10, '10', 10],
      ['aiCredits', 'AI spending', 25, '25 credits', 25],
      ['writes', 'Saves', 12, '12', 20],
      ['seconds', 'Run time', 600, '10 minutes', 600],
      ['dailyCredits', 'Credits a day', 100, '100', 100],
      ['monthlyCredits', 'Credits a month', null, 'no limit', null],
    ];
    let text = (cap: string, value: number | null) =>
      rows.find(([c, , v]) => c === cap && v === value)?.[3] ??
      String(value ?? 'no limit');
    return rows.map(([cap, label, value, shown, approved]) => ({
      cap,
      label,
      value,
      text: shown,
      ...(was
        ? { approved: { value: approved, text: text(cap, approved) } }
        : {}),
      raised:
        Boolean(was) &&
        approved !== null &&
        (value === null || value > approved),
    }));
  }

  // Five automations waiting on one key, which fills every slot and has been
  // sent to the hosts `covers` names. `lines` are the summary's lines, and
  // `changed` names an operation whose request changed since it was approved.
  function serveBots(
    BOTS: string[],
    {
      covers = [GRAPHQL, UPLOADS],
      lines = ['New call: Issue create', 'GitHub calls per run: 40 (was 20)'],
      changed,
      limits,
    }: {
      covers?: string[];
      lines?: string[];
      changed?: string;
      limits?: (i: number) => unknown[];
    } = {},
  ) {
    let base = batch();
    let groups = base.groups.map((group) => ({
      ...group,
      operations: group.operations.map((o) =>
        o.name === changed
          ? {
              ...o,
              status: 'changed',
              slots: o.slots.map((slot) => ({ ...slot, status: 'changed' })),
            }
          : o,
      ),
    }));
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                card: {
                  name: 'Automation',
                  module: '@cardstack/catalog/automation/automation',
                  exportName: 'Automation',
                },
                automations: BOTS.map((id, i) => ({
                  id,
                  title: `Bot ${i + 1}`,
                  version: `v${i + 1}`,
                  changes: {},
                  ...(limits ? { limits: limits(i) } : {}),
                })),
                groups,
                changes: {
                  first: 0,
                  lines,
                  digest: 'the-digest',
                  code: 'K7-4QF',
                },
                // One key fills every slot, so nothing needs choosing.
                keys: [
                  {
                    id: 'key-gh',
                    name: 'GitHub token',
                    kind: 'static',
                    state: 'active',
                    covers,
                  },
                ],
              }),
            ),
          },
        }),
    });
  }

  test('opened for several automations, the page shows what changed with the code, keeps the automations and calls behind the toggle, and approves them all in one confirmation naming the summary it showed', async function (assert) {
    const BOTS = [1, 2, 3, 4, 5].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS);
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.deepEqual(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes,
      { automations: BOTS },
      'the page asks for one batch for every automation',
    );
    assert.dom('[data-test-keys-heading]').hasText('Approve 5 automations');
    assert
      .dom('[data-test-approve-automation-intro]')
      .includesText('5 automations in Team Workspace')
      .includesText('use your keys on every scheduled run.');
    assert.dom('[data-test-approve-code] code').hasText('K7-4QF');
    assert
      .dom('[data-test-approve-code]')
      .includesText(
        'Approve only if these changes and this code match the ones you were originally presented with.',
      );
    assert
      .dom('[data-test-approve-changes] h2')
      .hasText('Changed since your last approval');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-change]')].map((e) =>
        e.textContent?.trim(),
      ),
      ['New call: Issue create', 'GitHub calls per run: 40 (was 20)'],
      'what changed shows beside the code, since the code alone can’t vouch for how the opener described it',
    );
    assert
      .dom('[data-test-approve-details]')
      .doesNotExist('the automations and calls wait behind the toggle');
    assert
      .dom('[data-test-approve-details-toggle]')
      .hasText('Show the 5 automations and 4 calls')
      .hasAttribute('aria-expanded', 'false');
    assert.dom('[data-test-approve-save]').hasText('Approve 5 automations');

    await click('[data-test-approve-details-toggle]');
    assert
      .dom('[data-test-approve-details-toggle]')
      .hasAttribute('aria-expanded', 'true');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-automation]')].map(
        (e) => e.textContent?.trim(),
      ),
      ['Bot 1', 'Bot 2', 'Bot 3', 'Bot 4', 'Bot 5'],
    );
    assert
      .dom('[data-test-pretui-radio-option="automations"] input')
      .isChecked('the choice starts on the scheduled runs');

    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.deepEqual(
      approval.automations,
      BOTS.map((id, i) => ({ id, version: `v${i + 1}` })),
      'the confirmation names each automation and the version shown',
    );
    assert.strictEqual(
      approval.changes,
      'the-digest',
      'and the summary it showed, by its digest',
    );
    assert.strictEqual(approval.automation, undefined);
    assert.notOk(approval.interactive, 'for the scheduled runs only');
    assert
      .dom('[data-test-approve-done-automation]')
      .includesText('The 5 automations in Team Workspace can make')
      .includesText(
        'Boxel asks again when someone adds a call or a webhook, changes who pays, or raises a limit.',
      );
    assert
      .dom('[data-test-approve-done-audience]')
      .doesNotExist('approved for the scheduled runs alone, nothing to add');
  });

  test('opened for several automations whose key goes to a host for the first time, the page shows the details with that warning', async function (assert) {
    const BOTS = [1, 2, 3, 4, 5].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS, { covers: [GRAPHQL] });
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve-details-toggle]')
      .hasAttribute('aria-expanded', 'true');
    assert
      .dom('[data-test-approve-new-grant="uploads.github.com"]')
      .includesText('GitHub token hasn’t been sent to uploads.github.com');
  });

  test('opened for several automations waiting on a call whose request changed, the page shows the code and opens the details on that call', async function (assert) {
    const BOTS = [1, 2, 3, 4, 5].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS, {
      lines: ['Request changed: Inbox listPRs'],
      changed: 'listPRs',
    });
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.dom('[data-test-approve-code] code').hasText('K7-4QF');
    assert
      .dom('[data-test-approve-details-toggle]')
      .hasAttribute('aria-expanded', 'true');
    assert
      .dom('[data-test-approve-change]')
      .hasText('Request changed: Inbox listPRs');
    assert
      .dom(
        '[data-test-approve-operation="listPRs"] [data-test-approve-changed]',
      )
      .exists();
  });

  test('a summary with no lines still shows its code', async function (assert) {
    const BOTS = [1, 2].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS, { lines: [] });
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.dom('[data-test-approve-code] code').hasText('K7-4QF');
    assert.dom('[data-test-approve-changes]').doesNotExist();
  });

  test('opened from the key page for several automations, the page leads with what changed and shows no code', async function (assert) {
    const BOTS = [1, 2, 3, 4, 5].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS);
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(','), then: 'keys' })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve-code]')
      .doesNotExist('nothing else showed a code to compare with');
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-change]')].map((e) =>
        e.textContent?.trim(),
      ),
      ['New call: Issue create', 'GitHub calls per run: 40 (was 20)'],
    );
    assert
      .dom('[data-test-approve-details-toggle]')
      .hasText('Show the 5 automations and 4 calls');
  });
  test('opened for an automation’s first approval, the page keeps its limits behind the toggle and lists each one there', async function (assert) {
    const BOTS = [`${REALM}Automation/nightly`];
    serveBots(BOTS, { lines: ['First approval'], limits: () => limits() });
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve-limits]')
      .doesNotExist('the limits wait behind the toggle');
    assert
      .dom('[data-test-approve-details-toggle]')
      .hasText('Show the limits and 4 calls');
    await click('[data-test-approve-details-toggle]');
    assert.dom('[data-test-approve-automation]').hasText('Bot 1');
    assert
      .dom(
        '[data-test-approve-limits-toggle] [data-test-pretui-collapsible-trigger]',
      )
      .hasText('Limits for Bot 1', 'nothing was raised on a first approval')
      .hasAttribute(
        'aria-expanded',
        'true',
        'one automation’s limits open with the details the toggle names',
      );
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-limits] th')].map((e) =>
        e.textContent?.trim(),
      ),
      [
        'Limit',
        'You approve',
        'Outside calls',
        'Data received',
        'AI requests',
        'AI spending',
        'Saves',
        'Run time',
        'Credits a day',
        'Credits a month',
      ],
      'each limit the approval binds, with no earlier approval to compare',
    );
    assert.dom('[data-test-approve-limit="responseBytes"] td').hasText('5 MB');
    assert
      .dom('[data-test-approve-limit="monthlyCredits"] td')
      .hasText('no limit');
    assert.dom('[data-test-approve-limit-raised]').doesNotExist();
  });

  test('a re-approval after a limit went up marks that limit beside the one last approved', async function (assert) {
    const BOTS = [1, 2].map((n) => `${REALM}Automation/bot-${n}`);
    serveBots(BOTS, {
      lines: ['Outside calls: 40 (was 20)'],
      limits: (i) => (i === 0 ? limits({ was: true }) : limits()),
    });
    visitShell(
      `approve#${new URLSearchParams({ automations: BOTS.join(',') })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-details-toggle]');

    let [raisedBot, firstBot] = [
      ...document.querySelectorAll('[data-test-approve-automation-item]'),
    ];
    assert
      .dom('[data-test-approve-limits-raised]', raisedBot)
      .hasText('· 1 raised');
    assert.deepEqual(
      [
        ...document.querySelectorAll(
          '[data-test-approve-limits-toggle] [data-test-pretui-collapsible-trigger]',
        ),
      ].map((e) => e.textContent?.replace(/\s+/g, ' ').trim()),
      ['Limits · 1 raised for Bot 1', 'Limits for Bot 2'],
      'each trigger names its automation to a screen reader',
    );
    assert
      .dom('[data-test-approve-limits-raised]', firstBot)
      .hasNoText('an automation approved for the first time raised nothing');
    await click(
      raisedBot.querySelector(
        '[data-test-approve-limits-toggle] [data-test-pretui-collapsible-trigger]',
      )!,
    );
    assert
      .dom('[data-test-pretui-collapsible-trigger]', raisedBot)
      .hasAttribute('aria-expanded', 'true');
    assert.deepEqual(
      [
        ...raisedBot.querySelectorAll('[data-test-approve-limits] thead th'),
      ].map((e) => e.textContent?.trim()),
      ['Limit', 'Now', 'Last approved'],
    );
    assert
      .dom('[data-test-approve-limit="callApiCalls"]', raisedBot)
      .hasText('Outside calls 40 Raised 20');
    assert
      .dom('[data-test-approve-limit="writes"]', raisedBot)
      .hasText('Saves 12 20', 'a lowered limit isn’t marked');
    assert.strictEqual(
      raisedBot.querySelectorAll('[data-test-approve-limit-raised]').length,
      1,
      'only the limit above its last approved ceiling is marked',
    );
  });

  test('an automation approved for open cards says so on the done page', async function (assert) {
    const AUTOMATION = `${REALM}Automation/nightly`;
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                automation: { id: AUTOMATION, version: 'v1.40' },
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      operation('listPRs', 'List your open pull requests', {
                        card: {
                          name: 'PR Inbox',
                          module: MODULE,
                          exportName: 'Inbox',
                        },
                        key: `${MODULE}#Inbox/listPRs`,
                        status: 'automation',
                        slots: [
                          {
                            slot: '1.userKey',
                            token: 'userKey',
                            card: 'PR Inbox',
                            key: 'userKey',
                            status: 'automation',
                            snapshot: snapshot('{"query":"listPRs"}'),
                            fingerprint: 'fp-listPRs',
                            approved: {
                              snapshot: snapshot('{"query":"listPRs"}'),
                              keyId: 'key-gh',
                              shareId: null,
                              interactive: true,
                            },
                          },
                        ],
                      }),
                    ],
                  },
                ],
              }),
            ),
          },
        }),
    });
    visitShell(`approve#${new URLSearchParams({ automation: AUTOMATION })}`);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked('a slot last approved for open cards starts on open cards');
    await click('[data-test-approve-save]');
    await settled();
    assert.true(approvals()[0].interactive, 'approved for open cards');
    assert
      .dom('[data-test-approve-done-automation]')
      .includesText('on every scheduled run, without asking you again.');
    assert
      .dom('[data-test-approve-done-open-cards]')
      .hasText(
        'You can also make these calls whenever you open a PR Inbox card.',
        'the user’s own key serves the cards the user opens',
      );
    assert
      .dom('[data-test-approve-done-audience="userKey"]')
      .includesText(
        'Your own key goes out on the automation’s scheduled runs and whenever you open a PR Inbox card. Everyone else who opens a PR Inbox card chooses a key of their own.',
      );
  });

  test('an automation’s shared key approved for open cards, where the realm opens the call to people who aren’t signed in, says so before and after approving', async function (assert) {
    const AUTOMATION = `${REALM}Automation/nightly`;
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                automation: { id: AUTOMATION, version: 'v1.40' },
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      operation(
                        'listTeamPRs',
                        'List the team’s pull requests',
                        {
                          card: {
                            name: 'PR Inbox',
                            module: MODULE,
                            exportName: 'Inbox',
                          },
                          key: `${MODULE}#Inbox/listTeamPRs`,
                          openToAnonymous: true,
                          slots: [
                            {
                              slot: '1.apiKey',
                              token: 'apiKey',
                              card: 'PR Inbox',
                              key: 'apiKey',
                              status: 'new',
                              snapshot: snapshot('{"query":"listTeamPRs"}'),
                              fingerprint: 'fp-listTeamPRs',
                            },
                          ],
                        },
                      ),
                    ],
                  },
                ],
                keys: [],
                shares: [
                  {
                    id: 'share-team',
                    label: 'Team GitHub',
                    keyId: 'key-gh',
                    keyName: 'GitHub token',
                    covers: [GRAPHQL],
                    interactive: true,
                    dailyBudget: 2400,
                    anonymous: true,
                    anonymousDailyCap: null,
                    anonymousMonthlyCap: null,
                  },
                ],
              }),
            ),
          },
        }),
    });
    visitShell(`approve#${new URLSearchParams({ automation: AUTOMATION })}`);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-details-toggle]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    await settled();
    assert
      .dom('[data-test-approve-slot="1.apiKey"]')
      .includesText(
        'Boxel uses this key for the automation’s scheduled calls and whenever anyone uses a PR Inbox card in this workspace, including people who aren’t signed in',
      );
    assert
      .dom('[data-test-approve-form]')
      .includesText(
        'Anyone on the internet who opens a PR Inbox card, including people who aren’t signed in, can make these calls with this key',
      );
    await click('[data-test-approve-save]');
    await settled();
    assert
      .dom('[data-test-approve-done-open-cards]')
      .includesText('Anyone who opens a PR Inbox card in Team Workspace')
      .includesText('including people who aren’t signed in');
    assert
      .dom('[data-test-approve-done-audience="apiKey"]')
      .includesText(
        'Everyone who opens a PR Inbox card in Team Workspace makes the calls that send the key you share',
      );
  });

  test('an unticked operation is left out, and a group with none ticked asks for no grant', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    await click('[data-test-approve-tick="upload"]');
    await click('[data-test-approve-tick="listReviews"]');
    assert
      .dom('[data-test-approve-new-grant]')
      .doesNotExist('nothing is sent to uploads.github.com, so no grant');
    assert.dom('[data-test-approve-also-sends]').doesNotExist();
    assert.dom('[data-test-approve-save]').hasText('Approve 2 calls');
    await click('[data-test-approve-save]');
    await settled();
    assert.deepEqual(
      approvals()[0].operations.map((o: { operation: string }) => o.operation),
      ['listComments', 'listPRs'],
    );
  });

  test('opened by the CLI, only the operations it named start ticked, and the CLI is told once they are approved', async function (assert) {
    let submitted: { action: string; fields: [string, string][] }[] = [];
    let submit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
      submitted.push({
        action: this.action,
        fields: [...new FormData(this).entries()] as [string, string][],
      });
    };
    try {
      visitShell(
        `approve#${new URLSearchParams({
          module: MODULE,
          name: 'Inbox',
          realm: REALM,
          operation: 'upload',
          key: 'key-other',
          operations: 'upload,listPRs',
          cli_port: '51234',
          cli_state: 'c'.repeat(32),
        })}`,
      );
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      assert
        .dom(
          '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
        )
        .isChecked('the key the CLI named starts chosen');
      assert
        .dom('[data-test-pretui-radio-option="automations"] input')
        .isChecked(
          'without --interactive the CLI approves for automations only',
        );
      assert.dom('[data-test-approve-save]').hasText('Approve 2 calls');
      assert.deepEqual(submitted, [], 'nothing leaves before the user says');

      await click('[data-test-approve-save]');
      await settled();
      assert.deepEqual(
        approvals()[0].operations.map(
          (o: { operation: string }) => o.operation,
        ),
        ['listPRs', 'upload'],
        'the window approves with its own session what it showed',
      );
      assert.deepEqual(submitted, [
        {
          action: 'http://127.0.0.1:51234/callback',
          fields: [
            ['state', 'c'.repeat(32)],
            ['window_outcome', 'done'],
          ],
        },
      ]);
      assert.deepEqual(
        navigations,
        [],
        'the window goes to the CLI instead of closing',
      );

      await click('[data-test-keys-close]');
      assert.strictEqual(
        submitted.length,
        1,
        'closing once the approval is made tells the CLI nothing more',
      );
    } finally {
      HTMLFormElement.prototype.submit = submit;
    }
  });

  test('opened by the CLI with --interactive, the choice starts on interactive use', async function (assert) {
    visitShell(
      `approve#${new URLSearchParams({
        card: CARD,
        operation: 'listPRs',
        interactive: '1',
        cli_port: '51234',
        cli_state: 'c'.repeat(32),
      })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked();
  });

  module('opened by the CLI, ended before approving', function (hooks) {
    let submitted: { action: string; fields: [string, string][] }[];
    let submit = HTMLFormElement.prototype.submit;
    const CLI_STATE = 'c'.repeat(32);
    const CANCELLED = [
      {
        action: 'http://127.0.0.1:51234/callback',
        fields: [
          ['state', CLI_STATE],
          ['window_outcome', 'cancelled'],
        ] as [string, string][],
      },
    ];

    hooks.beforeEach(function () {
      submitted = [];
      HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
        submitted.push({
          action: this.action,
          fields: [...new FormData(this).entries()] as [string, string][],
        });
      };
      visitShell(
        `approve#${new URLSearchParams({
          module: MODULE,
          name: 'Inbox',
          realm: REALM,
          operation: 'upload',
          key: 'key-other',
          operations: 'upload',
          cli_port: '51234',
          cli_state: CLI_STATE,
        })}`,
      );
    });

    hooks.afterEach(function () {
      HTMLFormElement.prototype.submit = submit;
    });

    test('Cancel tells the CLI the approval was cancelled, and approves nothing', async function (assert) {
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      await click('[data-test-keys-cancel]');
      assert.deepEqual(submitted, CANCELLED);
      assert.deepEqual(approvals(), [], 'nothing is approved');
      assert.deepEqual(
        navigations,
        [],
        'the window goes to the CLI instead of closing',
      );

      await click('[data-test-keys-close]');
      assert.strictEqual(submitted.length, 1, 'the CLI is told once');
    });

    test('closing while the approval is being saved waits, and tells the CLI only that it was made', async function (assert) {
      let release!: () => void;
      let held = new Promise<void>((resolve) => (release = resolve));
      serve({
        'POST _key-bindings': async () => {
          await held;
          return json(201, { data: [], meta: { batchId: 'b' } });
        },
      });
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      click('[data-test-approve-save]');
      await waitUntil(() => approvals().length === 1);
      await click('[data-test-keys-close]');
      assert.deepEqual(submitted, [], 'nothing is told while the save runs');
      release();
      await settled();
      assert.deepEqual(submitted, [
        {
          ...CANCELLED[0]!,
          fields: [
            ['state', CLI_STATE],
            ['window_outcome', 'done'],
          ],
        },
      ]);
      assert.deepEqual(navigations, [], 'the window goes to the CLI');
    });

    test('closing while an approval that then fails is being saved tells the CLI it was cancelled', async function (assert) {
      let release!: () => void;
      let held = new Promise<void>((resolve) => (release = resolve));
      serve({
        'POST _key-bindings': async () => {
          await held;
          return refusal(500, 'Something broke');
        },
      });
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      click('[data-test-approve-save]');
      await waitUntil(() => approvals().length === 1);
      await click('[data-test-keys-close]');
      assert.deepEqual(submitted, [], 'nothing is told while the save runs');
      release();
      await settled();
      assert.deepEqual(submitted, CANCELLED);
    });

    test('with nothing to approve, the CLI is told at once', async function (assert) {
      serve({
        'POST _key-bindings/batch': () =>
          json(200, {
            data: {
              type: 'key-binding-batch',
              attributes: withFillers(batch({ groups: [] })),
            },
          }),
      });
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-keys-done]');
      assert.deepEqual(submitted, [
        {
          ...CANCELLED[0]!,
          fields: [
            ['state', CLI_STATE],
            ['window_outcome', 'done'],
          ],
        },
      ]);
    });

    test('the review-changes page tells the CLI too', async function (assert) {
      visitShell(`review-changes${window.location.hash}`);
      await render(<template><ReviewChangesPage /></template>);
      await waitFor('[data-test-approve-form]');
      await click('[data-test-keys-close]');
      assert.deepEqual(submitted, CANCELLED);
    });

    test('closing the window tells the CLI the approval was cancelled', async function (assert) {
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      await click('[data-test-keys-close]');
      assert.deepEqual(submitted, CANCELLED);
      assert.deepEqual(approvals(), [], 'nothing is approved');
    });

    test('closing a window that has no session tells the CLI the approval was cancelled', async function (assert) {
      forgetSession();
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-keys-signed-out]');
      await click('[data-test-keys-signed-out-close]');
      assert.deepEqual(submitted, CANCELLED);
    });

    test('closing a window that couldn’t load the batch tells the CLI the approval was cancelled', async function (assert) {
      serve({
        'POST _key-bindings/batch': () => refusal(500, 'Something broke'),
      });
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-keys-load-failed]');
      await click('[data-test-keys-close]');
      assert.deepEqual(submitted, CANCELLED);
    });
  });

  test('opened without the CLI, the page offers no Cancel, and Close closes the window', async function (assert) {
    let submit = HTMLFormElement.prototype.submit;
    let submitted = 0;
    HTMLFormElement.prototype.submit = () => submitted++;
    try {
      visitShell(opened);
      await render(<template><ApprovePage /></template>);
      await waitFor('[data-test-approve-form]');
      assert.dom('[data-test-keys-cancel]').doesNotExist();
      await click('[data-test-keys-close]');
      assert.deepEqual(navigations, [{ how: 'close' }]);
      assert.strictEqual(submitted, 0, 'nothing is handed anywhere');
    } finally {
      HTMLFormElement.prototype.submit = submit;
    }
  });

  test('choosing a key with no grant at a destination makes it new there', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
    );
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-approve-new-grant-host]')].map(
        (e) => e.textContent?.trim(),
      ),
      ['api.github.com', 'uploads.github.com'],
      'every destination the chosen key has no grant for, by its host',
    );
    assert
      .dom('[data-test-approve-new-grant="api.github.com"]')
      .includesText('Another token');
    assert
      .dom('[data-test-approve-also-sends]')
      .includesText(
        'send Another token to api.github.com, uploads.github.com for the first time',
      );
  });

  test('a changed operation is marked, and its review shows what changed field by field', async function (assert) {
    let changed = {
      ...operation('listPRs', 'List your open pull requests'),
      status: 'changed',
      slots: [
        {
          slot: 'userKey',
          key: 'userKey',
          status: 'changed',
          snapshot: snapshot('{"query":"nodes { title }"}'),
          fingerprint: 'fp-new',
          approved: {
            snapshot: snapshot('{"query":"totalCount"}'),
            keyId: 'key-other',
            shareId: null,
          },
        },
      ],
    };
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                review: true,
                groups: [{ ...batch().groups[0], operations: [changed] }],
              }),
            ),
          },
        }),
    });
    visitShell(
      `review-changes#${new URLSearchParams({ card: CARD, operation: 'listPRs' })}`,
    );
    await render(<template><ReviewChangesPage /></template>);
    await waitFor('[data-test-approve-form]');

    assert.true(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes.review,
      'review asks for the changed operations only',
    );
    assert.dom('[data-test-keys-heading]').hasText('Review changes');
    assert.dom('[data-test-approve-changed]').hasText('Changed');
    assert
      .dom('[data-test-approve-diff-field]')
      .exists({ count: 1 }, 'only the field that changed');
    assert
      .dom('[data-test-approve-diff-field="Body"]')
      .includesText('totalCount')
      .includesText('nodes { title }');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
      )
      .isChecked('the key it was last approved with starts chosen');
  });

  test('a batch larger than one confirmation says how many requests come next', async function (assert) {
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(batch({ remaining: 3 })),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-approve-remaining]')
      .includesText('This card has 3 more calls to approve');
  });

  test('a batch with nothing in it says so', async function (assert) {
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(batch({ groups: [] })),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-keys-done]');
    assert.dom('[data-test-keys-done]').includesText('needs your approval');
  });

  test('a request that changed while shown is shown again', async function (assert) {
    let answered = 0;
    serve({
      'POST _key-bindings': () =>
        refusal(
          409,
          'operation "listPRs" sends another request than the one shown for slot userKey; show it again',
        ),
      'POST _key-bindings/batch': ({ body }) => {
        // Asked for some operations, the batch only weighs their fillers.
        if (!body.data.attributes.operations) {
          answered++;
        }
        return json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(batch()) },
        });
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-tick="listReviews"]');
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
    );
    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-error]');
    assert
      .dom('[data-test-approve-tick="listReviews"] input')
      .isNotChecked('an operation the user unticked stays unticked');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
      )
      .isChecked('the key the user chose stays chosen');
    assert.strictEqual(answered, 2, 'the batch is read again');
    assert.dom('[data-test-keys-error]').includesText('show it again');
    assert.deepEqual(navigations, [], 'the window stays open');
  });

  test('adding a new key from a batch reached from the key page keeps going back to it', async function (assert) {
    visitShell(
      `approve#${new URLSearchParams({ module: MODULE, name: 'Inbox', realm: REALM, key: 'key-gh', then: 'keys' })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-add-key]');
    let fragment = new URLSearchParams(
      new URL(navigations[0]!.url!, window.location.href).hash.slice(1),
    );
    assert.strictEqual(fragment.get('then'), 'approve');
    assert.strictEqual(
      fragment.get('after'),
      'keys',
      'the key entry page hands the approve page back its way home',
    );
  });

  test('a slot offers only the keys the realm server names as filling it', async function (assert) {
    let declared = batch();
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers({
              ...declared,
              keys: [
                ...declared.keys,
                {
                  id: 'key-conn',
                  name: 'GitHub account',
                  kind: 'oauth-connection',
                  state: 'active',
                  covers: [],
                },
              ],
              fillers: filledBy('userKey', ['key-conn']),
            }),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-approve-key]')
      .exists({ count: 1 }, 'a key that fills no slot is not offered');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub account"]) input',
      )
      .isChecked('the only key that fits starts chosen');
    assert.dom('[data-test-approve-key="GitHub token"]').doesNotExist();
  });

  test('a key chosen for automations that interactive use no longer offers gives way to one it does', async function (assert) {
    let mixed = batch({
      keys: [
        {
          id: 'key-gh',
          name: 'GitHub token',
          kind: 'static',
          state: 'active',
          covers: [GRAPHQL],
        },
        {
          id: 'key-api-only',
          name: 'GitHub API account',
          kind: 'oauth-connection',
          state: 'active',
          covers: [],
        },
      ],
      // The account reaches only the GraphQL API, so it fills the slot only
      // without the upload, which automations don't approve again.
      fillers: {
        interactive: { userKey: ['key-gh'] },
        automations: { userKey: ['key-gh', 'key-api-only'] },
      },
    });
    let [, uploads] = mixed.groups as { operations: any[] }[];
    uploads!.operations = uploads!.operations.map((o) => ({
      ...o,
      status: 'automations-only',
      slots: o.slots.map((slot: object) => ({
        ...slot,
        status: 'automations-only',
        approved: {
          snapshot: snapshot('null', UPLOADS),
          keyId: 'key-gh',
          shareId: null,
          interactive: false,
        },
      })),
    }));
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(mixed) },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert.dom('[data-test-approve-key="GitHub API account"]').doesNotExist();

    await click('[data-test-pretui-radio-option="automations"] input');
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
    );
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
      )
      .isChecked();

    await click('[data-test-pretui-radio-option="interactive"] input');
    assert
      .dom('[data-test-approve-key="GitHub API account"]')
      .doesNotExist('the upload it can’t reach is back in the batch');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub token"]) input',
      )
      .isChecked('the key the slot starts on is chosen in its place');
  });

  // A batch with an account that reaches only the GraphQL API: it fills the
  // slot for the operations that send there, but not with the upload, which
  // sends the same slot to uploads.github.com. The realm server weighs the
  // fillers by the operations the request names, as `fillers` does.
  function apiOnlyAccount() {
    let declared = batch();
    let account = batch({
      keys: [
        ...declared.keys,
        {
          id: 'key-api-only',
          name: 'GitHub API account',
          kind: 'oauth-connection',
          state: 'active',
          covers: [],
        },
      ],
    });
    serve({
      'POST _key-bindings/batch': ({ body }) => {
        let named: string[] | undefined = body.data.attributes.operations;
        let reachesUploads = !named || named.includes('upload');
        return json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: {
              ...account,
              fillers: filledBy(
                'userKey',
                reachesUploads
                  ? ['key-gh', 'key-other']
                  : ['key-gh', 'key-other', 'key-api-only'],
              ),
            },
          },
        });
      },
    });
  }

  function batchRequests() {
    return requests
      .filter((r) => r.path === '_key-bindings/batch')
      .map((r) => r.body.data.attributes);
  }

  test('a slot offers the keys that fill it in the ticked operations, not the whole batch', async function (assert) {
    apiOnlyAccount();
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-approve-key="GitHub API account"]')
      .doesNotExist('with the upload ticked, the account can’t fill the slot');
    assert.strictEqual(
      batchRequests().length,
      1,
      'with every operation ticked, the batch’s own fillers answer',
    );

    await click('[data-test-approve-tick="upload"]');
    await waitFor('[data-test-approve-key="GitHub API account"]');
    assert.deepEqual(
      batchRequests()[1]?.operations,
      ['listComments', 'listPRs', 'listReviews'],
      'the batch is asked again for the ticked operations',
    );
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
    );
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.deepEqual(
      approval.operations.map(
        (o: { operation: string; slots: { userKey: { keyId: string } } }) => [
          o.operation,
          o.slots.userKey.keyId,
        ],
      ),
      [
        ['listComments', 'key-api-only'],
        ['listPRs', 'key-api-only'],
        ['listReviews', 'key-api-only'],
      ],
    );
  });

  test('ticking an operation the chosen key can’t fill gives way to a key that can', async function (assert) {
    apiOnlyAccount();
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-tick="upload"]');
    await waitFor('[data-test-approve-key="GitHub API account"]');
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
    );

    await click('[data-test-approve-tick="upload"]');
    await waitUntil(
      () => !find('[data-test-approve-key="GitHub API account"]'),
    );
    assert.strictEqual(
      batchRequests().length,
      2,
      'with every operation ticked again, the batch’s own fillers answer',
    );
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub token"]) input',
      )
      .isChecked('the key the slot starts on is chosen in its place');
    assert.dom('[data-test-approve-save]').isEnabled();
  });

  test('opened by the CLI for some operations, a slot offers the keys that fill it in those', async function (assert) {
    apiOnlyAccount();
    visitShell(
      `approve#${new URLSearchParams({
        card: CARD,
        operation: 'listPRs',
        operations: 'listPRs',
        cli_port: '51234',
        cli_state: 'c'.repeat(32),
      })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-key="GitHub API account"]');
    assert.deepEqual(batchRequests()[1]?.operations, ['listPRs']);
    assert.dom('[data-test-approve-save]').hasText('Approve 1 call');
  });

  test('opened by the CLI for some operations with a key that fills only those, the page starts on that key', async function (assert) {
    apiOnlyAccount();
    visitShell(
      `approve#${new URLSearchParams({
        card: CARD,
        operation: 'listPRs',
        key: 'key-api-only',
        operations: 'listPRs',
        cli_port: '51234',
        cli_state: 'c'.repeat(32),
      })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
      )
      .isChecked('the key the CLI named starts chosen');
  });

  test('a request that changed while shown keeps a key that fills only the ticked operations', async function (assert) {
    apiOnlyAccount();
    let served = routes['POST _key-bindings/batch']!;
    let refused = false;
    serve({
      'POST _key-bindings': () => {
        if (refused) {
          return json(201, { data: [], meta: { batchId: 'b' } });
        }
        refused = true;
        return refusal(
          409,
          'operation "listPRs" sends another request than the one shown for slot userKey; show it again',
        );
      },
      'POST _key-bindings/batch': served,
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-tick="upload"]');
    await waitFor('[data-test-approve-key="GitHub API account"]');
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
    );
    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-error]');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
      )
      .isChecked('the key the user chose stays chosen');
    assert.dom('[data-test-approve-tick="upload"] input').isNotChecked();
  });

  test('an answer for operations ticked before the latest tick is ignored', async function (assert) {
    apiOnlyAccount();
    let served = routes['POST _key-bindings/batch']!;
    let release: (() => void) | undefined;
    serve({
      'POST _key-bindings/batch': async (request) => {
        if (request.body.data.attributes.operations) {
          await new Promise<void>((resolve) => (release = resolve));
        }
        return served(request);
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    // Not awaited: the click settles only once the batch answers.
    void click('[data-test-approve-tick="upload"]');
    await waitUntil(() => release !== undefined);
    await click('[data-test-approve-tick="upload"]');
    assert
      .dom('[data-test-approve-save]')
      .isEnabled('every operation is ticked again');
    release!();
    await settled();
    assert
      .dom('[data-test-approve-key="GitHub API account"]')
      .doesNotExist(
        'the answer for the upload unticked came too late to count',
      );
    assert.dom('[data-test-approve-save]').isEnabled();
  });

  test('Approve waits for the keys the ticked operations offer', async function (assert) {
    apiOnlyAccount();
    let served = routes['POST _key-bindings/batch']!;
    let release: (() => void) | undefined;
    serve({
      'POST _key-bindings/batch': async (request) => {
        if (request.body.data.attributes.operations) {
          await new Promise<void>((resolve) => (release = resolve));
        }
        return served(request);
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    // Not awaited: the click settles only once the batch answers.
    void click('[data-test-approve-tick="upload"]');
    await waitUntil(() => release !== undefined);
    assert.dom('[data-test-approve-save]').isDisabled();
    assert.dom('[data-test-approve-save]').hasAttribute('aria-busy', 'true');
    release!();
    await waitFor('[data-test-approve-key="GitHub API account"]');
    assert.dom('[data-test-approve-save]').isEnabled();
    assert.dom('[data-test-approve-save]').doesNotHaveAttribute('aria-busy');
  });

  test('when the keys the ticked operations offer can’t be read, the slot offers the ones that fit the whole batch', async function (assert) {
    apiOnlyAccount();
    let served = routes['POST _key-bindings/batch']!;
    serve({
      'POST _key-bindings/batch': (request) =>
        request.body.data.attributes.operations
          ? refusal(500, 'Something broke')
          : served(request),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-tick="upload"]');
    await waitUntil(() => batchRequests().length === 2);
    await settled();
    assert.dom('[data-test-approve-key="GitHub API account"]').doesNotExist();
    assert.dom('[data-test-approve-save]').isEnabled();
    assert.dom('[data-test-approve-save]').hasText('Approve 3 calls');
  });

  test('a page that starts on automations only starts each slot on a key automations offer', async function (assert) {
    let mixed = batch({
      keys: [
        {
          id: 'key-api-only',
          name: 'GitHub API account',
          kind: 'oauth-connection',
          state: 'active',
          covers: [],
        },
      ],
      // The account reaches only the GraphQL API: it fills the slot for
      // automations, which leave the upload out, and not for interactive use.
      fillers: {
        interactive: { userKey: [] },
        automations: { userKey: ['key-api-only'] },
      },
    });
    let [, uploads] = mixed.groups as { operations: any[] }[];
    uploads!.operations = uploads!.operations.map((o) => ({
      ...o,
      status: 'automations-only',
      slots: o.slots.map((slot: object) => ({
        ...slot,
        status: 'automations-only',
        approved: {
          snapshot: snapshot('null', UPLOADS),
          keyId: 'key-gh',
          shareId: null,
          interactive: false,
        },
      })),
    }));
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(mixed) },
        }),
    });
    visitShell(
      `approve#${new URLSearchParams({
        card: CARD,
        cli_port: '51234',
        cli_state: 'c'.repeat(32),
      })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-pretui-radio-option="automations"] input')
      .isChecked('the CLI asked for automations only');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub API account"]) input',
      )
      .isChecked('the only key automations offer starts chosen');
    assert.dom('[data-test-approve-save]').isEnabled();
  });

  test('a share slot offers only the shares the realm server names as filling it', async function (assert) {
    let shared = batch({
      groups: [
        {
          destination: {
            href: GRAPHQL,
            host: 'api.github.com',
            path: '/graphql/',
            registrableDomain: 'github.com',
          },
          operations: [
            {
              ...operation('listPRs', 'List your open pull requests'),
              slots: [
                {
                  slot: 'apiKey',
                  key: 'apiKey',
                  kinds: ['static', 'oauth'],
                  status: 'new',
                  snapshot: snapshot('{"query":"listPRs"}'),
                  fingerprint: 'fp-listPRs',
                },
              ],
            },
          ],
        },
      ],
      keys: [],
      shares: [
        {
          id: 'share-bot',
          label: 'GitHub bot',
          keyId: 'key-bot',
          keyName: 'GitHub bot client',
          keyKind: 'oauth-client',
          covers: [],
          interactive: false,
          dailyBudget: 100,
          anonymous: false,
          anonymousDailyCap: null,
          anonymousMonthlyCap: null,
        },
        {
          id: 'share-slack',
          label: 'Slack bot',
          keyId: 'key-slack',
          keyName: 'Slack bot client',
          keyKind: 'oauth-client',
          covers: [],
          interactive: false,
          dailyBudget: 100,
          anonymous: false,
          anonymousDailyCap: null,
          anonymousMonthlyCap: null,
        },
      ],
      fillers: filledBy('apiKey', ['share-bot']),
    });
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(shared) },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert.dom('[data-test-approve-key]').exists({ count: 1 });
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub bot"]) input',
      )
      .isChecked('the only share that fits starts chosen');
    assert.dom('[data-test-approve-key="Slack bot"]').doesNotExist();
  });

  test('with shares in the workspace but none that fit, the page says none can be used here', async function (assert) {
    let unfit = batch({
      groups: [
        {
          destination: {
            href: GRAPHQL,
            host: 'api.github.com',
            path: '/graphql/',
            registrableDomain: 'github.com',
          },
          operations: [
            {
              ...operation('listPRs', 'List your open pull requests'),
              slots: [
                {
                  slot: 'apiKey',
                  key: 'apiKey',
                  kinds: ['static', 'oauth'],
                  status: 'new',
                  snapshot: snapshot('{"query":"listPRs"}'),
                  fingerprint: 'fp-listPRs',
                },
              ],
            },
          ],
        },
      ],
      keys: [],
      shares: [
        {
          id: 'share-slack',
          label: 'Slack bot',
          keyId: 'key-slack',
          keyName: 'Slack bot client',
          keyKind: 'oauth-client',
          covers: [],
          interactive: false,
          dailyBudget: 100,
          anonymous: false,
          anonymousDailyCap: null,
          anonymousMonthlyCap: null,
        },
      ],
      fillers: filledBy('apiKey', []),
    });
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: { type: 'key-binding-batch', attributes: withFillers(unfit) },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-approve-no-keys]')
      .hasText(
        'None of your keys shared with this workspace can be used here.',
      );
  });

  test('a key the service rejected is offered, marked, and never chosen for the user', async function (assert) {
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                keys: [
                  {
                    id: 'key-gh',
                    name: 'GitHub token',
                    kind: 'oauth-connection',
                    state: 'rejected',
                    covers: [GRAPHQL, UPLOADS],
                  },
                ],
              }),
            ),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert.dom('[data-test-approve-key-rejected]').exists();
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="GitHub token"]) input',
      )
      .isNotChecked('the user chooses it themselves, if at all');
    assert.dom('[data-test-approve-save]').isDisabled();
  });

  test('adding a new key goes to the key entry page, which comes back to the batch', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-approve-add-key]');
    let [move] = navigations;
    assert.strictEqual(move?.how, 'assign');
    let url = new URL(move!.url!, window.location.href);
    assert.true(url.pathname.endsWith('/enter-key'));
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.strictEqual(fragment.get('card'), CARD);
    assert.strictEqual(fragment.get('then'), 'approve');
  });

  test("the key page lists each key's grants with the approvals that use them, collapsed to a count, and removing one lists those first", async function (assert) {
    let removed: string[] = [];
    let listed = 0;
    serve({
      'GET _user-keys': () => {
        listed++;
        return json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-gh',
              attributes: {
                name: 'GitHub token',
                kind: 'static',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants:
                  removed.length > 0
                    ? []
                    : [
                        {
                          id: 'grant-1',
                          destination: GRAPHQL,
                          state: 'active',
                          approvedAt: '2026-10-01T12:00:00.000Z',
                        },
                        {
                          id: 'grant-2',
                          destination: UPLOADS,
                          state: 'active',
                          approvedAt: '2026-10-01T12:00:00.000Z',
                        },
                      ],
                usedWith: removed.length > 0 ? [] : ['github.com'],
                sharedInto: [],
              },
            },
          ],
        });
      },
      'GET _key-bindings': () =>
        json(200, {
          data:
            removed.length > 0
              ? []
              : [
                  ['listPRs', 'List your open pull requests'],
                  ['listReviews', 'List reviews waiting on you'],
                ].map(([operation, operationLabel], i) => ({
                  type: 'key-binding',
                  id: `binding-${i}`,
                  attributes: {
                    realm: REALM,
                    type: { module: MODULE, name: 'Inbox' },
                    operation,
                    operationLabel,
                    cardName: 'Pull request inbox',
                    instance: null,
                    slot: 'userKey',
                    keyId: 'key-gh',
                    shareId: null,
                    grantId: 'grant-1',
                    state: 'active',
                  },
                })),
        }),
      'DELETE _user-key-grants/grant-1': () => {
        removed.push('grant-1');
        return json(200, {
          data: { id: 'grant-1' },
          meta: { revokedBindings: ['binding-0', 'binding-1'] },
        });
      },
    });
    visitShell('keys');
    await render(<template><KeyPage /></template>);
    await waitFor('[data-test-key-grants]');

    let graphql = '[data-test-key-grant="api.github.com/graphql/"]';
    // The count opens a disclosure of the approvals: its button, and the
    // region it opens and closes.
    let count = `${graphql} [data-test-key-grant-count] [data-test-pretui-collapsible-trigger]`;
    let region = `${graphql} [data-test-key-grant-count] [data-test-pretui-collapsible-content]`;
    assert.dom(count).includesText('2 approvals');
    assert
      .dom(count)
      .hasAttribute('aria-expanded', 'false', 'the approvals start collapsed');
    assert
      .dom(count)
      .includesText('api.github.com/graphql/', 'the count names its grant');
    assert.dom(region).hasAttribute('data-state', 'closed');

    let uploadsCount =
      '[data-test-key-grant="uploads.github.com/"] [data-test-key-grant-count]';
    assert.dom(uploadsCount).hasText('0 approvals');
    assert
      .dom(`${uploadsCount} button`)
      .doesNotExist('a grant with none has no toggle');

    await click(count);
    assert.dom(count).hasAttribute('aria-expanded', 'true');
    assert.dom(region).hasAttribute('data-state', 'open');
    assert
      .dom('[data-test-key-grant-binding="listPRs"]')
      .hasText(
        'List your open pull requests on Pull request inbox in realm-server.test/someone/workspace/',
      );

    await click(count);
    assert.dom(region).hasAttribute('data-state', 'closed');

    await click(`${graphql} [data-test-key-grant-remove]`);
    assert
      .dom('[data-test-key-grant-remove-panel]')
      .includesText('revokes the approvals above');
    assert
      .dom(region)
      .hasAttribute(
        'data-state',
        'open',
        'the approvals the removal revokes are listed',
      );
    assert
      .dom(count)
      .hasAttribute(
        'aria-disabled',
        'true',
        'the list stays open while the removal is confirmed',
      );

    assert
      .dom('[data-test-key-grant-remove-cancel]')
      .isFocused('the question takes focus from the Remove it replaces');
    await click('[data-test-key-grant-remove-cancel]');
    assert
      .dom(`${graphql} [data-test-key-grant-remove]`)
      .isFocused('Cancel gives focus back to Remove');
    assert
      .dom(region)
      .hasAttribute(
        'data-state',
        'closed',
        'cancelling leaves the list as the user left it',
      );
    assert.dom(count).doesNotHaveAttribute('aria-disabled');

    await click(`${graphql} [data-test-key-grant-remove]`);
    assert.deepEqual(removed, [], 'nothing is removed before it is confirmed');
    await click('[data-test-key-grant-remove-confirm]');
    await settled();
    assert.deepEqual(removed, ['grant-1']);
    assert.strictEqual(listed, 2, 'the keys are read again');
    assert.dom('[data-test-key-grants]').doesNotExist();
  });

  test('a cancelled Remove takes focus back once, not again when the key list is read again', async function (assert) {
    let removed: string[] = [];
    let key = (id: string, name: string, grants: unknown[]) => ({
      type: 'user-key',
      id,
      attributes: {
        name,
        kind: 'static',
        state: 'active',
        createdAt: '2026-10-01T12:00:00.000Z',
        updatedAt: '2026-10-01T12:00:00.000Z',
        grants,
        usedWith: ['github.com'],
        sharedInto: [],
      },
    });
    let grant = (id: string, destination: string) => ({
      id,
      destination,
      state: 'active',
      approvedAt: '2026-10-01T12:00:00.000Z',
    });
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            key('key-gh', 'GitHub token', [grant('grant-1', GRAPHQL)]),
            key(
              'key-uploads',
              'Uploads token',
              removed.includes('grant-2') ? [] : [grant('grant-2', UPLOADS)],
            ),
          ],
        }),
      'GET _key-bindings': () => json(200, { data: [] }),
      'DELETE _user-key-grants/grant-2': () => {
        removed.push('grant-2');
        return json(200, {
          data: { id: 'grant-2' },
          meta: { revokedBindings: [] },
        });
      },
    });
    visitShell('keys');
    await render(<template><KeyPage /></template>);
    await waitFor('[data-test-key-grants]');
    let graphql = '[data-test-key-grant="api.github.com/graphql/"]';
    let uploads = '[data-test-key-grant="uploads.github.com/"]';

    await click(`${graphql} [data-test-key-grant-remove]`);
    await click(`${graphql} [data-test-key-grant-remove-cancel]`);
    assert.dom(`${graphql} [data-test-key-grant-remove]`).isFocused();

    // Another key's change reads the key list again, which draws every grant
    // anew.
    await click(`${uploads} [data-test-key-grant-remove]`);
    await click(`${uploads} [data-test-key-grant-remove-confirm]`);
    await settled();
    assert.deepEqual(removed, ['grant-2']);
    assert.dom(uploads).doesNotExist('the list was read again');
    assert
      .dom(`${graphql} [data-test-key-grant-remove]`)
      .isNotFocused('an earlier Cancel doesn’t pull focus back on a redraw');
  });

  test('a key is set up for a card from its own page, then approved on the approve page', async function (assert) {
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-gh',
              attributes: {
                name: 'GitHub token',
                kind: 'static',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants: [],
                usedWith: [],
                sharedInto: [],
              },
            },
          ],
        }),
      'GET _secure-window/realms': () =>
        json(200, {
          data: [
            {
              type: 'secure-window-realm',
              id: REALM,
              attributes: { name: 'Team Workspace' },
            },
          ],
        }),
      'POST _secure-window/cards': () =>
        json(200, {
          data: [
            {
              type: 'secure-window-card',
              id: `${MODULE}#Inbox`,
              attributes: {
                module: MODULE,
                name: 'Inbox',
                displayName: 'PR Inbox',
              },
            },
          ],
        }),
    });
    visitShell('keys/key-gh/use');
    await render(<template><UseKeyPage @keyId='key-gh' /></template>);
    await waitFor('[data-test-use-key-card]');

    assert.strictEqual(
      requests.find((r) => r.path === '_secure-window/realms')?.url.search,
      '?access=read',
      'the workspaces the user may approve in',
    );
    assert.deepEqual(
      requests.find((r) => r.path === '_secure-window/cards')?.body.data
        .attributes,
      { realm: REALM, key: 'key-gh' },
      'the cards there that this key can fill',
    );
    assert
      .dom('[data-test-use-key]')
      .includesText('every call the card makes with your own key');
    assert
      .dom('[data-test-use-key-audience][data-test-key-audience="userKey"]')
      .includesText('Only you', 'the key serves only the user');
    assert
      .dom('[data-test-key-audience="apiKey"]')
      .doesNotExist('nothing says it serves the workspace');
    assert
      .dom('[data-test-use-key-audience] [data-test-key-mark]')
      .hasAttribute('data-test-key-mark', 'own');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-use-key-card="Inbox"]) input',
      )
      .isChecked('the one card there is chosen');
    await click('[data-test-use-key-next]');
    let url = new URL(navigations[0]!.url!, window.location.href);
    assert.true(url.pathname.endsWith('/approve'));
    let fragment = new URLSearchParams(url.hash.slice(1));
    assert.deepEqual(
      Object.fromEntries(fragment),
      {
        module: MODULE,
        name: 'Inbox',
        realm: REALM,
        key: 'key-gh',
        then: 'keys',
        back: 'keys/key-gh/use',
      },
      'the approve page is opened for the card type in that workspace, with this key, and its trail leads back here',
    );
  });

  test('with no workspace the user can read, the use page says so in place of the picker', async function (assert) {
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-gh',
              attributes: {
                name: 'GitHub token',
                kind: 'static',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants: [],
                usedWith: [],
                sharedInto: [],
              },
            },
          ],
        }),
      'GET _secure-window/realms': () => json(200, { data: [] }),
    });
    visitShell('keys/key-gh/use');
    await render(<template><UseKeyPage @keyId='key-gh' /></template>);
    await waitFor('[data-test-workspace-dropdown-no-results]');
    assert
      .dom('[data-test-workspace-dropdown-no-results]')
      .hasText('You don’t have access to any workspace to use this key in.');
    assert.dom('[data-test-workspace-dropdown]').doesNotExist();
  });

  test('a workspace with no card this key works for says so about this key', async function (assert) {
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-sa',
              attributes: {
                name: 'Service account',
                kind: 'google-service-account',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants: [],
                usedWith: [],
                sharedInto: [],
              },
            },
          ],
        }),
      'GET _secure-window/realms': () =>
        json(200, {
          data: [
            {
              type: 'secure-window-realm',
              id: REALM,
              attributes: { name: 'Team Workspace' },
            },
          ],
        }),
      'POST _secure-window/cards': () => json(200, { data: [] }),
    });
    visitShell('keys/key-sa/use');
    await render(<template><UseKeyPage @keyId='key-sa' /></template>);
    await waitFor('[data-test-use-key-no-cards]');
    assert
      .dom('[data-test-use-key-no-cards]')
      .hasText(
        'No card in this workspace makes a request this key works for.',
        'the empty list is about this key, not every key of the user’s',
      );
    assert.dom('[data-test-use-key-next]').isDisabled();
  });

  test('opened from a key, the approve page starts on that key and goes back to the key page', async function (assert) {
    visitShell(
      `approve#${new URLSearchParams({ module: MODULE, name: 'Inbox', realm: REALM, key: 'key-other', then: 'keys' })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert.deepEqual(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes.target,
      { kind: 'type', module: MODULE, name: 'Inbox', realm: REALM },
    );
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="Another token"]) input',
      )
      .isChecked();
    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    await click('[data-test-keys-done-close]');
    assert.deepEqual(
      navigations.map((n) => n.how),
      ['replace'],
      'back to the key page, not closed',
    );
  });
  // An operation approved, unchanged, for automations only: in the batch only
  // for interactive use.
  function automationsOnly(name: string, label: string) {
    let base = operation(name, label);
    return {
      ...base,
      status: 'automations-only',
      slots: base.slots.map((s) => ({
        ...s,
        status: 'automations-only',
        approved: {
          snapshot: s.snapshot,
          keyId: 'key-gh',
          shareId: null,
          interactive: false,
        },
      })),
    };
  }

  test('requests start on interactive use, offered first, which shows what it allows, once, and approves it', async function (assert) {
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      operation('listPRs', 'List your open pull requests'),
                      automationsOnly('listReviews', 'List reviews'),
                    ],
                  },
                ],
              }),
            ),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert.true(
      requests.find((r) => r.path === '_key-bindings/batch')?.body.data
        .attributes.interactive,
      'the batch also answers what is approved for automations only',
    );
    assert.deepEqual(
      [...document.querySelectorAll('[data-test-pretui-radio-option]')].map(
        (choice) => choice.getAttribute('data-test-pretui-radio-option'),
      ),
      ['interactive', 'automations'],
      'interactive use is the first choice',
    );
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked('interactive use is where the choice starts');
    assert.dom('[data-test-approve-operation="listReviews"]').exists();

    await click('[data-test-pretui-radio-option="automations"] input');
    assert
      .dom('[data-test-approve-operation="listReviews"]')
      .doesNotExist('one approved for automations already needs nothing more');
    assert.dom('[data-test-approve-interactive]').doesNotExist();

    await click('[data-test-pretui-radio-option="interactive"] input');
    assert.dom('[data-test-approve-operation="listReviews"]').exists();
    assert
      .dom('[data-test-approve-confirmation]')
      .exists({ count: 1 })
      .hasText(
        'Any card you open can make these calls as you and read what comes back.',
      );
    assert.dom('[data-test-approve-budget]').doesNotExist();
    assert.dom('[data-test-approve-save]').hasText('Approve 2 calls');

    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.true(approval.interactive);
    assert.strictEqual(approval.dailyBudgets, undefined);
    assert.deepEqual(
      approval.operations.map((o: { operation: string }) => o.operation),
      ['listPRs', 'listReviews'],
    );
  });

  test('approving for automations only sends no interactive approval', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="automations"] input');
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.strictEqual(approval.interactive, undefined);
    assert.strictEqual(approval.operations.length, 4);
  });

  // A batch of one group holding `operations`.
  function batchOf(operations: unknown[]) {
    return {
      groups: [
        {
          destination: {
            href: GRAPHQL,
            host: 'api.github.com',
            path: '/graphql/',
            registrableDomain: 'github.com',
          },
          operations,
        },
      ],
    };
  }

  // An operation whose request changed since it was last approved, and that
  // approval allowed interactive use.
  function changedInteractive(name: string, label: string) {
    let base = operation(name, label);
    return {
      ...base,
      status: 'changed',
      slots: base.slots.map((s) => ({
        ...s,
        status: 'changed',
        approved: {
          snapshot: s.snapshot,
          keyId: 'key-gh',
          shareId: null,
          interactive: true,
        },
      })),
    };
  }
  // An operation whose request changed since it was last approved, and that
  // approval allowed automations only.
  function changedAutomationsOnly(name: string, label: string) {
    let base = changedInteractive(name, label);
    return {
      ...base,
      slots: base.slots.map((s) => ({
        ...s,
        approved: { ...s.approved, interactive: false },
      })),
    };
  }

  async function openWith(operations: unknown[]) {
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(batch(batchOf(operations))),
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
  }

  test('a batch holding only requests approved for automations starts on interactive use, each marked', async function (assert) {
    await openWith([automationsOnly('listPRs', 'List PRs')]);
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked();
    assert
      .dom(
        '[data-test-approve-operation="listPRs"] [data-test-approve-automations-only]',
      )
      .hasText('Approved for the schedule');
  });

  test('a batch whose every request was last approved for interactive use starts on it, so approving again keeps it', async function (assert) {
    await openWith([changedInteractive('listPRs', 'List PRs')]);
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked();
  });

  test('a batch whose every request was last approved for automations only starts on it, so approving again keeps it', async function (assert) {
    await openWith([
      changedAutomationsOnly('listPRs', 'List PRs'),
      changedAutomationsOnly('listReviews', 'List reviews'),
    ]);
    assert
      .dom('[data-test-pretui-radio-option="automations"] input')
      .isChecked();
  });

  test('new requests among ones last approved for automations only start on interactive use', async function (assert) {
    await openWith([
      changedAutomationsOnly('listPRs', 'List PRs'),
      operation('listReviews', 'List reviews'),
    ]);
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked();
  });

  test('one request approved for interactive use among new ones starts on interactive use', async function (assert) {
    await openWith([
      changedInteractive('listPRs', 'List PRs'),
      operation('listReviews', 'List reviews'),
      automationsOnly('listComments', 'List comments'),
    ]);
    assert
      .dom('[data-test-pretui-radio-option="interactive"] input')
      .isChecked();
    await click('[data-test-pretui-radio-option="automations"] input');
    assert
      .dom('[data-test-approve-operation="listComments"]')
      .doesNotExist(
        'one approved for automations needs nothing for automations',
      );
  });

  test('approving a request last approved for interactive use for automations only says it stops running when the card is opened', async function (assert) {
    await openWith([
      changedInteractive('listPRs', 'List PRs'),
      operation('listReviews', 'List reviews'),
    ]);
    assert
      .dom(
        '[data-test-approve-operation="listPRs"] [data-test-approve-open-cards]',
      )
      .hasText('Approved for open cards');
    assert
      .dom(
        '[data-test-approve-operation="listReviews"] [data-test-approve-open-cards]',
      )
      .doesNotExist();
    await click('[data-test-pretui-radio-option="automations"] input');
    assert
      .dom('[data-test-approve-demoted]')
      .includesText('stops the calls marked “Approved for open cards”');

    await click('[data-test-approve-tick="listPRs"]');
    assert
      .dom('[data-test-approve-demoted]')
      .doesNotExist('an unticked call is not approved, so keeps its use');
    await click('[data-test-approve-tick="listPRs"]');
    assert.dom('[data-test-approve-demoted]').exists();
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert
      .dom('[data-test-approve-demoted]')
      .doesNotExist('interactive use keeps it');

    await click('[data-test-pretui-radio-option="automations"] input');
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.strictEqual(approval.interactive, undefined);
    assert.strictEqual(approval.operations.length, 2);
  });

  test('the intro says which cards the approval covers', async function (assert) {
    await openWith([operation('listPRs', 'List PRs')]);
    assert
      .dom('[data-test-approve]')
      .includesText('the approval covers every card of this kind');

    await openWith([
      operation('listPRs', 'List PRs', { instance: CARD }),
      operation('listReviews', 'List reviews'),
    ]);
    assert
      .dom('[data-test-approve]')
      .includesText(
        'Some cover only this card, and the rest cover every card of this kind',
      );

    await openWith([operation('listPRs', 'List PRs', { instance: CARD })]);
    assert
      .dom('[data-test-approve]')
      .includesText('You approve these calls once, for this card.');
  });

  // Serves a batch of one operation a share fills, approved for open cards
  // for the first time, with the share's daily budget in force at 2400.
  function serveFirstInteractiveShare() {
    let shared = operation('listTeamPRs', 'List the team’s pull requests');
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      {
                        ...shared,
                        slots: shared.slots.map((s) => ({
                          ...s,
                          slot: 'apiKey',
                          key: 'apiKey',
                        })),
                      },
                    ],
                  },
                ],
                keys: [],
                shares: [
                  {
                    id: 'share-team',
                    label: 'Team GitHub',
                    keyId: 'key-gh',
                    keyName: 'GitHub token',
                    covers: [GRAPHQL],
                    interactive: false,
                    dailyBudget: 2400,
                    anonymous: false,
                    anonymousDailyCap: null,
                    anonymousMonthlyCap: null,
                  },
                ],
              }),
            ),
          },
        }),
    });
  }

  test("a share's first interactive approval asks for its daily budget, starting from the one in force", async function (assert) {
    serveFirstInteractiveShare();
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert
      .dom('[data-test-approve-confirmation]')
      .exists({ count: 1 })
      .includesText('Any card a reader of this realm opens, from any realm');
    assert
      .dom('[data-test-approve-budget="Team GitHub"] input')
      .hasValue('2400');
    assertNoLoginForm(assert, '[data-test-approve-form]', [
      '[data-test-approve-budget="Team GitHub"] input',
    ]);
    let input = find('[data-test-approve-budget="Team GitHub"] input')!;
    let name = input
      .getAttribute('aria-labelledby')!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent?.trim())
      .join(' ');
    assert.strictEqual(
      name,
      'Daily budget for Team GitHub',
      'the field is named by its label alone',
    );
    assert
      .dom(document.getElementById(input.getAttribute('aria-describedby')!))
      .includesText('in total across everyone', 'its note describes it');

    assert
      .dom('[data-test-approve-budget-more]')
      .includesText('how fast each person can make calls')
      .includesText(
        'how many calls this share makes in a month, in total across everyone',
      );
    assert
      .dom(
        '[data-test-approve-budget="Team GitHub"] [data-test-approve-budget-limits-link]',
      )
      .hasText(
        'Open the limits for Team GitHub in a new tab',
        'the link names the share it opens, and that it opens a tab',
      );
    let link = find(
      '[data-test-approve-budget="Team GitHub"] [data-test-approve-budget-limits-link]',
    ) as HTMLAnchorElement;
    assert.strictEqual(
      link.target,
      '_blank',
      'it opens in a tab of its own, leaving the batch as it is',
    );
    assert.strictEqual(link.rel, 'noopener noreferrer');
    let limitsURL = new URL(link.href);
    assert.strictEqual(limitsURL.origin, window.location.origin);
    assert.strictEqual(limitsURL.pathname, '/secure/share-limits');
    let limitsFragment = new URLSearchParams(limitsURL.hash.slice(1));
    assert.strictEqual(limitsFragment.get('realm'), REALM);
    assert.strictEqual(limitsFragment.get('share'), 'share-team');

    await fillIn('[data-test-approve-budget="Team GitHub"] input', 'lots');
    assert
      .dom('[data-test-approve-save]')
      .isDisabled('a budget that is not a whole number is not sent');
    await fillIn('[data-test-approve-budget="Team GitHub"] input', '500');
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.true(approval.interactive);
    assert.deepEqual(approval.dailyBudgets, { 'share-team': 500 });
  });

  test('coming back to the window takes a daily budget changed on the limits page', async function (assert) {
    serveFirstInteractiveShare();
    let inForce = 2400;
    serve({
      'GET _key-shares/share-team/usage': () =>
        json(200, {
          data: {
            type: 'key-usage',
            id: 'share-team',
            attributes: {
              limits: {
                rateBurst: 25,
                rateRefillPerMinute: 15,
                dailyBudget: inForce,
                monthlyBudget: 72000,
              },
            },
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert
      .dom('[data-test-approve-budget="Team GitHub"] input')
      .hasValue('2400');

    // The owner lowers the budget on the share's limits page, in another
    // tab, and comes back to this window.
    inForce = 300;
    window.dispatchEvent(new Event('focus'));
    await settled();
    assert
      .dom('[data-test-approve-budget="Team GitHub"] input')
      .hasValue('300', 'the field takes the budget in force');
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.deepEqual(
      approval.dailyBudgets,
      { 'share-team': 300 },
      'approving keeps the budget set on the limits page',
    );
  });

  test('coming back to the window by clicking Approve approves the daily budget in force', async function (assert) {
    serveFirstInteractiveShare();
    let answer!: () => void;
    let answered = new Promise<void>((resolve) => (answer = resolve));
    serve({
      'GET _key-shares/share-team/usage': async () => {
        await answered;
        return json(200, {
          data: {
            type: 'key-usage',
            id: 'share-team',
            attributes: {
              limits: {
                rateBurst: 25,
                rateRefillPerMinute: 15,
                dailyBudget: 300,
                monthlyBudget: 72000,
              },
            },
          },
        });
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');

    // The click that brings the window back starts the re-read, and the
    // approval goes out while it is still under way.
    window.dispatchEvent(new Event('focus'));
    let approving = click('[data-test-approve-save]');
    answer();
    await approving;
    await settled();
    let [approval] = approvals();
    assert.deepEqual(
      approval.dailyBudgets,
      { 'share-team': 300 },
      'the approval waits for the budget in force',
    );
  });

  test('a daily budget typed on the approve page stays when the window comes back into view', async function (assert) {
    serveFirstInteractiveShare();
    serve({
      'GET _key-shares/share-team/usage': () =>
        json(200, {
          data: {
            type: 'key-usage',
            id: 'share-team',
            attributes: {
              limits: {
                rateBurst: 25,
                rateRefillPerMinute: 15,
                dailyBudget: 300,
                monthlyBudget: 72000,
              },
            },
          },
        }),
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    await fillIn('[data-test-approve-budget="Team GitHub"] input', '800');
    window.dispatchEvent(new Event('focus'));
    await settled();
    assert
      .dom('[data-test-approve-budget="Team GitHub"] input')
      .hasValue('800', 'what the user typed is what is approved');
    assert.false(
      requests.some((r) => r.path === '_key-shares/share-team/usage'),
      'a typed field asks nothing',
    );
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.deepEqual(approval.dailyBudgets, { 'share-team': 800 });
  });

  // Serves a batch of two operations a share fills, in a realm whose policy
  // does or doesn't open the first to people who aren't signed in; it never
  // opens the second.
  function serveShareBatch({
    opensToAnonymous,
    share,
  }: {
    opensToAnonymous: boolean;
    share: Record<string, unknown>;
  }) {
    let asShared = (o: ReturnType<typeof operation>) => ({
      ...o,
      slots: o.slots.map((s) => ({ ...s, slot: 'apiKey', key: 'apiKey' })),
    });
    serve({
      'POST _key-bindings/batch': () =>
        json(200, {
          data: {
            type: 'key-binding-batch',
            attributes: withFillers(
              batch({
                groups: [
                  {
                    destination: {
                      href: GRAPHQL,
                      host: 'api.github.com',
                      path: '/graphql/',
                      registrableDomain: 'github.com',
                    },
                    operations: [
                      asShared(
                        operation('listTeamIssues', 'List the team’s issues'),
                      ),
                      asShared(
                        operation(
                          'listTeamPRs',
                          'List the team’s pull requests',
                          {
                            openToAnonymous: opensToAnonymous,
                          },
                        ),
                      ),
                    ],
                  },
                ],
                keys: [],
                shares: [
                  {
                    id: 'share-team',
                    label: 'Team GitHub',
                    keyId: 'key-gh',
                    keyName: 'GitHub token',
                    covers: [GRAPHQL],
                    interactive: false,
                    dailyBudget: 2400,
                    anonymous: false,
                    anonymousDailyCap: null,
                    anonymousMonthlyCap: null,
                    ...share,
                  },
                ],
              }),
            ),
          },
        }),
    });
  }

  test('opened for one of the user’s shares, the approve page starts on that share', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: {} });
    let served = routes['POST _key-bindings/batch']!;
    serve({
      'POST _key-bindings/batch': async (request) => {
        let answer = await served(request);
        let attributes = (answer.body as any).data.attributes;
        attributes.shares = [
          ...attributes.shares,
          {
            ...attributes.shares[0],
            id: 'share-other',
            label: 'Other GitHub',
          },
        ];
        // The card's own-key call beside its shared ones.
        attributes.groups[0].operations.push(
          operation('listPRs', 'List your open pull requests'),
        );
        attributes.keys = [
          {
            id: 'key-gh',
            name: 'GitHub token',
            kind: 'static',
            state: 'active',
            covers: [GRAPHQL],
          },
        ];
        return refilled(answer);
      },
    });
    visitShell(
      `approve#${new URLSearchParams({ module: MODULE, name: 'Inbox', realm: REALM, share: 'share-other', then: 'keys' })}`,
    );
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="Other GitHub"]) input',
      )
      .isChecked('the share the page was opened for');
    assert
      .dom(
        '[data-test-pretui-choice-card]:has([data-test-approve-key="Team GitHub"]) input',
      )
      .isNotChecked();
    assert
      .dom('[data-test-approve-tick="listTeamIssues"] input')
      .isChecked('the calls that send the workspace’s key start ticked');
    assert.dom('[data-test-approve-tick="listTeamPRs"] input').isChecked();
    assert
      .dom('[data-test-approve-tick="listPRs"] input')
      .isNotChecked('the call that sends the user’s own key does not');
  });

  test('a key of the user’s own is drawn as serving only them, and the done page says so', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve]')
      .includesText(
        'This card calls another service with your own key, for you alone.',
      );
    assert
      .dom('[data-test-approve-slot="userKey"]')
      .hasAttribute('data-test-approve-slot-kind', 'userKey')
      .includesText('Your own key');
    assert
      .dom(
        '[data-test-approve-slot="userKey"][data-test-key-audience="userKey"] [data-test-key-audience-who]',
      )
      .hasText('Only you');
    assert
      .dom('[data-test-approve-slot="userKey"]')
      .hasAttribute(
        'data-test-key-audience-tone',
        'neutral',
        'the user’s own key is a neutral section',
      );
    assert
      .dom('[data-test-key-audience="userKey"]')
      .includesText(
        'Boxel uses this key for the card’s scheduled calls and whenever you use the card. Everyone else who uses it chooses a key of their own.',
        'an interactive binding serves the scheduled calls too',
      );
    assert
      .dom('[data-test-key-audience="apiKey"]')
      .doesNotExist('nothing says the key serves the workspace');

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-keys-done]')
      .includesText('calls with your own key on its schedule');
    assert
      .dom('[data-test-approve-done-audience="userKey"]')
      .hasText(
        'Your own key is sent on the card’s scheduled calls and whenever you use the card. Everyone else who uses it chooses a key of their own.',
      );
    assert.dom('[data-test-approve-done-audience="apiKey"]').doesNotExist();
    assert.dom('[data-test-approve-done-shares]').doesNotExist();
  });

  test('a key shared with the workspace is drawn as serving everyone there, and the done page names the share', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: { interactive: true } });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve]')
      .includesText(
        'This card calls another service with a key you share with this workspace, for everyone who uses the card there.',
      );
    assert
      .dom('[data-test-approve-slot="apiKey"]')
      .hasAttribute('data-test-approve-slot-kind', 'apiKey')
      .includesText('Shared key');
    assert
      .dom(
        '[data-test-approve-slot="apiKey"][data-test-key-audience="apiKey"] [data-test-key-audience-who]',
      )
      .hasText('Everyone in Team Workspace');
    assert
      .dom('[data-test-approve-slot="apiKey"]')
      .hasAttribute(
        'data-test-key-audience-tone',
        'info',
        'a shared key is a section in the info tone',
      );
    assert
      .dom('[data-test-key-audience="apiKey"]')
      .includesText(
        'Approving replaces any key chosen for these calls before.',
      );
    assert
      .dom('[data-test-key-audience="userKey"]')
      .doesNotExist('nothing says the key serves only the user');
    assert
      .dom(
        '[data-test-approve-key="Team GitHub"] [data-test-approve-share-key]',
      )
      .hasText(
        'Shares your key GitHub token',
        'the share names the key it holds',
      );

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-approve-done-shares]')
      .hasText('Team GitHub', 'the done page names the share');
    assert
      .dom('[data-test-keys-done]')
      .includesText('calls with the key you share as Team GitHub');
    assert.dom('[data-test-keys-done]').doesNotIncludeText('your own key');
    assert
      .dom('[data-test-approve-done-audience="apiKey"]')
      .hasText(
        'Everyone who uses this card in Team Workspace makes the calls that send the key you share, and they count against the share’s limits.',
      );
    assert.dom('[data-test-approve-done-audience="userKey"]').doesNotExist();
  });

  test('a batch sending both the user’s own key and a shared one says whom each serves', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: { interactive: true } });
    let served = routes['POST _key-bindings/batch']!;
    serve({
      'POST _key-bindings/batch': async (request) => {
        let answer = await served(request);
        let attributes = (answer.body as any).data.attributes;
        attributes.groups[0].operations.push(
          operation('listPRs', 'List your open pull requests'),
        );
        attributes.keys = [
          {
            id: 'key-gh',
            name: 'GitHub token',
            kind: 'static',
            state: 'active',
            covers: [GRAPHQL],
          },
        ];
        return refilled(answer);
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');

    assert
      .dom('[data-test-approve]')
      .includesText(
        'This card calls another service with your own key, for you alone, and with a key you share with this workspace, for everyone who uses the card there.',
      );
    assert
      .dom(
        '[data-test-approve-slot="userKey"][data-test-key-audience="userKey"]',
      )
      .exists();
    assert
      .dom('[data-test-approve-slot="userKey"] [data-test-key-mark]')
      .hasAttribute(
        'data-test-key-mark',
        'own',
        'the user’s own keys are drawn as their own',
      );
    assert
      .dom('[data-test-approve-slot="apiKey"] [data-test-key-mark]')
      .hasAttribute(
        'data-test-key-mark',
        'shared',
        'shares are drawn as shared',
      );
    assert
      .dom('[data-test-approve-slot="apiKey"][data-test-key-audience="apiKey"]')
      .exists();

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-keys-done]')
      .includesText(
        'calls with your own key and the key you share as Team GitHub',
      );
    assert.dom('[data-test-approve-done-audience="userKey"]').exists();
    assert.dom('[data-test-approve-done-audience="apiKey"]').exists();
  });

  test('approved for the schedule only, a key is said to serve the card’s scheduled calls, not whoever opens it', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: { interactive: true } });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="automations"] input');

    assert
      .dom('[data-test-approve]')
      .includesText(
        'with a key you share with this workspace, for the card’s scheduled calls there.',
      );
    assert
      .dom('[data-test-key-audience="apiKey"] [data-test-key-audience-who]')
      .hasText('The card’s schedule in Team Workspace');
    assert
      .dom('[data-test-key-audience="apiKey"]')
      .includesText(
        'Opening the card doesn’t use it, and scheduled calls don’t count against the share’s limits.',
      );

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-approve-done-audience="apiKey"]')
      .hasText(
        'Only the card’s scheduled calls in Team Workspace send the key you share. Opening the card doesn’t use it.',
      );
  });

  test('approved for the schedule only, the user’s own key is said to serve only the card’s scheduled calls', async function (assert) {
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="automations"] input');
    assert
      .dom('[data-test-key-audience="userKey"]')
      .includesText('Boxel uses this key only for the card’s scheduled calls');

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-approve-done-audience="userKey"]')
      .hasText(
        'Only the card’s scheduled calls send your own key. Opening the card doesn’t use it.',
      );
  });

  test('two shares chosen for two slots are named as keys on the done page', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: { interactive: true } });
    let served = routes['POST _key-bindings/batch']!;
    serve({
      'POST _key-bindings/batch': async (request) => {
        let answer = await served(request);
        let attributes = (answer.body as any).data.attributes;
        let [, second] = attributes.groups[0].operations;
        second.slots = second.slots.map((s: any) => ({
          ...s,
          slot: 'apiKey:backup',
        }));
        attributes.shares = [
          attributes.shares[0],
          {
            ...attributes.shares[0],
            id: 'share-backup',
            label: 'Backup GitHub',
            covers: [],
          },
        ];
        return refilled(answer);
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    let nameOf = (selector: string) =>
      (find(selector)!.getAttribute('aria-labelledby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .join(' ');
    let groups = [
      ...document.querySelectorAll(
        '[data-test-approve-slot] [role="radiogroup"]',
      ),
    ].map((g) =>
      (g.getAttribute('aria-labelledby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent?.trim())
        .join(' '),
    );
    assert.deepEqual(
      groups,
      [
        'Shared key Everyone in Team Workspace',
        'Shared key: backup Everyone in Team Workspace',
      ],
      'each slot’s choice is named by its kind and whom it serves, so two shared slots are told apart',
    );
    assert.strictEqual(
      nameOf('[data-test-approve-slot="apiKey:backup"]'),
      'Shared key: backup Everyone in Team Workspace',
      'the section is named by its heading',
    );
    assert
      .dom('[data-test-approve-slot="apiKey"] h2')
      .exists('each section has a heading');
    await click(
      '[data-test-approve-slot="apiKey"] [data-test-pretui-choice-card]:has([data-test-approve-key="Team GitHub"]) input',
    );
    await click(
      '[data-test-approve-slot="apiKey:backup"] [data-test-pretui-choice-card]:has([data-test-approve-key="Backup GitHub"]) input',
    );

    await click('[data-test-approve-save]');
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-keys-done]')
      .includesText('with the keys you share as Team GitHub and Backup GitHub');
    assert
      .dom('[data-test-approve-done-audience="apiKey"]')
      .hasText(
        'Everyone who uses this card in Team Workspace makes the calls that send the keys you share, and they count against each share’s limits.',
      );
  });

  test('the done page says what was approved, even if a choice changes while the approval is being saved', async function (assert) {
    serveShareBatch({ opensToAnonymous: false, share: { interactive: true } });
    let served = routes['POST _key-bindings/batch']!;
    serve({
      'POST _key-bindings/batch': async (request) => {
        let answer = await served(request);
        let attributes = (answer.body as any).data.attributes;
        attributes.shares = [
          attributes.shares[0],
          { ...attributes.shares[0], id: 'share-other', label: 'Other GitHub' },
        ];
        return refilled(answer);
      },
    });
    let release!: () => void;
    let held = new Promise<void>((resolve) => (release = resolve));
    serve({
      'POST _key-bindings': async () => {
        await held;
        return json(201, { data: [], meta: { batchId: 'b' } });
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="Team GitHub"]) input',
    );

    let saving = click('[data-test-approve-save]');
    await waitUntil(() => approvals().length === 1);
    await click(
      '[data-test-pretui-choice-card]:has([data-test-approve-key="Other GitHub"]) input',
    );
    release();
    await saving;
    await waitFor('[data-test-keys-done]');
    assert
      .dom('[data-test-approve-done-shares]')
      .hasText(
        'Team GitHub',
        'the share that was approved, not the one chosen after',
      );
  });

  test('a key’s share is set up for a card from the key’s use page, opened for that share', async function (assert) {
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-gh',
              attributes: {
                name: 'GitHub token',
                kind: 'static',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants: [],
                usedWith: [],
                sharedInto: [
                  {
                    url: REALM,
                    name: 'Team Workspace',
                    shares: [
                      {
                        id: 'share-team',
                        label: 'Team GitHub',
                        state: 'active',
                        approvedCalls: 0,
                      },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      'GET _secure-window/realms': () => json(200, { data: [] }),
      'POST _secure-window/cards': () =>
        json(200, {
          data: [
            {
              type: 'secure-window-card',
              id: `${MODULE}#Inbox`,
              attributes: {
                module: MODULE,
                name: 'Inbox',
                displayName: 'PR Inbox',
              },
            },
          ],
        }),
    });
    visitShell(
      `keys/key-gh/use#${new URLSearchParams({ realm: REALM, share: 'share-team' })}`,
    );
    await render(<template><UseKeyPage @keyId='key-gh' /></template>);
    await waitFor('[data-test-use-key-card]');

    assert
      .dom('[data-test-use-key]')
      .includesText('the key you shared as “Team GitHub”');
    assert
      .dom('[data-test-use-key-audience][data-test-key-audience="apiKey"]')
      .includesText(
        'Everyone in Team Workspace',
        'the share serves everyone who uses the card in the workspace',
      );
    assert
      .dom('[data-test-use-key-audience] [data-test-key-mark]')
      .hasAttribute(
        'data-test-key-mark',
        'shared',
        'the share’s key is drawn as shared',
      );
    assert.dom('[data-test-key-audience="userKey"]').doesNotExist();
    assert
      .dom('[data-test-use-key-share-realm]')
      .includesText('Team Workspace', 'the workspace is the share’s');
    assert.dom('[data-test-use-key-realm]').doesNotExist('nothing to choose');
    assert.deepEqual(
      requests.find((r) => r.path === '_secure-window/cards')?.body.data
        .attributes,
      { realm: REALM, slot: 'apiKey', key: 'key-gh' },
      'the cards that send the workspace’s key, which the shared key can fill',
    );
    await click('[data-test-use-key-next]');
    let url = new URL(navigations[0]!.url!, window.location.href);
    assert.true(url.pathname.endsWith('/approve'));
    assert.deepEqual(
      Object.fromEntries(new URLSearchParams(url.hash.slice(1))),
      {
        module: MODULE,
        name: 'Inbox',
        realm: REALM,
        share: 'share-team',
        then: 'keys',
        back: `keys/key-gh/use#${new URLSearchParams({ realm: REALM, share: 'share-team' })}`,
      },
      'the approve page is opened for the card type, with the share, and its trail leads back here',
    );
  });

  test('the key’s use page opened for a share the key doesn’t have, or a suspended one, says so', async function (assert) {
    let state = 'active';
    serve({
      'GET _user-keys': () =>
        json(200, {
          data: [
            {
              type: 'user-key',
              id: 'key-gh',
              attributes: {
                name: 'GitHub token',
                kind: 'static',
                state: 'active',
                createdAt: '2026-10-01T12:00:00.000Z',
                updatedAt: '2026-10-01T12:00:00.000Z',
                grants: [],
                usedWith: [],
                sharedInto: [
                  {
                    url: REALM,
                    name: 'Team Workspace',
                    shares: [
                      {
                        id: 'share-team',
                        label: 'Team GitHub',
                        state,
                        approvedCalls: 0,
                      },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      'GET _secure-window/realms': () => json(200, { data: [] }),
    });
    visitShell(
      `keys/key-gh/use#${new URLSearchParams({ realm: REALM, share: 'share-gone' })}`,
    );
    await render(<template><UseKeyPage @keyId='key-gh' /></template>);
    await waitFor('[data-test-keys-load-failed]');
    assert
      .dom('[data-test-error-message]')
      .hasText('This key isn’t shared there. The share may have been removed.');
    assert.dom('[data-test-keys-retry]').doesNotExist();

    state = 'suspended';
    visitShell(
      `keys/key-gh/use#${new URLSearchParams({ realm: REALM, share: 'share-team' })}`,
    );
    await render(<template><UseKeyPage @keyId='key-gh' /></template>);
    await waitFor('[data-test-keys-load-failed]');
    assert
      .dom('[data-test-error-message]')
      .hasText('This shared key is suspended, so no card can use it.');
  });

  test('where the workspace lets people who aren’t signed in use a shared key, a share whose key allows them says so, with the key’s anonymous cap', async function (assert) {
    serveShareBatch({
      opensToAnonymous: true,
      share: {
        anonymous: true,
        anonymousDailyCap: 100,
        anonymousMonthlyCap: 1000,
      },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    assert
      .dom('[data-test-key-audience="apiKey"] [data-test-key-audience-who]')
      .hasText(
        'Anyone, signed in or not',
        'the slot says the share serves people who aren’t signed in too',
      );
    assert
      .dom('[data-test-key-audience="apiKey"]')
      .hasAttribute(
        'data-test-key-audience-tone',
        'warning',
        'a share that serves people who aren’t signed in is a warning section',
      );
    await click('[data-test-pretui-radio-option="automations"] input');
    assert
      .dom('[data-test-approve-anonymous-note]')
      .doesNotExist('an automation serves nobody who opens the card');
    assert
      .dom('[data-test-key-audience="apiKey"] [data-test-key-audience-who]')
      .hasText('The card’s schedule in Team Workspace');
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert
      .dom('[data-test-approve-anonymous-note]')
      .hasText(
        'Anyone can use it for requests to github.com (api.github.com/graphql/), including people who aren’t signed in.',
      );
    assert
      .dom('[data-test-approve-anonymous-note] strong')
      .hasText('including people who aren’t signed in');
    assert.dom('[data-test-approve-confirmation]').exists({ count: 2 });
    assert
      .dom('[data-test-approve-interactive]')
      .includesText(
        'Anyone on the internet who opens this card, including people who aren’t signed in, can make these calls with this key, up to 100 calls a day and 1000 a month all together.',
      );
    assert
      .dom('[data-test-approve-budget="Team GitHub"]')
      .doesNotIncludeText(
        'people who aren’t signed in',
        'the cap is the key’s, across every workspace, so the budget isn’t held to it',
      );
    await fillIn('[data-test-approve-budget="Team GitHub"] input', '50');
    assert
      .dom('[data-test-approve-save]')
      .isEnabled('a daily budget below the anonymous cap is sent');

    await click('[data-test-approve-tick="listTeamPRs"]');
    assert
      .dom('[data-test-approve-anonymous-note]')
      .doesNotExist(
        'the operation left ticked is one the policy keeps for signed-in people',
      );
    assert
      .dom('[data-test-key-audience="apiKey"] [data-test-key-audience-who]')
      .hasText('Everyone in Team Workspace');
    assert.dom('[data-test-approve-confirmation]').exists({ count: 1 });
    await click('[data-test-approve-tick="listTeamPRs"]');
    await fillIn('[data-test-approve-budget="Team GitHub"] input', '500');
    await click('[data-test-approve-save]');
    await settled();
    let [approval] = approvals();
    assert.true(approval.interactive);
    assert.strictEqual(
      approval.anonymous,
      undefined,
      'the approval itself never asks for anonymous use',
    );
    assert.deepEqual(approval.dailyBudgets, { 'share-team': 500 });
  });

  test('where the workspace lets people who aren’t signed in use a shared key, a share whose key allows signed-in people only says they’re asked to sign in', async function (assert) {
    serveShareBatch({ opensToAnonymous: true, share: {} });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert.dom('[data-test-approve-anonymous-note]').doesNotExist();
    assert
      .dom('[data-test-approve-signed-in-only-note]')
      .hasText(
        'This workspace lets people who aren’t signed in make these calls, but the key shared as Team GitHub allows signed-in people only, so they’re asked to sign in.',
      );
    assert.dom('[data-test-approve-confirmation]').exists({ count: 1 });
  });

  test('where the workspace lets nobody who isn’t signed in use a shared key, nothing is said of them', async function (assert) {
    serveShareBatch({
      opensToAnonymous: false,
      share: { anonymous: true, anonymousDailyCap: null },
    });
    visitShell(opened);
    await render(<template><ApprovePage /></template>);
    await waitFor('[data-test-approve-form]');
    await click('[data-test-pretui-radio-option="interactive"] input');
    assert.dom('[data-test-approve-anonymous-note]').doesNotExist();
    assert.dom('[data-test-approve-signed-in-only-note]').doesNotExist();
    assert.dom('[data-test-approve-confirmation]').exists({ count: 1 });
  });
});
