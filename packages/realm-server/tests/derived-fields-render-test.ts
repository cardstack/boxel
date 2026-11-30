import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import { setPauseHook } from '@cardstack/runtime-common/invalidation/jitter';
import {
  bounded,
  field,
  save,
  setupStack,
  type Stack,
  type World,
  withDerived,
  type DerivedDeclarations,
} from './helpers/derived-fields-stack.ts';

// A rendered owner shows the values its rules filled. The realm, worker,
// index writer and queue are the real ones. The prerenderer is the stand-in,
// which lists the document each visit was handed.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

function world(realmURL: string): World {
  let cards = `${realmURL}cards`;
  let define = (
    name: string,
    fields: Record<string, ReturnType<typeof field>>,
    derived?: DerivedDeclarations,
  ): Definition => {
    let names = Object.keys(fields);
    return withDerived(
      {
        type: 'card-def',
        codeRef: { module: rri(cards), name },
        displayName: name,
        fields: Object.fromEntries(names.map((n, i) => [n, `f${i}`])),
        fieldDefs: Object.fromEntries(
          names.map((n, i) => [`f${i}`, fields[n]]),
        ),
      },
      derived,
    );
  };
  let card = (name: string, attributes: Record<string, unknown>) => ({
    data: {
      type: 'card' as const,
      attributes,
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  });
  return {
    byName: {
      Item: define('Item', { list: string(), amount: number() }),
      List: define(
        'List',
        { key: string(), title: string(), items: number() },
        {
          items: {
            query: { type: 'Item', filter: { eq: { list: '$this.key' } } },
            lag: 0,
          },
        },
      ),
    },
    fileSystem: {
      'List/a.json': card('List', { key: 'a', title: 'A' }),
      'List/b.json': card('List', { key: 'b', title: 'B' }),
      'Item/1.json': card('Item', { list: 'a', amount: 1 }),
      'Item/2.json': card('Item', { list: 'a', amount: 2 }),
      'Item/3.json': card('Item', { list: 'b', amount: 3 }),
    },
  };
}

// Every render job of the realm has finished and every live row's HTML is
// as new as its row.
async function rendered(stack: Stack): Promise<void> {
  let end = Date.now() + 60_000;
  for (;;) {
    let [{ jobs }] = (await stack.dbAdapter.execute(
      `SELECT COUNT(*)::int AS jobs FROM jobs
        WHERE job_type = 'prerender_html' AND status = 'unfulfilled'`,
    )) as { jobs: number }[];
    let [{ stale }] = (await stack.dbAdapter.execute(
      `SELECT COUNT(*)::int AS stale
         FROM boxel_index i
         LEFT JOIN prerendered_html h
           ON h.url = i.url AND h.realm_url = i.realm_url AND h.type = i.type
        WHERE i.realm_url = $1 AND i.type = 'instance'
          AND i.is_deleted IS NOT TRUE
          AND (h.url IS NULL OR h.generation < i.generation)`,
      { bind: [stack.realmURL] },
    )) as { stale: number }[];
    if (jobs === 0 && stale === 0) {
      return;
    }
    if (Date.now() > end) {
      throw new Error(
        `timed out waiting for renders: ${jobs} job(s) waiting, ${stale} row(s) with old HTML`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

module(basename(import.meta.filename), function (hooks) {
  // The id of the newest job, and the render jobs after one that named a
  // card.
  let lastJob = async () =>
    (
      (await stack.dbAdapter.execute(
        `SELECT COALESCE(MAX(id), 0)::int AS id FROM jobs`,
      )) as { id: number }[]
    )[0].id;
  let renderJobsOf = async (after: number, id: string) =>
    (await stack.dbAdapter.execute(
      `SELECT id FROM jobs
        WHERE job_type = 'prerender_html' AND id > $1
          AND args->'changes' @> $2::jsonb`,
      { bind: [after, JSON.stringify([{ url: `${realmURL}${id}.json` }])] },
    )) as { id: number }[];
  let realmURL = 'http://127.0.0.1:4461/render/';
  let stack = setupStack(hooks, realmURL, true, world(realmURL));
  let seen: NonNullable<Stack['hold']['rendered']> = [];
  let of = (id: string, visitType?: string) =>
    seen.filter(
      (visit) =>
        visit.url === `${realmURL}${id}.json` &&
        (!visitType || visit.visitType === visitType),
    );
  let settle = async () => {
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
    await bounded(rendered(stack), 'the renders');
  };

  hooks.before(async function () {
    stack.hold.rendered = seen;
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
    await settle();
  });
  hooks.beforeEach(function () {
    seen.length = 0;
  });

  test('a value that changes is followed by one render of its owner, handed the new value', async function (assert) {
    await save(
      stack,
      'Item/3',
      { attributes: { list: 'a' } },
      { type: 'Item' },
    );
    await settle();

    let a = of('List/a', 'prerender-html');
    assert.strictEqual(a.length, 1, 'list a was rendered once');
    assert.deepEqual(a[0].attributes, { key: 'a', title: 'A', items: 3 });
    let b = of('List/b', 'prerender-html');
    assert.strictEqual(b.length, 1, 'and list b, which lost an item, once');
    assert.deepEqual(b[0].attributes, { key: 'b', title: 'B', items: 0 });
    assert.deepEqual(of('List/a', 'index'), [], 'no index pass visited it');

    // Nothing follows those renders: they changed no value.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await settle();
    assert.strictEqual(of('List/a').length, 1);
    assert.strictEqual(of('List/b').length, 1);
  });

  test('a save of the owner renders it with its filled value, and the stored file does not gain it', async function (assert) {
    await save(
      stack,
      'List/a',
      { attributes: { title: 'A again' } },
      { type: 'List', waitForIndex: true },
    );
    await settle();

    let visits = of('List/a');
    assert.ok(visits.length >= 2, 'its index visit and its HTML visit');
    for (let visit of visits) {
      assert.deepEqual(
        visit.attributes,
        { key: 'a', title: 'A again', items: 3 },
        `the ${visit.visitType} visit was handed the filled value`,
      );
    }
    let stored = JSON.parse(
      readFileSync(join(stack.realm.dir!, 'List', 'a.json'), 'utf8'),
    );
    assert.deepEqual(stored.data.attributes, { key: 'a', title: 'A again' });
  });

  // The owner's own write moves its value: its key now names another list.
  // The value is stored while the write's index pass has yet to commit, so
  // the HTML render the pass spawns is handed it, and nothing renders the
  // owner again for it.
  test("a value stored before its owner's own pass commits is in that pass's render, the only one", async function (assert) {
    let watched = async (id: string) =>
      (
        (await stack.dbAdapter.execute(
          `SELECT value FROM invalidation_watches
            WHERE owner_url = $1 AND field = 'items'`,
          { bind: [`${realmURL}${id}.json`] },
        )) as { value: unknown }[]
      )[0]?.value;
    let restore = setPauseHook(async (point, info) => {
      if (
        point === 'index.commit' &&
        info.urls?.some((url) => url.includes('/List/a'))
      ) {
        let end = Date.now() + 30_000;
        while ((await watched('List/a')) !== 0 && Date.now() < end) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    });
    let before = await lastJob();
    try {
      await save(
        stack,
        'List/a',
        { attributes: { key: 'b' } },
        { type: 'List' },
      );
      // The pass and its render finish inside the window that gathers
      // owners to render again, as they do on a running server; only then
      // is that window closed.
      await bounded(
        Promise.resolve(stack.realm.incrementalIndexing()),
        'the pass',
      );
      await bounded(rendered(stack), 'the pass render');
      await settle();
    } finally {
      restore();
    }
    assert.strictEqual(
      (await renderJobsOf(before, 'List/a')).length,
      1,
      "one render job named the list: its pass's",
    );
    assert.strictEqual(await watched('List/a'), 0, 'the list now counts b');
    let html = of('List/a', 'prerender-html');
    assert.strictEqual(html.length, 1, 'its HTML was rendered once');
    assert.deepEqual(
      html[0].attributes,
      { key: 'b', title: 'A again', items: 0 },
      'handed the value stored for it',
    );
  });

  // The other order: the owner's pass commits, and only then is the value
  // its write moved stored. The pass's render read the old value, so one more
  // render follows.
  test("a value stored after its owner's own pass committed is followed by one more render", async function (assert) {
    let release!: () => void;
    let released = new Promise<void>((resolve) => (release = resolve));
    let held = false;
    let restore = setPauseHook(async (point) => {
      if (point === 'refresh.store' && !held) {
        held = true;
        await released;
      }
    });
    try {
      await save(
        stack,
        'List/a',
        { attributes: { key: 'a' } },
        { type: 'List' },
      );
      await bounded(
        Promise.resolve(stack.realm.incrementalIndexing()),
        'the pass',
      );
      await bounded(rendered(stack), 'the pass render');
      release();
      await settle();
    } finally {
      release();
      restore();
    }
    let html = of('List/a', 'prerender-html');
    assert.strictEqual(html.length, 2, 'the pass render and one more');
    assert.deepEqual(
      html[html.length - 1].attributes,
      { key: 'a', title: 'A again', items: 3 },
      'the last render shows the value',
    );
  });

  test('a value that does not change renders nothing', async function (assert) {
    await save(
      stack,
      'Item/1',
      { attributes: { amount: 10 } },
      { type: 'Item' },
    );
    await settle();
    assert.deepEqual(of('List/a'), []);
    assert.deepEqual(of('List/b'), []);
  });
});
