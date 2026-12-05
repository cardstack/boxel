import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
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

// L0: how much of what a tab's live search re-runs today is wasted, and how
// often tabs hold the same query.
//
// The tabs are modelled, not run: each holder applies the rule the host's
// live search applies to a realm's index events (`LiveSearchTypeGate`: an
// incremental event re-runs the search when its `invalidatedTypes` names a
// type the query is anchored on), and a re-run is the realm's own search.
// The host's scheduler folds a burst of events into one search, so this
// counts at most one re-run per holder per write. That is the fewest searches
// today's rule can run, so the waste counted is a lower bound.

const REALM_URL = 'http://127.0.0.1:4462/live-search-reruns/';
const {
  world,
  queries: QUERIES,
  holders: HOLDERS,
  anchors: ANCHORS,
  writes,
} = workload(REALM_URL);

module(basename(import.meta.filename), function (hooks) {
  let stack: Stack = setupStack(hooks, REALM_URL, true, world());

  async function answer(query: Query): Promise<string> {
    let { cards, meta } = await new IndexQueryEngine(
      stack.dbAdapter,
      stack.definitionLookup,
      stack.virtualNetwork,
    ).searchCards(new URL(REALM_URL), query);
    return JSON.stringify({
      ids: cards.map((card) => card.id),
      total: meta.page.total,
    });
  }

  test('live-search re-runs on a busy realm: how many answer what they answered before, and how many holders share a query', async function (assert) {
    await open(stack);
    let last = HOLDERS.map(() => '');
    for (let [i, name] of HOLDERS.entries()) {
      last[i] = await answer(QUERIES[name]);
    }
    let reruns = 0;
    let equal = 0;
    let distinctReruns = 0;
    let distinctEqual = 0;
    let eventsSeen = 0;
    let passedGate = 0;
    let ungated = 0;
    let list = writes();
    for (let write of list) {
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
      let events = incremental(stack.events);
      eventsSeen += events.length;
      // Per holder: whether any of this write's events passes its gate.
      let woken = HOLDERS.map((name) =>
        events.some(
          (event) =>
            !Array.isArray(event.invalidatedTypes) ||
            event.invalidatedTypes.includes(ANCHORS[name]),
        ),
      );
      ungated += events.filter(
        (event) => !Array.isArray(event.invalidatedTypes),
      ).length;
      let answered = new Map<string, string>();
      for (let [i, name] of HOLDERS.entries()) {
        if (!woken[i]) {
          continue;
        }
        passedGate++;
        reruns++;
        let now = answered.get(name);
        if (now === undefined) {
          now = await answer(QUERIES[name]);
          answered.set(name, now);
          distinctReruns++;
          if (now === last[i]) {
            distinctEqual++;
          }
        }
        if (now === last[i]) {
          equal++;
        }
        last[i] = now;
      }
    }
    let distinct = new Set(HOLDERS).size;
    console.log(
      `# L0 live-search re-runs: ${TASKS} tasks, ${HOLDERS.length} holders of ${distinct} distinct queries, ${list.length} writes, ${eventsSeen} incremental events (${ungated} without types)`,
    );
    console.log(
      `# L0 re-runs today: ${reruns} (one per holder per write whose events pass its type gate); ${equal} returned the answer the holder already had (${Math.round((100 * equal) / Math.max(1, reruns))}%)`,
    );
    console.log(
      `# L0 one search per distinct query instead: ${distinctReruns} searches (${Math.round((100 * distinctReruns) / Math.max(1, reruns))}% of today's); ${distinctEqual} of them returned the last answer`,
    );
    assert.ok(reruns > 0, 'some writes woke holders');
    assert.strictEqual(passedGate, reruns);
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
  });
});
