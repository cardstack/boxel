import {
  click,
  find,
  findAll,
  settled,
  waitFor,
  waitUntil,
} from '@ember/test-helpers';

import { module, test } from 'qunit';

import { now } from '@cardstack/runtime-common';
import type { CodemodReport } from '@cardstack/runtime-common/codemod-notices';

import {
  realmConfigCardJSON,
  setupAcceptanceTestRealm,
  setupLocalIndexing,
  setupRealmCacheTeardown,
  SYSTEM_CARD_FIXTURE_CONTENTS,
  testRealmURL,
  visitOperatorMode,
  withCachedRealmSetup,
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

// With a comment for each leftover a person can fix, unless `rest` says
// otherwise.
function reportOf(rest: Partial<CodemodReport> = {}): CodemodReport {
  return {
    commentCount: [
      ...(rest.definitions ?? []).flatMap(({ left }) => left),
      ...(rest.outsideDefinitions ?? []),
    ].filter(({ needsPerson }) => needsPerson).length,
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
  let reads: number;
  let realSetInterval = window.setInterval;
  let realClearInterval = window.clearInterval;

  setupApplicationTest(hooks);
  setupLocalIndexing(hooks);
  setupRealmCacheTeardown(hooks);
  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: ME,
    activeRealms: [testRealmURL],
  });

  hooks.beforeEach(async function () {
    reads = 0;
    await withCachedRealmSetup(async () =>
      setupAcceptanceTestRealm({
        mockMatrixUtils,
        permissions: { [ME]: ['read', 'write', 'realm-owner'] },
        contents: {
          ...SYSTEM_CARD_FIXTURE_CONTENTS,
          'realm.json': realmConfigCardJSON({ name: 'Research Notes' }),
          'plant.gts': 'export const plant = 1;',
          'rates.gts': 'export const RATE = 1;',
        },
      }),
    );
    registerRealmServerRoute({
      path: ROUTE,
      handler: async (_req, url) => {
        reads++;
        return new Response(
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
        );
      },
    });
  });

  hooks.afterEach(function () {
    unregisterRealmServerRoute(ROUTE);
    window.setInterval = realSetInterval;
    window.clearInterval = realClearInterval;
    delete (document as any).visibilityState;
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

  // Runs the page's one-minute intervals, the section's among them, on demand.
  function captureMinutes(): { passMinute: () => void } {
    let ticks = new Map<number, () => void>();
    window.setInterval = ((tick: () => void, ms?: number) => {
      if (ms === 60_000) {
        let id = -1 - ticks.size;
        ticks.set(id, tick);
        return id;
      }
      return realSetInterval.call(window, tick, ms);
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => {
      if (id !== undefined && ticks.has(id)) {
        ticks.set(id, () => {});
      } else {
        realClearInterval.call(window, id);
      }
    }) as typeof window.clearInterval;
    return { passMinute: () => ticks.forEach((tick) => tick()) };
  }

  function showPage(visibilityState: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
    document.dispatchEvent(new Event('visibilitychange'));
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
      .dom('[data-test-codemod-note=reads-clock] [data-test-codemod-reference]')
      .containsText('Read about reads-clock');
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

  for (let [work, definition] of [
    ['a field to rewrite', plant({ converts: [converts('title')] })],
    ['only a place to comment on', plant({ left: [left('age')] })],
  ] as const) {
    test(`with no date yet and ${work}, the section says so`, async function (assert) {
      await visitConfig(reportOf({ definitions: [definition] }));

      assert
        .dom('[data-test-codemod-summary]')
        .containsText('hasn’t set a date for this workspace');
    });
  }

  test('a field is counted once, whatever the number of reasons and differences', async function (assert) {
    let waiting = {
      needsPerson: false,
      because: { module: null },
    };
    await visitConfig(
      reportOf({
        convertsAfter: new Date(now() + 5 * DAY).toISOString(),
        definitions: [
          plant({
            converts: [
              {
                ...converts('total'),
                differsWhenEmpty: [
                  { kind: 'number', message: 'One.', because: null },
                  { kind: 'comparison', message: 'Two.', because: null },
                ],
              },
            ],
            left: [
              left('soil', { ...waiting, code: 'helper-call' }),
              left('soil', { ...waiting, code: 'module-not-writable' }),
            ],
          }),
        ],
      }),
    );

    assert
      .dom('[data-test-codemod-verdict=warning]')
      .containsText('1 field changes for empty values');
    assert
      .dom('[data-test-codemod-waiting]')
      .containsText('1 place waiting on code elsewhere');
  });

  test('the verdict counts the comments in the code, not the rows', async function (assert) {
    let shared = { code: 'helper-call', because: { module: RATES } } as const;
    await visitConfig(
      reportOf({
        conversion: CONVERSION,
        commentCount: 2,
        definitions: [
          plant({
            left: [
              left('price', shared),
              left('total', shared),
              left('tax', shared),
              left('age'),
              left('age', { code: 'comparator' }),
            ],
          }),
        ],
      }),
    );

    assert
      .dom('[data-test-codemod-verdict=warning]')
      .containsText('2 places in the code need a change from you');
    assert.deepEqual(placesIn('[data-test-codemod-to-change]'), [
      'Plant.price',
      'Plant.total',
      'Plant.tax',
      'Plant.age',
      'Plant.age',
    ]);
  });

  test('when every field waits on code elsewhere, the section promises no comment', async function (assert) {
    await visitConfig(
      reportOf({
        convertsAfter: new Date(now() + 5 * DAY).toISOString(),
        definitions: [
          plant({
            left: [
              left('soil', {
                code: 'module-not-writable',
                because: { module: null },
                needsPerson: false,
              }),
            ],
          }),
        ],
      }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('until code elsewhere changes')
      .doesNotContainText('comment');
    assert.dom('[data-test-codemod-verdict=success]').exists();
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
      .containsText('Boxel has rewritten 1 field');
    assert
      .dom('[data-test-codemod-verdict=warning]')
      .containsText('1 place in the code needs a change from you');
    assert.deepEqual(placesIn('[data-test-codemod-to-change]'), ['Plant.age']);
    assert
      .dom('[data-test-codemod-to-change]')
      .containsText('A comment starting with @boxel-codemod');
    assert.deepEqual(placesIn('[data-test-codemod-rewritten]'), [
      'Plant.title',
    ]);
    assert.deepEqual(placesIn('[data-test-codemod-reverted]'), ['rates.gts']);
    assert
      .dom('[data-test-codemod-undo-command]')
      .containsText(`boxel realm revert aaaa1111 --realm ${testRealmURL}`);
  });

  test('after the conversion, with only files Boxel can’t read left, the section promises no comment', async function (assert) {
    await visitConfig(
      reportOf({
        conversion: CONVERSION,
        unread: [
          {
            module: `${testRealmURL}broken.gts`,
            why: 'parse-error',
            line: 3,
          },
        ],
      }),
    );

    assert.deepEqual(placesIn('[data-test-codemod-to-change]'), ['broken.gts']);
    assert
      .dom('[data-test-codemod-to-change]')
      .doesNotContainText('@boxel-codemod');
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

  test('after the conversion, a formula that can differ shows as information, not work', async function (assert) {
    await visitConfig(
      reportOf({
        conversion: {
          ...CONVERSION,
          fields: [
            {
              ...CONVERSION.fields[0],
              differsWhenEmpty: [
                { kind: 'text', message: 'Guard it.', because: null },
              ],
            },
          ],
        },
      }),
    );

    assert
      .dom('[data-test-codemod-verdict=info]')
      .containsText('Nothing left for you to do')
      .containsText('1 rewritten field can give a different value');
    assert.dom('[data-test-codemod-differences]').doesNotExist();
    assert
      .dom('[data-test-codemod-rewritten-differences]')
      .isVisible('it shows with every list closed');
    assert.deepEqual(placesIn('[data-test-codemod-rewritten-differences]'), [
      'Plant.title',
    ]);
  });

  test('once every file was put back, the section says the rewrite was undone', async function (assert) {
    await visitConfig(
      reportOf({
        conversion: { ...CONVERSION, revertTo: null, files: [], fields: [] },
        reverted: ['plant.gts'],
      }),
    );

    assert
      .dom('[data-test-codemod-summary]')
      .containsText('undid the rewrite')
      .doesNotContainText('has rewritten');
    assert.dom('[data-test-codemod-verdict=success]').exists();
    assert.dom('[data-test-codemod-rewritten]').doesNotExist();
    assert.dom('[data-test-codemod-undo]').doesNotExist();
    assert.deepEqual(placesIn('[data-test-codemod-reverted]'), ['plant.gts']);
  });

  test('an open section shows a conversion that lands', async function (assert) {
    let { passMinute } = captureMinutes();
    await visitConfig(
      reportOf({ definitions: [plant({ converts: [converts('title')] })] }),
    );
    assert.dom('[data-test-codemod-rewritten]').doesNotExist();

    answer = { status: 200, report: reportOf({ conversion: CONVERSION }) };
    passMinute();

    await waitFor('[data-test-codemod-rewritten]');
    assert.dom('[data-test-codemod-to-rewrite]').doesNotExist();
  });

  test('a hidden page reads nothing until it shows again', async function (assert) {
    let { passMinute } = captureMinutes();
    await visitConfig(
      reportOf({ definitions: [plant({ converts: [converts('title')] })] }),
    );
    let before = reads;
    answer = { status: 200, report: reportOf({ conversion: CONVERSION }) };

    showPage('hidden');
    passMinute();
    await settled();
    assert.strictEqual(reads, before);

    showPage('visible');
    await waitFor('[data-test-codemod-rewritten]');
    assert.strictEqual(reads, before + 1);
  });

  for (let [status, viewer, reading] of [
    [403, 'a viewer who does not administer the realm', 'stops'],
    [404, 'an administrator before the release', 'goes on'],
  ] as const) {
    test(`for ${viewer}, the reading ${reading}`, async function (assert) {
      let { passMinute } = captureMinutes();
      await visitConfig(undefined, { status });
      await waitUntil(() => reads > 0);
      await settled();
      let before = reads;

      passMinute();
      await settled();

      assert.strictEqual(reads, before + (status === 403 ? 0 : 1));
    });
  }

  test('a long list shows its first rows until its reader asks for all', async function (assert) {
    await visitConfig(
      reportOf({
        definitions: [
          plant({ left: Array.from({ length: 12 }, (_, i) => left(`f${i}`)) }),
        ],
      }),
    );
    assert.strictEqual(placesIn('[data-test-codemod-to-change]').length, 10);

    assert
      .dom('[data-test-codemod-show-all]')
      .containsText('Show all 12')
      .hasAria('expanded', 'false');
    let list = find('[data-test-codemod-show-all]')!.getAttribute(
      'aria-controls',
    );
    assert.strictEqual(
      findAll(`[id="${list}"] [data-test-codemod-place]`).length,
      10,
      'the button names the list it controls',
    );

    await click('[data-test-codemod-show-all]');

    assert.strictEqual(placesIn('[data-test-codemod-to-change]').length, 12);
    assert
      .dom('[data-test-codemod-show-all]')
      .containsText('Show fewer')
      .hasAria('expanded', 'true')
      .isFocused();

    await click('[data-test-codemod-show-all]');

    assert.strictEqual(placesIn('[data-test-codemod-to-change]').length, 10);
    assert.dom('[data-test-codemod-show-all]').isFocused();
  });

  test('a failed read keeps the report and offers another try', async function (assert) {
    let report = reportOf({
      definitions: [plant({ converts: [converts('title')] })],
    });
    let { passMinute } = captureMinutes();
    await visitConfig(report);
    answer = { status: 500 };
    passMinute();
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
