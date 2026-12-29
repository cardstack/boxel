import { click, find, findAll, waitFor, waitUntil } from '@ember/test-helpers';

import { module, test } from 'qunit';

import { now, testRealmInfo } from '@cardstack/runtime-common';
import type { CodemodReport } from '@cardstack/runtime-common/codemod-notices';
import { APP_BOXEL_REALM_EVENT_TYPE } from '@cardstack/runtime-common/matrix-constants';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import {
  registerRealmServerRoute,
  unregisterRealmServerRoute,
} from '../helpers/realm-server-mock/routes';
import { setupApplicationTest } from '../helpers/setup';

const ME = '@testuser:localhost';
const ROUTE = '/_codemod-report';
const PLANT = `${testRealmURL}plant.gts`;
const RATES = `${testRealmURL}rates.gts`;
const DAY = 24 * 60 * 60 * 1000;
const REFERENCE =
  'https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#js-compute';

type Definition = CodemodReport['definitions'][number];
type Leftover = Definition['left'][number];

function converts(field: string): Definition['converts'][number] {
  return { field, inlined: [], differsWhenEmpty: [] };
}

function left(field: string, rest: Partial<Leftover> = {}): Leftover {
  return {
    field,
    code: 'reads-clock',
    message:
      'This code reads the current time. Call ``bxl(jq`.due`)`` or `now`.',
    link: REFERENCE,
    because: null,
    needsPerson: true,
    ...rest,
  };
}

function plant(rest: Partial<Definition>): Definition {
  return {
    module: PLANT,
    definition: 'Plant',
    converts: [],
    left: [],
    ...rest,
  };
}

function reportOf(rest: Partial<CodemodReport> = {}): CodemodReport {
  return {
    releasedAt: '2027-01-01T00:00:00.000Z',
    reportedAt: '2027-01-02T00:00:00.000Z',
    convertsAfter: null,
    conversion: null,
    reverted: [],
    definitions: [],
    stopsWorking: [],
    outsideDefinitions: [],
    unread: [],
    unreadImports: [],
    convertFirst: [],
    ...rest,
  };
}

const CONVERSION: NonNullable<CodemodReport['conversion']> = {
  at: '2027-01-15T12:00:00.000Z',
  revision: 'bbbb2222',
  revertTo: 'aaaa1111',
  files: ['plant.gts'],
  fields: [
    {
      module: PLANT,
      definition: 'Plant',
      field: 'title',
      differsWhenEmpty: [],
    },
  ],
};

module('Acceptance | realm config | Computed fields', function (hooks) {
  let answer: { status: number; report?: CodemodReport };

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: ME,
    activeRealms: [testRealmURL],
  });

  hooks.beforeEach(async function () {
    await setupAcceptanceTestRealm({
      mockMatrixUtils,
      permissions: { [ME]: ['read', 'write', 'realm-owner'] },
      contents: {
        ...SYSTEM_CARD_FIXTURE_CONTENTS,
        'realm.json': realmConfigCardJSON({ name: 'Research Notes' }),
        'plant.gts': 'export const plant = 1;',
        'rates.gts': 'export const RATE = 1;',
      },
    });
    registerRealmServerRoute({
      path: ROUTE,
      handler: async (_req, url) =>
        new Response(
          JSON.stringify(
            answer.report
              ? {
                  data: {
                    type: 'codemod-report',
                    id: url.searchParams.get('realm'),
                    attributes: answer.report,
                  },
                }
              : { errors: [] },
          ),
          { status: answer.status },
        ),
    });
  });

  hooks.afterEach(function () {
    unregisterRealmServerRoute(ROUTE);
  });

  async function visitConfig(
    report?: CodemodReport,
    { status = 200, format = 'isolated' as 'isolated' | 'edit' } = {},
  ) {
    answer = { status, report };
    await visitOperatorMode({
      stacks: [[{ id: `${testRealmURL}realm`, format }]],
    });
    await waitFor(`[data-test-realm-config-${format}]`);
  }

  function sendIndexEvent() {
    mockMatrixUtils.simulateRemoteMessage(
      mockMatrixUtils.getRoomIdForRealmAndUser(testRealmURL, ME),
      testRealmInfo.realmUserId!,
      {
        eventName: 'index',
        indexType: 'incremental',
        invalidations: [],
        realmURL: testRealmURL,
      },
      { type: APP_BOXEL_REALM_EVENT_TYPE },
    );
  }

  function placesIn(part: string) {
    return findAll(`${part} [data-test-codemod-place]`).map((el) =>
      el.getAttribute('data-test-codemod-place'),
    );
  }

  test('before the conversion, with nothing for the owner to do', async function (assert) {
    await visitConfig(
      reportOf({
        convertsAfter: new Date(now() + 5 * DAY).toISOString(),
        definitions: [
          plant({
            converts: [
              converts('title'),
              {
                ...converts('price'),
                inlined: [{ module: RATES, name: 'RATE' }],
              },
            ],
          }),
        ],
      }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('On or after')
      .containsText('Boxel will rewrite 2 fields');
    assert
      .dom('[data-test-codemod-verdict=success]')
      .containsText('Nothing for you to do');
    assert.dom('[data-test-codemod-to-change]').doesNotExist();
    assert.dom('[data-test-codemod-undo]').doesNotExist();

    await click(
      '[data-test-codemod-to-rewrite] [data-test-pretui-collapsible-trigger]',
    );
    assert.deepEqual(placesIn('[data-test-codemod-to-rewrite]'), [
      'Plant.title',
      'Plant.price',
    ]);
    assert
      .dom('[data-test-codemod-place="Plant.price"]')
      .containsText('RATE from rates.gts');
  });

  test('before the conversion, each place the owner has to change says why, links to the reference and opens the file', async function (assert) {
    await visitConfig(
      reportOf({
        convertsAfter: new Date(now() - DAY).toISOString(),
        definitions: [
          plant({
            converts: [
              {
                ...converts('total'),
                differsWhenEmpty: [
                  { kind: 'number', message: 'Write `?? 0`.', because: null },
                ],
              },
            ],
            left: [
              left('age'),
              left('height', { because: { module: RATES } }),
              left('soil', {
                code: 'helper-call',
                message: 'Needs a helper.',
                because: { module: null },
                needsPerson: false,
              }),
            ],
          }),
        ],
        stopsWorking: [
          {
            module: PLANT,
            definition: 'Plant',
            because: [{ module: PLANT }, { module: null }],
          },
        ],
        unread: [
          {
            module: `${testRealmURL}broken.gts`,
            why: 'parse-error',
            line: 3,
          },
          { module: `${testRealmURL}gone.gts`, why: 'missing' },
        ],
      }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('Boxel will soon rewrite 1 field');
    assert
      .dom('[data-test-codemod-verdict=warning]')
      .containsText('4 places in the code need a change from you');
    assert.deepEqual(placesIn('[data-test-codemod-note=reads-clock]'), [
      'Plant.age',
      'Plant.height',
    ]);
    assert.deepEqual(
      findAll(
        '[data-test-codemod-note=reads-clock] [data-test-pretui-code]',
      ).map((el) => el.textContent),
      ['bxl(jq`.due`)', 'now'],
    );
    assert
      .dom('[data-test-codemod-note=reads-clock] [data-test-codemod-reference]')
      .hasAttribute('href', REFERENCE);
    assert
      .dom('[data-test-codemod-place="broken.gts"]')
      .containsText('Syntax error on line 3');
    assert
      .dom('[data-test-codemod-place="gone.gts"] [data-test-codemod-open]')
      .doesNotExist();
    assert
      .dom('[data-test-codemod-stops] [data-test-codemod-place=Plant]')
      .containsText('Change plant.gts, a file in a workspace you can’t read');
    assert.deepEqual(placesIn('[data-test-codemod-differences]'), [
      'Plant.total',
    ]);
    assert.deepEqual(placesIn('[data-test-codemod-waiting]'), ['Plant.soil']);

    await click(
      '[data-test-codemod-place="Plant.height"] [data-test-codemod-open="rates.gts"]',
    );
    await waitFor('[data-test-submode-switcher=code]');
    assert.dom('[data-test-card-url-bar-input]').hasValue(RATES);
  });

  test('a report with no date yet says so', async function (assert) {
    await visitConfig(
      reportOf({ definitions: [plant({ converts: [converts('title')] })] }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('hasn’t set a date for this workspace');
  });

  test('after the conversion, the section says what changed, what is left and how to undo', async function (assert) {
    await visitConfig(
      reportOf({
        conversion: CONVERSION,
        reverted: ['rates.gts'],
        definitions: [plant({ left: [left('age')] })],
      }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('Boxel rewrote 1 field');
    assert
      .dom('[data-test-codemod-verdict=warning]')
      .containsText('1 place in the code needs a change from you');
    assert.deepEqual(placesIn('[data-test-codemod-to-change]'), ['Plant.age']);
    assert.deepEqual(placesIn('[data-test-codemod-rewritten]'), [
      'Plant.title',
    ]);
    assert.deepEqual(placesIn('[data-test-codemod-reverted]'), ['rates.gts']);
    assert
      .dom('[data-test-codemod-undo-command]')
      .containsText(`boxel realm revert aaaa1111 --realm ${testRealmURL}`);
  });

  test('after the conversion, with nothing left', async function (assert) {
    await visitConfig(
      reportOf({ conversion: { ...CONVERSION, revertTo: null } }),
      { format: 'edit' },
    );

    assert
      .dom(
        '[data-test-field="computed-fields"] [data-test-codemod-verdict=success]',
      )
      .containsText('Nothing left for you to do');
    assert.dom('[data-test-codemod-to-change]').doesNotExist();
    assert.dom('[data-test-codemod-undo-command]').doesNotExist();
    assert.dom('[data-test-codemod-undo]').containsText('no revision');
  });

  test('a long list shows its first rows until its reader asks for all', async function (assert) {
    await visitConfig(
      reportOf({
        definitions: [
          plant({ left: Array.from({ length: 12 }, (_, i) => left(`f${i}`)) }),
        ],
      }),
    );
    assert.strictEqual(placesIn('[data-test-codemod-to-change]').length, 10);

    await click('[data-test-codemod-show-all]');

    assert.strictEqual(placesIn('[data-test-codemod-to-change]').length, 12);
    assert.dom('[data-test-codemod-show-all]').doesNotExist();
  });

  test('a failed read keeps the report and offers another try', async function (assert) {
    let report = reportOf({
      definitions: [plant({ converts: [converts('title')] })],
    });
    await visitConfig(report);
    answer = { status: 500 };
    sendIndexEvent();
    await waitFor('[data-test-codemod-error]');
    assert.dom('[data-test-codemod-to-rewrite]').exists();

    answer = { status: 200, report: reportOf({ conversion: CONVERSION }) };
    await click('[data-test-codemod-retry]');

    assert.dom('[data-test-codemod-error]').doesNotExist();
    assert.dom('[data-test-codemod-rewritten]').exists();
  });

  for (let [viewer, status] of [
    ['a viewer who does not administer the realm', 403],
    ['the owner of a realm with no released report', 404],
    ['a viewer whose first read fails', 500],
  ] as const) {
    test(`${viewer} sees no section`, async function (assert) {
      await visitConfig(undefined, { status });

      await waitUntil(() => find('[data-test-realm-computed-fields]'));
      assert.dom('[data-test-realm-computed-fields] *').doesNotExist();
      assert.dom('[data-test-realm-computed-fields]').isNotVisible();
    });
  }
});
