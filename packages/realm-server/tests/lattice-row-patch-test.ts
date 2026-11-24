import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import { performance } from 'perf_hooks';

import {
  IndexWriter,
  SKIP_INDEX_WAIT_HEADER,
  SupportedMimeType,
  VirtualNetwork,
  rri,
  type Definition,
  type DefinitionLookup,
  type FieldDefinition,
  type PatchRowsResult,
  type Prerenderer,
  type PrerenderVisitArgs,
  type Realm,
  type RenderVisitResponse,
  type ResolvedCodeRef,
} from '@cardstack/runtime-common';
import type { PgAdapter } from '@cardstack/postgres';
import type {
  WriteOutcome,
  WrittenCard,
} from '@cardstack/runtime-common/lattice/write';
import { dirSync } from 'tmp';
import {
  closeTestPgAdapter,
  createRealm,
  createTestPgAdapter,
  prepareTestDB,
  realmConfigCardJSON,
  setupDB,
} from './helpers/index.ts';

// The row patch: the stored fields a write changed reach the card's index row
// in a small commit of their own, ahead of the card's index pass.
//
// No rendering stack runs here. The realm, worker, queue, index runner and
// index writer are the real ones. The prerenderer is a stand-in that answers a
// visit with the card's stored fields, and can be held shut so a test reads
// the index while the write's pass is still waiting.

const cardDefKey = 'https://cardstack.com/base/card-api/CardDef';
const fileDefKey = 'https://cardstack.com/base/file-api/FileDef';

function field(
  module: string,
  over: Partial<FieldDefinition> = {},
): FieldDefinition {
  return {
    type: 'contains',
    isPrimitive: true,
    isComputed: false,
    fieldOrCard: { module: rri(module), name: 'default' },
    ...over,
  };
}

function definitions(realmURL: string) {
  let cards = `${realmURL}cards`;
  let person: Definition = {
    type: 'card-def',
    codeRef: { module: rri(cards), name: 'Person' },
    displayName: 'Person',
    fields: { name: 'f0' },
    fieldDefs: { f0: field('@cardstack/base/string') },
  };
  let thing: Definition = {
    type: 'card-def',
    codeRef: { module: rri(cards), name: 'Thing' },
    displayName: 'Thing',
    fields: { title: 'f0', count: 'f1', done: 'f2', due: 'f3', owner: 'f4' },
    fieldDefs: {
      f0: field('@cardstack/base/string'),
      f1: field('@cardstack/base/number'),
      f2: field('@cardstack/base/boolean'),
      f3: field('@cardstack/base/date'),
      f4: {
        type: 'linksTo',
        isPrimitive: false,
        isComputed: false,
        fieldOrCard: { module: rri(cards), name: 'Person' },
      },
    },
  };
  return { cards, byName: { Person: person, Thing: thing } as const };
}

function lookupFor(realmURL: string): DefinitionLookup {
  let { cards, byName } = definitions(realmURL);
  let find = (ref: ResolvedCodeRef) =>
    (byName as Record<string, Definition>)[ref.name];
  const lookup = {
    async lookupDefinition(ref: ResolvedCodeRef) {
      let found = find(ref);
      if (!found) {
        throw new Error(`unexpected definition lookup: ${JSON.stringify(ref)}`);
      }
      return found;
    },
    async lookupDefinitionEntry(ref: ResolvedCodeRef) {
      let found = find(ref);
      if (!found) {
        throw new Error(`unexpected definition lookup: ${JSON.stringify(ref)}`);
      }
      return {
        type: 'definition',
        definition: found,
        types: [`${cards}/${ref.name}`, cardDefKey],
      };
    },
    async lookupCachedDefinition(ref: ResolvedCodeRef) {
      return find(ref);
    },
    async lookupCachedDefinitionEntry() {
      return { status: 'not-cached' as const };
    },
    async invalidate() {
      return [];
    },
    async clearRealmDefinitions() {},
    async clearAllDefinitions() {},
    registerRealm() {},
    async getCachedDefinitions() {
      return undefined;
    },
    async populateDefinitionCacheEntry() {
      return undefined;
    },
    async getCachedDefinitionsBatch() {
      return {};
    },
    forRealm() {
      return lookup;
    },
  } as unknown as DefinitionLookup;
  return lookup;
}

// Answers a card visit with the stored document as the serialization and its
// attributes as the search doc. While `hold.shut` is set every visit waits for
// it, so no index pass can commit.
interface Hold {
  shut: Promise<void> | undefined;
  visits: number;
  // The title of each card source a visit was handed, in the order the
  // visits began. A held visit is listed from the moment it starts waiting.
  seen: { url: string; title: unknown }[];
  // Given, only visits of this URL are held.
  only?: string;
}

function standInPrerenderer(realmURL: string, hold: Hold): Prerenderer {
  let { cards } = definitions(realmURL);
  return {
    async prerenderVisit(
      args: PrerenderVisitArgs,
    ): Promise<RenderVisitResponse> {
      if (args.cardSource?.source) {
        hold.seen.push({
          url: args.url,
          title: JSON.parse(args.cardSource.source).data?.attributes?.title,
        });
      }
      if (hold.shut && (!hold.only || hold.only === args.url)) {
        await hold.shut;
      }
      hold.visits++;
      let response: RenderVisitResponse = {
        fileExtract: {
          id: args.url,
          nonce: 'n',
          status: 'ready',
          searchDoc: {},
          resource: null,
          deps: [],
          types: [fileDefKey],
        } as any,
        fileRender: {
          isolatedHTML: null,
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        },
      };
      let source = args.cardSource?.source;
      if (source) {
        let { data } = JSON.parse(source);
        let id = args.url.replace(/\.json$/, '');
        let name = data.meta?.adoptsFrom?.name ?? 'Thing';
        let links = Object.fromEntries(
          Object.entries(data.relationships ?? {}).map(([key, value]) => {
            let self = (value as any)?.links?.self;
            return [key, self ? { id: new URL(self, id).href } : null];
          }),
        );
        response.card = {
          serialized: { data: { ...data, id } },
          searchDoc: { ...(data.attributes ?? {}), ...links, id },
          displayNames: [name],
          deps: [`${cards}`],
          types: [`${cards}/${name}`, cardDefKey],
          isolatedHTML: '<div></div>',
          headHTML: null,
          atomHTML: null,
          embeddedHTML: null,
          fittedHTML: null,
          iconHTML: null,
          markdown: null,
        } as any;
      }
      return response;
    },
    async prerenderModule() {
      throw new Error('this module renders no modules');
    },
    async runCommand() {
      throw new Error('this module runs no commands');
    },
    async releaseBatch() {},
  } as unknown as Prerenderer;
}

const WAIT_MS = 120_000;

function bounded<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${what}`)),
        WAIT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function thing(n: number, over: Record<string, unknown> = {}) {
  return {
    data: {
      type: 'card' as const,
      attributes: {
        title: `Thing ${n}`,
        count: n,
        done: false,
        due: '2026-01-01',
        ...over,
      },
      relationships: { owner: { links: { self: '../Person/1' } } },
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Thing' } },
    },
  };
}

function person(name: string) {
  return {
    data: {
      type: 'card' as const,
      attributes: { name },
      meta: { adoptsFrom: { module: rri('../cards'), name: 'Person' } },
    },
  };
}

interface Stack {
  realm: Realm;
  dbAdapter: PgAdapter;
  hold: Hold;
  realmURL: string;
  // The patch commits made through the index writer since the module began.
  patchCalls: { patches: number; result: PatchRowsResult }[];
}

function setupStack(
  hooks: NestedHooks,
  realmURL: string,
  lattice: boolean,
): Stack {
  let stack = {
    realmURL,
    hold: { shut: undefined, visits: 0, seen: [] },
    patchCalls: [],
  } as unknown as Stack;
  let original = IndexWriter.prototype.patchRows;

  setupDB(hooks, {
    before: async (adapter, publisher, runner) => {
      stack.dbAdapter = adapter;
      IndexWriter.prototype.patchRows = async function (
        this: IndexWriter,
        url,
        vn,
        patches,
      ) {
        let result = await original.call(this, url, vn, patches);
        if (url.href === realmURL) {
          stack.patchCalls.push({ patches: patches.length, result });
        }
        return result;
      };
      ({ realm: stack.realm } = await createRealm({
        dir: dirSync().name,
        realmURL,
        permissions: { '*': ['read', 'write'] },
        virtualNetwork: new VirtualNetwork(),
        publisher,
        runner,
        dbAdapter: adapter,
        withWorker: true,
        prerenderer: standInPrerenderer(realmURL, stack.hold),
        definitionLookup: lookupFor(realmURL),
        fileSystem: {
          'realm.json': realmConfigCardJSON({
            name: 'Lattice row patch',
            config: lattice ? { lattice: true } : {},
          }),
          'cards.gts': `export class Thing {} export class Person {}`,
          'Person/1.json': person('Ada'),
          'Person/2.json': person('Grace'),
          ...Object.fromEntries(
            Array.from({ length: 21 }, (_, n) => [`Thing/${n}.json`, thing(n)]),
          ),
        },
      }));
      await bounded(stack.realm.start(), 'the realm to start');
    },
    after: async () => {
      IndexWriter.prototype.patchRows = original;
    },
  });
  hooks.afterEach(async function () {
    await open(stack);
  });
  return stack;
}

// Holds every index pass until `open`.
function shut(stack: Stack): void {
  if (stack.hold.shut) {
    return;
  }
  let release!: () => void;
  stack.hold.shut = new Promise<void>((resolve) => (release = resolve));
  (stack.hold as any).release = release;
}

// Lets the held passes run, and waits for them and for Lattice.
async function open(stack: Stack): Promise<void> {
  (stack.hold as any).release?.();
  stack.hold.shut = undefined;
  stack.hold.only = undefined;
  await bounded(
    Promise.resolve(stack.realm.incrementalIndexing()),
    'indexing to settle',
  );
  await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
}

async function save(
  stack: Stack,
  id: string,
  resource: {
    attributes?: Record<string, unknown>;
    relationships?: Record<string, unknown>;
  },
  opts: { waitForIndex?: boolean } = {},
): Promise<void> {
  let response = await bounded(
    stack.realm.handle(
      new Request(`${stack.realmURL}${id}`, {
        method: 'PATCH',
        headers: {
          Accept: SupportedMimeType.CardJson,
          'Content-Type': SupportedMimeType.CardJson,
          ...(opts.waitForIndex ? {} : { [SKIP_INDEX_WAIT_HEADER]: 'true' }),
        },
        body: JSON.stringify({
          data: {
            type: 'card',
            ...resource,
            meta: {
              adoptsFrom: { module: rri('../cards'), name: 'Thing' },
            },
          },
        }),
      }),
    ),
    `the PATCH of ${id} to answer`,
  );
  if (!response || response.status !== 200) {
    throw new Error(
      `PATCH of ${id} answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
    );
  }
  await response.text();
}

interface Row {
  search_doc: Record<string, any>;
  pristine_doc: { attributes: Record<string, any>; relationships?: any };
  generation: number;
  last_modified: number | null;
}

async function row(stack: Stack, id: string): Promise<Row> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT search_doc, pristine_doc, generation::int AS generation,
            last_modified::bigint::int AS last_modified
       FROM boxel_index WHERE url = $1 AND type = 'instance'`,
    { bind: [`${stack.realmURL}${id}.json`] },
  )) as unknown as Row[];
  if (!found) {
    throw new Error(`no index row for ${id}`);
  }
  return found;
}

async function realmGeneration(stack: Stack): Promise<number> {
  let [found] = (await stack.dbAdapter.execute(
    `SELECT current_generation::int AS generation FROM realm_generations
      WHERE realm_url = $1`,
    { bind: [stack.realmURL] },
  )) as { generation: number }[];
  return found?.generation ?? 0;
}

// Collects the outcome of each write Lattice handles while `work` runs.
async function outcomesOf(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WriteOutcome[]> {
  let seen: WriteOutcome[] = [];
  stack.realm.lattice.observer = (outcome) => seen.push(outcome);
  try {
    await work();
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
  } finally {
    stack.realm.lattice.observer = undefined;
  }
  return seen;
}

// Runs `work` with Lattice's start replaced, so the writes it makes are handed
// back unhandled and the test can run their patches when and in the order it
// chooses.
async function withheld(
  stack: Stack,
  work: () => Promise<void>,
): Promise<WrittenCard[][]> {
  let lattice = stack.realm.lattice;
  let start = lattice.start;
  let writes: WrittenCard[][] = [];
  lattice.start = (cards) => {
    writes.push(cards);
    return Promise.resolve(undefined);
  };
  try {
    await work();
  } finally {
    lattice.start = start;
  }
  return writes;
}

const median = (values: number[]) => {
  let sorted = [...values].sort((a, b) => a - b);
  let mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

module(`${basename(import.meta.filename)} with Lattice on`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4461/row-patch/', true);

  test('a written field is in the index row before the index pass runs, and the pass leaves it as the patch wrote it', async function (assert) {
    let before = await row(stack, 'Thing/1');
    let generation = await realmGeneration(stack);
    let visits = stack.hold.visits;
    shut(stack);
    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/1', {
        attributes: { title: 'Patched', count: 41, done: true },
      }),
    );
    assert.strictEqual(stack.hold.visits, visits, 'no visit has run');
    let patched = await row(stack, 'Thing/1');
    assert.deepEqual(
      [
        patched.search_doc.title,
        patched.search_doc.count,
        patched.search_doc.done,
      ],
      ['Patched', 41, true],
      'the search doc holds the written values',
    );
    assert.deepEqual(
      [
        patched.pristine_doc.attributes.title,
        patched.pristine_doc.attributes.count,
        patched.pristine_doc.attributes.done,
      ],
      ['Patched', 41, true],
      'the card resource holds the written values',
    );
    assert.strictEqual(
      patched.search_doc.due,
      before.search_doc.due,
      'a field the write did not change is as it was',
    );
    assert.strictEqual(patched.generation, generation + 1);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    assert.true(outcome.committed);
    assert.strictEqual(outcome.generation, generation + 1);
    assert.deepEqual(outcome.cards, [
      {
        url: `${stack.realmURL}Thing/1.json`,
        kind: 'update',
        type: `${stack.realmURL}cards/Thing`,
        changedPaths: ['count', 'done', 'title'],
        oldValues: { count: 1, done: false, title: 'Thing 1' },
        newValues: { count: 41, done: true, title: 'Patched' },
        leftOut: [],
        row: 'patched',
      },
    ]);

    await open(stack);
    assert.ok(stack.hold.visits > visits, 'the pass has run');
    let indexed = await row(stack, 'Thing/1');
    assert.ok(indexed.generation > patched.generation, 'the pass committed');
    assert.deepEqual(
      indexed.search_doc,
      patched.search_doc,
      'the pass built the search doc the patch left',
    );
    assert.deepEqual(
      indexed.pristine_doc.attributes,
      patched.pristine_doc.attributes,
      'the pass built the attributes the patch left',
    );
    assert.strictEqual(indexed.last_modified, patched.last_modified);
  });

  test('two writes to one card whose patches commit in reverse order end at the second write', async function (assert) {
    shut(stack);
    let [first, second] = await withheld(stack, async () => {
      await save(stack, 'Thing/2', { attributes: { title: 'First' } });
      await save(stack, 'Thing/2', { attributes: { title: 'Second' } });
    });
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Thing 2',
    );

    let later = await stack.realm.lattice.onWrite(second);
    assert.strictEqual(later.cards[0].row, 'patched');
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Second',
    );

    let generation = await realmGeneration(stack);
    let earlier = await stack.realm.lattice.onWrite(first);
    assert.strictEqual(earlier.cards[0].row, 'superseded');
    assert.false(earlier.committed);
    assert.deepEqual(
      earlier.cards[0].oldValues,
      { title: 'Second' },
      'the old values are still reported',
    );
    let held = await row(stack, 'Thing/2');
    assert.strictEqual(held.search_doc.title, 'Second');
    assert.strictEqual(held.pristine_doc.attributes.title, 'Second');
    assert.strictEqual(await realmGeneration(stack), generation);

    await open(stack);
    assert.strictEqual(
      (await row(stack, 'Thing/2')).search_doc.title,
      'Second',
    );
  });

  test('a pass that commits the new content before the patch arrives: the patch changes nothing and still reports old values', async function (assert) {
    let [write] = await withheld(stack, () =>
      save(
        stack,
        'Thing/3',
        { attributes: { title: 'By the pass' } },
        { waitForIndex: true },
      ),
    );
    await open(stack);
    let indexed = await row(stack, 'Thing/3');
    assert.strictEqual(indexed.search_doc.title, 'By the pass');
    let generation = await realmGeneration(stack);

    let outcome = await stack.realm.lattice.onWrite(write);
    assert.false(outcome.committed);
    assert.strictEqual(outcome.cards[0].row, 'unchanged');
    assert.deepEqual(outcome.cards[0].oldValues, { title: 'By the pass' });
    assert.deepEqual(outcome.cards[0].newValues, { title: 'By the pass' });
    assert.deepEqual(
      await row(stack, 'Thing/3'),
      indexed,
      'the row is as it was',
    );
    assert.strictEqual(await realmGeneration(stack), generation);
  });

  test('a field of a type outside the allowlist is not patched, and a link to one card is patched by id', async function (assert) {
    shut(stack);
    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/4', {
        attributes: { due: '2027-02-02', title: 'With a date' },
        relationships: { owner: { links: { self: '../Person/2' } } },
      }),
    );
    let patched = await row(stack, 'Thing/4');
    assert.strictEqual(patched.search_doc.title, 'With a date');
    assert.strictEqual(patched.search_doc.due, '2026-01-01', 'not patched');
    assert.strictEqual(patched.pristine_doc.attributes.due, '2026-01-01');
    assert.deepEqual(patched.search_doc.owner, {
      id: `${stack.realmURL}Person/2`,
    });
    assert.deepEqual(patched.pristine_doc.relationships.owner, {
      links: { self: '../Person/2' },
    });
    assert.deepEqual(outcome.cards[0].leftOut, [
      { field: 'due', reason: 'not a stored string, number or boolean' },
    ]);
    assert.deepEqual(outcome.cards[0].changedPaths, ['due', 'title', 'owner']);
    assert.deepEqual(outcome.cards[0].newValues, {
      title: 'With a date',
      owner: { id: `${stack.realmURL}Person/2` },
    });

    await open(stack);
    let indexed = await row(stack, 'Thing/4');
    assert.strictEqual(
      indexed.search_doc.due,
      '2027-02-02',
      'the pass fills it',
    );
    assert.deepEqual(indexed.search_doc.owner, patched.search_doc.owner);
  });

  test('twenty cards written in one batch are one patch commit', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let calls = stack.patchCalls.length;
    let [outcome, ...rest] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}_atomic`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.JSONAPI,
              'Content-Type': SupportedMimeType.JSONAPI,
            },
            body: JSON.stringify({
              'atomic:operations': Array.from({ length: 20 }, (_, i) => ({
                op: 'update',
                href: `Thing/${i + 1}.json`,
                data: thing(i + 1, { title: `Batch ${i + 1}` }).data,
              })),
            }),
          }),
        ),
        'the batch to answer',
      );
      if (!response || response.status >= 300) {
        throw new Error(
          `the batch answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
        );
      }
      await response.text();
    });
    assert.deepEqual(rest, [], 'one write was handled');
    assert.strictEqual(stack.patchCalls.length, calls + 1, 'one patch commit');
    assert.strictEqual(stack.patchCalls.at(-1)!.patches, 20);
    assert.strictEqual(outcome.cards.length, 20);
    assert.strictEqual(await realmGeneration(stack), generation + 1);
    let titles = (await stack.dbAdapter.execute(
      `SELECT count(*)::int AS n FROM boxel_index
        WHERE realm_url = $1 AND type = 'instance' AND generation = $2
          AND search_doc ->> 'title' LIKE 'Batch %'`,
      { bind: [stack.realmURL, generation + 1] },
    )) as { n: number }[];
    assert.strictEqual(titles[0].n, 20, 'all twenty rows carry the commit');
    let [ledger] = (await stack.dbAdapter.execute(
      `SELECT jsonb_array_length(urls)::int AS n FROM realm_index_commits
        WHERE realm_url = $1 AND generation = $2`,
      { bind: [stack.realmURL, generation + 1] },
    )) as { n: number }[];
    assert.strictEqual(ledger?.n, 20, 'the ledger names the patched cards');
  });

  test('the generation moves by one a patch', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    for (let i = 1; i <= 3; i++) {
      await outcomesOf(stack, () =>
        save(stack, 'Thing/0', { attributes: { count: 100 + i } }),
      );
      assert.strictEqual(await realmGeneration(stack), generation + i);
      assert.strictEqual(
        (await row(stack, 'Thing/0')).search_doc.count,
        100 + i,
      );
    }
    let [meta] = (await stack.dbAdapter.execute(
      `SELECT rm.generation::int AS generation
         FROM realm_meta rm JOIN realm_generations rg
           ON rg.realm_url = rm.realm_url AND rg.current_generation = rm.generation
        WHERE rm.realm_url = $1`,
      { bind: [stack.realmURL] },
    )) as { generation: number }[];
    assert.strictEqual(
      meta?.generation,
      generation + 3,
      'the type summary is still read at the current generation',
    );
  });

  test('a pass in flight that staged the old content visits the card again once the patch has committed', async function (assert) {
    let url = `${stack.realmURL}Thing/5.json`;
    let titles = () =>
      stack.hold.seen.filter((s) => s.url === url).map((s) => s.title);
    // Only this card's visits are held, so the pass below is the only thing
    // waiting.
    shut(stack);
    stack.hold.only = url;
    await save(stack, 'Thing/5', { attributes: { title: 'Old' } });
    // The pass has read the file and is inside its visit, holding `Old`.
    let deadline = Date.now() + WAIT_MS;
    while (titles().at(-1) !== 'Old') {
      if (Date.now() > deadline) {
        throw new Error('the pass did not reach its visit');
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    let seenBefore = titles().length;

    let [outcome] = await outcomesOf(stack, () =>
      save(stack, 'Thing/5', { attributes: { title: 'Written' } }),
    );
    assert.strictEqual(outcome.cards[0].row, 'patched');
    let patched = await row(stack, 'Thing/5');
    assert.strictEqual(patched.search_doc.title, 'Written');
    assert.strictEqual(titles().length, seenBefore, 'no new visit has begun');

    await open(stack);
    let indexed = await row(stack, 'Thing/5');
    assert.strictEqual(indexed.search_doc.title, 'Written');
    assert.strictEqual(indexed.pristine_doc.attributes.title, 'Written');
    assert.ok(indexed.generation > patched.generation, 'the pass committed');
    assert.deepEqual(
      titles().slice(seenBefore - 1),
      ['Old', 'Written'],
      'the pass that staged the old content visited the card once more, and no other pass did',
    );
    let [job] = (await stack.dbAdapter.execute(
      `SELECT (result -> 'phaseTimings' ->> 'revisitCount')::int AS revisits,
              (result -> 'phaseTimings' ->> 'validationRounds')::int AS rounds
         FROM jobs
        WHERE job_type = 'incremental-index' AND status = 'resolved'
          AND (result ->> 'generation')::int = $1`,
      { bind: [indexed.generation] },
    )) as { revisits: number; rounds: number }[];
    assert.deepEqual(
      job,
      { revisits: 1, rounds: 1 },
      'its commit found the patch as a peer commit and re-visited',
    );
  });

  test('a POST makes a card with no row to patch, and a DELETE reports the stored fields and patches nothing', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let created: string | undefined;
    let [made] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(stack.realmURL, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.CardJson,
              'Content-Type': SupportedMimeType.CardJson,
              [SKIP_INDEX_WAIT_HEADER]: 'true',
            },
            body: JSON.stringify({
              data: {
                ...thing(77).data,
                meta: {
                  adoptsFrom: {
                    module: `${stack.realmURL}cards`,
                    name: 'Thing',
                  },
                },
              },
            }),
          }),
        ),
        'the POST to answer',
      );
      if (!response || response.status !== 201) {
        throw new Error(
          `POST answered ${response?.status}: ${(response ? await response.text() : '').slice(0, 2000)}`,
        );
      }
      created = (await response.json()).data.id;
    });
    assert.strictEqual(made.cards.length, 1);
    assert.strictEqual(made.cards[0].url, `${created}.json`);
    assert.strictEqual(made.cards[0].kind, 'create');
    assert.strictEqual(made.cards[0].row, 'missing');
    assert.deepEqual(made.cards[0].changedPaths, [
      'count',
      'done',
      'due',
      'title',
      'owner',
    ]);
    assert.false(made.committed);

    let before = await row(stack, 'Thing/20');
    let [removed] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}Thing/20`, {
            method: 'DELETE',
            headers: { Accept: SupportedMimeType.CardJson },
          }),
        ),
        'the DELETE to answer',
      );
      if (!response || response.status !== 204) {
        throw new Error(`DELETE answered ${response?.status}`);
      }
    });
    assert.false(removed.committed);
    assert.deepEqual(removed.cards, [
      {
        url: `${stack.realmURL}Thing/20.json`,
        kind: 'delete',
        type: `${stack.realmURL}cards/Thing`,
        changedPaths: ['count', 'done', 'due', 'title', 'owner'],
        oldValues: {
          count: before.search_doc.count,
          done: false,
          due: '2026-01-01',
          title: before.search_doc.title,
          owner: before.search_doc.owner,
        },
        newValues: {},
        leftOut: [],
        row: 'unchanged',
      },
    ]);
    assert.strictEqual(await realmGeneration(stack), generation, 'no commit');
  });

  test('a new card has no row to patch, and is reported', async function (assert) {
    shut(stack);
    let generation = await realmGeneration(stack);
    let [outcome] = await outcomesOf(stack, async () => {
      let response = await bounded(
        stack.realm.handle(
          new Request(`${stack.realmURL}_atomic`, {
            method: 'POST',
            headers: {
              Accept: SupportedMimeType.JSONAPI,
              'Content-Type': SupportedMimeType.JSONAPI,
            },
            body: JSON.stringify({
              'atomic:operations': [
                { op: 'add', href: 'Thing/new.json', data: thing(99).data },
              ],
            }),
          }),
        ),
        'the batch to answer',
      );
      await response?.text();
    });
    assert.strictEqual(outcome.cards[0].kind, 'create');
    assert.strictEqual(outcome.cards[0].row, 'missing');
    assert.false(outcome.committed);
    assert.strictEqual(await realmGeneration(stack), generation);
    await open(stack);
    assert.strictEqual((await row(stack, 'Thing/new')).search_doc.count, 99);
  });
});

module(`${basename(import.meta.filename)} with Lattice off`, function (hooks) {
  let stack = setupStack(hooks, 'http://127.0.0.1:4461/row-patch-off/', false);

  test('the row changes only when the pass runs, and no patch is made', async function (assert) {
    let generation = await realmGeneration(stack);
    shut(stack);
    await save(stack, 'Thing/1', { attributes: { title: 'Unpatched' } });
    await bounded(stack.realm.latticeSettled(), 'Lattice to settle');
    assert.strictEqual(stack.patchCalls.length, 0, 'patchRows was not called');
    assert.strictEqual(
      (await row(stack, 'Thing/1')).search_doc.title,
      'Thing 1',
    );
    assert.strictEqual(await realmGeneration(stack), generation);
    await open(stack);
    assert.strictEqual(stack.patchCalls.length, 0, 'patchRows was not called');
    assert.strictEqual(
      (await row(stack, 'Thing/1')).search_doc.title,
      'Unpatched',
    );
  });
});

// A patch commit must cost about the same whatever the size of the realm. The
// rows are put straight into the index at the width of a real card row, and
// each patch goes through the index writer as the write path sends it.
module(`${basename(import.meta.filename)} cost`, function (hooks) {
  const realmURL = 'http://lattice-row-patch-cost/';
  const typeKey = `${realmURL}order/Order`;
  const PATCHES = 30;
  let adapter: PgAdapter;

  hooks.before(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
  });
  hooks.after(async function () {
    await closeTestPgAdapter(adapter);
  });

  async function seed(n: number) {
    await adapter.execute(`DELETE FROM boxel_index WHERE realm_url = $1`, {
      bind: [realmURL],
    });
    await adapter.execute(
      `INSERT INTO boxel_index
         (url, file_alias, realm_url, generation, type, pristine_doc, search_doc,
          deps, types, is_deleted, has_error, indexed_at, last_modified,
          resource_created_at, display_names)
       SELECT url, url, $1::text, 1, 'instance',
              jsonb_build_object('id', url, 'type', 'card', 'attributes', attrs,
                'meta', jsonb_build_object('adoptsFrom',
                  jsonb_build_object('module', $1::text || 'order', 'name', 'Order'))),
              attrs || jsonb_build_object('id', url),
              '[]'::jsonb, $2::jsonb, false, false, 1700000000, 1700000000,
              1700000000, '["Order"]'::jsonb
         FROM (
           SELECT $1::text || 'Order/' || g || '.json' AS url,
                  jsonb_build_object(
                    'amount', g, 'title', 'Order ' || g,
                    'notes', (SELECT string_agg(md5(g::text || ':' || i), ' ')
                                FROM generate_series(1, 48) i)) AS attrs
             FROM generate_series(0, $3::int - 1) g
         ) s`,
      { bind: [realmURL, JSON.stringify([typeKey, cardDefKey]), n] },
    );
    await adapter.execute(`VACUUM ANALYZE boxel_index`);
  }

  async function timePatches(size: number, vn: VirtualNetwork) {
    let writer = new IndexWriter(adapter);
    let times: number[] = [];
    // Two patches first, so the realm's generation row and its type
    // watermarks exist before anything is timed.
    for (let i = -2; i < PATCHES; i++) {
      let n = (((i + 2) * 104729) % size) + 0;
      let start = performance.now();
      let result = await writer.patchRows(new URL(realmURL), vn, [
        {
          url: `${realmURL}Order/${n}.json`,
          searchDoc: { amount: -1 - i - size },
          attributes: { amount: -1 - i - size },
          readBack: ['amount'],
        },
      ]);
      let took = performance.now() - start;
      if (!result.committed || result.rows[0]?.outcome !== 'patched') {
        throw new Error(`patch ${i} at ${size} rows did not commit`);
      }
      if (i >= 0) {
        times.push(took);
      }
    }
    return median(times);
  }

  test('a patch commit costs about the same at 1,000 and 10,000 rows', async function (assert) {
    assert.timeout(5 * 60 * 1000);
    let vn = new VirtualNetwork();
    let medians: Record<number, number> = {};
    for (let size of [1000, 10000]) {
      await seed(size);
      medians[size] = await timePatches(size, vn);
      console.log(
        `# LATTICE row patch: median ${medians[size].toFixed(2)} ms over ${PATCHES} one-row patch commits at ${size} rows`,
      );
    }
    assert.ok(
      medians[10000] < medians[1000] * 2 + 3,
      `10,000 rows: ${medians[10000].toFixed(2)} ms; 1,000 rows: ${medians[1000].toFixed(2)} ms`,
    );
  });
});
