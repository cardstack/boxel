import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  SKIP_INDEX_WAIT_HEADER,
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
  save,
  setupStack,
  withDerived,
  type DerivedDeclarations,
  type Stack,
  type World,
  bxl,
} from './helpers/derived-fields-stack.ts';

// Derived fields over cards that stand for data fetched from outside the
// realm. A `Block` is such a card: its `timestamp` is the fact, and its
// `fetchedAt` and `expiresAt` say when it was fetched and when to fetch it
// again. A `Tx` links to the block it was in, and may be written before the
// block's card exists. The tests run in order and share one realm.

const realmURL = 'http://127.0.0.1:4471/external-inputs/';
const string = () => field('@cardstack/base/string');
const number = () =>
  field('@cardstack/base/number', { serializerName: 'number' } as any);

function card(
  name: string,
  attributes: Record<string, unknown>,
  relationships?: Record<string, unknown>,
) {
  return {
    data: {
      type: 'card' as const,
      attributes,
      ...(relationships ? { relationships } : {}),
      meta: { adoptsFrom: { module: rri('../cards'), name } },
    },
  };
}

function definitionsOf(opts: { expires?: boolean } = {}) {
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
  let ofBlock = { eq: { id: '$this.block.id' } };
  return {
    // A real card definition carries the `id` field CardDef declares. Left
    // out of this stand-in, the rule lowers but its search fails with
    // "Your filter refers to a nonexistent field "id" on type Block".
    Block: define('Block', {
      id: string(),
      timestamp: number(),
      fetchedAt: string(),
      expiresAt: string(),
    }),
    Tx: define(
      'Tx',
      {
        block: {
          type: 'linksTo',
          isPrimitive: false,
          isComputed: false,
          fieldOrCard: { module: rri(cards), name: 'Block' },
        } as ReturnType<typeof field>,
        blockTime: number(),
        blockExpires: string(),
      },
      {
        blockTime: {
          query: { type: 'Block', filter: ofBlock, select: ['timestamp'] },
          transform: bxl`.[0].timestamp`,
          lag: 0,
        },
        ...(opts.expires
          ? {
              blockExpires: {
                query: {
                  type: 'Block',
                  filter: ofBlock,
                  select: ['timestamp', 'expiresAt'],
                },
                transform: bxl`.[0].expiresAt`,
                lag: 0,
              },
            }
          : {}),
      },
    ),
    // Counts every block, with no key.
    Chain: define(
      'Chain',
      { key: string(), blocks: number() },
      {
        blocks: {
          // Lowering refuses a transform without a select.
          query: { type: 'Block', select: ['timestamp'] },
          transform: bxl`length`,
          lag: 0,
        },
      },
    ),
  };
}

function world(): World {
  return {
    byName: definitionsOf(),
    fileSystem: {
      'Chain/main.json': card('Chain', { key: 'main' }),
      'Tx/t1.json': card(
        'Tx',
        {},
        { block: { links: { self: '../Block/b1' } } },
      ),
    },
  };
}

async function watch(stack: Stack, id: string, name: string) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT value, pending_since IS NOT NULL AS pending, last_error AS error
       FROM invalidation_watches
      WHERE realm_url = $1 AND owner_url = $2 AND field = $3`,
    { bind: [stack.realmURL, `${stack.realmURL}${id}.json`, name] },
  )) as { value: unknown; pending: boolean; error: unknown }[];
  return found;
}

async function indexRow(stack: Stack, id: string) {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT has_error, error_doc FROM boxel_index
      WHERE url = $1 AND type = 'instance'`,
    { bind: [`${stack.realmURL}${id}.json`] },
  )) as { has_error: boolean | null; error_doc: unknown }[];
  return found;
}

async function read(stack: Stack, id: string) {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        headers: { Accept: SupportedMimeType.CardJson },
      }),
    ),
    `the GET of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(
      `GET of ${id} answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
    );
  }
  let { data } = await response.json();
  return {
    attributes: data.attributes as Record<string, any>,
    fields: (data.meta?.annotations?.fields ?? {}) as Record<string, any>,
  };
}

async function add(
  stack: Stack,
  id: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${realmURL}_atomic`, {
        method: 'POST',
        headers: {
          Accept: SupportedMimeType.JSONAPI,
          'Content-Type': SupportedMimeType.JSONAPI,
          [SKIP_INDEX_WAIT_HEADER]: 'true',
        },
        body: JSON.stringify({
          'atomic:operations': [
            {
              op: 'add',
              href: `${id}.json`,
              data: card('Block', attributes).data,
            },
          ],
        }),
      }),
    ),
    `the create of ${id}`,
  );
  if (!response || response.status >= 300) {
    throw new Error(
      `the create of ${id} answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
    );
  }
  await response.text();
}

module(basename(import.meta.filename), function (hooks) {
  hooks.before(function () {
    installTransformPool();
  });
  let shared = world();
  let stack = setupStack(hooks, realmURL, true, shared);
  let searches: Record<string, number> = {};
  let refresher = () => stack.realm.derivedFields.refresher!;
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
  let refused = async () =>
    ((await stack.realm.derivedFieldRules())?.refused ?? []).map(
      (r: { field: string; code: string }) => [r.field, r.code],
    );
  hooks.before(async function () {
    refresher().onQuery = (ruleId) => {
      let name = ruleId.split('.').pop()!;
      searches[name] = (searches[name] ?? 0) + 1;
    };
    await bounded(stack.realm.derivedFields.reconcile(), 'the first reconcile');
    await settle();
  });
  hooks.after(async function () {
    await removeTransformPool();
  });

  let edits = 0;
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

  test('the rules lower', async function (assert) {
    assert.deepEqual(await refused(), [], 'no rule was refused');
  });

  test('a count over a type with no cards reads 0, and 1 once one is written', async function (assert) {
    let before = await watch(stack, 'Chain/main', 'blocks');
    assert.strictEqual(before?.value, 0, 'zero with no block');
    assert.strictEqual(before?.error, null, 'no error on the watch');
    let shown = await read(stack, 'Chain/main');
    assert.strictEqual(shown.attributes.blocks, 0, 'the card reads 0');
    assert.strictEqual(
      shown.fields.blocks?.derived?.error,
      undefined,
      'no error in the annotation',
    );
    await add(stack, 'Block/b0', {
      timestamp: 100,
      fetchedAt: '2026-11-26T00:00:00Z',
      expiresAt: '2026-11-26T01:00:00Z',
    });
    await settle();
    assert.strictEqual((await watch(stack, 'Chain/main', 'blocks'))?.value, 1);
    assert.strictEqual((await read(stack, 'Chain/main')).attributes.blocks, 1);
  });

  test('a link to a card that does not exist yet reads empty, and fills when the card is written', async function (assert) {
    let row = await indexRow(stack, 'Tx/t1');
    assert.ok(row, 'the Tx is indexed');
    assert.notStrictEqual(row?.has_error, true, 'with no index error');
    let before = await watch(stack, 'Tx/t1', 'blockTime');
    assert.ok(before, 'the field is watched');
    assert.strictEqual(before?.value, null, 'blockTime is empty');
    assert.strictEqual(before?.error, null, 'no error on the watch');
    let shown = await read(stack, 'Tx/t1');
    assert.strictEqual(
      shown.attributes.blockTime,
      undefined,
      'the card carries no blockTime',
    );
    assert.ok(shown.fields.blockTime?.derived, 'a derived annotation');
    assert.strictEqual(
      shown.fields.blockTime?.derived?.error,
      undefined,
      'no error in the annotation',
    );

    await add(stack, 'Block/b1', {
      timestamp: 1700000000,
      fetchedAt: '2026-11-26T00:00:00Z',
      expiresAt: '2026-11-26T01:00:00Z',
    });
    await settle();
    assert.strictEqual(
      (await watch(stack, 'Tx/t1', 'blockTime'))?.value,
      1700000000,
      'filled with no write to the Tx',
    );
    assert.strictEqual(
      (await read(stack, 'Tx/t1')).attributes.blockTime,
      1700000000,
    );
  });

  test('a write that changes only fields no rule reads runs no refresh, and a rule that selects one does run', async function (assert) {
    await settle();
    searches = {};
    let commits = refresher().counters.valueCommits;
    await save(
      stack,
      'Block/b1',
      {
        attributes: {
          timestamp: 1700000000,
          fetchedAt: '2026-11-26T02:00:00Z',
          expiresAt: '2026-11-26T03:00:00Z',
        },
      },
      { type: 'Block' },
    );
    await settle();
    let timeSearches = searches.blockTime ?? 0;
    assert.strictEqual(timeSearches, 0, 'no search for blockTime');
    assert.strictEqual(
      refresher().counters.valueCommits - commits,
      0,
      'no values commit',
    );

    await writeModule(definitionsOf({ expires: true }));
    assert.deepEqual(await refused(), [], 'the new rule lowers');
    assert.strictEqual(
      (await watch(stack, 'Tx/t1', 'blockExpires'))?.value,
      '2026-11-26T03:00:00Z',
      'the new field starts filled',
    );
    searches = {};
    commits = refresher().counters.valueCommits;
    await save(
      stack,
      'Block/b1',
      {
        attributes: {
          timestamp: 1700000000,
          fetchedAt: '2026-11-26T04:00:00Z',
          expiresAt: '2026-11-26T05:00:00Z',
        },
      },
      { type: 'Block' },
    );
    await settle();
    assert.true(
      (searches.blockExpires ?? 0) > 0,
      `searches for blockExpires: ${searches.blockExpires ?? 0}`,
    );
    assert.true(
      refresher().counters.valueCommits - commits > 0,
      'a values commit',
    );
    assert.strictEqual(
      (await watch(stack, 'Tx/t1', 'blockExpires'))?.value,
      '2026-11-26T05:00:00Z',
    );
    assert.strictEqual(
      (await watch(stack, 'Tx/t1', 'blockTime'))?.value,
      1700000000,
    );
  });
});
