import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import type { TransformRunner } from '@cardstack/runtime-common/invalidation/kernel';
import type {
  IncrementalIndexEventContent,
  RealmEventContent,
} from '@cardstack/base/matrix-event';
import {
  bounded,
  field,
  open,
  save,
  setupStack,
  shut,
  withDerived,
  type DerivedDeclarations,
  type Stack,
  type World,
} from './helpers/derived-fields-stack.ts';

// The realm events one save sends when the fields it wakes are one, two or
// three levels deep. A refresh runs level by level; what it announces is one
// event for the cards every level moved, not one a level.

const REALM_URL = 'http://127.0.0.1:4461/refresh-events/';

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

const sum: TransformRunner = (source, rows) => {
  if (source.startsWith('sum:')) {
    let name = source.slice(4);
    return rows.reduce((total, row) => total + (Number(row[name]) || 0), 0);
  }
  throw new Error(`no transform named ${source}`);
};

// Items sum into a first level, each first level into the second level its
// `up` names, and each second level into a third. A chain's depth is how far
// up its `up`s reach.
function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: DerivedDeclarations,
  ): Definition =>
    withDerived(
      {
        type: 'card-def',
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(
          Object.keys(fields).map((n, i) => [n, `f${i}`]),
        ),
        fieldDefs: Object.fromEntries(
          Object.keys(fields).map((n, i) => [`f${i}`, fields[n]]),
        ),
      },
      derived,
    );
  let summing = (type: string, select: string) => ({
    sum: {
      query: {
        type,
        filter: { eq: { up: '$this.key' } },
        select: [select],
      },
      transform: { $bxl: `sum:${select}` },
      lag: 0 as const,
    },
  });
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  let fileSystem: Record<string, unknown> = {};
  for (let depth of [1, 2, 3]) {
    fileSystem[`Item/d${depth}.json`] = card('Item', {
      up: `d${depth}-1`,
      n: 1,
    });
    for (let level = 1; level <= 3; level++) {
      fileSystem[`L${level}/d${depth}.json`] = card(`L${level}`, {
        key: `d${depth}-${level}`,
        up: level < depth ? `d${depth}-${level + 1}` : 'nowhere',
      });
    }
  }
  return {
    byName: {
      Item: define('Item', { up: string(), n: number() }),
      L1: define(
        'L1',
        { key: string(), up: string(), sum: number() },
        summing('Item', 'n'),
      ),
      L2: define(
        'L2',
        { key: string(), up: string(), sum: number() },
        summing('L1', 'sum'),
      ),
      L3: define(
        'L3',
        { key: string(), up: string(), sum: number() },
        summing('L2', 'sum'),
      ),
    },
    fileSystem,
    transforms: sum,
  };
}

function completions(events: RealmEventContent[]) {
  return events.filter(
    (event): event is IncrementalIndexEventContent =>
      event.eventName === 'index' &&
      event.indexType === 'incremental' &&
      !('realmWide' in event),
  );
}

function kinds(events: RealmEventContent[]): string[] {
  return events.map((event) =>
    event.eventName === 'index'
      ? `${event.indexType}${
          event.indexType === 'incremental' &&
          (event as { derivedStates?: unknown }).derivedStates
            ? ' (states)'
            : ''
        }`
      : event.eventName,
  );
}

module(basename(import.meta.filename), function (hooks) {
  let stack: Stack = setupStack(hooks, REALM_URL, true, world(REALM_URL));

  async function settle() {
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
  }

  for (let depth of [1, 2, 3]) {
    test(`a save that wakes fields ${depth} level(s) deep announces the refresh once, naming every card it moved`, async function (assert) {
      await settle();
      await open(stack);
      let n = 10 * depth;
      // The refresh, with the save's index pass held, so the pass's own
      // events do not stand in for the refresh's.
      shut(stack);
      stack.events.length = 0;
      // When each event was sent, for the gaps between them in the log.
      let at: number[] = [];
      let push = stack.events.push;
      stack.events.push = function (...items: RealmEventContent[]) {
        at.push(...items.map(() => performance.now()));
        return push.apply(this, items);
      };
      await save(
        stack,
        `Item/d${depth}`,
        { attributes: { n, up: `d${depth}-1` } },
        { type: 'Item' },
      );
      await settle();
      let atCommit = [...stack.events];
      await open(stack);
      await settle();
      let all = [...stack.events];
      stack.events.push = push;
      let gaps = at.slice(1).map((t, i) => Math.round(t - at[i]));
      console.log(
        `# DERIVED FIELDS events depth=${depth}: ${atCommit.length} before the pass [${kinds(
          atCommit,
        ).join(
          ', ',
        )}], ${all.length} with it [${kinds(all).join(', ')}], gaps ${gaps.join('/')} ms`,
      );

      let moved = Array.from(
        { length: depth },
        (_, i) => `${REALM_URL}L${i + 1}/d${depth}`,
      );
      let refreshEvents = completions(atCommit).filter((event) =>
        moved.some((url) => event.invalidations.includes(url)),
      );
      assert.strictEqual(
        refreshEvents.length,
        1,
        `one event names the refreshed cards (${refreshEvents.length})`,
      );
      assert.deepEqual(
        moved.filter((url) => refreshEvents[0]?.invalidations.includes(url)),
        moved,
        'it names the card of every level the refresh moved',
      );
    });
  }
});
