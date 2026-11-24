import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { rri, type Definition } from '@cardstack/runtime-common';
import {
  bounded,
  field,
  save,
  setupStack,
  type Stack,
  type World,
  withDerived,
  type DerivedDeclarations,
} from './helpers/lattice-stack.ts';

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
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    await bounded(rendered(stack), 'the renders');
  };

  hooks.before(async function () {
    stack.hold.rendered = seen;
    await bounded(stack.realm.lattice.reconcile(), 'the first reconcile');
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
