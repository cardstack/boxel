import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import sinon from 'sinon';

import {
  baseRealm,
  CachingDefinitionLookup,
  insertPermissions,
  internalKeyFor,
  notifyDefinitionTrustChanged,
  rri,
  trimExecutableExtension,
  Worker,
  type DefinitionBuilder,
  type DefinitionBuildRequest,
  type DefinitionBuildResult,
  type ModuleDefinitionResult,
  type RealmPermissions,
  type ResolvedCodeRef,
  type SerializedError,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import { IndexBackedDependencyErrors } from '@cardstack/runtime-common/index-runner/index-backed-dependency-errors';
import { checkDefinitionParity } from '@cardstack/runtime-common/node-definitions/definition-parity';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import type { PgAdapter } from '@cardstack/postgres';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { ModuleCacheInvalidationListener } from '../lib/module-cache-invalidation-listener.ts';
import { REPO_REALMS } from './helpers/definition-resolver.ts';
import { createVirtualNetwork, setupDB } from './helpers/index.ts';

const REALM = 'https://node-lookup.test/realm/';
const OWNER = '@owner:localhost';
const VERSION = 'test-version';

const IMPORTS = `
  import { CardDef, FieldDef, StringField, field, contains } from "@cardstack/base/card-api";
`;

// A computed field the translator can't express.
const CLOCK = `
  @field now = contains(StringField, {
    computeVia: function () { return String(Date.now()); },
  });
`;

const TARGET = `${IMPORTS}
  export class TargetCard extends CardDef {
    static displayName = "Target";
    @field name = contains(StringField);
  }
  export class TargetField extends FieldDef {
    @field name = contains(StringField);
  }
`;

// The other export is rejected.
const ONE_REJECTED = TARGET.replace(
  'export class TargetField extends FieldDef {',
  `export class TargetField extends FieldDef {${CLOCK}`,
);

// Links to a card that holds a field of a third module. A tab loads all three
// to build the first. Node reads the third only for the second.
const LINKING = {
  'target.gts': `${IMPORTS}
    import { linksTo } from "@cardstack/base/card-api";
    import { LinkedCard } from "./linked";
    export class TargetCard extends CardDef {
      static displayName = "Target";
      @field linked = linksTo(() => LinkedCard);
    }
  `,
  'linked.gts': `${IMPORTS}
    import { PartField } from "./part";
    export class LinkedCard extends CardDef {
      static displayName = "Linked";
      @field part = contains(PartField);
    }
  `,
  'part.gts': `${IMPORTS}
    export class PartField extends FieldDef {
      static displayName = "Part";
      @field name = contains(StringField);
    }
  `,
};

const UNPARSABLE =
  'export class PartField extends FieldDef { this is not a class';

const targetCard = ref('TargetCard');
const targetField = ref('TargetField');

function ref(name: string): ResolvedCodeRef {
  return { module: rri(`${REALM}target`), name };
}

// Builds a module's definitions as a prerender tab would, counting each build.
// Every export is a card named for the tab, so an answer says which builder
// made it. As a tab does, it fails a module when one it imports, however far
// away, is UNPARSABLE.
class TabBuilder implements DefinitionBuilder {
  readonly name = 'tab';
  readonly version = '';
  builds: string[] = [];
  #files: () => Record<string, string>;
  #virtualNetwork: VirtualNetwork;
  constructor(
    files: () => Record<string, string>,
    virtualNetwork: VirtualNetwork,
  ) {
    this.#files = files;
    this.#virtualNetwork = virtualNetwork;
  }
  async build({
    moduleURL,
  }: DefinitionBuildRequest): Promise<DefinitionBuildResult> {
    this.builds.push(moduleURL);
    let source = moduleURL.startsWith(REALM)
      ? this.#files()[moduleURL.slice(REALM.length)]
      : undefined;
    if (source === undefined) {
      return {
        status: 'error',
        deps: [],
        definitions: {},
        error: {
          type: 'module-error',
          error: {
            message: 'not found',
            status: 404,
            deps: [],
            additionalErrors: null,
          },
        },
      };
    }
    let module = trimExecutableExtension(rri(moduleURL));
    let loaded = this.#loadedBy(moduleURL.slice(REALM.length));
    let deps = loaded
      .slice(1)
      .map((path) => trimExecutableExtension(rri(`${REALM}${path}`)));
    let broken = loaded.find((path) => this.#files()[path] === UNPARSABLE);
    if (broken) {
      return {
        status: 'error',
        deps,
        definitions: {},
        error: {
          type: 'module-error',
          error: {
            message: `tab: ${broken} does not parse`,
            status: 406,
            deps,
            additionalErrors: null,
          },
        },
      };
    }
    return {
      status: 'ready',
      deps,
      definitions: Object.fromEntries(
        [...source.matchAll(/export class (\w+)/g)].map(([, name]) => [
          internalKeyFor({ module, name }, undefined, this.#virtualNetwork),
          {
            type: 'definition',
            moduleURL: module,
            definition: {
              type: 'card-def',
              codeRef: { module, name },
              displayName: `tab ${name}`,
              fields: {},
              fieldDefs: {},
            },
            types: [],
          },
        ]),
      ),
    };
  }
  // The realm's modules that loading one loads, itself first.
  #loadedBy(path: string): string[] {
    let loaded = [path];
    for (let each of loaded) {
      for (let [, name] of (this.#files()[each] ?? '').matchAll(
        /from "\.\/([\w-]+)"/g,
      )) {
        if (!loaded.includes(`${name}.gts`)) {
          loaded.push(`${name}.gts`);
        }
      }
    }
    return loaded;
  }
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let files: Record<string, string>;
  let visibility: 'public' | 'private';
  let virtualNetwork: VirtualNetwork;
  let tab: TabBuilder;
  let nodeDefinitions: NodeDefinitions;

  async function setUp(realmPermissions: RealmPermissions) {
    for (let url of [REALM, baseRealm.url]) {
      await insertPermissions(
        dbAdapter,
        new URL(url),
        url === REALM
          ? realmPermissions
          : { '*': ['read'], [OWNER]: ['read', 'write', 'realm-owner'] },
      );
    }
  }

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      files = { 'target.gts': TARGET };
      visibility = 'public';
      virtualNetwork = createVirtualNetwork();
      tab = new TabBuilder(() => files, virtualNetwork);
      nodeDefinitions = makeNodeDefinitions();
      await setUp({ '*': ['read'], [OWNER]: ['read', 'write', 'realm-owner'] });
    },
  });

  // Reads the realm from `files`, and the base realm from this repository.
  function makeNodeDefinitions() {
    return new NodeDefinitions({
      dbAdapter,
      virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion: VERSION,
      lookupIconModuleIR: lookupPlatformIconModuleIR,
      async getAuthedFetch() {
        return (async (input: URL) => {
          let source = sourceAt(input.href);
          return new Response(source ?? 'not found', {
            status: source === undefined ? 404 : 200,
            headers: { 'last-modified': new Date(0).toUTCString() },
          });
        }) as unknown as typeof globalThis.fetch;
      },
    });
  }

  function sourceAt(url: string): string | undefined {
    if (url.startsWith(REALM)) {
      return files[url.slice(REALM.length)];
    }
    let path = join(
      REPO_REALMS['@cardstack/base/'],
      url.slice(baseRealm.url.length),
    );
    return url.startsWith(baseRealm.url) && existsSync(path)
      ? readFileSync(path, 'utf8')
      : undefined;
  }

  // The realm server's lookup: the tab's, with the Node option unless told
  // otherwise.
  function makeLookup({
    node = nodeDefinitions.promotion,
  }: {
    node?: NodeDefinitions['promotion'] | null;
  } = {}) {
    let lookup = new CachingDefinitionLookup(
      dbAdapter,
      tab,
      virtualNetwork,
      node ? { node } : undefined,
    );
    lookup.registerRealm({
      url: REALM,
      async getRealmOwnerUserId() {
        return OWNER;
      },
      async visibility() {
        return visibility;
      },
    });
    return lookup;
  }

  async function buildInNode() {
    return await nodeDefinitions.build(
      Object.keys(files).map((path) => `${REALM}${path}`),
    );
  }

  // Builds the modules and all they reach, and records a match on every
  // definition, as shadow jobs that find no difference do.
  async function matchAll() {
    let built = await buildInNode();
    if (built.failed || built.errors) {
      throw new Error(`could not build the realm's modules`);
    }
    await dbAdapter.execute(`
      INSERT INTO shadow_definitions
        (realm_url, module_url, name, verdict, reasons, differences,
         indexer_version, node_built_at, checked_at, source_hash,
         definition_hash, platform_hash, types)
      SELECT m.resolved_realm_url, m.file_alias,
             regexp_replace(e.key, '^.*/', ''), 'match', '[]', '[]',
             m.indexer_version, m.created_at, m.created_at,
             e.value->>'sourceHash', e.value->>'definitionHash',
             e.value->>'platformHash', e.value->'types'
      FROM modules m, jsonb_each(m.definitions) e
      WHERE m.builder = 'node' AND e.value->>'type' = 'definition'
      ON CONFLICT DO NOTHING`);
  }

  async function onVerdicts(names: string[], set: string) {
    await dbAdapter.execute(
      `UPDATE shadow_definitions SET ${set} WHERE name = ANY($1)`,
      { bind: [names] },
    );
  }

  async function nodeRows() {
    return (await dbAdapter.execute(
      `SELECT url, cache_scope, auth_user_id FROM modules
       WHERE builder = 'node' AND resolved_realm_url = $1 ORDER BY url`,
      { bind: [REALM] },
    )) as { url: string; cache_scope: string; auth_user_id: string }[];
  }

  // Which builder answered for each definition: the tab's are named for it.
  async function answeredBy(lookup: CachingDefinitionLookup) {
    let by = async (codeRef: ResolvedCodeRef) =>
      (await lookup.lookupDefinition(codeRef)).displayName?.startsWith('tab ')
        ? 'tab'
        : 'node';
    return { card: await by(targetCard), field: await by(targetField) };
  }

  test('a trusted definition is answered with Node’s, and a rejected one in the same module with the tab’s', async function (assert) {
    files['target.gts'] = ONE_REJECTED;
    await matchAll();
    let lookup = makeLookup();
    assert.deepEqual(await answeredBy(lookup), { card: 'node', field: 'tab' });
    let entry = await lookup.lookupDefinitionEntry(targetCard);
    assert.deepEqual(
      entry.types.map((type) => type.replace(/^.*\//, '')),
      ['TargetCard', 'CardDef'],
      'with the adoption chain recorded beside it',
    );
    assert.deepEqual(tab.builds, [`${REALM}target.gts`]);

    let cached = await lookup.lookupCachedDefinitionEntry(targetCard);
    assert.strictEqual(
      cached.status === 'found' ? cached.entry.definition.displayName : null,
      'Target',
      'the cached form answers with Node’s too',
    );
    assert.strictEqual(
      (await lookup.lookupCachedDefinition(targetField))?.displayName,
      'tab TargetField',
    );
    assert.deepEqual(tab.builds, [`${REALM}target.gts`], 'it builds nothing');

    let whole = await lookup.lookupCachedModuleEntry(`${REALM}target`);
    assert.deepEqual(
      Object.values(whole?.definitions ?? {}).map(
        (entry) => 'definition' in entry && entry.definition.displayName,
      ),
      ['tab TargetCard', 'tab TargetField'],
      'a whole-module read answers with the tab’s entry',
    );
  });

  // What each kind of whole-module read answers for target.gts: the display
  // names of its definitions, or undefined when there is no entry.
  async function wholeModuleReads(lookup: CachingDefinitionLookup) {
    let namesIn = (
      entry: Awaited<ReturnType<typeof lookup.getCachedDefinitions>>,
    ) =>
      entry &&
      Object.values(entry.definitions).map(
        (found) => 'definition' in found && found.definition.displayName,
      );
    return {
      batch: namesIn(
        (await readBatch(lookup, [`${REALM}target`]))[`${REALM}target`],
      ),
      cached: namesIn(await lookup.lookupCachedModuleEntry(`${REALM}target`)),
      built: namesIn(await lookup.getCachedDefinitions(`${REALM}target`)),
    };
  }

  // As a worker's index pass reads them.
  async function readBatch(
    lookup: CachingDefinitionLookup,
    moduleUrls: string[],
  ) {
    return await lookup.getCachedDefinitionsBatch({
      moduleUrls,
      cacheScope: 'public',
      authUserId: '',
      resolvedRealmURL: REALM,
    });
  }

  // Gives every module of the realm its tab entry.
  async function buildInTab() {
    let lookup = makeLookup({ node: null });
    for (let path of Object.keys(files)) {
      await lookup.getCachedDefinitions(`${REALM}${path}`);
    }
    tab.builds = [];
  }

  for (let withTabEntries of [true, false]) {
    let given = withTabEntries ? 'with tab entries' : 'without tab entries';

    test(`a whole-module read answers with the Node entry of a promoted module, ${given}`, async function (assert) {
      files = { ...LINKING };
      await matchAll();
      if (withTabEntries) {
        await buildInTab();
      }
      assert.deepEqual(await wholeModuleReads(makeLookup()), {
        batch: ['Target'],
        cached: ['Target'],
        built: ['Target'],
      });
      assert.deepEqual(tab.builds, [], 'no tab rendered the module');
    });

    test(`a whole-module read answers with the tab’s entry of a module with one export that isn’t trusted, ${given}`, async function (assert) {
      files['target.gts'] = ONE_REJECTED;
      await matchAll();
      if (withTabEntries) {
        await buildInTab();
      }
      let ofTab = ['tab TargetCard', 'tab TargetField'];
      assert.deepEqual(await wholeModuleReads(makeLookup()), {
        // The Node entry is all there is, and it isn't trusted.
        batch: withTabEntries ? ofTab : [],
        cached: withTabEntries ? ofTab : undefined,
        built: ofTab,
      });
    });

    test(`a card reports a broken module its definition reaches through a promoted one, until it is fixed, ${given}`, async function (assert) {
      files = { ...LINKING };
      await matchAll();
      files['part.gts'] = UNPARSABLE;
      let lookup = makeLookup();
      await lookup.invalidate(`${REALM}part.gts`);
      await buildInNode();
      if (withTabEntries) {
        await buildInTab();
      }
      assert.deepEqual(
        (await wholeModuleReads(lookup)).batch,
        ['Target'],
        'the module the card adopts from is still promoted',
      );
      let expected = withTabEntries
        ? [/^tab: part\.gts does not parse$/]
        : [/of module ".*\/linked\.gts"/, /of module ".*\/part\.gts"/];
      assertErrors(assert, await errorsForwardedTo('target', lookup), expected);
      assertErrors(
        assert,
        await errorsForwardedTo('part', lookup),
        expected.slice(-1),
        'and so does a card that adopts from the broken module',
      );

      // The edit reaches the other two through what each builder's own
      // entries record.
      files['part.gts'] = LINKING['part.gts'];
      await lookup.invalidate(`${REALM}part.gts`);
      assert.deepEqual(
        await dbAdapter.execute(
          `SELECT url, builder FROM modules WHERE resolved_realm_url = $1`,
          { bind: [REALM] },
        ),
        [],
      );
      await buildInNode();
      if (withTabEntries) {
        await buildInTab();
      }
      assertErrors(assert, await errorsForwardedTo('target', lookup), []);
    });
  }

  test('with the option off, an index pass reads only tab entries', async function (assert) {
    files = { ...LINKING };
    await matchAll();
    files['part.gts'] = UNPARSABLE;
    let lookup = makeLookup({ node: null });
    await lookup.invalidate(`${REALM}part.gts`);
    await buildInNode();
    assert.deepEqual(await readBatch(lookup, [`${REALM}target`]), {});
    await buildInTab();
    assertErrors(assert, await errorsForwardedTo('target', lookup), [
      /^tab: part\.gts does not parse$/,
    ]);
  });

  test('a broken module only a template uses is not reported through a promoted module', async function (assert) {
    // The resolver never looks at what a template names.
    files = {
      'target.gts': `${IMPORTS}
        import { Component } from "@cardstack/base/card-api";
        import { Badge } from "./badge";
        export class TargetCard extends CardDef {
          static displayName = "Target";
          static embedded = class Embedded extends Component<typeof this> {
            <template><Badge /></template>
          };
        }
      `,
    };
    await matchAll();
    files['badge.gts'] = UNPARSABLE;
    await buildInTab();
    let lookup = makeLookup();
    assert.deepEqual((await wholeModuleReads(lookup)).batch, ['Target']);
    assertErrors(assert, await errorsForwardedTo('target', lookup), []);
    assertErrors(
      assert,
      await errorsForwardedTo('target', makeLookup({ node: null })),
      [/^tab: badge\.gts does not parse$/],
      'the tab’s entry reports it',
    );
  });

  test('a module with an export only the tab found is not promoted', async function (assert) {
    await matchAll();
    await buildInTab();
    await onVerdicts(
      ['TargetField'],
      `name = 'Hidden', verdict = 'mismatch', reasons = '["missing-in-node"]'`,
    );
    await dbAdapter.execute(
      `UPDATE modules SET definitions = definitions - $1 WHERE builder = 'node'`,
      {
        bind: [internalKeyFor(targetField, undefined, virtualNetwork)],
      },
    );
    assert.deepEqual((await wholeModuleReads(makeLookup())).batch, [
      'tab TargetCard',
      'tab TargetField',
    ]);
  });

  test('a worker’s lookup answers with a promoted module’s Node entry, and the shadow worker’s never does', async function (assert) {
    await matchAll();
    await buildInTab();
    for (let [shadowIndexOnly, expected] of [
      [false, 'Target'],
      [true, 'tab TargetCard'],
    ] as const) {
      let { definitionLookup } = new Worker({
        dbAdapter,
        virtualNetwork,
        prerenderer: {},
        matrixURL: new URL('http://localhost:8008'),
        matrixServerName: 'localhost',
        createNodeDefinitions: () => nodeDefinitions,
        shadowIndexOnly,
      } as unknown as ConstructorParameters<typeof Worker>[0]);
      let read = await readBatch(definitionLookup, [`${REALM}target`]);
      let [first] = Object.values(read[`${REALM}target`].definitions);
      assert.strictEqual(
        (first as ModuleDefinitionResult).definition.displayName,
        expected,
      );
    }
  });

  // The errors an index pass adds to that of a card adopting from a module.
  async function errorsForwardedTo(
    module: string,
    lookup: CachingDefinitionLookup,
  ): Promise<SerializedError[]> {
    let entry = await new IndexBackedDependencyErrors({
      realmURL: new URL(REALM),
      virtualNetwork,
      readDefinitionCacheEntries: (urls) => readBatch(lookup, urls),
      getDependencyRows: async () => [],
      getInvalidations: () => [],
      canonicalURLMemo: new Map(),
    }).appendIndexBackedDependencyErrors(
      {
        type: 'instance-error',
        error: {
          message: 'the card failed',
          status: 500,
          deps: [`${REALM}${module}`],
          additionalErrors: null,
        },
      },
      new URL(`${REALM}card.json`),
    );
    return (entry.error.additionalErrors ?? []) as SerializedError[];
  }

  function assertErrors(
    assert: Assert,
    errors: SerializedError[],
    expected: RegExp[],
    message?: string,
  ) {
    let messages = errors.map((error) => error.message).sort();
    assert.deepEqual(
      messages.map((found, i) => (expected[i]?.test(found) ? 'found' : found)),
      expected.map(() => 'found'),
      message ?? 'the errors forwarded',
    );
  }

  for (let { title, arrange } of [
    {
      title: 'a mismatch',
      arrange: () => onVerdicts(['TargetCard'], `verdict = 'mismatch'`),
    },
    {
      title: 'a definition never checked',
      arrange: () =>
        dbAdapter.execute(
          `DELETE FROM shadow_definitions WHERE name = 'TargetCard'`,
        ),
    },
    {
      title: 'a definition a new builder changed',
      arrange: () =>
        onVerdicts(['TargetCard'], `definition_hash = 'built otherwise'`),
    },
  ]) {
    test(`${title} is answered with the tab’s`, async function (assert) {
      await matchAll();
      await arrange();
      assert.deepEqual(await answeredBy(makeLookup()), {
        card: 'tab',
        field: 'node',
      });
    });
  }

  test('a trusted definition missing from the cache is built in Node, and nothing renders in a tab', async function (assert) {
    await matchAll();
    await dbAdapter.execute(`DELETE FROM modules`);
    let lookup = makeLookup();
    assert.deepEqual(
      await lookup.lookupCachedDefinitionEntry(targetCard),
      { status: 'not-cached' },
      'the cached form builds nothing',
    );
    assert.deepEqual(await nodeRows(), []);

    assert.strictEqual(
      (await lookup.lookupDefinition(targetCard)).displayName,
      'Target',
    );
    assert.deepEqual(tab.builds, [], 'no tab rendered the module');
    assert.deepEqual(
      (await nodeRows()).map(({ url }) => url),
      [`${REALM}target.gts`],
    );
  });

  test('after an edit, Node’s definition of the new source is answered at once, and the tab’s once the shadow finds a difference', async function (assert) {
    await matchAll();
    let lookup = makeLookup();
    let listener = new ModuleCacheInvalidationListener({
      dbAdapter,
      definitionLookup: lookup,
    });
    await listener.start();
    try {
      assert.strictEqual(
        (await lookup.lookupDefinition(targetCard)).displayName,
        'Target',
      );
      files['target.gts'] = TARGET.replace('"Target"', '"Edited"');
      await lookup.invalidate(`${REALM}target.gts`);
      assert.strictEqual(
        (await lookup.lookupDefinition(targetCard)).displayName,
        'Edited',
        'the edit is answered without waiting for the shadow',
      );
      assert.deepEqual(tab.builds, []);

      // The shadow checks the edit against the tab, whose definitions differ.
      let trustChanged = sinon.spy(lookup, 'trustChanged');
      let checked = await checkDefinitionParity([`${REALM}target.gts`], {
        dbAdapter,
        nodeDefinitions,
        tabLookup: new CachingDefinitionLookup(dbAdapter, tab, virtualNetwork),
        jobId: null,
      });
      assert.strictEqual(checked.verdicts.mismatch, 2);
      await waitUntil(() => trustChanged.called);
      assert.strictEqual(
        (await lookup.lookupDefinition(targetCard)).displayName,
        'tab TargetCard',
        'the tab’s from then on',
      );
    } finally {
      await listener.shutDown();
    }
  });

  test('an edit that makes the definition rejected is answered with the tab’s', async function (assert) {
    await matchAll();
    let lookup = makeLookup();
    assert.strictEqual(
      (await lookup.lookupDefinition(targetCard)).displayName,
      'Target',
    );
    files['target.gts'] = TARGET.replace(
      '@field name = contains(StringField);',
      `@field name = contains(StringField);${CLOCK}`,
    );
    await lookup.invalidate(`${REALM}target.gts`);
    assert.strictEqual(
      (await lookup.lookupDefinition(targetCard)).displayName,
      'tab TargetCard',
    );
  });

  test('a private realm’s Node entries are kept under its owner, as its tab entries are', async function (assert) {
    await dbAdapter.execute(`DELETE FROM realm_user_permissions`);
    await setUp({ [OWNER]: ['read', 'write', 'realm-owner'] });
    visibility = 'private';
    await matchAll();
    await dbAdapter.execute(`DELETE FROM modules`);
    let lookup = makeLookup();
    assert.strictEqual(
      (await lookup.lookupDefinition(targetCard)).displayName,
      'Target',
    );
    assert.deepEqual(await nodeRows(), [
      {
        url: `${REALM}target.gts`,
        cache_scope: 'realm-auth',
        auth_user_id: OWNER,
      },
    ]);
  });

  // The Node option with a builder that does `build` in place of Node's.
  function promotionBuilding(build: () => Promise<DefinitionBuildResult>) {
    let attempts = 0;
    return {
      get attempts() {
        return attempts;
      },
      node: {
        ...nodeDefinitions.promotion,
        builder: {
          name: 'node' as const,
          version: VERSION,
          async build() {
            attempts++;
            return await build();
          },
        },
      },
    };
  }

  test('a failed Node build is answered with the tab’s, and not tried again for a while', async function (assert) {
    await matchAll();
    await dbAdapter.execute(`DELETE FROM modules`);
    let failing = promotionBuilding(async () => {
      throw new Error('the Node build failed');
    });
    let lookup = makeLookup({ node: failing.node });
    assert.deepEqual(await answeredBy(lookup), { card: 'tab', field: 'tab' });
    assert.deepEqual(await answeredBy(lookup), { card: 'tab', field: 'tab' });
    assert.strictEqual(failing.attempts, 1, 'one build for the module');

    files['target.gts'] = 'export class TargetCard extends {';
    await lookup.invalidate(`${REALM}target.gts`);
    assert.strictEqual(
      (await makeLookup().lookupDefinition(targetCard)).displayName,
      'tab TargetCard',
      'so is a module the Node builder stores an error for',
    );
  });

  test('a Node build that takes too long is answered with the tab’s', async function (assert) {
    await matchAll();
    await dbAdapter.execute(`DELETE FROM modules`);
    let hanging = promotionBuilding(() => new Promise(() => {}));
    let startedAt = Date.now();
    assert.strictEqual(
      (await makeLookup({ node: hanging.node }).lookupDefinition(targetCard))
        .displayName,
      'tab TargetCard',
    );
    assert.ok(
      Date.now() - startedAt < 10_000,
      'well within the deadline a request gives a definition',
    );
  });

  test('a realm whose owner is on another homeserver is answered with the tab’s, and no Node build is tried', async function (assert) {
    await dbAdapter.execute(`DELETE FROM realm_user_permissions`);
    await setUp({
      '*': ['read'],
      '@owner:elsewhere.test': ['read', 'write', 'realm-owner'],
    });
    let counting = promotionBuilding(async () => {
      throw new Error('no build should be tried');
    });
    let lookup = makeLookup({ node: counting.node });
    assert.deepEqual(await answeredBy(lookup), { card: 'tab', field: 'tab' });
    assert.strictEqual(counting.attempts, 0);
    assert.deepEqual(await nodeRows(), []);
  });

  test('a definition that becomes trusted or stops being trusted moves the generation in each lookup with the option', async function (assert) {
    let withOption = makeLookup();
    let without = makeLookup({ node: null });
    let listeners = [withOption, without].map(
      (definitionLookup) =>
        new ModuleCacheInvalidationListener({ dbAdapter, definitionLookup }),
    );
    for (let listener of listeners) {
      await listener.start();
    }
    try {
      let before = [withOption, without].map((lookup) =>
        lookup.definitionGeneration(),
      );
      await notifyDefinitionTrustChanged(dbAdapter, REALM, `${REALM}target`);
      await waitUntil(() => withOption.definitionGeneration() !== before[0]);
      assert.strictEqual(
        without.definitionGeneration(),
        before[1],
        'a lookup without it answers as before',
      );
    } finally {
      for (let listener of listeners) {
        await listener.shutDown();
      }
    }
  });

  test('a change to the verdicts that no notification tells of is answered within a while, and moves the generation', async function (assert) {
    await matchAll();
    let lookup = makeLookup();
    assert.deepEqual(await answeredBy(lookup), { card: 'node', field: 'node' });
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    assert.deepEqual(
      await answeredBy(lookup),
      { card: 'node', field: 'node' },
      'the trust it read is kept for a while',
    );
    let generation = lookup.definitionGeneration();
    let now = Date.now();
    let clock = sinon.stub(Date, 'now').returns(now + 31_000);
    try {
      assert.deepEqual(await answeredBy(lookup), {
        card: 'tab',
        field: 'node',
      });
    } finally {
      clock.restore();
    }
    assert.notStrictEqual(lookup.definitionGeneration(), generation);
  });

  test('a lookup without the option makes the same queries and builds as before', async function (assert) {
    await matchAll();
    let lookup = makeLookup({ node: null });
    let execute = sinon.spy(dbAdapter, 'execute');
    try {
      await lookup.lookupDefinition(targetCard);
      await lookup.lookupDefinition(targetCard);
      await lookup.lookupCachedDefinitionEntry(targetField);
    } finally {
      execute.restore();
    }
    // Each statement's first words, and the builder and module URLs it binds.
    let statements = execute
      .getCalls()
      .map(({ args: [sql, opts] }) =>
        [
          sql.replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' '),
          ...((opts as { bind?: unknown[] } | undefined)?.bind ?? [])
            .filter(
              (value): value is string =>
                value === 'tab' ||
                value === 'node' ||
                (typeof value === 'string' && value.startsWith(`${REALM}t`)),
            )
            .map((value) => value.replace(REALM, '')),
        ].join(' '),
      );
    // As the lookup made them before it had the option, which a run of the
    // code before it showed, binds and all: the miss reads the module under
    // its URL and its first candidate, builds and writes it, and each later
    // lookup reads it once.
    assert.deepEqual(statements, [
      'SELECT definitions, tab target target',
      'SELECT definitions, tab target.gts target',
      'INSERT INTO target.gts target tab',
      'SELECT definitions, tab target target',
      'SELECT definitions, tab target.gts target',
    ]);
    assert.deepEqual(tab.builds, [`${REALM}target.gts`]);
  });
});

async function waitUntil(condition: () => boolean, timeoutMs = 5000) {
  let deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out waiting');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
