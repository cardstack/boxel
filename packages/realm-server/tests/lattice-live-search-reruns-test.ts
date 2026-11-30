import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import { IndexQueryEngine } from '@cardstack/runtime-common/index-query-engine';
import type { Query } from '@cardstack/runtime-common/query';
import type {
  IncrementalIndexEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import {
  bounded,
  create,
  field,
  open,
  save,
  setupStack,
  type Stack,
  type World,
} from './helpers/lattice-stack.ts';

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
const CARDS = `${REALM_URL}cards`;
const TASKS = 300;

function world(): World {
  let task: Definition = {
    type: 'card-def',
    codeRef: { module: rri(CARDS), name: 'Task' },
    displayName: 'Task',
    fields: { title: 'f0', points: 'f1', done: 'f2', list: 'f3' },
    fieldDefs: {
      f0: field('@cardstack/base/string'),
      f1: field('@cardstack/base/number', { serializerName: 'number' } as any),
      f2: field('@cardstack/base/boolean'),
      f3: field('@cardstack/base/string'),
    },
  };
  let note: Definition = {
    type: 'card-def',
    codeRef: { module: rri(CARDS), name: 'Note' },
    displayName: 'Note',
    fields: { body: 'f0' },
    fieldDefs: { f0: field('@cardstack/base/string') },
  };
  let fileSystem: Record<string, unknown> = {};
  for (let n = 0; n < TASKS; n++) {
    fileSystem[`Task/${n}.json`] = taskDoc(n);
  }
  for (let n = 0; n < 20; n++) {
    fileSystem[`Note/${n}.json`] = {
      data: {
        type: 'card',
        attributes: { body: `note ${n}` },
        meta: { adoptsFrom: { module: rri('../cards'), name: 'Note' } },
      },
    };
  }
  return { byName: { Task: task, Note: note }, fileSystem };
}

function taskDoc(n: number) {
  return {
    data: {
      type: 'card' as const,
      attributes: {
        title: `Task ${n}`,
        points: (n * 37) % 101,
        done: n % 3 === 0,
        list: `list-${n % 10}`,
      },
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Task' } },
    },
  };
}

const on = { module: rri(CARDS), name: 'Task' };
const QUERIES: Record<string, Query> = {
  // The ten highest-scoring tasks: a dashboard many tabs show.
  hottest: {
    filter: { type: on },
    sort: [{ by: 'points', on, direction: 'desc' }],
    page: { size: 10 },
  },
  // One list's open tasks, as each list's page shows them.
  openInList3: {
    filter: {
      every: [
        { type: on },
        { on, eq: { list: 'list-3' } },
        { on, eq: { done: false } },
      ],
    },
    sort: [{ by: 'points', on, direction: 'desc' }],
    page: { size: 20 },
  },
  openInList7: {
    filter: {
      every: [
        { type: on },
        { on, eq: { list: 'list-7' } },
        { on, eq: { done: false } },
      ],
    },
    sort: [{ by: 'points', on, direction: 'desc' }],
    page: { size: 20 },
  },
  // Every done task: a long list, read whole.
  done: { filter: { on, eq: { done: true } } },
  notes: { filter: { type: { module: rri(CARDS), name: 'Note' } } },
};

// Which query each open tab holds.
const HOLDERS: string[] = [
  ...Array(6).fill('hottest'),
  ...Array(3).fill('openInList3'),
  ...Array(2).fill('openInList7'),
  ...Array(2).fill('done'),
  'notes',
];

// The anchors the host's gate reads off each query, in `internalKeyFor`
// spelling, as `invalidatedTypes` names them.
const ANCHORS: Record<string, string> = {
  hottest: `${CARDS}/Task`,
  openInList3: `${CARDS}/Task`,
  openInList7: `${CARDS}/Task`,
  done: `${CARDS}/Task`,
  notes: `${CARDS}/Note`,
};

// A stream of writes as a busy realm sees them: mostly edits to fields no
// open list reads, some to the score, some closing or reopening a task, a
// few new tasks, and a few notes.
interface Write {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  create?: true;
}

function writes(): Write[] {
  let out: Write[] = [];
  let next = TASKS;
  for (let i = 0; i < 80; i++) {
    let n = (i * 53) % TASKS;
    let kind = i % 10;
    if (kind < 5) {
      out.push({
        id: `Task/${n}`,
        type: 'Task',
        attributes: { title: `Task ${n}, renamed ${i}` },
      });
    } else if (kind < 7) {
      out.push({
        id: `Task/${n}`,
        type: 'Task',
        attributes: { points: (n * 37 + i * 11) % 101 },
      });
    } else if (kind < 9) {
      out.push({
        id: `Task/${n}`,
        type: 'Task',
        attributes: { done: i % 4 === 0 },
      });
    } else if (i % 20 === 9) {
      let id = next++;
      out.push({
        id: `Task/${id}`,
        type: 'Task',
        attributes: taskDoc(id).data.attributes,
        create: true,
      });
    } else {
      out.push({
        id: `Note/${n % 20}`,
        type: 'Note',
        attributes: { body: `note edited ${i}` },
      });
    }
  }
  return out;
}

function incremental(events: RealmEventContent[]) {
  return events.filter(
    (event): event is IncrementalIndexEventContent =>
      event.eventName === 'index' && event.indexType === 'incremental',
  );
}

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
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
  });
});
