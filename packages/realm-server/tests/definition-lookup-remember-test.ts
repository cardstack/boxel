import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  CachingDefinitionLookup,
  IndexQueryEngine,
  internalKeyFor,
  MAX_REMEMBERED_CHARS,
  MAX_REMEMBERED_ONE_ROW_CHARS,
  REMEMBERED_ROW_MS,
  rri,
  VirtualNetwork,
  type ModulePrerenderArgs,
  type ModuleRenderResponse,
  type Prerenderer,
} from '@cardstack/runtime-common';
import { requestDefinitionLookup } from '@cardstack/runtime-common/card-operations';
import type { PgAdapter } from '@cardstack/postgres/pg-adapter';
import {
  createVirtualNetwork,
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testCreatePrerenderAuth,
} from './helpers/index.ts';

// A request's definition lookups (`requestDefinitionLookup`) ask to
// `remember` the module's definitions row: a realm policy judges every search
// a visitor sends by the definitions of the queried type and its adoption
// chain. A remembered row is shared by every lookup in the process that asks
// for the same row, while the definition generation it was read under
// stands, for at most REMEMBERED_ROW_MS, and within the bounds on how many
// rows and how much text are remembered. A row recording an error is never
// remembered. The lookup context, and the realm permissions it reads, is
// built on every lookup, so a permission change takes effect on the next one.
module(basename(import.meta.filename), function (hooks) {
  let adapter: PgAdapter;
  let counted: PgAdapter;
  let lookup: CachingDefinitionLookup;
  let realmURL = 'http://127.0.0.1:4454/';
  let moduleURL = `${realmURL}person.gts`;
  let testUserId = '@user1:localhost';
  let reads: { modules: number; permissions: number };
  let visibilityReads = 0;

  let personRef = () => ({ module: rri(moduleURL), name: 'Person' });
  let personIn = (url: string) => ({ module: rri(url), name: 'Person' });
  // Settings per module, keyed by its URL without the extension, the form
  // the prerenderer may be asked for.
  let keyOf = (url: string) => url.replace(/\.gts$/, '');
  // Per module, text padding the Person definition's display name, so a
  // row's serialized definitions reach a chosen length.
  let padding = new Map<string, number>();
  // Modules whose row also records a `Broken` export that failed to load.
  let broken = new Set<string>();

  function moduleResponse(url: string): ModuleRenderResponse {
    let network = new VirtualNetwork();
    let id = internalKeyFor(
      { module: rri(url), name: 'Person' },
      undefined,
      network,
    );
    let definitions: Record<string, unknown> = {
      [id]: {
        type: 'definition',
        moduleURL: url,
        definition: {
          type: 'card-def',
          codeRef: { module: rri(url), name: 'Person' },
          displayName: 'Person' + 'x'.repeat(padding.get(keyOf(url)) ?? 0),
          fields: {},
          fieldDefs: {},
        },
        types: [],
      },
    };
    if (broken.has(keyOf(url))) {
      definitions[
        internalKeyFor({ module: rri(url), name: 'Broken' }, undefined, network)
      ] = {
        type: 'module-error',
        error: { message: 'Broken failed to load', status: 500 },
      };
    }
    return {
      id: url,
      status: 'ready',
      nonce: 'test-nonce',
      isShimmed: false,
      lastModified: Date.now(),
      createdAt: Date.now(),
      deps: [],
      definitions,
    } as unknown as ModuleRenderResponse;
  }

  hooks.beforeEach(async function () {
    prepareTestDB();
    adapter = await createTestPgAdapter();
    reads = { modules: 0, permissions: 0 };
    padding = new Map();
    broken = new Set();
    // Counts the statements the lookup sends, by the table they read.
    counted = new Proxy(adapter, {
      get(target, prop) {
        if (prop === 'execute') {
          return (sql: string, opts?: unknown) => {
            if (/^\s*select/i.test(sql)) {
              if (/realm_user_permissions/.test(sql)) {
                reads.permissions++;
              } else if (/\bmodules\b/.test(sql)) {
                reads.modules++;
              }
            }
            return (target.execute as any).call(target, sql, opts);
          };
        }
        let v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as PgAdapter;
    let prerenderer: Prerenderer = {
      async prerenderModule(args: ModulePrerenderArgs) {
        return moduleResponse(args.url);
      },
      async prerenderVisit() {
        throw new Error('Not implemented in mock');
      },
      async runCommand() {
        throw new Error('Not implemented in mock');
      },
    };
    lookup = new CachingDefinitionLookup(
      counted,
      prerenderer,
      createVirtualNetwork(),
      testCreatePrerenderAuth,
    );
    lookup.registerRealm({
      url: realmURL,
      async getRealmOwnerUserId() {
        return testUserId;
      },
      // Where a realm's permissions reach the lookup: a served realm reads
      // them from realm_user_permissions here.
      async visibility() {
        visibilityReads++;
        return 'private';
      },
    });
    await adapter.execute(
      `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
       VALUES ($1, $2, true, true, true)`,
      { bind: [realmURL, testUserId] },
    );
    // The first lookup prerenders and writes the row; the tests count from
    // a populated cache.
    await lookup.lookupDefinition(personRef());
    reads = { modules: 0, permissions: 0 };
    visibilityReads = 0;
  });

  hooks.afterEach(async function () {
    await closeTestPgAdapter(adapter);
  });

  test('a lookup that does not ask reads the row every time', async function (assert) {
    await lookup.lookupDefinition(personRef());
    await lookup.lookupDefinition(personRef());
    assert.strictEqual(reads.modules, 2, 'two lookups, two row reads');
  });

  test('a lookup that asks reads the row once per generation', async function (assert) {
    let first = await lookup.lookupDefinition(personRef(), { remember: true });
    let modulesAfterFirst = reads.modules;
    let second = await lookup.lookupDefinition(personRef(), { remember: true });
    assert.strictEqual(
      reads.modules,
      modulesAfterFirst,
      'the second lookup reads no row',
    );
    assert.deepEqual(second, first, 'and answers the same definition');
  });

  test('the permissions are read on every lookup, remembered or not', async function (assert) {
    await lookup.lookupDefinition(personRef(), { remember: true });
    let afterFirst = visibilityReads;
    await lookup.lookupDefinition(personRef(), { remember: true });
    assert.true(afterFirst > 0, 'the first lookup reads the permissions');
    assert.strictEqual(
      visibilityReads,
      afterFirst * 2,
      'the remembered lookup reads them again',
    );
  });

  test('an invalidation ends the remembered row', async function (assert) {
    await lookup.lookupDefinition(personRef(), { remember: true });
    await lookup.invalidate(moduleURL);
    let before = reads.modules;
    await lookup.lookupDefinition(personRef(), { remember: true });
    assert.true(
      reads.modules > before,
      'the lookup after the invalidation reads the row again',
    );
  });

  test("a request's lookup remembers the row", async function (assert) {
    let request = requestDefinitionLookup(lookup);
    await request.lookupDefinition(personRef());
    let before = reads.modules;
    await request.lookupDefinition(personRef());
    assert.strictEqual(reads.modules, before, 'the second lookup reads no row');
  });

  test("a search's definition reads remember the row", async function (assert) {
    let engine = new IndexQueryEngine(adapter, lookup, createVirtualNetwork());
    let first = await engine.typeKeysFor(personRef());
    let before = reads.modules;
    let second = await engine.typeKeysFor(personRef());
    assert.strictEqual(reads.modules, before, 'the second search reads no row');
    assert.deepEqual(second, first, 'and finds the same type keys');
  });

  test('a remembered row expires', async function (assert) {
    await lookup.lookupDefinition(personRef(), { remember: true });
    let before = reads.modules;
    let now = Date.now;
    let later = now() + REMEMBERED_ROW_MS;
    Date.now = () => later;
    try {
      await lookup.lookupDefinition(personRef(), { remember: true });
    } finally {
      Date.now = now;
    }
    assert.true(
      reads.modules > before,
      'a lookup REMEMBERED_ROW_MS later reads the row again',
    );
  });

  test('a row with an errored definition is not remembered', async function (assert) {
    let url = `${realmURL}broken.gts`;
    broken.add(keyOf(url));
    await lookup.lookupDefinition(personIn(url), { remember: true });
    let before = reads.modules;
    await lookup.lookupDefinition(personIn(url), { remember: true });
    assert.true(reads.modules > before, 'the second lookup reads the row');
  });

  test('a row longer than the per-row bound is not remembered', async function (assert) {
    let url = `${realmURL}long.gts`;
    padding.set(keyOf(url), MAX_REMEMBERED_ONE_ROW_CHARS);
    await lookup.lookupDefinition(personIn(url), { remember: true });
    let before = reads.modules;
    await lookup.lookupDefinition(personIn(url), { remember: true });
    assert.true(reads.modules > before, 'the second lookup reads the row');
  });

  test('past the bound on remembered text, the oldest rows go first', async function (assert) {
    // Eighteen rows each a seventeenth of the bound: the last two overflow
    // it, and the two oldest make way.
    let urls = [...Array(18).keys()].map((i) => `${realmURL}row-${i}.gts`);
    for (let url of urls) {
      padding.set(keyOf(url), Math.floor(MAX_REMEMBERED_CHARS / 17));
      await lookup.lookupDefinition(personIn(url), { remember: true });
    }
    let before = reads.modules;
    await lookup.lookupDefinition(personIn(urls[urls.length - 1]), {
      remember: true,
    });
    assert.strictEqual(reads.modules, before, 'the newest row is remembered');
    await lookup.lookupDefinition(personIn(urls[0]), { remember: true });
    assert.true(reads.modules > before, 'the oldest row is read again');
  });
});
