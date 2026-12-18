import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SupportedMimeType,
  rri,
  type Definition,
} from '@cardstack/runtime-common';
import {
  installTransformPool,
  removeTransformPool,
} from '../derived-fields/transform-pool.ts';
import {
  bounded,
  field,
  row,
  save,
  setupStack,
  type DerivedDeclarations,
  type Stack,
  type World,
  withDerived,
  bxl,
} from './helpers/derived-fields-stack.ts';

// A rule edited in code: the realm's module is written with a changed
// declaration, as an editor saves it, and the index pass of that write is
// what tells the realm. The definitions the module gives are the stand-in
// lookup's, changed before each write; the realm, its index passes, the
// refresher and the transform pool are the real ones.

const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

function world(): World {
  return {
    byName: {},
    fileSystem: {
      'List/a.json': card('List', { key: 'a', summary: 's' }),
      'List/b.json': card('List', { key: 'b', summary: 's' }),
      'Summary/s.json': card('Summary', { key: 's' }),
      'Item/a1.json': card('Item', { list: 'a', amount: 10 }),
      'Item/a2.json': card('Item', { list: 'a', amount: 20 }),
      'Item/b1.json': card('Item', { list: 'b', amount: 7 }),
    },
  };
  function card(name: string, attributes: Record<string, unknown>) {
    return {
      data: {
        type: 'card' as const,
        attributes,
        meta: { adoptsFrom: { module: rri('../cards'), name } },
      },
    };
  }
}

// The module's definitions for one version of its source.
function definitionsOf(
  realmURL: string,
  list: {
    total?: string;
    totalType?: () => ReturnType<typeof field>;
    countLag?: number | 'read';
    biggest?: boolean;
  } = {},
): Record<string, Definition> {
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
  let ofList = { eq: { list: '$this.key' } };
  return {
    Item: define('Item', { list: string(), amount: number() }),
    List: define(
      'List',
      {
        key: string(),
        summary: string(),
        total: (list.totalType ?? number)(),
        count: number(),
        biggest: number(),
      },
      {
        total: {
          query: { type: 'Item', filter: ofList, select: ['amount'] },
          transform: { $bxl: list.total ?? 'map(.amount) | add' },
          lag: 0,
        },
        count: {
          query: { type: 'Item', filter: ofList },
          lag: list.countLag ?? 0,
        },
        ...(list.biggest
          ? {
              biggest: {
                query: { type: 'Item', filter: ofList, select: ['amount'] },
                transform: bxl`map(.amount) | max`,
                lag: 0,
              },
            }
          : {}),
      },
    ),
    // Reads every list's total, so it follows an edit of that rule.
    Summary: define(
      'Summary',
      { key: string(), grand: number() },
      {
        grand: {
          query: {
            type: 'List',
            filter: { eq: { summary: '$this.key' } },
            select: ['total'],
          },
          transform: bxl`map(.total) | add`,
          lag: 0,
        },
      },
    ),
  };
}

interface Watch {
  value: unknown;
  pending: boolean;
  fingerprint: string;
  ran: number | null;
}

async function watch(
  stack: Stack,
  id: string,
  name: string,
): Promise<Watch | undefined> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, pending_since IS NOT NULL AS pending, fingerprint,
            (EXTRACT(EPOCH FROM last_run_at) * 1000)::float8 AS ran
       FROM invalidation_watches
      WHERE realm_url = $1 AND owner_url = $2 AND field = $3`,
    { bind: [stack.realmURL, `${stack.realmURL}${id}.json`, name] },
  )) as unknown as Watch[];
  return found;
}

module(basename(import.meta.filename), function (hooks) {
  hooks.before(function () {
    installTransformPool();
  });
  let realmURL = 'http://127.0.0.1:4462/rule-edit/';
  let shared = world();
  Object.assign(shared.byName, definitionsOf(realmURL));
  let stack = setupStack(hooks, realmURL, true, shared);
  hooks.before(async function () {
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
  });
  hooks.after(async function () {
    await removeTransformPool();
  });

  let edits = 0;
  // Saves the module as an editor would, with these definitions, and waits
  // for its index pass and what the refresher does after it.
  async function writeModule(next: Record<string, Definition>) {
    Object.assign(shared.byName, next);
    let source =
      `// edit ${++edits}\n` +
      Object.keys(shared.byName)
        .map((name) => `export class ${name} {}`)
        .join('\n');
    let response = await bounded(
      stack.realm.handle(
        new Request(`${realmURL}cards.gts`, {
          method: 'POST',
          headers: { Accept: SupportedMimeType.CardSource },
          body: source,
        }),
      ),
      'the module write to answer',
    );
    if (!response || response.status >= 300) {
      throw new Error(`module write answered ${response?.status}`);
    }
    await response.text();
    await settle();
  }
  let settle = async () => {
    await bounded(
      stack.realm.incrementalIndexing() ?? Promise.resolve(),
      'the index pass',
    );
    await bounded(
      stack.realm.derivedFieldsSettled(),
      'derived fields to settle',
    );
  };
  let value = async (id: string, name: string) =>
    (await watch(stack, id, name))?.value;
  let rules = async () => (await stack.realm.derivedFieldRules())!;
  // As for a realm whose cards were written a while ago: every field is
  // refreshed again more than a second after the last file write. A pass
  // after a module write tells a card file written since a rule's fields
  // last ran by the file's time in whole seconds, so a file written within
  // the second before a refresh counts as written after it.
  let ageCards = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await stack.dbAdapter.execute(
      `UPDATE invalidation_watches SET pending_since = now() WHERE realm_url = $1`,
      { bind: [realmURL] },
    );
    await bounded(stack.realm.derivedFields.reconcile(), 'the reconcile');
    await settle();
  };
  // A card's file as the realm holds it.
  let fileOf = async (id: string) => {
    let response = await stack.realm.handle(
      new Request(`${realmURL}${id}.json`, {
        headers: { Accept: SupportedMimeType.CardSource },
      }),
    );
    return JSON.parse(await response!.text());
  };

  test('the values start as the rules give them', async function (assert) {
    assert.strictEqual(await value('List/a', 'total'), 30);
    assert.strictEqual(await value('List/b', 'total'), 7);
    assert.strictEqual(await value('List/a', 'count'), 2);
    assert.strictEqual(await value('Summary/s', 'grand'), 37);
  });

  test('an edited transform is refreshed for every owner, with what reads it, and a field whose declaration did not change is not', async function (assert) {
    await ageCards();
    let countBefore = await watch(stack, 'List/a', 'count');
    let totalBefore = await watch(stack, 'List/a', 'total');
    await writeModule(
      definitionsOf(realmURL, { total: 'map(.amount) | add | . * 10' }),
    );
    assert.strictEqual(await value('List/a', 'total'), 300);
    assert.strictEqual(await value('List/b', 'total'), 70);
    assert.strictEqual(
      await value('Summary/s', 'grand'),
      370,
      'the field that reads it followed',
    );
    let totalAfter = await watch(stack, 'List/a', 'total');
    assert.notStrictEqual(totalAfter!.fingerprint, totalBefore!.fingerprint);
    let countAfter = await watch(stack, 'List/a', 'count');
    assert.strictEqual(
      countAfter!.ran,
      countBefore!.ran,
      'the count, whose declaration did not change, did not run',
    );
    assert.strictEqual(countAfter!.fingerprint, countBefore!.fingerprint);
  });

  test('a changed lag makes the field due, and from on read it waits to be read', async function (assert) {
    await writeModule(
      definitionsOf(realmURL, {
        total: 'map(.amount) | add | . * 10',
        countLag: 'read',
      }),
    );
    let count = await watch(stack, 'List/a', 'count');
    assert.true(count!.pending, 'due under its new lag');
    assert.strictEqual(count!.value, 2, 'and not refreshed until read');
    // Back to at once.
    await writeModule(
      definitionsOf(realmURL, { total: 'map(.amount) | add | . * 10' }),
    );
    count = await watch(stack, 'List/a', 'count');
    assert.false(count!.pending);
    assert.strictEqual(count!.value, 2);
  });

  test('a new derived field is computed for every card of its type', async function (assert) {
    await writeModule(
      definitionsOf(realmURL, {
        total: 'map(.amount) | add | . * 10',
        biggest: true,
      }),
    );
    assert.strictEqual(await value('List/a', 'biggest'), 20);
    assert.strictEqual(await value('List/b', 'biggest'), 7);
  });

  test('a field that is no longer derived stops being filled and keeps its last value as a stored one', async function (assert) {
    await writeModule(
      definitionsOf(realmURL, { total: 'map(.amount) | add | . * 10' }),
    );
    assert.strictEqual(
      await watch(stack, 'List/a', 'biggest'),
      undefined,
      'its watch is gone',
    );
    let file = await fileOf('List/a');
    assert.strictEqual(file.data.attributes.biggest, 20, 'the file holds it');
    let [row] = (await stack.dbAdapter.execute(
      `SELECT search_doc -> 'biggest' AS biggest FROM boxel_index
        WHERE url = $1 AND type = 'instance'`,
      { bind: [`${realmURL}List/a.json`] },
    )) as unknown as { biggest: unknown }[];
    assert.strictEqual(row.biggest, 20, 'and the index row');
    await save(
      stack,
      'Item/a2',
      { attributes: { amount: 40 } },
      { type: 'Item' },
    );
    await settle();
    assert.strictEqual(await value('List/a', 'total'), 500, 'the others go on');
    let after = await fileOf('List/a');
    assert.strictEqual(after.data.attributes.biggest, 20, 'it is not filled');
  });

  test('a changed type of the field makes it due again', async function (assert) {
    // The previous test wrote the lists' files.
    await ageCards();
    let before = await watch(stack, 'List/b', 'total');
    let count = await watch(stack, 'List/b', 'count');
    await writeModule(
      definitionsOf(realmURL, {
        total: 'map(.amount) | add | . * 10',
        totalType: string,
      }),
    );
    let after = await watch(stack, 'List/b', 'total');
    assert.notStrictEqual(after!.fingerprint, before!.fingerprint);
    assert.true(after!.ran! > before!.ran!, 'it ran again');
    assert.strictEqual(
      (await watch(stack, 'List/b', 'count'))!.ran,
      count!.ran,
      'the count did not',
    );
  });

  test('a refused edit keeps the last good rule running, with its values, and says why', async function (assert) {
    await writeModule(
      definitionsOf(realmURL, { total: 'now', totalType: string }),
    );
    let lowered = await rules();
    assert.deepEqual(
      lowered.refused.map((r) => [r.field, r.code]),
      [['total', 'transform-profile']],
    );
    assert.true(
      lowered.rules.has(`${realmURL}cards/List.total`),
      'the last good rule is kept',
    );
    let response = await stack.realm.handle(
      new Request(`${realmURL}_indexing-errors`, {
        headers: { Accept: SupportedMimeType.JSONAPI },
      }),
    );
    let refused = ((await response!.json()).data as any[])
      .filter((entry) => entry.type === 'derived-field-refused')
      .map((entry) => entry.attributes.field);
    assert.deepEqual(refused, ['total'], 'the reason shows');
    assert.strictEqual(await value('List/a', 'total'), 500, 'the value stays');
    await save(
      stack,
      'Item/a1',
      { attributes: { amount: 11 } },
      { type: 'Item' },
    );
    await settle();
    assert.strictEqual(
      await value('List/a', 'total'),
      510,
      'and goes on following under the last good rule',
    );
  });

  test('a process that starts with the edit still refused keeps the last good rule from the database', async function (assert) {
    // The edit of the test before is still refused. A new refresher and rule
    // registry stand for the next process, which has no earlier look of its
    // own to carry the rule from.
    let id = `${realmURL}cards/List.total`;
    let lastGood = (await rules()).rules.get(id)?.transform;
    assert.strictEqual(
      lastGood,
      'map(.amount) | add | . * 10',
      'the rule running is the last good one, which multiplies by ten',
    );
    let [kept] = (await stack.dbAdapter.execute(
      `SELECT rule->>'transform' AS transform FROM derived_field_accepted_rules
        WHERE realm_url = $1 AND rule_id = $2`,
      { bind: [realmURL, id] },
    )) as unknown as { transform: string }[];
    assert.strictEqual(
      kept?.transform,
      lastGood,
      'the database keeps the last good version of the rule',
    );
    stack.realm.stopDerivedFields();
    let lowered = await rules();
    assert.deepEqual(
      lowered.refused.map((r) => [r.field, r.code]),
      [['total', 'transform-profile']],
      'the edit is still refused',
    );
    assert.strictEqual(
      lowered.rules.get(id)?.transform,
      lastGood,
      'and the last good rule is running',
    );
    let before = (await value('List/a', 'total')) as number;
    await save(
      stack,
      'Item/a1',
      { attributes: { amount: 12 } },
      { type: 'Item' },
    );
    await settle();
    assert.strictEqual(
      await value('List/a', 'total'),
      before + 10,
      'its values follow under the last good rule after the restart',
    );
  });

  test('a rule no declaration names any more is forgotten by the database', async function (assert) {
    await writeModule(definitionsOf(realmURL, { biggest: true }));
    let ids = async () =>
      (
        (await stack.dbAdapter.execute(
          `SELECT rule_id FROM derived_field_accepted_rules WHERE realm_url = $1 ORDER BY rule_id`,
          { bind: [realmURL] },
        )) as unknown as { rule_id: string }[]
      ).map((row) => row.rule_id.slice(realmURL.length));
    assert.true(
      (await ids()).includes('cards/List.biggest'),
      'a new rule is kept',
    );
    await writeModule(definitionsOf(realmURL));
    assert.false(
      (await ids()).includes('cards/List.biggest'),
      'and forgotten once its declaration is gone',
    );
  });

  test('a value kept by the build before is due in the next process, and no read calls it current until it is refreshed', async function (assert) {
    // As a deploy leaves it: the build before this one kept List/a's count
    // under an engine that read the index differently (one that left out a
    // card whose render failed, say), so the kept value is not what this
    // build computes, though no card and no declaration moved. That build
    // stamped the watch with its own fingerprint, which has no engine
    // version in it.
    let owner = `${realmURL}List/a.json`;
    await stack.dbAdapter.execute(
      `UPDATE invalidation_watches
          SET value = '1'::jsonb,
              fingerprint = regexp_replace(fingerprint, ':engine-[0-9]+$', '')
        WHERE realm_url = $1 AND owner_url = $2 AND field = 'count'`,
      { bind: [realmURL, owner] },
    );
    await stack.dbAdapter.execute(
      `UPDATE boxel_index
          SET search_doc = jsonb_set(search_doc, '{count}', '1'::jsonb),
              pristine_doc = jsonb_set(pristine_doc, '{attributes,count}', '1'::jsonb)
        WHERE url = $1 AND type = 'instance'`,
      { bind: [owner] },
    );
    stack.realm.clearRealmIndexCaches();
    // The next process, before its refresher has looked at anything.
    stack.realm.stopDerivedFields();
    let readCount = async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${realmURL}List/a`, {
            headers: { Accept: SupportedMimeType.CardJson },
          }),
        ),
        'the read of List/a',
      );
      let { data } = await response!.json();
      return {
        value: data.attributes.count,
        state: data.meta?.annotations?.fields?.count?.derived,
      };
    };
    let early = await readCount();
    assert.strictEqual(early.value, 1, 'the read answers the kept value');
    assert.true(early.state?.pending, 'and says the field is due, not current');
    await bounded(stack.realm.derivedFields.reconcile(), 'the reconcile');
    await settle();
    assert.strictEqual(
      await value('List/a', 'count'),
      2,
      'the next process refreshes it',
    );
    assert.strictEqual((await row(stack, 'List/a')).search_doc.count, 2);
    let late = await readCount();
    assert.strictEqual(late.value, 2);
    assert.false(late.state?.pending, 'and then it is current');
  });
});
