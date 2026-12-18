// Pretui — element ids stay unique when two copies of a component's module
// run in one document.
//
// `boxel test` runs two copies of Pret UI side by side: the tests import this
// package's source, while base's `@cardstack/pretui/` imports get the copy
// bundled into the CLI's host. An id counted at the top of a module starts
// over in each copy, so the first instance from each copy gets the same id.
// `guidFor` draws from Ember's counter, which every copy shares. Each test
// renders two instances from one fresh copy of the module and one from
// another, so it fails for an id a module counts for itself and for an id the
// instances of one copy share.
import { module, test } from 'qunit';
import { render, settled } from '@ember/test-helpers';
import { tracked } from '@glimmer/tracking';
import { setupCardTest } from '@cardstack/host/tests/helpers';
import type {
  StatementColumn,
  StatementRow,
} from './components/statement-table';
import type { DashboardPlacement } from './internal/structure-dashboard';

/** Load `path` twice as separate modules: the loader keys a module by its
 * URL, so each query string gets its own copy with its own module state. */
async function twoCopies<T>(path: string): Promise<[T, T]> {
  // @ts-expect-error TS1470: tsc checks realm modules as CommonJS, which has no import.meta
  let here: string = import.meta.url;
  let load = (copy: string) =>
    import(new URL(`${path}?copy=${copy}`, here).href) as Promise<T>;
  return [await load('a'), await load('b')];
}

const all = (sel: string) =>
  [...document.querySelectorAll(sel)] as HTMLElement[];

/** Each instance's ids are its own. `refs` holds one id reference per
 * instance, read the way ARIA reads `aria-controls`: a space-separated list.
 * No id appears twice, each names one element in the document, and that
 * element sits inside the instance that named it. */
function assertOwnIds(
  assert: Assert,
  refs: (string | null | undefined)[],
  instances: HTMLElement[],
) {
  assert.strictEqual(instances.length, 3, 'three instances rendered');
  let ids = refs.map((ref) => (ref ?? '').split(/\s+/).filter(Boolean));
  assert.ok(
    ids.length === 3 && ids.every((list) => list.length > 0),
    'every instance names an id',
  );
  let flat = ids.flat();
  assert.strictEqual(new Set(flat).size, flat.length, 'no id is named twice');
  ids.forEach((list, i) => {
    for (let id of list) {
      assert.strictEqual(
        document.querySelectorAll(`[id="${id}"]`).length,
        1,
        `${id} names one element`,
      );
      assert.ok(
        instances[i]!.contains(document.getElementById(id)),
        `${id} is inside its own instance`,
      );
    }
  });
}

const CUES = [{ start: 0, end: 2, text: 'Hello' }];
const COLS: StatementColumn[] = [
  { key: 'name', label: 'Account' },
  { key: 'amount', label: 'Amount', kind: 'amount' },
];
const ROWS: StatementRow[] = [
  {
    key: '4000',
    cells: { name: 'Sales', amount: 900 },
    children: [
      { key: 'jan', cells: { name: 'January', amount: 400 } },
      { key: 'feb', cells: { name: 'February', amount: 500 } },
    ],
  },
];
const EXPANDED = ['4000'];
const NODES = [
  { id: 'a', label: 'Origin' },
  { id: 'b', label: 'Port' },
];
const EDGES = [{ id: 'e', source: 'a', target: 'b' }];
const TILES = [{ id: 'a', title: 'Alpha' }];
class Store {
  @tracked layout: DashboardPlacement[] = [{ id: 'a', x: 0, y: 0, w: 4, h: 2 }];
}

module('Pretui | element ids across module copies', function (hooks) {
  setupCardTest(hooks);

  test('MediaPlayer: the transcript toggle controls its own list', async function (assert) {
    let [a, b] = await twoCopies<typeof import('./components/media-player')>(
      './components/media-player',
    );
    let A = a.MediaPlayer;
    let B = b.MediaPlayer;
    await render(
      <template>
        <A @src='/one.mp4' @transcript={{CUES}} />
        <A @src='/two.mp4' @transcript={{CUES}} />
        <B @src='/three.mp4' @transcript={{CUES}} />
      </template>,
    );
    assertOwnIds(
      assert,
      all('[data-test-pretui-media-transcript-toggle]').map((t) =>
        t.getAttribute('aria-controls'),
      ),
      all('[data-test-pretui-media-transcript]'),
    );
  });

  test('StatementTable: a disclosure controls its own rows', async function (assert) {
    let [a, b] = await twoCopies<typeof import('./components/statement-table')>(
      './components/statement-table',
    );
    let A = a.StatementTable;
    let B = b.StatementTable;
    let label = (row: StatementRow) => `Show ${row.cells['name']} by month`;
    await render(
      <template>
        <A
          @label='One'
          @columns={{COLS}}
          @rows={{ROWS}}
          @expandLabel={{label}}
          @defaultExpanded={{EXPANDED}}
        />
        <A
          @label='Two'
          @columns={{COLS}}
          @rows={{ROWS}}
          @expandLabel={{label}}
          @defaultExpanded={{EXPANDED}}
        />
        <B
          @label='Three'
          @columns={{COLS}}
          @rows={{ROWS}}
          @expandLabel={{label}}
          @defaultExpanded={{EXPANDED}}
        />
      </template>,
    );
    let refs = all('[data-test-pretui-statement-toggle]').map((t) =>
      t.getAttribute('aria-controls'),
    );
    assert.ok(
      refs.every((ref) => ref?.split(/\s+/).length === 2),
      'each disclosure controls both child rows',
    );
    assertOwnIds(assert, refs, all('[data-test-pretui-statement-table]'));
  });

  test('GraphOutline: each region has its own id', async function (assert) {
    let [a, b] = await twoCopies<typeof import('./components/graph-outline')>(
      './components/graph-outline',
    );
    let A = a.GraphOutline;
    let B = b.GraphOutline;
    await render(
      <template>
        <A @nodes={{NODES}} @edges={{EDGES}} @label='One' />
        <A @nodes={{NODES}} @edges={{EDGES}} @label='Two' />
        <B @nodes={{NODES}} @edges={{EDGES}} @label='Three' />
      </template>,
    );
    let regions = all('[data-test-pretui-graph-outline]');
    assertOwnIds(
      assert,
      regions.map((r) => r.id),
      regions,
    );
  });

  test('EmojiPicker: each search field has its own id and label', async function (assert) {
    let [a, b] = await twoCopies<typeof import('./components/emoji-picker')>(
      './components/emoji-picker',
    );
    let A = a.EmojiPicker;
    let B = b.EmojiPicker;
    await render(
      <template>
        <A @emojiVersion={{15.1}} />
        <A @emojiVersion={{15.1}} />
        <B @emojiVersion={{15.1}} />
      </template>,
    );
    await settled();
    let pickers = all('[data-test-pretui-emoji-picker]');
    let ids = pickers.map(
      (p) => p.querySelector('[data-test-pretui-emoji-search]')?.id,
    );
    assertOwnIds(assert, ids, pickers);
    pickers.forEach((p, i) => {
      assert.ok(
        p.querySelector(`label[for="${ids[i]}"]`),
        `picker ${i + 1} labels its own search field`,
      );
    });
  });

  test('DashboardGrid: drag handles describe themselves with their own hint', async function (assert) {
    let [a, b] = await twoCopies<typeof import('./components/dashboard-grid')>(
      './components/dashboard-grid',
    );
    let A = a.DashboardGrid;
    let B = b.DashboardGrid;
    let first = new Store();
    let second = new Store();
    let third = new Store();
    await render(
      <template>
        <A
          @items={{TILES}}
          @layout={{first.layout}}
          @columns={{12}}
          @cellHeight={{60}}
          @label='One'
        >
          <:title as |tile|>{{tile.title}}</:title>
          <:item as |tile|>{{tile.id}}</:item>
        </A>
        <A
          @items={{TILES}}
          @layout={{second.layout}}
          @columns={{12}}
          @cellHeight={{60}}
          @label='Two'
        >
          <:title as |tile|>{{tile.title}}</:title>
          <:item as |tile|>{{tile.id}}</:item>
        </A>
        <B
          @items={{TILES}}
          @layout={{third.layout}}
          @columns={{12}}
          @cellHeight={{60}}
          @label='Three'
        >
          <:title as |tile|>{{tile.title}}</:title>
          <:item as |tile|>{{tile.id}}</:item>
        </B>
      </template>,
    );
    await settled();
    let grids = all('[data-test-pretui-dashboard]');
    assertOwnIds(
      assert,
      grids.map((g) =>
        g
          .querySelector('[data-test-pretui-dashboard-handle]')
          ?.getAttribute('aria-describedby'),
      ),
      grids,
    );
  });
});
