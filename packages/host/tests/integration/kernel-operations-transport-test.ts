import { waitUntil } from '@ember/test-helpers';

import { getService } from '@universal-ember/test-support';
import { module, test } from 'qunit';

import {
  isNotAvailableInWidget,
  type SearchEntries,
} from '@cardstack/runtime-common';
import type { Loader } from '@cardstack/runtime-common/loader';

import KernelOperationsTransport from '@cardstack/host/kernel/operations-transport';

import {
  setupCardLogs,
  setupIntegrationTestRealm,
  setupLocalIndexing,
  testRealmURL,
  testRRI,
} from '../helpers';
import { setupMockMatrix } from '../helpers/mock-matrix';
import { setupRenderingTest } from '../helpers/setup';

import type { CardDef } from '@cardstack/base/card-api';
import type * as OperationsModule from '@cardstack/base/operations';

// The kernel's operations transport, carrying a card's `operations(card)…`
// calls in place of the app's: a saved search runs, and an operation that
// writes is refused with `NotAvailableInWidget` before anything is sent.
const REPORT_MODULE = `
  import { contains, field, CardDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  import { operation } from "@cardstack/base/operations";

  export class Report extends CardDef {
    @field headline = contains(StringField);
    @field status = contains(StringField);

    @operation static escalate = {
      base: 'transform',
      set: { status: 'escalated' },
    };

    @operation static openReports = {
      base: 'query',
      query: { filter: { on: () => Report, eq: { status: 'open' } } },
    };
  }
`;

function reportFile(headline: string, status: string) {
  return {
    data: {
      type: 'card',
      attributes: { headline, status },
      meta: { adoptsFrom: { module: testRRI('report'), name: 'Report' } },
    },
  };
}

module('Integration | kernel operations transport', function (hooks) {
  let loader: Loader;
  let operations: (typeof OperationsModule)['operations'];
  let Report: typeof CardDef;

  setupRenderingTest(hooks);
  setupLocalIndexing(hooks);
  setupCardLogs(hooks, async () =>
    getService('loader-service').loader.import('@cardstack/base/card-api'),
  );

  let mockMatrixUtils = setupMockMatrix(hooks, {
    loggedInAs: '@testuser:localhost',
    activeRealms: [testRealmURL],
    autostart: true,
  });

  hooks.beforeEach(async function () {
    await setupIntegrationTestRealm({
      mockMatrixUtils,
      realmURL: testRealmURL,
      contents: {
        'report.gts': REPORT_MODULE,
        'reports/open.json': reportFile('Air quality', 'open'),
        'reports/closed.json': reportFile('Boiler noise', 'closed'),
      },
    });
    loader = getService('loader-service').loader;
    ({ operations } = await loader.import<typeof OperationsModule>(
      '@cardstack/base/operations',
    ));
    ({ Report } = await loader.import<{ Report: typeof CardDef }>(
      `${testRealmURL}report`,
    ));
    await getService('realm').login(testRealmURL);
    // The kernel's transport registers itself where a card looks for one
    // when it is constructed, in place of the app's.
    this.owner.register('service:kernel-operations', KernelOperationsTransport);
    this.owner.lookup('service:kernel-operations');
  });

  test('a saved search answers the cards its filter matches', async function (assert) {
    let reports = (
      operations(Report as never) as any
    ).openReports() as SearchEntries;
    await waitUntil(() => !reports.isLoading, { timeout: 10_000 });
    assert.deepEqual(
      reports.entries.map((entry) => entry.id),
      [`${testRealmURL}reports/open`],
    );
  });

  test('an operation that writes is refused without sending anything', async function (assert) {
    let sent: string[] = [];
    let unwatch = getService('network').watchFetches((url) => {
      if (url.includes('_operations')) {
        sent.push(url);
      }
    });
    let report = await getService('store').get(`${testRealmURL}reports/open`);
    try {
      await (operations(report as never) as any).escalate();
      assert.ok(false, 'escalate should have been refused');
    } catch (error) {
      assert.true(isNotAvailableInWidget(error), String(error));
      assert.strictEqual(
        (error as Error).message,
        `the escalate operation isn't available here: open this card in Boxel to use it`,
      );
    } finally {
      unwatch();
    }
    assert.deepEqual(sent, [], 'no request reached the realm');
    assert.strictEqual((report as any).status, 'open', 'the card is unchanged');
  });
});
