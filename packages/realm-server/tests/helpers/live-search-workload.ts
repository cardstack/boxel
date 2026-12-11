import { rri, type Definition } from '@cardstack/runtime-common';
import type { Query } from '@cardstack/runtime-common/query';
import type {
  IncrementalIndexEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import { field, type World } from './derived-fields-stack.ts';

// A busy realm for the live-query measurements and checks: tasks in lists,
// some notes, the live searches a set of open tabs holds, and a stream of
// writes.

export const TASKS = 300;

export function workload(realmURL: string) {
  const CARDS = `${realmURL}cards`;
  function world(): World {
    let task: Definition = {
      type: 'card-def',
      codeRef: { module: rri(CARDS), name: 'Task' },
      displayName: 'Task',
      fields: { title: 'f0', points: 'f1', done: 'f2', list: 'f3' },
      fieldDefs: {
        f0: field('@cardstack/base/string'),
        f1: field('@cardstack/base/number', {
          serializerName: 'number',
        } as any),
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

  return {
    world,
    queries: QUERIES,
    holders: HOLDERS,
    anchors: ANCHORS,
    writes,
  };
}

export interface Write {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  create?: true;
}

export function incremental(events: RealmEventContent[]) {
  return events.filter(
    (event): event is IncrementalIndexEventContent =>
      event.eventName === 'index' && event.indexType === 'incremental',
  );
}
