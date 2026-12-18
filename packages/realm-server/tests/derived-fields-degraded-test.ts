import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import { RuleRegistry } from '@cardstack/runtime-common/invalidation/registry';
import { setPauseHook } from '@cardstack/runtime-common/invalidation/jitter';
import {
  bounded,
  field,
  lookupFor,
  save,
  setupStack,
  type Stack,
  type World,
  withDerived,
  type DerivedDeclarations,
} from './helpers/derived-fields-stack.ts';

// A type whose definition cannot be learned is not a type without rules. The
// realm, worker, index writer and search are the real ones. The definition
// lookup is the stand-in, which can be told it has nothing for a type, as a
// lookup holding a failed render of the type's module has.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

function world(realmURL: string, hidden: string[], invalidated: string[]) {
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
  let ofList = { eq: { list: '$this.key' } };
  return {
    byName: {
      Item: define('Item', { list: string(), amount: number() }),
      List: define('List', { key: string(), items: number(), late: number() }, {
        items: { query: { type: 'Item', filter: ofList }, lag: 0 },
        // Refused: a lag has to be one of the kinds there are.
        late: { query: { type: 'Item', filter: ofList }, lag: 'whenever' },
      } as any),
    },
    fileSystem: {
      'List/a.json': card('List', { key: 'a' }),
      'List/b.json': card('List', { key: 'b' }),
      'Item/1.json': card('Item', { list: 'a', amount: 1 }),
      'Item/2.json': card('Item', { list: 'a', amount: 2 }),
      'Item/3.json': card('Item', { list: 'b', amount: 3 }),
    },
    hidden: () => hidden,
    invalidated,
  } satisfies World;
}

interface Kept {
  owner_url: string;
  value: unknown;
  pending: boolean;
}

async function kept(stack: Stack): Promise<Kept[]> {
  return (await stack.dbAdapter.execute(
    `SELECT owner_url, value, pending_since IS NOT NULL AS pending
       FROM invalidation_watches WHERE realm_url = $1 ORDER BY owner_url`,
    { bind: [stack.realmURL] },
  )) as unknown as Kept[];
}

// What each list's count is, worked out from the index rows alone.
async function oracle(stack: Stack): Promise<Record<string, number>> {
  let rows = (await stack.dbAdapter.execute(
    `SELECT l.url, COUNT(i.url)::int AS items
       FROM boxel_index l
       LEFT JOIN boxel_index i
         ON i.realm_url = l.realm_url AND i.type = 'instance'
        AND i.is_deleted IS NOT TRUE
        AND i.url LIKE $1 || 'Item/%'
        AND i.search_doc ->> 'list' = l.search_doc ->> 'key'
      WHERE l.realm_url = $1 AND l.type = 'instance'
        AND l.is_deleted IS NOT TRUE AND l.url LIKE $1 || 'List/%'
      GROUP BY l.url ORDER BY l.url`,
    { bind: [stack.realmURL] },
  )) as { url: string; items: number }[];
  return Object.fromEntries(rows.map((row) => [row.url, row.items]));
}

async function status(stack: Stack): Promise<Record<string, any>> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}_derived-field-status`, {
        headers: { Accept: SupportedMimeType.JSONAPI },
      }),
    ),
    'the status to answer',
  );
  return (await response!.json()).data.attributes;
}

async function until(
  what: string,
  check: () => Promise<boolean> | boolean,
  ms = 60_000,
): Promise<void> {
  let end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

module(basename(import.meta.filename), function (hooks) {
  let realmURL = 'http://127.0.0.1:4461/degraded/';
  let hidden: string[] = [];
  let invalidated: string[] = [];
  let stack = setupStack(
    hooks,
    realmURL,
    true,
    world(realmURL, hidden, invalidated),
  );
  let listType = `${realmURL}cards/List`;
  let values = async () =>
    Object.fromEntries((await kept(stack)).map((w) => [w.owner_url, w.value]));
  let settle = () =>
    bounded(stack.realm.derivedFieldsSettled(), 'derived fields to settle');

  hooks.before(async function () {
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
  });
  hooks.after(function () {
    hidden.length = 0;
  });

  test('with every type known the status is clean', async function (assert) {
    assert.deepEqual(await values(), await oracle(stack));
    let now = await status(stack);
    assert.false(now.degraded);
    assert.deepEqual(now.unresolved, []);
    assert.deepEqual(
      now.refused.map((r: any) => [r.field, r.code]),
      [['late', 'bad-lag']],
    );
  });

  test('a process that starts while the owner type cannot be looked up says so, keeps what is kept, and goes on looking', async function (assert) {
    let before = await kept(stack);
    assert.strictEqual(before.length, 2);

    // The lookup has nothing for the owner type, and the realm's refresher
    // starts again with nothing in memory, as after its process was stopped.
    hidden.push('List');
    stack.realm.stopDerivedFields();

    let now = await status(stack);
    assert.true(now.degraded, 'the status says the rules are not all known');
    assert.deepEqual(
      now.unresolved.map((u: any) => u.type),
      [listType],
    );
    assert.strictEqual(now.watches, 2, 'the kept values are still counted');

    // A save lands meanwhile. Nothing knows the rule it should move.
    await save(
      stack,
      'Item/3',
      { attributes: { list: 'a' } },
      { type: 'Item', waitForIndex: true },
    );
    await settle();
    assert.deepEqual(await kept(stack), before, 'nothing kept was dropped');
    assert.notDeepEqual(
      await values(),
      await oracle(stack),
      'and it is behind',
    );

    // It asks again, and before each look asks the lookup to drop what it
    // holds for the type's module.
    invalidated.length = 0;
    await until('two more looks', () => invalidated.length >= 2);
    assert.deepEqual([...new Set(invalidated)], [`${realmURL}cards`]);
    assert.true((await status(stack)).degraded, 'still not known');
    assert.deepEqual(await kept(stack), before);
  });

  test('when the type can be looked up again the write made meanwhile is caught up and the status is clean', async function (assert) {
    hidden.length = 0;
    await until('the rules to be found', async () => {
      return (await status(stack)).degraded === false;
    });
    await settle();
    await until('the values to catch up', async () => {
      await settle();
      return (await kept(stack)).every((w) => !w.pending);
    });
    let expected = await oracle(stack);
    assert.deepEqual(expected, {
      [`${realmURL}List/a.json`]: 3,
      [`${realmURL}List/b.json`]: 0,
    });
    assert.deepEqual(await values(), expected);
    let now = await status(stack);
    assert.false(now.degraded);
    assert.deepEqual(now.unresolved, []);
    assert.deepEqual(
      now.refused.map((r: any) => [r.field, r.code]),
      [['late', 'bad-lag']],
      'the refusal is shown again',
    );
  });

  test('a status that says the rules are all known again is answered only once the catch-up it calls for is counted as outstanding', async function (assert) {
    // Degraded again, with a write made meanwhile, as in the tests above.
    hidden.push('List');
    stack.realm.stopDerivedFields();
    assert.true((await status(stack)).degraded);
    await save(
      stack,
      'Item/3',
      { attributes: { list: 'b' } },
      { type: 'Item', waitForIndex: true },
    );
    await settle();
    assert.notDeepEqual(await values(), await oracle(stack), 'it is behind');

    // The look that finds the rules again is held once it has lowered them,
    // before it has taken up what they change. A status asked meanwhile
    // shares that look.
    let release: (() => void) | undefined;
    let reached = new Promise<void>((resolve) => {
      let undo = setPauseHook((point, info) => {
        if (point !== 'rules.lowered' || info.degraded) {
          return;
        }
        undo();
        resolve();
        return new Promise<void>((go) => (release = go));
      });
    });
    hidden.length = 0;
    await bounded(reached, 'the look that finds the rules again');
    let answered = false;
    let asked = status(stack).then((now) => {
      answered = true;
      return now;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.false(
      answered,
      'the status waits for the look it shares to finish taking it up',
    );
    release!();
    assert.false((await asked).degraded);
    // Whoever is told the rules are all known can wait for the catch-up.
    await settle();
    assert.deepEqual(
      await values(),
      await oracle(stack),
      'settled covers the catch-up',
    );
    assert.deepEqual(await oracle(stack), {
      [`${realmURL}List/a.json`]: 2,
      [`${realmURL}List/b.json`]: 1,
    });
  });

  test('a registry that knew the rules keeps them, and a refusal, while a type is missing', async function (assert) {
    let gone: string[] = [];
    let { byName } = world(realmURL, [], []);
    let lookup = lookupFor(realmURL, byName, undefined, () => gone);
    let recovered = 0;
    let registry = new RuleRegistry({
      realmURL,
      dbAdapter: stack.dbAdapter,
      lookupDefinition: (ref) => lookup.lookupDefinition(ref as any),
      generation: () => 0,
      onRecovered: () => recovered++,
    });
    try {
      let first = await registry.rules();
      assert.false(first.degraded);
      assert.deepEqual([...first.rules.keys()], [`${listType}.items`]);

      // The queried type goes missing: lowered alone, the rule would be
      // refused for naming a type nobody knows.
      gone.push('Item');
      registry.touch('modules');
      let second = await registry.rules();
      assert.true(second.degraded);
      assert.deepEqual([...second.rules.keys()], [`${listType}.items`]);
      assert.deepEqual(
        second.refused.map((r) => [r.field, r.code]),
        [['late', 'bad-lag']],
      );

      // The owner type goes missing too.
      gone.push('List');
      registry.touch('modules');
      let third = await registry.rules();
      assert.true(third.degraded);
      assert.deepEqual([...third.rules.keys()], [`${listType}.items`]);
      assert.deepEqual(
        third.refused.map((r) => [r.field, r.code]),
        [['late', 'bad-lag']],
      );
      assert.strictEqual(recovered, 0);

      gone.length = 0;
      await until('the registry to look again', () => recovered === 1);
      assert.false((await registry.rules()).degraded);
    } finally {
      registry.stop();
    }
  });

  test('a type from another realm that cards here are of is looked for again until it is found', async function (assert) {
    // Every card's row lists the base card type, from outside this realm,
    // as `realm.json` lists the base RealmConfig. A lookup of it that fails,
    // as one does while the base realm re-indexes, must not stay failed.
    let { byName } = world(realmURL, [], []);
    let lookup = lookupFor(realmURL, byName);
    let failing = true;
    let recovered = 0;
    let registry = new RuleRegistry({
      realmURL,
      dbAdapter: stack.dbAdapter,
      lookupDefinition: async (ref) => {
        if (failing && (ref as any).name === 'CardDef') {
          throw new Error('the base realm is being indexed');
        }
        return lookup.lookupDefinition(ref as any);
      },
      generation: () => 0,
      onRecovered: () => recovered++,
    });
    try {
      let first = await registry.rules();
      assert.true(first.degraded, 'a type missing from outside the realm');
      assert.deepEqual(
        first.unresolved?.map((u) => u.type.endsWith('card-api/CardDef')),
        [true],
      );
      assert.deepEqual([...first.rules.keys()], [`${listType}.items`]);

      failing = false;
      await until('the registry to look again', () => recovered === 1);
      let again = await registry.rules();
      assert.false(again.degraded);
      assert.deepEqual(again.unresolved, []);
    } finally {
      registry.stop();
    }
  });
});
