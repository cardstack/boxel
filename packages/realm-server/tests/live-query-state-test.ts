import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  rri,
  SupportedMimeType,
  type Definition,
} from '@cardstack/runtime-common';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { Query } from '@cardstack/runtime-common/query';
import type { IncrementalIndexEventContent } from '@cardstack/base/matrix-event';
import {
  bounded,
  field,
  open,
  save,
  setupStack,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// L4: a live result carries the derived annotation of its page, so a list
// can show "updating" while its page is due, and a holder that needs a
// settled answer can ask for one.

const REALM_URL = 'http://127.0.0.1:4467/live-query-state/';
const CARDS = `${REALM_URL}cards`;
const on = { module: rri(CARDS), name: 'Task' };

function world(): World {
  let task: Definition = {
    type: 'card-def',
    codeRef: { module: rri(CARDS), name: 'Task' },
    displayName: 'Task',
    fields: { title: 'f0', points: 'f1' },
    fieldDefs: {
      f0: field('@cardstack/base/string'),
      f1: field('@cardstack/base/number', { serializerName: 'number' } as any),
    },
  };
  let fileSystem: Record<string, unknown> = {};
  for (let n = 0; n < 10; n++) {
    fileSystem[`Task/${n}.json`] = {
      data: {
        type: 'card',
        attributes: { title: `Task ${n}`, points: n },
        meta: { adoptsFrom: { module: rri('../cards'), name: 'Task' } },
      },
    };
  }
  return { byName: { Task: task }, fileSystem };
}

// The three highest-scoring tasks. With no equality to key on, the rule is
// held to once a second on a type the realm counts as large.
const hottest: Query = {
  filter: { type: on },
  sort: [{ by: 'points', on, direction: 'desc' }],
  page: { size: 3 },
};

module(basename(import.meta.filename), function (hooks) {
  let stack: Stack = setupStack(hooks, REALM_URL, true, world());

  async function ask(body: Record<string, unknown>): Promise<any> {
    let response = await bounded(
      stack.realm.handle(
        new Request(`${REALM_URL}_live-query`, {
          method: 'QUERY',
          headers: {
            Accept: SupportedMimeType.JSON,
            'Content-Type': SupportedMimeType.JSON,
          },
          body: JSON.stringify(body),
        }),
      ),
      'the live query route to answer',
    );
    return await response!.json();
  }

  async function searched(): Promise<{ ids: string[]; total: number }> {
    let { cards, meta } = await new IndexQueryEngine(
      stack.dbAdapter,
      stack.definitionLookup,
      stack.virtualNetwork,
    ).searchCards(new URL(REALM_URL), hottest);
    return {
      ids: cards.map((card) => String(card.id)),
      total: meta.page.total,
    };
  }

  test('a held page says when it is due and how it lags, an event says so too, and a holder can ask for it settled', async function (assert) {
    await open(stack);
    let refresher = stack.realm.derivedFields.refresher!;
    let small = refresher.typeSizes.smallTypeRows;
    refresher.typeSizes.smallTypeRows = 5;
    try {
      let held = await ask({ query: hottest, holder: 'tab-a' });
      await open(stack);
      assert.strictEqual(held.refused, undefined, 'the query is held');
      // Held to its period, the page's first refresh waits for it too; a
      // settled read runs it now.
      let first = await ask({
        hash: held.hash,
        holder: 'tab-a',
        settled: true,
      });
      assert.deepEqual(first.page, await searched());
      assert.strictEqual(first.derived?.lag, '1s', 'held to once a second');
      assert.false(first.derived?.pending, 'not due');

      stack.events.length = 0;
      await save(
        stack,
        'Task/1',
        { attributes: { points: 100 } },
        { type: 'Task' },
      );
      // The write's matching, not its period: a period that has not passed
      // is not waited for.
      await bounded(
        stack.realm.derivedFieldsSettled(),
        'derived fields to settle',
      );
      let due = await ask({ hash: held.hash, holder: 'tab-a' });
      assert.true(due.derived?.pending, 'due while its period runs');
      assert.deepEqual(due.page, first.page, 'still the old page');
      let standIn = `${REALM_URL}_live-query/${held.hash}`;
      let told = stack.events.some(
        (event) =>
          event.eventName === 'index' &&
          (
            event as IncrementalIndexEventContent & {
              derivedStates?: Record<string, Record<string, any>>;
            }
          ).derivedStates?.[standIn]?.page?.pending === true,
      );
      assert.true(told, 'an index event told holders the page is due');

      let settled = await ask({
        hash: held.hash,
        holder: 'tab-a',
        settled: true,
      });
      assert.false(settled.derived?.pending, 'a settled answer is not due');
      assert.deepEqual(settled.page, await searched(), 'and is current');
      assert.strictEqual(settled.page.ids[0], `${REALM_URL}Task/1`);
    } finally {
      refresher.typeSizes.smallTypeRows = small;
      await open(stack);
    }
  });
});
