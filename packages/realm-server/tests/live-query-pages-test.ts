import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { SupportedMimeType } from '@cardstack/runtime-common';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { Query } from '@cardstack/runtime-common/query';
import {
  bounded,
  create,
  open,
  save,
  setupStack,
  type Stack,
} from './helpers/derived-fields-stack.ts';
import {
  incremental,
  TASKS,
  workload,
} from './helpers/live-search-workload.ts';

// L3: a holder of an accepted live query reads the page the query's watch
// keeps when the realm's index event names the query's stand-in record, and
// runs no search of its own. One search per distinct query per change.
//
// Run in the check mode: after every write, every holder also runs the
// search, and the page it holds must be what the search gives. A difference
// is logged and fails the test. The workload is L0's.

const REALM_URL = 'http://127.0.0.1:4466/live-query-pages/';
const { world, queries, holders, writes } = workload(REALM_URL);

interface Holder {
  name: string;
  id: string;
  hash?: string;
  page?: string;
}

module(basename(import.meta.filename), function (hooks) {
  let stack: Stack = setupStack(hooks, REALM_URL, true, world());

  async function searched(query: Query): Promise<string> {
    let { cards, meta } = await new IndexQueryEngine(
      stack.dbAdapter,
      stack.definitionLookup,
      stack.virtualNetwork,
    ).searchCards(new URL(REALM_URL), query);
    return JSON.stringify({
      ids: cards.map((card) => String(card.id)),
      total: meta.page.total,
    });
  }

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

  test('holders read the stored page when an index event names their query, and it is always the page the search gives', async function (assert) {
    await open(stack);
    let tabs: Holder[] = holders.map((name, n) => ({ name, id: `tab-${n}` }));
    for (let tab of tabs) {
      let answer = await ask({ query: queries[tab.name], holder: tab.id });
      assert.strictEqual(answer.refused, undefined, `${tab.name} is held`);
      tab.hash = answer.hash;
      tab.page = answer.page
        ? JSON.stringify(answer.page)
        : await searched(queries[tab.name]);
    }
    await open(stack);
    let refresher = stack.realm.derivedFields.refresher!;
    let searches = 0;
    refresher.onQuery = (ruleId) => {
      if (ruleId.includes('/_live-query/')) {
        searches++;
      }
    };
    let fetches = 0;
    let differences: string[] = [];
    let list = writes();
    try {
      for (let [i, write] of list.entries()) {
        stack.events.length = 0;
        if (write.create) {
          await create(stack, write.id, write.type, write.attributes);
        } else {
          await save(
            stack,
            write.id,
            { attributes: write.attributes },
            { type: write.type },
          );
        }
        await open(stack);
        let named = new Set(
          incremental(stack.events).flatMap((event) => event.invalidations),
        );
        for (let tab of tabs) {
          if (
            [...named].some((url) => url.endsWith(`/_live-query/${tab.hash}`))
          ) {
            fetches++;
            let answer = await ask({ hash: tab.hash, holder: tab.id });
            tab.page = JSON.stringify(answer.page);
          }
          // The check mode: the holder also runs the search.
          let now = await searched(queries[tab.name]);
          if (now !== tab.page) {
            differences.push(
              `write ${i} (${write.id} ${JSON.stringify(write.attributes)}): ${tab.name} holds ${tab.page}, the search gives ${now}`,
            );
          }
        }
      }
    } finally {
      refresher.onQuery = undefined;
    }
    for (let difference of differences) {
      console.log(`# L3 difference: ${difference}`);
    }
    console.log(
      `# L3 stored pages: ${TASKS} tasks, ${holders.length} holders of ${new Set(holders).size} queries, ${list.length} writes: ${searches} searches for held queries, ${fetches} page reads by holders, ${differences.length} differences from the search`,
    );
    assert.deepEqual(
      differences,
      [],
      'every holder holds what the search gives',
    );
    assert.true(
      searches <= list.length * new Set(holders).size,
      'at most one search per distinct query per write',
    );
  });
});
